use crate::errors::{AppError, Result};
use crate::state::{AppState, WindowState};
use ignore::{DirEntry, WalkBuilder};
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
    /// Markdown files actually read. Exact (every searchable note) unless
    /// `truncated`: once the hit cap is full the walk skips files and
    /// directories that can't change the result, so for a truncated search
    /// this depends on walk order — as it did when the old sequential walk
    /// stopped at the cap. The UI only shows it when there are no hits.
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
    let readers = std::thread::available_parallelism().map_or(1, |n| n.get().min(8));
    let (result, _visited) = walk_and_search(root, &matcher, &opts, readers, cancelled);
    Ok(result)
}

/// Files handed to a reader at a time (one queue operation per batch, not
/// per file), and batches buffered between the walk and the readers. Small,
/// so that once the hit cap fills the walk is at most `BATCH * QUEUE_DEPTH`
/// files ahead of what is needed.
const BATCH: usize = 32;
const QUEUE_DEPTH: usize = 4;

/// The walk itself. Also returns how many entries (files and directories)
/// the walk yielded, so tests can assert that a full hit cap stops it.
///
/// One thread walks the vault *in path order* (name-sorted siblings, depth
/// first — the same component-wise order as `Path`'s `Ord`, which ranks the
/// hits) and queues markdown files in batches; `readers` threads stat, read
/// and search them (with one reader the walking thread does it inline).
/// Because entries arrive in increasing path order, the first one that can't
/// beat the kept hits once the cap is full proves that nothing after it can
/// either, and the walk stops there — the early exit the old sequential walk
/// had, with an exact, deterministic top `MAX_HITS`.
fn walk_and_search(
    root: &Path,
    matcher: &Matcher,
    opts: &SearchOptions,
    readers: usize,
    cancelled: &(dyn Fn() -> bool + Sync),
) -> (SearchResult, u32) {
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
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(|entry| !is_skipped_dir(entry));

    let collector = Collector::default();
    let files_scanned = AtomicU32::new(0);
    let aborted = AtomicBool::new(false);
    let mut visited = 0u32;

    // Reads one queued file. Returns false once the search is cancelled.
    let read_one = |dent: DirEntry, scratch: &mut Scratch| -> bool {
        if aborted.load(AtomicOrdering::Relaxed) {
            return false;
        }
        if cancelled() {
            aborted.store(true, AtomicOrdering::Relaxed);
            return false;
        }
        let path = dent.path();
        // The cap may have filled since this file was queued. Checked before
        // the size `stat`, so a skipped file costs no syscall at all.
        if collector.cannot_improve(path) {
            return true;
        }
        // Skip oversized files before the read syscall — avoids slurping a
        // 100 MB log accidentally named `.md`.
        if dent
            .metadata()
            .map(|m| m.len() > MAX_FILE_BYTES)
            .unwrap_or(false)
        {
            return true;
        }
        files_scanned.fetch_add(1, AtomicOrdering::Relaxed);
        let hits = search_file(path, matcher, scratch);
        if !hits.is_empty() {
            collector.offer(hits);
        }
        true
    };

    // Walks in path order, handing markdown files to `sink` (which returns
    // false to stop), and stops at the first entry that can't improve the
    // result: nothing later in the walk can either (`cannot_improve`).
    let mut walk = |sink: &mut dyn FnMut(DirEntry) -> bool| {
        for dent in walker.build() {
            if aborted.load(AtomicOrdering::Relaxed) {
                break;
            }
            if cancelled() {
                aborted.store(true, AtomicOrdering::Relaxed);
                break;
            }
            let Ok(dent) = dent else {
                continue;
            };
            visited += 1;
            if collector.cannot_improve(dent.path()) {
                break;
            }
            if dent.file_type().is_some_and(|t| t.is_file())
                && is_markdown(dent.path())
                && !sink(dent)
            {
                break;
            }
        }
    };

    if readers <= 1 {
        // One CPU: handing files to another thread only adds switches.
        let mut scratch = Scratch::default();
        walk(&mut |dent| read_one(dent, &mut scratch));
    } else {
        let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<DirEntry>>(QUEUE_DEPTH);
        let rx = Mutex::new(rx);
        std::thread::scope(|scope| {
            for _ in 0..readers {
                scope.spawn(|| {
                    // Per-thread buffers, reused for every file it reads.
                    let mut scratch = Scratch::default();
                    // Keep draining until the walk hangs up — even after an
                    // abort — so the walk can never block on a full queue.
                    loop {
                        // Own statement: the queue lock is released before
                        // the files are read (`while let` would hold it).
                        let next = rx.lock().unwrap().recv();
                        let Ok(batch) = next else {
                            break;
                        };
                        for dent in batch {
                            if !read_one(dent, &mut scratch) {
                                break;
                            }
                        }
                    }
                });
            }
            let mut batch = Vec::with_capacity(BATCH);
            walk(&mut |dent| {
                batch.push(dent);
                if batch.len() < BATCH {
                    return true;
                }
                let full = std::mem::replace(&mut batch, Vec::with_capacity(BATCH));
                tx.send(full).is_ok()
            });
            // The files batched before a stop precede it: still read them.
            if !batch.is_empty() {
                let _ = tx.send(batch);
            }
            // Hang up so the readers finish the queue and exit.
            drop(tx);
        });
    }

    if aborted.load(AtomicOrdering::Relaxed) || cancelled() {
        return (SearchResult::default(), visited);
    }
    let (hits, truncated) = collector.finish();
    let result = SearchResult {
        hits,
        truncated,
        files_scanned: files_scanned.into_inner(),
    };
    (result, visited)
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
    /// True once the cap is full and `path` sorts after the largest kept
    /// hit's path `M`, under the same `Path` ordering the heap uses. Then no
    /// hit in `path` can be kept, and since the kept maximum only shrinks
    /// from here on, that stays true for the rest of the search.
    ///
    /// The walk yields entries in increasing `Path` order, so the first entry
    /// for which this holds — file *or directory* — proves it for every
    /// later entry too. For a directory `D` this agrees with what is below
    /// it: `Path`'s `Ord` is component-wise and `M` is a file, so `D > M`
    /// means either the first differing component of `D` is greater (shared
    /// by every `D/...`), or `M` is a proper prefix of `D` (and so of every
    /// `D/...`); `D` a prefix of `M` gives `D < M`.
    ///
    /// This is *not* byte-wise string order — `a/x.md` < `a-b` here although
    /// `'/'` > `'-'` — so the walk's sibling sort must compare file *names*
    /// (component by component, as it does), never whole path strings.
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
    /// Pruning makes `total` a lower bound, but it only starts once
    /// `MAX_HITS` hits were offered, so `truncated` stays exact.
    fn finish(&self) -> (Vec<SearchHit>, bool) {
        let inner = std::mem::take(&mut *self.inner.lock().unwrap());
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
        search_folded_lines(text, matcher, folded, lowered, map, &mut push);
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

/// Folds all of `text` into `out` (cleared first) exactly as `fold_str`
/// would, with ASCII runs lowercased in bulk. No offset map: this is only the
/// "can anything match?" filter. Every '\n' of `text` is kept, and no other
/// char folds to '\n' (only `ASCII_FOLDING_NON_ASCII` fold to ASCII at all,
/// and to letters), so line N of `out` is the fold of line N of `text`.
fn fold_into(text: &str, out: &mut Vec<u8>) {
    out.clear();
    out.reserve(text.len());
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let run_end = bytes[i..]
            .iter()
            .position(|b| !b.is_ascii())
            .map_or(bytes.len(), |n| i + n);
        if run_end > i {
            let from = out.len();
            out.extend_from_slice(&bytes[i..run_end]);
            out[from..].make_ascii_lowercase();
            i = run_end;
        }
        // `i` is now at a non-ASCII char (a char boundary) or the end.
        let Some(c) = text[i..].chars().next() else {
            break;
        };
        let mut buf = [0u8; 4];
        for l in fold_char(c) {
            out.extend_from_slice(l.encode_utf8(&mut buf).as_bytes());
        }
        i += c.len_utf8();
    }
}

/// Unicode-folded search. The whole file is folded once without an offset
/// map and searched with memmem; only a line that does match is re-folded
/// with a byte map back to the source line (`locate_in_line`), so a match is
/// always reported at char boundaries of the *original* line, however the
/// fold changed lengths. Lines are delimited as `BufRead::lines` does.
fn search_folded_lines(
    text: &str,
    matcher: &Matcher,
    folded: &mut Vec<u8>,
    lowered: &mut String,
    map: &mut Vec<usize>,
    push: &mut dyn FnMut(usize, &str, usize, usize) -> bool,
) {
    fold_into(text, folded);
    let bytes = text.as_bytes();
    let mut fpos = 0; // start of the current line in `folded`
    let mut tpos = 0; // start of the same line in `text`
    let mut line_no = 1;
    while fpos < folded.len() {
        let Some(found) = matcher.finder.find(&folded[fpos..]) else {
            break;
        };
        let at = fpos + found;
        // Move the `text` cursor to the start of the line holding the match.
        let skipped = memchr::memchr_iter(b'\n', &folded[fpos..at]).count();
        if skipped > 0 {
            tpos += memchr::memchr_iter(b'\n', &bytes[tpos..])
                .nth(skipped - 1)
                .map_or(bytes.len() - tpos, |i| i + 1);
            line_no += skipped;
        }
        let (line, next_tpos) = match memchr::memchr(b'\n', &bytes[tpos..]) {
            Some(i) => {
                let l = &text[tpos..tpos + i];
                (l.strip_suffix('\r').unwrap_or(l), Some(tpos + i + 1))
            }
            None => (&text[tpos..], None),
        };
        // A needle has no '\n' and can't end in '\r' (it is trimmed), so the
        // match lies inside `line` and is its first one.
        if let Some((start, end)) = locate_in_line(line, matcher, lowered, map) {
            if push(line_no, line, start, end) {
                return;
            }
        }
        let (Some(next_t), Some(fnl)) = (next_tpos, memchr::memchr(b'\n', &folded[at..])) else {
            return;
        };
        tpos = next_t;
        fpos = at + fnl + 1;
        line_no += 1;
    }
}

/// Byte range in `line` of the first folded match: `line` is folded into
/// `lowered` with a byte map back to the source char.
fn locate_in_line(
    line: &str,
    matcher: &Matcher,
    lowered: &mut String,
    map: &mut Vec<usize>,
) -> Option<(usize, usize)> {
    lowered.clear();
    map.clear();
    for (offset, c) in line.char_indices() {
        for l in fold_char(c) {
            lowered.push(l);
            map.extend(std::iter::repeat_n(offset, l.len_utf8()));
        }
    }
    let found = matcher.finder.find(lowered.as_bytes())?;
    let start = map[found];
    let last = map[found + matcher.needle.len() - 1];
    let end = last + line[last..].chars().next().map_or(0, char::len_utf8);
    Some((start, end))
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
        // A full cap prunes notes sorting after the kept hits, so for a
        // truncated search the count depends on walk order: at least the 25
        // notes holding the 500 kept hits, at most all 30.
        assert!(
            (25..=30).contains(&first.files_scanned),
            "{}",
            first.files_scanned
        );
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
            assert!(again.truncated);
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
    fn cancellation_stops_every_reader_configuration() {
        use std::sync::atomic::AtomicUsize;
        let dir = many_file_vault(400);
        let matcher = Matcher::new("needle", false);
        for readers in [1, 2, 4] {
            let polls = AtomicUsize::new(0);
            let cancelled = || polls.fetch_add(1, AtomicOrdering::SeqCst) >= 5;
            let (r, _) = walk_and_search(
                dir.path(),
                &matcher,
                &SearchOptions::default(),
                readers,
                &cancelled,
            );
            assert!(r.hits.is_empty() && !r.truncated && r.files_scanned == 0);
            let polls = polls.load(AtomicOrdering::SeqCst);
            assert!(
                polls < 100,
                "readers={readers}: {polls} polls after cancellation"
            );
        }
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

    // --- Cap pruning and the folded pre-filter (PERF-HIGH-1/2) --------------

    /// Deterministic PRNG so failures reproduce.
    struct Lcg(u64);
    impl Lcg {
        fn next(&mut self) -> u64 {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            self.0 >> 33
        }
        fn below(&mut self, n: usize) -> usize {
            (self.next() % n as u64) as usize
        }
    }

    /// Byte range of the first folded match in `line`, derived independently
    /// of the byte map: grow prefixes of `line` until their fold covers the
    /// match start / end.
    fn reference_locate(line: &str, needle: &str, case_sensitive: bool) -> Option<(usize, usize)> {
        let fold = |s: &str| {
            if case_sensitive {
                s.to_string()
            } else {
                fold_str(s)
            }
        };
        let ndl = fold(needle);
        let found = fold(line).find(&ndl)?;
        let bounds: Vec<usize> = line
            .char_indices()
            .map(|(i, _)| i)
            .chain(std::iter::once(line.len()))
            .collect();
        let start = *bounds
            .iter()
            .rev()
            .find(|&&b| fold(&line[..b]).len() <= found)
            .unwrap();
        let end = *bounds
            .iter()
            .find(|&&b| fold(&line[..b]).len() >= found + ndl.len())
            .unwrap();
        Some((start, end))
    }

    /// Single-threaded brute force over the whole vault: every hit of every
    /// searchable note, sorted, then capped — what the parallel, pruned walk
    /// must reproduce exactly. Expects valid UTF-8, unignored, small notes.
    fn reference_search(root: &Path, query: &str, case_sensitive: bool) -> (Vec<SearchHit>, bool) {
        fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
            for entry in fs::read_dir(dir).unwrap() {
                let entry = entry.unwrap();
                let name = entry.file_name().to_string_lossy().into_owned();
                let ft = entry.file_type().unwrap();
                if name.starts_with('.') {
                    continue;
                }
                if ft.is_dir() {
                    if !SKIPPED_DIRS.contains(&name.as_str()) {
                        walk(&entry.path(), out);
                    }
                } else if ft.is_file() && is_markdown(&entry.path()) {
                    out.push(entry.path());
                }
            }
        }
        let needle = query.trim();
        let mut files = Vec::new();
        walk(root, &mut files);
        let mut all = Vec::new();
        for path in files {
            let text = fs::read_to_string(&path).unwrap();
            let mut in_file = 0;
            for (i, line) in text.lines().enumerate() {
                if in_file == MAX_HITS_PER_FILE {
                    break;
                }
                if let Some((start, end)) = reference_locate(line, needle, case_sensitive) {
                    let (snippet, col_start, col_end) = make_snippet(line, start, end);
                    all.push(SearchHit {
                        path: path.clone(),
                        line: i as u32 + 1,
                        col_start,
                        col_end,
                        snippet,
                    });
                    in_file += 1;
                }
            }
        }
        all.sort_by(|a, b| (&a.path, a.line).cmp(&(&b.path, b.line)));
        let truncated = all.len() >= MAX_HITS;
        all.truncate(MAX_HITS);
        (all, truncated)
    }

    fn assert_matches_reference(
        root: &Path,
        query: &str,
        case_sensitive: bool,
        ctx: &str,
    ) -> SearchResult {
        let opts = SearchOptions {
            case_sensitive,
            ..Default::default()
        };
        let (want, truncated) = reference_search(root, query, case_sensitive);
        let check = |got: &SearchResult, how: &str| {
            assert_eq!(got.truncated, truncated, "{ctx} {how}: truncated");
            assert_eq!(got.hits.len(), want.len(), "{ctx} {how}: hit count");
            for (g, w) in got.hits.iter().zip(&want) {
                assert_eq!(g, w, "{ctx} {how}");
            }
        };
        // The inline (single-reader) path and a many-reader one, whatever
        // this machine's parallelism...
        let matcher = Matcher::new(query.trim(), case_sensitive);
        for readers in [1, 4] {
            let (got, _) = walk_and_search(root, &matcher, &opts, readers, &|| false);
            check(&got, &format!("readers={readers}"));
        }
        // ...and the production entry point.
        let got = search_vault_impl(root.to_path_buf(), query.into(), Some(opts)).unwrap();
        check(&got, "search_vault_impl");
        got
    }

    #[test]
    fn directory_pruning_uses_the_heaps_component_wise_path_order() {
        // `Path` orders component-wise: `a/x.md` < `a b/…` < `a-b` < `a.md`,
        // while byte-wise strings give `a b/…` < `a-b` < `a.md` < `a/x.md`
        // ('/' is 0x2F, above ' ', '-' and '.'). A prune that compared bytes
        // would skip `a/` once `a.md`'s hits were kept. 50 hits per note, so
        // the cap fills after ten notes and the rest race to get in.
        let dir = tempdir().unwrap();
        let names = [
            "a.md",
            "a-b.md",
            "a b/y.md",
            "a/x.md",
            "a/z/w.md",
            "a-b/q.md",
            "a0.md",
            "a.md.d/k.md",
            "a/b.md",
            "a/b-c.md",
            "a/b/c.md",
            "a/b c.md",
            "a\u{e9}/e.md",
            "b.md",
            "A/u.md",
        ];
        let body = "needle\n".repeat(MAX_HITS_PER_FILE);
        for name in names {
            let p = dir.path().join(name);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, &body).unwrap();
        }
        for round in 0..30 {
            let r =
                assert_matches_reference(dir.path(), "needle", false, &format!("round {round}"));
            assert!(r.truncated);
        }
        // The pruning predicate itself, on the exact corner cases: a directory
        // is pruned only when everything below it sorts after the kept max.
        let c = Collector::default();
        {
            let mut inner = c.inner.lock().unwrap();
            for line in 0..MAX_HITS as u32 {
                inner.kept.push(Ranked(SearchHit {
                    path: PathBuf::from("v/a.md"),
                    line,
                    col_start: 0,
                    col_end: 0,
                    snippet: String::new(),
                }));
            }
        }
        for keep in ["v", "v/a", "v/a b", "v/a-b", "v/a.md", "v/A"] {
            assert!(
                !c.cannot_improve(Path::new(keep)),
                "{keep} must not be pruned"
            );
        }
        for prune in ["v/a.md0", "v/a.mdx", "v/a.md/x", "v/b", "w", "v/\u{e9}"] {
            assert!(
                c.cannot_improve(Path::new(prune)),
                "{prune} should be pruned"
            );
        }
    }

    #[test]
    fn pruned_walk_matches_a_brute_force_reference_on_random_vaults() {
        let segs = ["a", "a-b", "a b", "a.md", "a0", "ab", "b", "A", "é"];
        let words = [
            "the", "The", "needle", "x", "İ", "ẞ", "Σ", "ς", "\u{212A}", "é", "😀",
        ];
        let queries = ["the", "needle", "THE", "x", "ς", "İ", "straße", "k"];
        let mut rng = Lcg(0x5eed);
        let mut truncated_cases = 0;
        for case in 0..200 {
            let query = queries[rng.below(queries.len())];
            let cs = rng.below(5) == 0;
            let dir = tempdir().unwrap();
            let files = 1 + rng.below(60);
            for _ in 0..files {
                let depth = rng.below(3);
                let mut p = dir.path().to_path_buf();
                for _ in 0..depth {
                    p.push(segs[rng.below(segs.len())]);
                }
                p.push(format!("{}.md", segs[rng.below(segs.len())]));
                // A segment name may already exist as a file or directory.
                if p.exists() || fs::create_dir_all(p.parent().unwrap()).is_err() {
                    continue;
                }
                let lines = rng.below(100);
                let hit_pct = rng.below(100);
                let mut body = String::new();
                for _ in 0..lines {
                    if rng.below(100) < hit_pct {
                        for _ in 0..1 + rng.below(4) {
                            // Often the query itself, so many cases hit the cap.
                            body.push_str(if rng.below(2) == 0 {
                                query
                            } else {
                                words[rng.below(words.len())]
                            });
                            body.push(' ');
                        }
                    } else {
                        body.push_str("zz");
                    }
                    body.push_str(if rng.below(4) == 0 { "\r\n" } else { "\n" });
                }
                fs::write(p, body).unwrap();
            }
            let r = assert_matches_reference(
                dir.path(),
                query,
                cs,
                &format!("case {case} q={query:?} cs={cs}"),
            );
            truncated_cases += usize::from(r.truncated);
        }
        eprintln!("{truncated_cases} of 200 random vaults hit the cap");
        // Pruning only happens on truncated searches: make sure both kinds
        // are well covered.
        assert!(
            (30..=170).contains(&truncated_cases),
            "{truncated_cases} of 200 cases truncated"
        );
    }

    #[test]
    fn a_full_cap_prunes_the_walk_for_common_queries() {
        // PERF-HIGH-1: the cap used to only skip *reading* late files; every
        // file was still listed and stat'ed, and read/visit counts grew with
        // the vault. 20 dirs × 100 notes, each note 50 hits: ten notes fill
        // the cap and everything sorting after them must be pruned.
        let dir = tempdir().unwrap();
        let body = "the quick fox\n".repeat(MAX_HITS_PER_FILE);
        for d in 0..20 {
            let sub = dir.path().join(format!("dir{d:02}"));
            fs::create_dir(&sub).unwrap();
            for f in 0..100 {
                fs::write(sub.join(format!("note{f:03}.md")), &body).unwrap();
            }
        }
        let matcher = Matcher::new("the", false);
        let opts = SearchOptions::default();
        for readers in [1, 2, 4] {
            let (r, visited) = walk_and_search(dir.path(), &matcher, &opts, readers, &|| false);
            eprintln!(
                "readers={readers}: read {} notes, visited {visited} entries",
                r.files_scanned
            );
            assert!(r.truncated);
            assert_eq!(r.hits.len(), MAX_HITS);
            assert!(r.hits[0].path.ends_with("dir00/note000.md"));
            assert!(r.hits[MAX_HITS - 1].path.ends_with("dir00/note009.md"));
            assert!(
                r.files_scanned < 300,
                "read {} of 2000 notes",
                r.files_scanned
            );
            // The walk runs at most (QUEUE_DEPTH queued + `readers` being read
            // + 1 being filled) batches ahead of the stop: < 300 for 4 readers.
            assert!(visited < 300, "visited {visited} of 2020 entries");
        }
    }

    #[test]
    fn folded_prefilter_matches_reference_on_multiline_files() {
        // PERF-HIGH-2: the Unicode path folds the whole file once and only
        // re-maps matching lines. Line numbers, CRLF handling and UTF-16
        // columns must equal a line-by-line reference across many lines.
        let alphabet = [
            "a", "b", "A", "İ", "ẞ", "ß", "\u{212A}", "k", "😀", "“", "—", "é", "É", "Σ", "σ", "ς",
            " ", "\u{307}", "i", "I", "\r", "\n", "\r\n", "\n\n",
        ];
        let needles = [
            "ab",
            "k",
            "İ",
            "i\u{307}",
            "ß",
            "Σ",
            "😀a",
            "é",
            "a b",
            "\u{212A}a",
            "b",
        ];
        let mut rng = Lcg(99);
        let dir = tempdir().unwrap();
        let mut hits = 0;
        for case in 0..300 {
            let len = rng.below(400);
            let mut text: String = (0..len)
                .map(|_| alphabet[rng.below(alphabet.len())])
                .collect();
            // Make sure the Unicode path is taken even for ASCII needles.
            if rng.below(2) == 0 {
                text.insert(0, 'İ');
            }
            fs::write(dir.path().join("a.md"), &text).unwrap();
            let needle = needles[rng.below(needles.len())];
            let cs = rng.below(6) == 0;
            let r = assert_matches_reference(
                dir.path(),
                needle,
                cs,
                &format!("case {case} {text:?} {needle:?}"),
            );
            hits += r.hits.len();
        }
        assert!(hits > 300, "fixture produced only {hits} hits");
    }

    #[test]
    fn fold_into_equals_fold_str() {
        for s in [
            "",
            "abc",
            "ÀBÇ",
            "İstanbul\r\nKELVIN \u{212A}",
            "ΟΔΟΣ ς",
            "😀A\nẞ",
            "a\u{307}Z",
        ] {
            let mut out = Vec::new();
            fold_into(s, &mut out);
            assert_eq!(String::from_utf8(out).unwrap(), fold_str(s), "{s:?}");
        }
    }
}
