use crate::errors::{AppError, Result};
use crate::state::{AppState, WindowState};
use ignore::{DirEntry, WalkBuilder, WalkState};
use memchr::memmem;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::BinaryHeap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering as AtomicOrdering};
use std::sync::Mutex;
use tauri::State;

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct SearchHit {
    pub path: PathBuf,
    pub line: u32,
    /// UTF-16 code-unit offset of the match within `snippet` — the unit the
    /// frontend's `String.prototype.slice` uses. A leading `…` counts as 1.
    pub col_start: u32,
    /// UTF-16 code-unit offset one past the match within `snippet`.
    pub col_end: u32,
    pub snippet: String,
}

#[derive(Serialize, Debug, Default)]
pub struct SearchResult {
    pub hits: Vec<SearchHit>,
    pub truncated: bool,
    pub files_scanned: u32,
}

#[derive(Deserialize, Debug, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct SearchOptions {
    pub case_sensitive: bool,
    pub hide_gitignored: bool,
}

// Soft cap on total hits — keeps the UI responsive on huge vaults. The
// frontend shows a "more results truncated" affordance.
const MAX_HITS: usize = 500;
// Per-file cap so one verbose file can't drown out the rest.
const MAX_HITS_PER_FILE: usize = 50;
// Snippets longer than this are trimmed around the match.
const SNIPPET_WINDOW: usize = 160;
// Skip files larger than this; a 5 MiB markdown file is almost always
// machine-generated and shouldn't block the search on every keystroke.
const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
/// Directory names never descended into by vault walks: dependency and build
/// output trees that can hold tens of thousands of files and no notes.
const SKIPPED_DIRS: &[&str] = &["node_modules", "target"];

/// Async so the walk runs on the blocking pool instead of the main thread
/// (where synchronous commands execute, freezing every window). The window
/// state is resolved and the search generation claimed *before* leaving the
/// IPC task, so supersession follows the order the calls arrived in.
///
/// A search superseded by a newer `search_vault` call from the same window
/// stops early and resolves with an empty `SearchResult`. `SearchMode.tsx`
/// already discards any response whose token is not its latest one, and a
/// superseded call is by definition not the latest, so the empty result is
/// never shown.
#[tauri::command]
pub async fn search_vault<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    state: State<'_, AppState>,
    root: PathBuf,
    query: String,
    options: Option<SearchOptions>,
) -> Result<SearchResult> {
    let window_state = state.get_or_create(window.label());
    let generation = begin_search(&window_state);
    tauri::async_runtime::spawn_blocking(move || {
        search_in_window(&window_state, generation, &root, &query, options)
    })
    .await
    .map_err(|e| AppError::Io(format!("search task failed: {e}")))?
}

/// Claim a new search generation for this window, superseding any search
/// still running for it. Returns the claimed generation.
fn begin_search(window: &WindowState) -> u64 {
    window
        .search_generation
        .fetch_add(1, AtomicOrdering::SeqCst)
        .wrapping_add(1)
}

/// A window only ever searches the vault *it* has open; reject anything else so
/// a compromised webview can't use this command to read arbitrary directories —
/// including another window's vault. The scope check returns the canonical
/// root, which is walked as-is (no second `canonicalize`).
fn search_in_window(
    window: &WindowState,
    generation: u64,
    root: &Path,
    query: &str,
    options: Option<SearchOptions>,
) -> Result<SearchResult> {
    let canonical = window.ensure_within_active_vault(root)?;
    let superseded = || window.search_generation.load(AtomicOrdering::SeqCst) != generation;
    search_vault_cancellable(&canonical, query, options, &superseded)
}

/// Uncancellable entry point. `root` is walked as given; production callers
/// hand in the canonical root from the scope check.
#[cfg(test)]
pub fn search_vault_impl(
    root: PathBuf,
    query: String,
    options: Option<SearchOptions>,
) -> Result<SearchResult> {
    search_vault_cancellable(&root, &query, options, &|| false)
}

fn search_vault_cancellable(
    root: &Path,
    query: &str,
    options: Option<SearchOptions>,
    cancelled: &(dyn Fn() -> bool + Sync),
) -> Result<SearchResult> {
    let opts = options.unwrap_or_default();
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(SearchResult::default());
    }
    if !root.is_dir() {
        return Err(AppError::NotFound(root.display().to_string()));
    }
    // Lines never contain '\n', so such a needle can never match.
    if trimmed.contains('\n') {
        return Ok(SearchResult::default());
    }
    let matcher = Matcher::new(trimmed, opts.case_sensitive);

    let mut walker = WalkBuilder::new(root);
    walker
        .standard_filters(false)
        .hidden(true)
        .git_ignore(opts.hide_gitignored)
        // Only the vault's own ignore files: no .gitignore above the vault
        // root and no global excludes file, matching the tree (RTC-5).
        .git_global(false)
        .git_exclude(opts.hide_gitignored)
        .parents(false)
        // The ignore crate normally requires a `.git` directory before applying
        // .gitignore rules. Vaults aren't always git repos — but if the user
        // ships a .gitignore, honor it regardless.
        .require_git(false)
        .filter_entry(|entry| !is_skipped_dir(entry));

    let collector = Collector::default();
    let files_scanned = AtomicU32::new(0);
    let aborted = AtomicBool::new(false);

    walker.build_parallel().run(|| {
        // Per-thread buffers, reused for every file this thread visits.
        let mut scratch = Scratch::default();
        let matcher = &matcher;
        let collector = &collector;
        let files_scanned = &files_scanned;
        let aborted = &aborted;
        Box::new(move |dent| {
            if cancelled() {
                aborted.store(true, AtomicOrdering::Relaxed);
                return WalkState::Quit;
            }
            let dent = match dent {
                Ok(d) => d,
                Err(_) => return WalkState::Continue,
            };
            if !dent.file_type().map(|t| t.is_file()).unwrap_or(false) {
                return WalkState::Continue;
            }
            let path = dent.path();
            if !is_markdown(path) {
                return WalkState::Continue;
            }
            // Skip oversized files before the read syscall — avoids slurping a
            // 100 MB log accidentally named `.md`.
            if dent
                .metadata()
                .map(|m| m.len() > MAX_FILE_BYTES)
                .unwrap_or(false)
            {
                return WalkState::Continue;
            }
            files_scanned.fetch_add(1, AtomicOrdering::Relaxed);
            // Once the hit cap is full, a file that sorts after every kept hit
            // can't change the result: skip reading it.
            if collector.cannot_improve(path) {
                return WalkState::Continue;
            }
            let hits = search_file(path, matcher, &mut scratch);
            if !hits.is_empty() {
                collector.offer(hits);
            }
            WalkState::Continue
        })
    });

    if aborted.load(AtomicOrdering::Relaxed) || cancelled() {
        return Ok(SearchResult::default());
    }
    let (hits, truncated) = collector.finish();
    Ok(SearchResult {
        hits,
        truncated,
        files_scanned: files_scanned.into_inner(),
    })
}

/// True for directories that vault walks never descend into.
pub(crate) fn is_skipped_dir(entry: &DirEntry) -> bool {
    entry.depth() > 0
        && entry.file_type().map(|t| t.is_dir()).unwrap_or(false)
        && entry
            .file_name()
            .to_str()
            .map(|name| SKIPPED_DIRS.contains(&name))
            .unwrap_or(false)
}

fn is_markdown(p: &std::path::Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"))
        .unwrap_or(false)
}

// --- Result collection -----------------------------------------------------

/// Orders hits by (path, line) — the deterministic output order.
struct Ranked(SearchHit);

impl Ranked {
    fn key(&self) -> (&Path, u32) {
        (&self.0.path, self.0.line)
    }
}

impl PartialEq for Ranked {
    fn eq(&self, other: &Self) -> bool {
        self.key() == other.key()
    }
}
impl Eq for Ranked {}
impl PartialOrd for Ranked {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for Ranked {
    fn cmp(&self, other: &Self) -> Ordering {
        self.key().cmp(&other.key())
    }
}

/// Keeps the `MAX_HITS` smallest hits by (path, line) across all walker
/// threads. The answer is therefore independent of thread scheduling: it is
/// exactly the first `MAX_HITS` hits of a walk in path order.
#[derive(Default)]
struct Collector {
    inner: Mutex<CollectorInner>,
}

#[derive(Default)]
struct CollectorInner {
    /// Max-heap: the root is the largest hit kept so far.
    kept: BinaryHeap<Ranked>,
    /// Total hits offered, including ones evicted or rejected by the cap.
    total: usize,
}

impl Collector {
    fn cannot_improve(&self, path: &Path) -> bool {
        let inner = self.inner.lock().unwrap();
        inner.kept.len() >= MAX_HITS
            && inner
                .kept
                .peek()
                .map(|max| path > max.0.path.as_path())
                .unwrap_or(false)
    }

    /// `hits` all come from one file, in line order.
    fn offer(&self, hits: Vec<SearchHit>) {
        let mut inner = self.inner.lock().unwrap();
        for hit in hits {
            inner.total += 1;
            let hit = Ranked(hit);
            if inner.kept.len() < MAX_HITS {
                inner.kept.push(hit);
            } else if inner.kept.peek().map(|max| hit < *max).unwrap_or(false) {
                inner.kept.pop();
                inner.kept.push(hit);
            }
            // Otherwise this hit (and, being later in the same file, every
            // remaining one) loses to what is kept — but keep counting so
            // `total` stays exact.
        }
    }

    /// Sorted hits and whether the cap was reached (same meaning as before
    /// the walk went parallel: `truncated` once `MAX_HITS` hits exist).
    fn finish(self) -> (Vec<SearchHit>, bool) {
        let inner = self.inner.into_inner().unwrap();
        let truncated = inner.total >= MAX_HITS;
        let hits = inner
            .kept
            .into_sorted_vec()
            .into_iter()
            .map(|ranked| ranked.0)
            .collect();
        (hits, truncated)
    }
}

// --- Matching --------------------------------------------------------------

/// Case folding used for case-insensitive search: per-char lowercase, with
/// final sigma folded onto sigma (char-wise lowercasing can't see word ends,
/// so `Σ` → `σ` while a lowercase source keeps `ς`).
fn fold_char(c: char) -> impl Iterator<Item = char> {
    c.to_lowercase().map(|l| if l == 'ς' { 'σ' } else { l })
}

fn fold_str(s: &str) -> String {
    s.chars().flat_map(fold_char).collect()
}

/// The only non-ASCII chars whose fold contains an ASCII char (`İ` → `i̇`,
/// KELVIN SIGN → `k`). Asserted exhaustively by
/// `only_two_non_ascii_chars_fold_to_ascii`. A file without them can be
/// matched against an ASCII needle with plain ASCII folding, byte for byte.
const ASCII_FOLDING_NON_ASCII: [&str; 2] = ["\u{130}", "\u{212A}"];

struct Matcher {
    case_sensitive: bool,
    /// The needle as compared: verbatim when case-sensitive, folded otherwise.
    needle: String,
    finder: memmem::Finder<'static>,
    /// Finders for `ASCII_FOLDING_NON_ASCII`, used to pick the fast path.
    special: [memmem::Finder<'static>; 2],
}

impl Matcher {
    fn new(query: &str, case_sensitive: bool) -> Self {
        let needle = if case_sensitive {
            query.to_string()
        } else {
            fold_str(query)
        };
        let finder = memmem::Finder::new(needle.as_bytes()).into_owned();
        let special = ASCII_FOLDING_NON_ASCII.map(|s| memmem::Finder::new(s).into_owned());
        Matcher {
            case_sensitive,
            needle,
            finder,
            special,
        }
    }

    /// True when `text` can be searched on raw (or ASCII-folded) bytes with
    /// offsets that are valid in `text` itself.
    fn byte_path_ok(&self, text: &str) -> bool {
        self.case_sensitive
            || (self.needle.is_ascii()
                && self
                    .special
                    .iter()
                    .all(|f| f.find(text.as_bytes()).is_none()))
    }
}

#[derive(Default)]
struct Scratch {
    raw: Vec<u8>,
    folded: Vec<u8>,
    lowered: String,
    /// `lowered` byte index → byte index of the source char in the line.
    map: Vec<usize>,
}

/// All hits in one file (at most one per line, at most `MAX_HITS_PER_FILE`).
/// Allocates nothing for a file without hits once `scratch` has warmed up.
fn search_file(path: &Path, matcher: &Matcher, scratch: &mut Scratch) -> Vec<SearchHit> {
    let Scratch {
        raw,
        folded,
        lowered,
        map,
    } = scratch;
    raw.clear();
    let read =
        std::fs::File::open(path).and_then(|file| file.take(MAX_FILE_BYTES).read_to_end(raw));
    if read.is_err() {
        return Vec::new();
    }
    let text = valid_utf8_prefix(raw);

    let mut hits = Vec::new();
    let mut push = |line_no: usize, line: &str, start: usize, end: usize| {
        let (snippet, col_start, col_end) = make_snippet(line, start, end);
        hits.push(SearchHit {
            path: path.to_path_buf(),
            line: line_no as u32,
            col_start,
            col_end,
            snippet,
        });
        hits.len() >= MAX_HITS_PER_FILE
    };

    if matcher.byte_path_ok(text) {
        let haystack: &[u8] = if matcher.case_sensitive {
            text.as_bytes()
        } else {
            folded.clear();
            folded.extend_from_slice(text.as_bytes());
            folded.make_ascii_lowercase();
            folded
        };
        search_bytes(text, haystack, matcher, &mut push);
    } else {
        search_folded_lines(text, matcher, lowered, map, &mut push);
    }
    hits
}

/// The file as text, up to (not including) the first line that isn't valid
/// UTF-8 — the same cut-off `BufRead::lines` used to give, which stops at the
/// first undecodable line.
fn valid_utf8_prefix(raw: &[u8]) -> &str {
    match std::str::from_utf8(raw) {
        Ok(text) => text,
        Err(e) => {
            let valid = &raw[..e.valid_up_to()];
            let cut = memchr::memrchr(b'\n', valid).map_or(0, |i| i + 1);
            std::str::from_utf8(&raw[..cut]).unwrap_or_default()
        }
    }
}

/// `[start, end)` of the line holding byte `at`, with `BufRead::lines`
/// semantics: the '\n' is excluded, and so is a '\r' right before it.
fn line_bounds(bytes: &[u8], line_start: usize, at: usize) -> (usize, usize, usize) {
    let start = line_start + memchr::memrchr(b'\n', &bytes[line_start..at]).map_or(0, |i| i + 1);
    let (end, next) = match memchr::memchr(b'\n', &bytes[at..]) {
        Some(i) => {
            let nl = at + i;
            let end = if nl > start && bytes[nl - 1] == b'\r' {
                nl - 1
            } else {
                nl
            };
            (end, nl + 1)
        }
        None => (bytes.len(), bytes.len()),
    };
    (start, end, next)
}

/// Whole-file byte search; `haystack` has the same length and line layout as
/// `text`, so every offset found in it is a char boundary of `text`.
fn search_bytes(
    text: &str,
    haystack: &[u8],
    matcher: &Matcher,
    push: &mut dyn FnMut(usize, &str, usize, usize) -> bool,
) {
    let needle_len = matcher.needle.len();
    let mut pos = 0; // always the start of a line
    let mut line_no = 1;
    let mut counted = 0;
    while pos < haystack.len() {
        let Some(found) = matcher.finder.find(&haystack[pos..]) else {
            break;
        };
        let at = pos + found;
        let (start, end, next) = line_bounds(haystack, pos, at);
        line_no += memchr::memchr_iter(b'\n', &haystack[counted..start]).count();
        counted = start;
        if at + needle_len <= end
            && push(
                line_no,
                &text[start..end],
                at - start,
                at - start + needle_len,
            )
        {
            return;
        }
        pos = next;
    }
}

/// Line-by-line Unicode-folded search. Each line is folded into `lowered`
/// with a byte map back to the source line, so a match is always reported at
/// char boundaries of the *original* line, however the fold changed lengths.
fn search_folded_lines(
    text: &str,
    matcher: &Matcher,
    lowered: &mut String,
    map: &mut Vec<usize>,
    push: &mut dyn FnMut(usize, &str, usize, usize) -> bool,
) {
    for (i, piece) in text.split_inclusive('\n').enumerate() {
        let line = match piece.strip_suffix('\n') {
            Some(l) => l.strip_suffix('\r').unwrap_or(l),
            None => piece,
        };
        lowered.clear();
        map.clear();
        for (offset, c) in line.char_indices() {
            for l in fold_char(c) {
                lowered.push(l);
                map.extend(std::iter::repeat_n(offset, l.len_utf8()));
            }
        }
        let Some(found) = matcher.finder.find(lowered.as_bytes()) else {
            continue;
        };
        let start = map[found];
        let last = map[found + matcher.needle.len() - 1];
        let end = last + line[last..].chars().next().map_or(0, char::len_utf8);
        if push(i + 1, line, start, end) {
            return;
        }
    }
}

fn utf16_len(s: &str) -> u32 {
    s.chars().map(|c| c.len_utf16() as u32).sum()
}

// Build a snippet centered around the match `[start, end)` (byte offsets on
// char boundaries of `line`). Returns the snippet text and the match's
// UTF-16 column range within the snippet.
fn make_snippet(line: &str, start: usize, end: usize) -> (String, u32, u32) {
    let line_len = line.len();

    if line_len <= SNIPPET_WINDOW {
        let col_start = utf16_len(&line[..start]);
        return (
            line.to_string(),
            col_start,
            col_start + utf16_len(&line[start..end]),
        );
    }

    // Try to center the match. Snap to char boundaries.
    let pad = SNIPPET_WINDOW / 2;
    let snip_start = floor_char_boundary(line, start.saturating_sub(pad));
    let snip_end = ceil_char_boundary(line, (end + pad).min(line_len));

    let mut out = String::with_capacity(snip_end - snip_start + 6);
    let leading = snip_start > 0;
    let trailing = snip_end < line_len;
    if leading {
        out.push('…');
    }
    out.push_str(&line[snip_start..snip_end]);
    if trailing {
        out.push('…');
    }

    // `…` (U+2026) is one UTF-16 code unit.
    let prefix = u32::from(leading);
    let col_start = prefix + utf16_len(&line[snip_start..start]);
    let col_end = col_start + utf16_len(&line[start..end]);
    (out, col_start, col_end)
}

fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn ceil_char_boundary(s: &str, mut idx: usize) -> usize {
    while idx < s.len() && !s.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn finds_basic_match() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.md"), "hello world\nsecond line\n").unwrap();
        let r = search_vault_impl(
            dir.path().to_path_buf(),
            "world".into(),
            None,
        )
        .unwrap();
        assert_eq!(r.hits.len(), 1);
        assert_eq!(r.hits[0].line, 1);
        assert_eq!(r.hits[0].snippet, "hello world");
        assert_eq!(r.hits[0].col_start, 6);
        assert_eq!(r.hits[0].col_end, 11);
    }

    #[test]
    fn case_insensitive_by_default() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.md"), "Hello World\n").unwrap();
        let r = search_vault_impl(dir.path().to_path_buf(), "world".into(), None).unwrap();
        assert_eq!(r.hits.len(), 1);
    }

    #[test]
    fn case_sensitive_when_requested() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.md"), "Hello World\nhello world\n").unwrap();
        let opts = SearchOptions { case_sensitive: true, ..Default::default() };
        let r = search_vault_impl(dir.path().to_path_buf(), "world".into(), Some(opts)).unwrap();
        assert_eq!(r.hits.len(), 1);
        assert_eq!(r.hits[0].line, 2);
    }

    #[test]
    fn empty_query_returns_nothing() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.md"), "anything\n").unwrap();
        let r = search_vault_impl(dir.path().to_path_buf(), "   ".into(), None).unwrap();
        assert!(r.hits.is_empty());
        assert_eq!(r.files_scanned, 0);
    }

    #[test]
    fn skips_non_markdown_files() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.md"), "needle\n").unwrap();
        fs::write(dir.path().join("b.txt"), "needle\n").unwrap();
        let r = search_vault_impl(dir.path().to_path_buf(), "needle".into(), None).unwrap();
        assert_eq!(r.hits.len(), 1);
        assert!(r.hits[0].path.ends_with("a.md"));
    }

    #[test]
    fn recurses_into_subdirs() {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("sub")).unwrap();
        fs::write(dir.path().join("sub").join("nested.md"), "deep needle\n").unwrap();
        let r = search_vault_impl(dir.path().to_path_buf(), "needle".into(), None).unwrap();
        assert_eq!(r.hits.len(), 1);
    }

    #[test]
    fn snippet_trims_long_lines_around_match() {
        let dir = tempdir().unwrap();
        let prefix = "a".repeat(300);
        let suffix = "b".repeat(300);
        let line = format!("{}needle{}", prefix, suffix);
        fs::write(dir.path().join("a.md"), &line).unwrap();
        let r = search_vault_impl(dir.path().to_path_buf(), "needle".into(), None).unwrap();
        assert_eq!(r.hits.len(), 1);
        let h = &r.hits[0];
        assert!(h.snippet.contains("needle"));
        assert!(h.snippet.starts_with("…"));
        assert!(h.snippet.ends_with("…"));
        assert!(h.snippet.len() < line.len());
        // Column range should still point at "needle" inside the snippet.
        // Columns are UTF-16 units now (the leading `…` is 1, not 3 bytes).
        assert_eq!(slice_utf16(&h.snippet, h.col_start, h.col_end), "needle");
    }

    #[test]
    fn caps_hits_per_file() {
        let dir = tempdir().unwrap();
        let mut body = String::new();
        for _ in 0..(MAX_HITS_PER_FILE + 20) {
            body.push_str("needle\n");
        }
        fs::write(dir.path().join("a.md"), body).unwrap();
        let r = search_vault_impl(dir.path().to_path_buf(), "needle".into(), None).unwrap();
        assert_eq!(r.hits.len(), MAX_HITS_PER_FILE);
    }

    #[test]
    fn hides_dotfile_dirs() {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join(".hidden")).unwrap();
        fs::write(dir.path().join(".hidden").join("x.md"), "needle\n").unwrap();
        fs::write(dir.path().join("visible.md"), "needle\n").unwrap();
        let r = search_vault_impl(dir.path().to_path_buf(), "needle".into(), None).unwrap();
        assert_eq!(r.hits.len(), 1);
        assert!(r.hits[0].path.ends_with("visible.md"));
    }

    #[test]
    fn honors_gitignore_when_requested() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join(".gitignore"), "drafts/\n").unwrap();
        fs::create_dir(dir.path().join("drafts")).unwrap();
        fs::write(dir.path().join("drafts").join("d.md"), "needle\n").unwrap();
        fs::write(dir.path().join("public.md"), "needle\n").unwrap();
        let opts = SearchOptions { hide_gitignored: true, ..Default::default() };
        let r = search_vault_impl(dir.path().to_path_buf(), "needle".into(), Some(opts)).unwrap();
        assert_eq!(r.hits.len(), 1);
        assert!(r.hits[0].path.ends_with("public.md"));
    }

    // RTC-5: the tree only honors the vault's own .gitignore; a .gitignore
    // above the vault root must not make notes unsearchable.
    #[test]
    fn ignores_gitignore_files_above_the_vault_root() {
        let outer = tempdir().unwrap();
        fs::write(outer.path().join(".gitignore"), "*.md\n").unwrap();
        let vault = outer.path().join("vault");
        fs::create_dir(&vault).unwrap();
        fs::write(vault.join("note.md"), "needle\n").unwrap();
        let opts = SearchOptions {
            hide_gitignored: true,
            ..Default::default()
        };
        let r = search_vault_impl(vault, "needle".into(), Some(opts)).unwrap();
        assert_eq!(r.hits.len(), 1);
        assert!(r.hits[0].path.ends_with("note.md"));
    }

    #[test]
    fn unicode_safe_snippet() {
        let dir = tempdir().unwrap();
        let line = format!("{}needle{}", "✨".repeat(80), "🌟".repeat(80));
        fs::write(dir.path().join("a.md"), &line).unwrap();
        let r = search_vault_impl(dir.path().to_path_buf(), "needle".into(), None).unwrap();
        assert_eq!(r.hits.len(), 1);
        let h = &r.hits[0];
        // UTF-16 columns: each ✨ is 3 bytes but 1 code unit.
        assert_eq!(slice_utf16(&h.snippet, h.col_start, h.col_end), "needle");
    }

    fn ensure_search_scope(state: &AppState, label: &str, root: &Path) -> Result<PathBuf> {
        state.get_or_create(label).ensure_within_active_vault(root)
    }

    #[test]
    fn search_scope_is_per_window() {
        // S1.3: each window searches only its own vault. The guard used to
        // validate against a single process-wide vault, so whichever window
        // opened a folder last decided what *every* window could search.
        let vault_a = tempdir().unwrap();
        let vault_b = tempdir().unwrap();
        let state = AppState::default();
        state
            .get_or_create("a")
            .set_active_vault(Some(vault_a.path().canonicalize().unwrap()));
        state
            .get_or_create("b")
            .set_active_vault(Some(vault_b.path().canonicalize().unwrap()));

        assert!(ensure_search_scope(&state, "a", vault_a.path()).is_ok());
        assert!(ensure_search_scope(&state, "b", vault_b.path()).is_ok());
        assert!(matches!(
            ensure_search_scope(&state, "b", vault_a.path()),
            Err(AppError::InvalidPath(_))
        ));
        assert!(matches!(
            ensure_search_scope(&state, "a", vault_b.path()),
            Err(AppError::InvalidPath(_))
        ));
    }

    // --- Added with the UTF-16 / folding / parallel-walk rewrite ------------

    /// Slice `s` the way the frontend does: by UTF-16 code units.
    fn slice_utf16(s: &str, start: u32, end: u32) -> String {
        let units: Vec<u16> = s.encode_utf16().collect();
        String::from_utf16(&units[start as usize..end as usize]).unwrap()
    }

    fn search_one(line: &str, query: &str, opts: Option<SearchOptions>) -> SearchHit {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.md"), line).unwrap();
        let mut r = search_vault_impl(dir.path().to_path_buf(), query.into(), opts).unwrap();
        assert_eq!(
            r.hits.len(),
            1,
            "expected exactly one hit for {query:?} in {line:?}"
        );
        r.hits.remove(0)
    }

    #[test]
    fn dotted_capital_i_before_the_match_does_not_shift_columns() {
        // Regression: `İ` is 2 bytes but lowercases to 3 ("i̇"). The old code
        // found the match in the lowercased line and used that byte index on
        // the original, so every `İ` before the match shifted it right.
        let h = search_one("İİİ İstanbul needle", "needle", None);
        assert_eq!(slice_utf16(&h.snippet, h.col_start, h.col_end), "needle");
        assert_eq!((h.col_start, h.col_end), (13, 19));

        // And a match that *starts* on such a char reports the original text.
        let h = search_one("go to İstanbul", "i̇stanbul", None);
        assert_eq!(slice_utf16(&h.snippet, h.col_start, h.col_end), "İstanbul");
    }

    #[test]
    fn shrinking_lowercase_chars_do_not_shift_columns() {
        // `ẞ` (3 bytes) → `ß` (2); KELVIN SIGN (3 bytes) → `k` (1). The old
        // byte index landed *left* of the real match.
        let h = search_one("ẞẞẞ \u{212A}\u{212A} needle", "needle", None);
        assert_eq!(slice_utf16(&h.snippet, h.col_start, h.col_end), "needle");

        // The Kelvin sign itself matches an ASCII `k`, and the reported range
        // covers the original 3-byte char.
        let h = search_one("temperature 300\u{212A}elvin", "kelvin", None);
        assert_eq!(
            slice_utf16(&h.snippet, h.col_start, h.col_end),
            "\u{212A}elvin"
        );

        let h = search_one("Die STRAẞE ist lang", "straße", None);
        assert_eq!(slice_utf16(&h.snippet, h.col_start, h.col_end), "STRAẞE");
    }

    #[test]
    fn columns_are_utf16_units_with_emoji_quotes_and_dashes() {
        // Emoji are surrogate pairs (2 units, 4 bytes); curly quotes and the
        // em-dash are 1 unit but 3 bytes.
        let h = search_one("😀😀 “quoted” — needle", "needle", None);
        assert_eq!(slice_utf16(&h.snippet, h.col_start, h.col_end), "needle");
        assert_eq!((h.col_start, h.col_end), (16, 22));

        let h = search_one("a “curly” b", "“curly”", None);
        assert_eq!(slice_utf16(&h.snippet, h.col_start, h.col_end), "“curly”");
        assert_eq!((h.col_start, h.col_end), (2, 9));

        let h = search_one("x 🎉party🎉 y", "🎉party🎉", None);
        assert_eq!(slice_utf16(&h.snippet, h.col_start, h.col_end), "🎉party🎉");
        assert_eq!((h.col_start, h.col_end), (2, 11));
    }

    #[test]
    fn trimmed_snippet_leading_ellipsis_is_one_utf16_unit() {
        // 200 two-byte chars push the match well past the window, so the
        // snippet starts with `…` (3 bytes, 1 UTF-16 unit).
        let line = format!("{}needle{}", "é".repeat(200), "ü".repeat(200));
        let h = search_one(&line, "needle", None);
        assert!(h.snippet.starts_with('…') && h.snippet.ends_with('…'));
        assert_eq!(slice_utf16(&h.snippet, h.col_start, h.col_end), "needle");
        // pad = 80 bytes back from the match = 40 `é`, plus the ellipsis.
        assert_eq!((h.col_start, h.col_end), (41, 47));
    }

    #[test]
    fn case_insensitive_non_ascii_needles_match() {
        let h = search_one("l’École normale", "école", None);
        assert_eq!(slice_utf16(&h.snippet, h.col_start, h.col_end), "École");
        // Final sigma: lowercasing "ΟΔΟΣ" char by char gives σ, the text has ς.
        let h = search_one("ο δρόμος οδος", "ΟΔΟΣ", None);
        assert_eq!(slice_utf16(&h.snippet, h.col_start, h.col_end), "οδος");
        // Case-sensitive stays exact.
        let opts = SearchOptions {
            case_sensitive: true,
            ..Default::default()
        };
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.md"), "École\nécole\n").unwrap();
        let r = search_vault_impl(dir.path().to_path_buf(), "école".into(), Some(opts)).unwrap();
        assert_eq!(r.hits.len(), 1);
        assert_eq!(r.hits[0].line, 2);
    }

    #[test]
    fn only_two_non_ascii_chars_fold_to_ascii() {
        // The ASCII fast path is exact only if no other non-ASCII char folds
        // to something containing ASCII. Checked over every scalar value, so
        // a Unicode-table update in std can't silently break it.
        let mut found: Vec<char> = (0..=0x10FFFFu32)
            .filter_map(char::from_u32)
            .filter(|c| !c.is_ascii() && fold_char(*c).any(|l| l.is_ascii()))
            .collect();
        found.sort();
        let mut expected: Vec<char> = ASCII_FOLDING_NON_ASCII
            .iter()
            .map(|s| s.chars().next().unwrap())
            .collect();
        expected.sort();
        assert_eq!(found, expected);
    }

    #[test]
    fn reports_line_numbers_across_many_lines_and_crlf() {
        let dir = tempdir().unwrap();
        fs::write(
            dir.path().join("a.md"),
            "zero\r\nNeedle one\r\nnothing\r\n\r\nend needle\r\nlast NEEDLE",
        )
        .unwrap();
        let r = search_vault_impl(dir.path().to_path_buf(), "needle".into(), None).unwrap();
        let got: Vec<(u32, &str)> = r
            .hits
            .iter()
            .map(|h| (h.line, h.snippet.as_str()))
            .collect();
        assert_eq!(
            got,
            vec![(2, "Needle one"), (5, "end needle"), (6, "last NEEDLE")]
        );
        // Same through the Unicode path (an `İ` in the file forces it).
        fs::write(
            dir.path().join("a.md"),
            "İ\r\nNeedle one\r\nnothing\r\n\r\nend needle\r\nlast NEEDLE",
        )
        .unwrap();
        let r = search_vault_impl(dir.path().to_path_buf(), "needle".into(), None).unwrap();
        let got: Vec<(u32, &str)> = r
            .hits
            .iter()
            .map(|h| (h.line, h.snippet.as_str()))
            .collect();
        assert_eq!(
            got,
            vec![(2, "Needle one"), (5, "end needle"), (6, "last NEEDLE")]
        );
    }

    #[test]
    fn stops_at_the_first_undecodable_line_like_before() {
        let dir = tempdir().unwrap();
        let mut bytes = b"needle one\n".to_vec();
        bytes.extend_from_slice(b"bad \xff needle\nneedle three\n");
        fs::write(dir.path().join("a.md"), bytes).unwrap();
        let r = search_vault_impl(dir.path().to_path_buf(), "needle".into(), None).unwrap();
        assert_eq!(r.hits.len(), 1);
        assert_eq!(r.hits[0].line, 1);
    }

    #[test]
    fn results_are_sorted_and_capped_deterministically() {
        let dir = tempdir().unwrap();
        // 30 files × 20 hits = 600 > MAX_HITS, spread over subdirectories so
        // the parallel walk visits them in no particular order.
        for f in 0..30 {
            let sub = dir.path().join(format!("d{}", f % 3));
            fs::create_dir_all(&sub).unwrap();
            let body: String = (0..20).map(|i| format!("needle {i}\nfiller\n")).collect();
            fs::write(sub.join(format!("f{f:02}.md")), body).unwrap();
        }
        let first = search_vault_impl(dir.path().to_path_buf(), "needle".into(), None).unwrap();
        assert!(first.truncated);
        assert_eq!(first.hits.len(), MAX_HITS);
        assert_eq!(first.files_scanned, 30);
        let keys: Vec<(PathBuf, u32)> = first
            .hits
            .iter()
            .map(|h| (h.path.clone(), h.line))
            .collect();
        let mut sorted = keys.clone();
        sorted.sort();
        assert_eq!(keys, sorted, "hits must come back in (path, line) order");
        // Exactly the first MAX_HITS of a path-ordered walk: d0 and d1 hold
        // 10 files each (400 hits), then the first 5 files of d2.
        assert!(first.hits[0].path.ends_with("d0/f00.md"));
        assert_eq!(first.hits[0].line, 1);
        assert!(first.hits[MAX_HITS - 1].path.ends_with("d2/f14.md"));
        assert_eq!(first.hits[MAX_HITS - 1].line, 39);

        for _ in 0..5 {
            let again = search_vault_impl(dir.path().to_path_buf(), "needle".into(), None).unwrap();
            assert_eq!(again.hits, first.hits);
            assert_eq!(again.files_scanned, first.files_scanned);
        }
    }

    #[test]
    fn not_truncated_below_the_cap() {
        let dir = tempdir().unwrap();
        for f in 0..5 {
            fs::write(dir.path().join(format!("f{f}.md")), "needle\n").unwrap();
        }
        let r = search_vault_impl(dir.path().to_path_buf(), "needle".into(), None).unwrap();
        assert_eq!(r.hits.len(), 5);
        assert!(!r.truncated);
    }

    #[test]
    fn skips_node_modules_and_target_dirs() {
        let dir = tempdir().unwrap();
        for skipped in ["node_modules", "target", "nested/node_modules"] {
            fs::create_dir_all(dir.path().join(skipped)).unwrap();
            fs::write(dir.path().join(skipped).join("README.md"), "needle\n").unwrap();
        }
        // Only *directories* with those names are skipped.
        fs::write(dir.path().join("target.md"), "needle\n").unwrap();
        let r = search_vault_impl(dir.path().to_path_buf(), "needle".into(), None).unwrap();
        assert_eq!(r.hits.len(), 1);
        assert!(r.hits[0].path.ends_with("target.md"));
        assert_eq!(r.files_scanned, 1);
    }

    fn many_file_vault(files: usize) -> tempfile::TempDir {
        let dir = tempdir().unwrap();
        for f in 0..files {
            fs::write(dir.path().join(format!("f{f:04}.md")), "needle\n").unwrap();
        }
        dir
    }

    #[test]
    fn a_cancelled_search_returns_promptly_and_empty() {
        use std::sync::atomic::AtomicUsize;
        let dir = many_file_vault(400);
        let polls = AtomicUsize::new(0);
        // Superseded after a handful of entries.
        let cancelled = || polls.fetch_add(1, AtomicOrdering::SeqCst) >= 5;
        let r = search_vault_cancellable(dir.path(), "needle", None, &cancelled).unwrap();
        assert!(r.hits.is_empty());
        assert!(!r.truncated);
        assert_eq!(r.files_scanned, 0);
        // Each walker thread polls once more and quits; nowhere near one poll
        // per file of the 400.
        assert!(
            polls.load(AtomicOrdering::SeqCst) < 100,
            "walk kept going after cancellation: {} polls",
            polls.load(AtomicOrdering::SeqCst)
        );
    }

    #[test]
    fn a_newer_search_in_the_same_window_supersedes_the_older_one() {
        let dir = many_file_vault(50);
        let state = AppState::default();
        let a = state.get_or_create("a");
        a.set_active_vault(Some(dir.path().canonicalize().unwrap()));
        let b = state.get_or_create("b");
        b.set_active_vault(Some(dir.path().canonicalize().unwrap()));

        let old = begin_search(&a);
        let other_window = begin_search(&b);
        let newer = begin_search(&a);

        // The superseded search bails out with an empty result...
        let r = search_in_window(&a, old, dir.path(), "needle", None).unwrap();
        assert!(r.hits.is_empty());
        // ...while the current one, and another window's, are unaffected.
        let r = search_in_window(&a, newer, dir.path(), "needle", None).unwrap();
        assert_eq!(r.hits.len(), 50);
        let r = search_in_window(&b, other_window, dir.path(), "needle", None).unwrap();
        assert_eq!(r.hits.len(), 50);
    }

    #[test]
    fn search_in_window_still_enforces_scope() {
        let vault = tempdir().unwrap();
        let outside = tempdir().unwrap();
        fs::write(outside.path().join("s.md"), "needle\n").unwrap();
        let state = AppState::default();
        let w = state.get_or_create("a");
        w.set_active_vault(Some(vault.path().canonicalize().unwrap()));
        let generation = begin_search(&w);
        assert!(matches!(
            search_in_window(&w, generation, outside.path(), "needle", None),
            Err(AppError::InvalidPath(_))
        ));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.path(), vault.path().join("link")).unwrap();
            assert!(matches!(
                search_in_window(&w, generation, &vault.path().join("link"), "needle", None),
                Err(AppError::InvalidPath(_))
            ));
            // Symlinks *inside* the vault aren't followed by the walk either.
            let r = search_in_window(&w, generation, vault.path(), "needle", None).unwrap();
            assert!(r.hits.is_empty());
        }
    }
}
