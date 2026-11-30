/// Skill discovery for the command palette.
///
/// Scans four canonical locations and returns metadata (no body — the agent
/// reads SKILL.md at run time via its own filesystem tools). Each skill is a
/// folder containing a `SKILL.md` file with optional YAML frontmatter:
///
///   ---
///   name: critique
///   description: Short one-liner for the palette
///   ---
///   <prompt body the agent will read>
///
/// Frontmatter is optional — when absent, name falls back to the folder name
/// and description to the first 80 chars of the body.
use super::fs::run_blocking;
use crate::errors::Result;
use crate::state::AppState;
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tauri::Manager;

#[derive(Serialize, Debug, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub enum SkillSource {
    VaultClaude,
    VaultAgents,
    UserClaude,
    UserAgents,
}

#[derive(Serialize, Debug)]
pub struct SkillMeta {
    pub name: String,
    pub description: String,
    pub source: SkillSource,
    pub abs_path: String,
    /// Relative to vault root for vault-sourced skills, None for user-level.
    pub vault_rel_path: Option<String>,
}

/// Async + blocking pool: this canonicalizes, walks four skill folders and
/// reads every SKILL.md — startup work that used to run on the main thread.
#[tauri::command]
pub async fn list_skills<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    root_path: Option<String>,
) -> Result<Vec<SkillMeta>> {
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    run_blocking(move || list_skills_scoped(app.state::<AppState>().inner(), &label, root_path))
        .await
}

/// The vault half of the scan is validated against the vault the *calling
/// window* has open, so window B can't enumerate (and later ask an agent to
/// read) skills out of window A's vault by passing A's root. The user-level
/// half (`~/.claude`, `~/.agents`) is deliberately unscoped — it belongs to the
/// person, not to a vault, and every window sees the same list.
fn list_skills_scoped(
    state: &AppState,
    label: &str,
    root_path: Option<String>,
) -> Result<Vec<SkillMeta>> {
    let vault_root = match root_path.as_deref() {
        Some(root) => Some(
            state
                .get_or_create(label)
                .ensure_within_active_vault(Path::new(root))?,
        ),
        None => None,
    };
    Ok(list_skills_impl(vault_root.as_deref()))
}

fn list_skills_impl(root_path: Option<&Path>) -> Vec<SkillMeta> {
    let mut out: Vec<SkillMeta> = Vec::new();

    if let Some(root) = root_path {
        scan_dir(
            &root.join(".claude").join("skills"),
            SkillSource::VaultClaude,
            Some(root),
            &mut out,
        );
        scan_dir(
            &root.join(".agents").join("skills"),
            SkillSource::VaultAgents,
            Some(root),
            &mut out,
        );
    }

    if let Some(home) = dirs::home_dir() {
        scan_dir(
            &home.join(".claude").join("skills"),
            SkillSource::UserClaude,
            None,
            &mut out,
        );
        scan_dir(
            &home.join(".agents").join("skills"),
            SkillSource::UserAgents,
            None,
            &mut out,
        );
    }

    // Dedup by canonical path. Symlinking `~/.agents/skills/foo` to
    // `~/.claude/skills/foo` is common, and without canonicalization the same
    // SKILL.md surfaces twice with different source labels — which both looks
    // wrong and confuses cmdk's selection state. Scan order (vault first,
    // then user; claude before agents) decides which label wins.
    let mut seen: HashSet<PathBuf> = HashSet::new();
    out.retain(|skill| {
        let canonical = std::fs::canonicalize(&skill.abs_path)
            .unwrap_or_else(|_| PathBuf::from(&skill.abs_path));
        seen.insert(canonical)
    });

    out.sort_by_cached_key(|skill| skill.name.to_lowercase());
    out
}

fn scan_dir(dir: &Path, source: SkillSource, vault_root: Option<&Path>, out: &mut Vec<SkillMeta>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() { continue }
        let skill_md = path.join("SKILL.md");
        if !skill_md.is_file() { continue }
        let dir_name = match path.file_name().and_then(|s| s.to_str()) {
            Some(n) => n.to_string(),
            None => continue,
        };
        let head = match std::fs::File::open(&skill_md).and_then(read_skill_head) {
            Ok(Some(head)) => head,
            // Unreadable or not UTF-8 (read_to_string used to fail on that too).
            _ => continue,
        };
        let (name, description) = parse_meta_head(&head.text, head.truncated, &dir_name);
        let abs_path = skill_md.to_string_lossy().into_owned();
        let vault_rel_path = vault_root.and_then(|root| {
            pathdiff(&skill_md, root).map(|p| p.to_string_lossy().into_owned())
        });
        out.push(SkillMeta {
            name,
            description,
            source,
            abs_path,
            vault_rel_path,
        });
    }
}

/// Best-effort relative path. Falls back to None if the file isn't under root.
fn pathdiff(file: &Path, root: &Path) -> Option<PathBuf> {
    file.strip_prefix(root).ok().map(|p| p.to_path_buf())
}

/// How much of each SKILL.md is read. Only the frontmatter and the first body
/// line are used, and real frontmatter is well under 1 KiB, so this is far
/// more than enough — but it bounds the work (and memory) a hostile file in a
/// cloned vault's `.claude/skills` can cost: the reader's nested-block checks
/// scale with nesting depth × block size, and a multi-GB file used to be read
/// into memory whole.
///
/// Files larger than the cap are parsed from their first `SKILL_READ_CAP`
/// bytes only (cut back to a UTF-8 boundary). A frontmatter block whose
/// closing `---` line (with its line break) does not fit inside the cap is
/// treated as unterminated
/// (name = folder name, description = first line after the opener), and a
/// NUL inside the frontmatter still ends it. A file whose frontmatter closes
/// inside the cap gets exactly the result it got before, except when its
/// first non-blank body line starts within 80 chars of the cap (the snippet
/// is then cut short) or after it (empty description), and invalid UTF-8
/// after the cap no longer hides the skill.
const SKILL_READ_CAP: usize = 128 * 1024;

/// The (possibly truncated) start of a SKILL.md.
struct SkillHead {
    text: String,
    /// The file continues past `text`.
    truncated: bool,
}

/// Reads at most `SKILL_READ_CAP + 1` bytes from `reader` (the extra byte only
/// tells whether the file is longer than the cap). `Ok(None)` when the
/// prefix is not UTF-8 — the old `read_to_string` skipped such files.
fn read_skill_head(reader: impl std::io::Read) -> std::io::Result<Option<SkillHead>> {
    use std::io::Read;
    let mut bytes = Vec::new();
    reader
        .take(SKILL_READ_CAP as u64 + 1)
        .read_to_end(&mut bytes)?;
    let truncated = bytes.len() > SKILL_READ_CAP;
    if truncated {
        bytes.truncate(SKILL_READ_CAP);
        // A multi-byte character cut in half by the cap is dropped, but only
        // an *incomplete* trailing sequence: invalid bytes still reject.
        if let Err(e) = std::str::from_utf8(&bytes) {
            if e.error_len().is_some() {
                return Ok(None);
            }
            bytes.truncate(e.valid_up_to());
        }
    }
    Ok(String::from_utf8(bytes)
        .ok()
        .map(|text| SkillHead { text, truncated }))
}

#[cfg(test)]
fn parse_meta(raw: &str, dir_name: &str) -> (String, String) {
    parse_meta_head(raw, false, dir_name)
}

/// `raw` is the start of the file; `truncated` says the file continues past
/// it (see `SKILL_READ_CAP` for what that changes).
fn parse_meta_head(raw: &str, truncated: bool, dir_name: &str) -> (String, String) {
    // Deliberate change from the gray_matter version: a UTF-8 BOM no longer
    // hides the frontmatter (it used to surface as a "\u{feff}---" description).
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let (matter, body) = split_frontmatter(raw, truncated);
    let (fm_name, fm_desc) = match matter {
        // yaml-rust2's scanner treats NUL as end of input (`is_z`), so the old
        // loader silently ignored everything from the first NUL on.
        Some(m) => frontmatter_name_description(m.split('\0').next().unwrap_or(""), 0)
            .unwrap_or((None, None)),
        None => (None, None),
    };
    let clean = |v: Option<String>| v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let name = clean(fm_name).unwrap_or_else(|| dir_name.to_string());
    let description = clean(fm_desc).unwrap_or_else(|| first_line_snippet(body));
    (name, description)
}

/// Splits `raw` into (frontmatter text, body) using exactly the delimiter rules
/// of the `gray_matter` 0.2 crate this replaced, so which files "have
/// frontmatter" is unchanged: the first line must be `---` (trailing
/// whitespace/CR allowed, no BOM, no leading spaces), and the block closes at
/// the next line that is `---` after trimming trailing whitespace (`...` does
/// not close it). The frontmatter is the lines in between, joined with `\n`
/// and trimmed; `None` when it is absent, empty, or never closed. The body is
/// everything after the closing line — or, when unclosed, everything after the
/// opening line; without an opening line it is the whole input.
///
/// With `truncated` (`raw` is only the start of the file) a last line with no
/// line break after it may continue past the cut (`---` could be `----`), so
/// it never closes the block.
fn split_frontmatter(raw: &str, truncated: bool) -> (Option<String>, &str) {
    if raw.len() <= 3 {
        return (None, "");
    }
    let rest = match raw.split_once('\n') {
        Some((first, rest)) if first.trim_end() == "---" => rest,
        _ => return (None, raw),
    };
    let mut matter = String::new();
    for line in rest.lines() {
        // `line` borrows from `rest`, so its end is a valid byte offset.
        let end = line.as_ptr() as usize - rest.as_ptr() as usize + line.len();
        if line.trim_end() == "---" && !(truncated && end == rest.len()) {
            let matter = matter.trim();
            let matter = (!matter.is_empty()).then(|| matter.to_string());
            return (matter, &rest[end..]);
        }
        matter.push('\n');
        matter.push_str(line);
    }
    (None, rest)
}

/// What a top-level value turned out to be. Only plain strings feed the
/// palette; everything else (numbers, booleans, null, lists, maps) falls
/// back exactly like the old YAML loader + `as_str()` did.
enum Scalar {
    Str(String),
    NotStr,
}

/// Hand-rolled reader for the top-level `name` / `description` keys of a
/// SKILL.md frontmatter block. Returns `None` wherever the old YAML loader
/// failed (duplicate keys, a `: ` inside a plain value, unterminated quotes,
/// bad escapes, stray indentation, …) *and* for YAML features this reader
/// does not implement (aliases, multi-line `?` keys, top-level flow
/// collections) — the caller then ignores the whole block, the same fallback
/// the old code used for unparsable YAML. Values of other keys are skipped
/// structurally but not validated.
fn frontmatter_name_description(
    matter: &str,
    depth: usize,
) -> Option<(Option<String>, Option<String>)> {
    if depth > MAX_DEPTH {
        return None;
    }
    // yaml-rust2 treats a lone CR as a line break too.
    let lines: Vec<&str> = matter.split(['\n', '\r']).collect();
    // Tabs can't indent content in YAML; the old loader rejected the block.
    if lines
        .iter()
        .any(|l| l.starts_with('\t') && !is_blank_or_comment(l))
    {
        return None;
    }
    // A set, not a Vec: a `contains` scan per key made a file with many
    // top-level keys quadratic (200k keys took over a minute).
    let mut seen: HashSet<KeyId> = HashSet::new();
    let (mut name, mut description) = (None, None);
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if is_blank_or_comment(line) {
            i += 1;
            continue;
        }
        if is_doc_end(line) || is_doc_start(line) {
            if !is_blank_or_comment(&line[3..]) {
                return None;
            }
            if seen.is_empty() {
                // The old loader skipped empty leading documents.
                i += 1;
                continue;
            }
            // `...` ends the YAML document; later documents are ignored.
            break;
        }
        if line.starts_with([' ', '\t']) {
            return None;
        }
        // `(line index, text after its ':')` of the value; `None` = null value
        // whose key ends at line `next_if_null`.
        let (key, value_at, next_if_null) = match explicit_key(line) {
            Some(key_text) => {
                // `? key` on one line, its value (if any) on a following
                // `: value` line at the same (zero) indentation.
                let probe = format!("{key_text}:");
                let (key, rest) = parse_key(&probe)?;
                if !rest.is_empty() {
                    return None;
                }
                let mut j = i + 1;
                while j < lines.len() && is_blank_or_comment(lines[j]) && !is_doc_end(lines[j]) {
                    j += 1;
                }
                let value_at = lines
                    .get(j)
                    .and_then(|l| explicit_value(l))
                    .map(|after| (j, after));
                (key, value_at, j)
            }
            None => {
                let (key, after_colon) = parse_key(line)?;
                (key, Some((i, after_colon)), i + 1)
            }
        };
        if seen.contains(&key) {
            return None;
        }
        let target = match &key {
            KeyId::Str(k) if k == "name" => Some(&mut name),
            KeyId::Str(k) if k == "description" => Some(&mut description),
            _ => None,
        };
        seen.insert(key);
        let (value, next) = match value_at {
            Some((vi, after_colon)) => parse_value(&lines, vi, after_colon, depth)?,
            None => (Scalar::NotStr, next_if_null),
        };
        if let Some(slot) = target {
            *slot = match value {
                Scalar::Str(s) => Some(s),
                Scalar::NotStr => None,
            };
        }
        i = next;
    }
    Some((name, description))
}

/// Nesting limit for the structural checks, so a hostile file can't recurse
/// deeply; anything deeper is treated as unparsable. Every nested block
/// (map or list) below a top-level key counts one level, so a value may hold
/// up to 64 nested levels; the 65th makes the whole frontmatter fall back.
/// (yaml-rust2 had no limit and overflowed the stack on deep input.)
///
/// Each level re-reads a de-indented copy of its block, so the work is
/// O(depth × frontmatter size); `SKILL_READ_CAP` keeps that bounded.
const MAX_DEPTH: usize = 64;

#[derive(PartialEq, Eq, Hash)]
enum KeyId {
    Str(String),
    Other(String),
}

/// The key text of a `? key` explicit-key line.
fn explicit_key(line: &str) -> Option<&str> {
    let rest = line.strip_prefix('?')?;
    (rest.is_empty() || rest.starts_with([' ', '\t'])).then(|| rest.trim_matches([' ', '\t']))
}

/// The text after `:` of the `: value` line that follows a `? key` line.
fn explicit_value(line: &str) -> Option<&str> {
    let rest = line.strip_prefix(':')?;
    (rest.is_empty() || rest.starts_with([' ', '\t'])).then_some(rest)
}

fn is_blank(line: &str) -> bool {
    line.trim_matches([' ', '\t', '\r']).is_empty()
}

fn is_blank_or_comment(line: &str) -> bool {
    let t = line.trim_start_matches([' ', '\t']);
    t.is_empty() || t.starts_with('#') || is_blank(t)
}

/// A `---` document-start marker (only reachable via a lone CR or `--- #`,
/// since a bare `---` line closes the frontmatter).
fn is_doc_start(line: &str) -> bool {
    line == "---" || (line.starts_with("---") && line[3..].starts_with([' ', '\t']))
}

fn is_doc_end(line: &str) -> bool {
    line == "..." || (line.starts_with("...") && line[3..].starts_with([' ', '\t']))
}

/// Splits a top-level `key: rest` line. `None` for anything the old loader
/// would reject or that this reader doesn't support as a key.
fn parse_key(line: &str) -> Option<(KeyId, &str)> {
    let first = line.chars().next()?;
    if let Some(q) = matches!(first, '"' | '\'').then_some(first) {
        let (key, end) = quoted_on_line(line, q)?;
        let rest = line[end..].trim_start_matches([' ', '\t']);
        let rest = rest.strip_prefix(':')?;
        if !(rest.is_empty() || rest.starts_with([' ', '\t'])) {
            return None;
        }
        return Some((KeyId::Str(key), rest));
    }
    if matches!(first, '&' | '!') {
        // An anchor (dropped: nothing reads aliases) or a tag on the key.
        let len = line.find([' ', '\t'])?;
        let rest = line[len..].trim_start_matches([' ', '\t']);
        if rest.starts_with(['&', '!', '"', '\'']) {
            return None;
        }
        let (key, value) = parse_key(rest)?;
        let key = match (&line[..len], key) {
            ("!!bool" | "!!int" | "!!float" | "!!null", _) => KeyId::Other(line.to_string()),
            (tag, KeyId::Other(_)) if tag.starts_with('!') => {
                KeyId::Str(rest[..rest.len() - value.len() - 1].trim_end().to_string())
            }
            (_, key) => key,
        };
        return Some((key, value));
    }
    let second = line[first.len_utf8()..].chars().next();
    let indicator_alone = matches!(second, None | Some(' ') | Some('\t'));
    // `- ` (a list), `? ` (complex key) and `: ` (empty key) are unsupported.
    if "-?:".contains(first) && indicator_alone || ",[]{}#*|>%@`".contains(first) {
        return None;
    }
    let bytes = line.as_bytes();
    let mut idx = None;
    for (p, &b) in bytes.iter().enumerate() {
        if b == b'#' && p > 0 && matches!(bytes[p - 1], b' ' | b'\t') {
            return None;
        }
        if b == b':' && matches!(bytes.get(p + 1), None | Some(b' ') | Some(b'\t')) {
            idx = Some(p);
            break;
        }
    }
    let p = idx?;
    let key = line[..p].trim_end_matches([' ', '\t']);
    let id = match plain_kind(key) {
        Scalar::Str(s) => KeyId::Str(s),
        Scalar::NotStr => KeyId::Other(normalize_non_str_key(key)),
    };
    Some((id, &line[p + 1..]))
}

fn normalize_non_str_key(key: &str) -> String {
    if let Some(i) = parse_int(key) {
        return format!("int:{i}");
    }
    match key {
        "~" | "null" => "null".to_string(),
        _ => format!("other:{key}"),
    }
}

/// A single-line quoted scalar starting at `line[0]`; returns the decoded text
/// and the byte offset just past the closing quote.
fn quoted_on_line(line: &str, q: char) -> Option<(String, usize)> {
    let lines = [line];
    let (s, li, end) = scan_quoted(&lines, 0, 1, q)?;
    (li == 0).then_some((s, end))
}

/// Parses the value of the top-level key on `lines[i]` (`after_colon` is the
/// text after its `:`). Returns the value and the index of the first line not
/// belonging to it.
fn parse_value(
    lines: &[&str],
    i: usize,
    after_colon: &str,
    depth: usize,
) -> Option<(Scalar, usize)> {
    let inline = after_colon.trim_start_matches([' ', '\t']);
    // yaml-rust2: `:` + tab (no space) directly before a word is an error.
    if after_colon.starts_with('\t')
        && !after_colon[..after_colon.len() - inline.len()].contains(' ')
        && inline.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return None;
    }
    if !inline.is_empty() && !inline.starts_with('#') {
        return parse_node(lines, i, lines[i].len() - inline.len());
    }
    // Value starts on a later line (or is null).
    let mut j = i + 1;
    while j < lines.len() && is_blank_or_comment(lines[j]) && !is_doc_end(lines[j]) {
        j += 1;
    }
    let Some(line) = lines.get(j).copied() else {
        return Some((Scalar::NotStr, j));
    };
    let indented = line.starts_with([' ', '\t']);
    let col0_seq = line == "-" || line.starts_with("- ") || line.starts_with("-\t");
    if !indented && !col0_seq {
        return Some((Scalar::NotStr, j));
    }
    if line.starts_with('\t') {
        return None;
    }
    // Tabs may follow a space on this first line (they count as one column).
    let content = line.trim_start_matches([' ', '\t']);
    if col0_seq || content == "-" || content.starts_with("- ") || content.starts_with("-\t") {
        return Some((Scalar::NotStr, skip_nested(lines, j, col0_seq, depth + 1)?));
    }
    if looks_like_mapping_entry(content) {
        return Some((Scalar::NotStr, skip_nested(lines, j, false, depth + 1)?));
    }
    parse_node(lines, j, line.len() - content.len())
}

fn is_item(c: &str) -> bool {
    c == "-" || c.starts_with("- ") || c.starts_with("-\t")
}

/// Skips an indented block (nested map / list) starting at `j`, checking it
/// enough that the common ways of breaking it still reject the frontmatter
/// like the old loader did: a nested map is re-read (de-indented) by the same
/// reader as the top level, and each list item is re-read as its own node.
/// Nothing may sit between the block's indentation and column 0. With
/// `col0_seq`, unindented `- ` lines form the block.
fn skip_nested(lines: &[&str], mut j: usize, col0_seq: bool, depth: usize) -> Option<usize> {
    if depth > MAX_DEPTH {
        return None;
    }
    let first = j;
    let indent = if col0_seq {
        0
    } else {
        lines[j].len() - lines[j].trim_start_matches([' ', '\t']).len()
    };
    let seq = is_item(&lines[j][indent..]);
    // De-indented text of the map, or of the current list item.
    let mut block = String::new();
    // How far the current block's lines are de-indented.
    let mut item_indent = indent;
    // Whether the current list item is itself a map or list.
    let mut item_nested = false;
    while j < lines.len() {
        let l = lines[j];
        if is_blank_or_comment(l) && !is_doc_end(l) {
            // Keep comments: they end a plain scalar in the re-read block.
            let t = l.trim_start_matches([' ', '\t']);
            let n = l.len() - t.len();
            block.push_str(if n >= item_indent {
                &l[item_indent..]
            } else {
                t
            });
            block.push('\n');
            j += 1;
            continue;
        }
        let mut n = l.len() - l.trim_start_matches(' ').len();
        if n == 0 && !(col0_seq && is_item(l)) {
            break;
        }
        if l[n..].starts_with('\t') {
            if j != first {
                // Tabs can't indent block content after its first line.
                return None;
            }
            n = indent;
        }
        if n < indent || (seq && n == indent && !is_item(&l[n..])) {
            return None;
        }
        if seq && n == indent {
            validate_node(&block, depth)?;
            block.clear();
            // `- k: v` continues at the key's column; a scalar item continues
            // anywhere deeper than the dash.
            let content = l[n + 1..].trim_start_matches([' ', '\t']);
            let nested = is_item(content) || looks_like_mapping_entry(content);
            item_indent = if nested { l.len() - content.len() } else { n };
            item_nested = nested;
            block.push_str(content);
        } else if n >= item_indent {
            block.push_str(&l[item_indent..]);
        } else if item_nested {
            // Between the dash and the nested item's own indentation.
            return None;
        } else {
            block.push_str(l.trim_start_matches(' '));
        }
        block.push('\n');
        j += 1;
    }
    validate_node(&block, depth)?;
    Some(trailing_blank_start(lines, j))
}

/// Checks a de-indented node (map, list or scalar starting at column 0) the
/// same way top-level values are read; `None` if the old loader would fail.
fn validate_node(block: &str, depth: usize) -> Option<()> {
    let lines: Vec<&str> = block.trim_end().split('\n').collect();
    let Some(start) = lines.iter().position(|l| !is_blank_or_comment(l)) else {
        return Some(());
    };
    let end = if is_item(lines[start]) {
        skip_nested(&lines, start, true, depth + 1)?
    } else if looks_like_mapping_entry(lines[start]) {
        // Same depth: the `skip_nested` that built this block already counted
        // the level (counting it twice capped maps at ~32 levels).
        return frontmatter_name_description(block.trim(), depth).map(|_| ());
    } else {
        parse_node(&lines, start, 0)?.1
    };
    lines[end..]
        .iter()
        .all(|l| is_blank_or_comment(l))
        .then_some(())
}

fn looks_like_mapping_entry(content: &str) -> bool {
    if let Some(q) = content.chars().next().filter(|c| matches!(c, '"' | '\'')) {
        return quoted_on_line(content, q)
            .map(|(_, end)| {
                content[end..]
                    .trim_start_matches([' ', '\t'])
                    .starts_with(':')
            })
            .unwrap_or(false);
    }
    if content.starts_with("? ") {
        return true;
    }
    find_mapping_colon(content).is_some()
}

/// Byte index of a `: ` / trailing `:` in a plain scalar line, ignoring
/// anything after a ` #` comment.
fn find_mapping_colon(text: &str) -> Option<usize> {
    let b = text.as_bytes();
    for p in 0..b.len() {
        if b[p] == b'#' && (p == 0 || matches!(b[p - 1], b' ' | b'\t')) {
            return None;
        }
        if b[p] == b':' && matches!(b.get(p + 1), None | Some(b' ') | Some(b'\t')) {
            return Some(p);
        }
    }
    None
}

/// Parses a node whose first character is at `lines[li][col..]`.
fn parse_node(lines: &[&str], li: usize, col: usize) -> Option<(Scalar, usize)> {
    let text = &lines[li][col..];
    let first = text.chars().next()?;
    match first {
        '"' | '\'' => {
            let (s, end_line, end) = scan_quoted(lines, li, col + 1, first)?;
            let tail = &lines[end_line][end..];
            if !is_blank_or_comment(tail) || (!tail.is_empty() && !tail.starts_with([' ', '\t'])) {
                return None;
            }
            Some((Scalar::Str(s), end_line + 1))
        }
        '|' | '>' => {
            let (s, next) = block_scalar(lines, li, &text[1..], first == '>')?;
            Some((Scalar::Str(s), next))
        }
        '[' | '{' => {
            let next = skip_flow(lines, li, col)?;
            Some((Scalar::NotStr, next))
        }
        '&' | '!' => node_with_properties(lines, li, col),
        // Aliases are not resolved; the old loader errored on undefined ones.
        '*' => None,
        _ => plain_scalar(lines, li, col),
    }
}

/// A node prefixed with an anchor (`&a`) and/or tag (`!!str`, `!x`). Anchors
/// are dropped (nothing here reads aliases); a tag turns a plain scalar into a
/// string unless it is one of the core `!!bool/int/float/null` tags. Anything
/// fancier (verbatim tags, properties with the value on the next line,
/// tagged collections) is unsupported → `None`.
fn node_with_properties(lines: &[&str], li: usize, col: usize) -> Option<(Scalar, usize)> {
    let mut col = col;
    let mut tag: Option<&str> = None;
    loop {
        let text = &lines[li][col..];
        let Some(first) = text.chars().next().filter(|c| matches!(c, '&' | '!')) else {
            break;
        };
        let len = text.find([' ', '\t']).unwrap_or(text.len());
        let token = &text[..len];
        if first == '!' {
            if tag.is_some() || token.starts_with("!<") {
                return None;
            }
            tag = Some(token);
        }
        let rest = text[len..].trim_start_matches([' ', '\t']);
        if rest.is_empty() || rest.starts_with('#') {
            return None;
        }
        col = lines[li].len() - rest.len();
    }
    let first = lines[li][col..].chars().next()?;
    if matches!(first, '*' | '[' | '{') {
        return None;
    }
    let (value, next) = parse_node(lines, li, col)?;
    let plain = !matches!(first, '"' | '\'' | '|' | '>');
    let value = match (tag, value) {
        (Some(t), Scalar::Str(_)) | (Some(t), Scalar::NotStr)
            if plain && matches!(t, "!!bool" | "!!int" | "!!float" | "!!null") =>
        {
            Scalar::NotStr
        }
        (Some(_), Scalar::NotStr) if plain => {
            // Re-read the raw plain text: a non-core tag keeps it a string.
            let (text, _) = plain_line(&lines[li][col..])?;
            if next != li + 1 {
                return None;
            }
            Scalar::Str(text.to_string())
        }
        (_, v) => v,
    };
    Some((value, next))
}

/// Skips a flow collection (`[...]` / `{...}`), possibly spanning lines;
/// `None` if it never closes or holds an alias.
fn skip_flow(lines: &[&str], li: usize, col: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut quote: Option<char> = None;
    for (n, line) in lines.iter().enumerate().skip(li) {
        if n > li && !line.starts_with([' ', ']', '}']) && !is_blank(line) {
            // Continuation lines must be indented.
            return None;
        }
        let start = if n == li { col } else { 0 };
        let mut chars = line[start..].chars().peekable();
        // Quotes, aliases and comments only count at the start of a token.
        let mut token_start = true;
        let mut prev_blank = true;
        while let Some(c) = chars.next() {
            let (at_token, after_blank) = (token_start, prev_blank);
            token_start = matches!(c, ' ' | '\t' | '[' | '{' | ',' | ':');
            prev_blank = matches!(c, ' ' | '\t');
            match (quote, c) {
                (Some('"'), '\\') => {
                    chars.next();
                }
                (Some(q), c) if c == q => {
                    if q == '\'' && chars.peek() == Some(&'\'') {
                        chars.next();
                    } else {
                        quote = None;
                    }
                }
                (Some(_), _) => {}
                (None, '"' | '\'') if at_token => quote = Some(c),
                (None, '#') if after_blank => break,
                (None, '*') if at_token => return None,
                (None, '[' | '{') => depth += 1,
                (None, ']' | '}') => {
                    depth = depth.checked_sub(1)?;
                    if depth == 0 {
                        let tail: String = chars.collect();
                        return is_blank_or_comment(&tail).then_some(n + 1);
                    }
                }
                _ => {}
            }
        }
    }
    None
}

/// Plain (unquoted) scalar, possibly folded over more-indented lines.
fn plain_scalar(lines: &[&str], li: usize, col: usize) -> Option<(Scalar, usize)> {
    let first = &lines[li][col..];
    let fc = first.chars().next()?;
    let second = first[fc.len_utf8()..].chars().next();
    let sep_follows = matches!(second, None | Some(' ') | Some('\t'));
    if matches!(fc, '-' | '?' | ':') && sep_follows {
        return None;
    }
    if matches!(fc, '%' | '@' | '`' | ',' | ']' | '}') {
        return None;
    }
    let (text, has_comment) = plain_line(first)?;
    let mut out = text.to_string();
    let mut j = li + 1;
    let mut blank_run = 0;
    if !has_comment {
        while j < lines.len() {
            let l = lines[j];
            if is_blank(l) {
                blank_run += 1;
                j += 1;
                continue;
            }
            if !l.starts_with([' ', '\t']) {
                break;
            }
            let content = l.trim_start_matches([' ', '\t']);
            if content.starts_with('#') {
                break;
            }
            let (t, c) = plain_line(content)?;
            if blank_run == 0 {
                out.push(' ');
            } else {
                out.extend(std::iter::repeat_n('\n', blank_run));
            }
            out.push_str(t);
            blank_run = 0;
            j += 1;
            if c {
                break;
            }
        }
    }
    // Trailing blank lines don't belong to the scalar.
    let next = trailing_blank_start(lines, j);
    Some((plain_kind(&out), next))
}

fn trailing_blank_start(lines: &[&str], mut j: usize) -> usize {
    while j > 0 && is_blank(lines[j - 1]) {
        j -= 1;
    }
    j
}

/// One line of a plain scalar: text before any ` #` comment, right-trimmed.
/// `None` if it contains a mapping `: ` (the old loader errored on that).
fn plain_line(text: &str) -> Option<(&str, bool)> {
    let b = text.as_bytes();
    let mut end = b.len();
    let mut comment = false;
    for p in 0..b.len() {
        if b[p] == b'#' && p > 0 && matches!(b[p - 1], b' ' | b'\t') {
            end = p;
            comment = true;
            break;
        }
        if b[p] == b':' && matches!(b.get(p + 1), None | Some(b' ') | Some(b'\t')) {
            return None;
        }
    }
    Some((text[..end].trim_end_matches([' ', '\t', '\r']), comment))
}

/// yaml-rust2's untagged plain-scalar resolution: anything that resolves to
/// null / bool / int / float is not a string.
fn plain_kind(s: &str) -> Scalar {
    let not_str = matches!(s, "~" | "null" | "true" | "false")
        || parse_int(s).is_some()
        || matches!(
            s,
            ".inf"
                | ".Inf"
                | ".INF"
                | "+.inf"
                | "+.Inf"
                | "+.INF"
                | "-.inf"
                | "-.Inf"
                | "-.INF"
                | ".nan"
                | "NaN"
                | ".NAN"
        )
        || s.parse::<f64>().is_ok();
    if not_str {
        Scalar::NotStr
    } else {
        Scalar::Str(s.to_string())
    }
}

fn parse_int(s: &str) -> Option<i64> {
    if let Some(n) = s.strip_prefix("0x") {
        if let Ok(i) = i64::from_str_radix(n, 16) {
            return Some(i);
        }
    } else if let Some(n) = s.strip_prefix("0o") {
        if let Ok(i) = i64::from_str_radix(n, 8) {
            return Some(i);
        }
    } else if let Some(n) = s.strip_prefix('+') {
        if let Ok(i) = n.parse::<i64>() {
            return Some(i);
        }
    }
    s.parse::<i64>().ok()
}

/// `|` / `>` block scalar. `header` is the text after the indicator.
fn block_scalar(lines: &[&str], li: usize, header: &str, folded: bool) -> Option<(String, usize)> {
    let mut explicit: Option<usize> = None;
    let mut rest = header;
    for _ in 0..2 {
        match rest.chars().next() {
            Some('+' | '-') => rest = &rest[1..],
            Some(c @ '1'..='9') if explicit.is_none() => {
                explicit = Some(c as usize - '0' as usize);
                rest = &rest[1..];
            }
            _ => break,
        }
    }
    if !(rest.is_empty() || rest.starts_with([' ', '\t'])) || !is_blank_or_comment(rest) {
        return None;
    }
    let mut j = li + 1;
    let indent = match explicit {
        Some(n) => {
            // A first content line indented, but less than the indicator says,
            // is an error in the old loader (even a comment) — unless a
            // whitespace line deeper than `n` came first.
            for l in &lines[j..] {
                let spaces = l.len() - l.trim_start_matches(' ').len();
                if spaces == l.len() {
                    if spaces > n {
                        break;
                    }
                    continue;
                }
                if spaces > 0 && spaces < n {
                    return None;
                }
                break;
            }
            n
        }
        None => {
            let mut k = j;
            while k < lines.len() && lines[k].trim_start_matches(' ').is_empty() {
                k += 1;
            }
            let n = lines
                .get(k)
                .map_or(0, |l| l.len() - l.trim_start_matches(' ').len());
            if n > 0 && lines[j..k].iter().any(|l| l.len() > n) {
                return None;
            }
            n
        }
    };
    let mut content: Vec<&str> = Vec::new();
    if indent > 0 {
        while j < lines.len() {
            let l = lines[j];
            let spaces = l.len() - l.trim_start_matches(' ').len();
            if spaces == l.len() {
                content.push(l.get(indent..).unwrap_or(""));
            } else if spaces >= indent {
                content.push(&l[indent..]);
            } else {
                break;
            }
            j += 1;
        }
    }
    let next = trailing_blank_start(lines, j).max(li + 1);
    let mut out = String::new();
    if !folded {
        out = content.join("\n");
    } else {
        let mut prev_more: Option<bool> = None;
        let mut empties = 0;
        for l in content {
            if l.is_empty() {
                empties += 1;
                continue;
            }
            let more = l.starts_with([' ', '\t']);
            match prev_more {
                None => out.extend(std::iter::repeat_n('\n', empties)),
                Some(false) if !more && empties == 0 => out.push(' '),
                Some(false) if !more => out.extend(std::iter::repeat_n('\n', empties)),
                Some(_) => out.extend(std::iter::repeat_n('\n', empties + 1)),
            }
            out.push_str(l);
            prev_more = Some(more);
            empties = 0;
        }
    }
    Some((out, next))
}

/// Scans a quoted scalar whose opening quote is just before `lines[li][col]`.
/// Returns (decoded text, line of closing quote, byte offset after it).
fn scan_quoted(lines: &[&str], li: usize, col: usize, q: char) -> Option<(String, usize, usize)> {
    let mut out = String::new();
    let mut line_no = li;
    let mut start = col;
    // Escaped characters survive the whitespace trim at a line fold.
    let mut protected = 0;
    loop {
        let line = lines[line_no];
        let mut chars = line[start..].char_indices().peekable();
        let mut escaped_break = false;
        while let Some((off, c)) = chars.next() {
            if c == q {
                if q == '\'' && chars.peek().map(|&(_, c)| c) == Some('\'') {
                    chars.next();
                    out.push('\'');
                    continue;
                }
                return Some((out, line_no, start + off + 1));
            }
            if q == '"' && c == '\\' {
                let Some((_, e)) = chars.next() else {
                    escaped_break = true;
                    break;
                };
                match e {
                    '0' => out.push('\0'),
                    'a' => out.push('\x07'),
                    'b' => out.push('\x08'),
                    't' | '\t' => out.push('\t'),
                    'n' => out.push('\n'),
                    'v' => out.push('\x0b'),
                    'f' => out.push('\x0c'),
                    'r' => out.push('\r'),
                    'e' => out.push('\x1b'),
                    ' ' => out.push(' '),
                    '"' => out.push('"'),
                    '/' => out.push('/'),
                    '\\' => out.push('\\'),
                    'N' => out.push('\u{85}'),
                    '_' => out.push('\u{a0}'),
                    'L' => out.push('\u{2028}'),
                    'P' => out.push('\u{2029}'),
                    'x' | 'u' | 'U' => {
                        let len = match e {
                            'x' => 2,
                            'u' => 4,
                            _ => 8,
                        };
                        let mut code = 0u32;
                        for _ in 0..len {
                            let (_, h) = chars.next()?;
                            code = code * 16 + h.to_digit(16)?;
                        }
                        out.push(char::from_u32(code)?);
                    }
                    _ => return None,
                }
                protected = out.len();
                continue;
            }
            out.push(c);
        }
        // Line break inside the scalar: fold.
        if !escaped_break {
            let kept = out.trim_end_matches([' ', '\t']).len();
            out.truncate(kept.max(protected));
        }
        let mut blanks = 0;
        line_no += 1;
        loop {
            let l = *lines.get(line_no)?;
            if is_doc_end(l) {
                return None;
            }
            if l.trim_start_matches([' ', '\t']).is_empty() {
                blanks += 1;
                line_no += 1;
                continue;
            }
            break;
        }
        if blanks > 0 {
            out.extend(std::iter::repeat_n('\n', blanks));
        } else if !escaped_break {
            out.push(' ');
        }
        let l = lines[line_no];
        if !l.starts_with(' ') {
            // A continuation line must be indented under the key.
            return None;
        }
        start = l.len() - l.trim_start_matches([' ', '\t']).len();
    }
}

fn first_line_snippet(body: &str) -> String {
    let first = body
        .lines()
        .map(|l| l.trim())
        .find(|l| !l.is_empty())
        .unwrap_or("");
    if first.chars().count() <= 80 {
        first.to_string()
    } else {
        let truncated: String = first.chars().take(80).collect();
        format!("{}…", truncated.trim_end())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn write_skill(dir: &Path, name: &str, body: &str) {
        let skill_dir = dir.join(name);
        fs::create_dir_all(&skill_dir).unwrap();
        fs::write(skill_dir.join("SKILL.md"), body).unwrap();
    }

    #[test]
    fn parse_meta_uses_frontmatter() {
        let raw = "---\nname: critique\ndescription: Critique writing\n---\nbody\n";
        let (name, desc) = parse_meta(raw, "fallback");
        assert_eq!(name, "critique");
        assert_eq!(desc, "Critique writing");
    }

    #[test]
    fn parse_meta_falls_back_to_dir_and_body() {
        let raw = "First line of body that should become the description.\n\nMore.";
        let (name, desc) = parse_meta(raw, "my-skill");
        assert_eq!(name, "my-skill");
        assert!(desc.contains("First line"));
    }

    #[test]
    fn parse_meta_tolerates_malformed_yaml() {
        let raw = "---\nname: : :\nbroken: [unterminated\n---\nbody\n";
        let (name, _desc) = parse_meta(raw, "fallback");
        // Malformed YAML → frontmatter ignored, dir name wins.
        assert_eq!(name, "fallback");
    }

    #[test]
    fn first_line_snippet_truncates_long_text() {
        let snippet = first_line_snippet(&"x".repeat(200));
        assert!(snippet.ends_with('…'));
        assert!(snippet.chars().count() <= 81);
    }

    /// Parity table for the hand-rolled frontmatter reader that replaced the
    /// `gray_matter` crate (yaml-rust2 underneath). Every expected value was
    /// produced by running the old gray_matter-based `parse_meta` on the same
    /// input (dir name "dir"), except the rows marked DIVERGENCE, which show
    /// the new result and note the old one. The "real:" rows are trimmed copies
    /// of the shapes found in real SKILL.md files (Claude Code plugins, agent
    /// skills). Beyond this table the two implementations were differentially
    /// fuzzed (~3M generated / mutated-real-file inputs); remaining differences
    /// fall in the documented classes: content after a `...` / `--- #`
    /// document marker inside the frontmatter, aliases, empty-key `: x`
    /// entries, and pathological nesting (> 64 levels).
    #[test]
    fn parse_meta_matches_gray_matter_parity_table() {
        let cases: &[(&str, &str, &str, &str)] = &[
        ("real: plain name + description", "---\nname: critique\ndescription: Critique writing\n---\nbody\n", "critique", "Critique writing"),
        ("real: long plain description with quotes and em dash", "---\nname: skill-development\ndescription: This skill should be used when the user wants to \"create a skill\", \"add a skill to plugin\" — or needs guidance.\nversion: 0.1.0\n---\n\n# Skill Development\n", "skill-development", "This skill should be used when the user wants to \"create a skill\", \"add a skill to plugin\" — or needs guidance."),
        ("real: double-quoted description containing ': '", "---\nname: root-cause-capa\ndescription: \"Reads sensor history: SPC drift, clustering by lot — and writes the CAPA.\"\ncompatibility: \"Requires none. Reads Microsoft 365 and the ERP (Oracle NetSuite or Infor M3) where connected.\"\n---\nbody\n", "root-cause-capa", "Reads sensor history: SPC drift, clustering by lot — and writes the CAPA."),
        ("real: allowed-tools block list + user-invocable", "---\nname: access\ndescription: Manage Telegram channel access — approve pairings, edit allowlists.\nuser-invocable: true\nallowed-tools:\n  - Read\n  - Write\n  - Bash(ls *)\n  - Bash(mkdir *)\n---\n\n# /telegram:access\n", "access", "Manage Telegram channel access — approve pairings, edit allowlists."),
        ("real: allowed-tools inline with colons/stars", "---\nname: playwright-cli\ndescription: Automate browser interactions, test web pages and work with Playwright tests.\nallowed-tools: Bash(playwright-cli:*) Bash(npx:*) Bash(npm:*)\n---\n\n# Browser Automation\n", "playwright-cli", "Automate browser interactions, test web pages and work with Playwright tests."),
        ("real: argument-hint quoted with brackets", "---\nname: faq\ndescription: Turn repeat questions into a pinned FAQ.\nargument-hint: \"[optional: the questions you keep getting]\"\n---\nbody\n", "faq", "Turn repeat questions into a pinned FAQ."),
        ("real: disallowed-tools comma list + disable-model-invocation", "---\nname: siege\ndescription: \"Work on one hard mathematics problem in rounds. Usage: /math-proof:siege <problem>\"\nargument-hint: \"[NAME=value ...] [DIR=run-directory] <problem statement | problem-file>\"\ndisable-model-invocation: true\ndisallowed-tools: WebSearch, WebFetch, AskUserQuestion\nallowed-tools: Read, Write, Bash(python3 ${CLAUDE_SKILL_DIR}/scripts/ledger.py *)\n---\nbody\n", "siege", "Work on one hard mathematics problem in rounds. Usage: /math-proof:siege <problem>"),
        ("real: description before name", "---\ndescription: Sum stuff\nname: summarize\n---\nbody", "summarize", "Sum stuff"),
        ("real: only description", "---\ndescription: Outline\n---\nbody", "dir", "Outline"),
        ("real: nested metadata map", "---\nname: pdf\ndescription: PDF tools\nlicense: Proprietary\nmetadata:\n  author: someone\n  version: \"1.0\"\n---\nbody\n", "pdf", "PDF tools"),
        ("real: no frontmatter, heading body", "# My Skill\n\nDoes things.\n", "dir", "# My Skill"),
        ("CRLF line endings", "---\r\nname: crlf\r\ndescription: Windows file\r\n---\r\nbody\r\n", "crlf", "Windows file"),
        ("CRLF folded block scalar", "---\r\nname: crlf\r\ndescription: >\r\n  one\r\n  two\r\n---\r\nbody\r\n", "crlf", "one two"),
        ("no frontmatter", "First line of body that should become the description.\n\nMore.", "dir", "First line of body that should become the description."),
        ("no frontmatter, long first line", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "dir", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx…"),
        ("empty frontmatter", "---\n---\nbody line\n", "dir", "body line"),
        ("whitespace-only frontmatter", "---\n   \n\n---\n\n  body line  \n", "dir", "body line"),
        ("empty input", "", "dir", ""),
        ("just the opener", "---", "dir", ""),
        ("opener with trailing space", "--- \nname: sp\n---\nb\n", "sp", "b"),
        ("indented opener is not frontmatter", " ---\nname: x\n---\nb\n", "dir", "---"),
        ("double-quoted with ': '", "---\nname: \"a: b\"\n---\nb", "a: b", "b"),
        ("single-quoted with doubled quote", "---\ndescription: 'it''s'\n---\nb", "dir", "it's"),
        ("double-quoted escapes", "---\nname: \"tab\\there \\\"q\\\" \\u00e9 \\x41 \\\\ end\"\n---\nb", "tab\there \"q\" é A \\ end", "b"),
        ("double-quoted unknown escape is a YAML error", "---\nname: \"bad \\q\"\ndescription: d\n---\nb", "dir", "b"),
        ("double-quoted multi-line fold", "---\ndescription: \"one\n  two\n\n  three\"\n---\nb", "dir", "one two\nthree"),
        ("double-quoted escaped line break", "---\ndescription: \"one\\\n  two\"\n---\nb", "dir", "onetwo"),
        ("single-quoted multi-line", "---\ndescription: 'one\n  two'\n---\nb", "dir", "one two"),
        ("unterminated quote is a YAML error", "---\nname: \"oops\ndescription: d\n---\nb", "dir", "b"),
        ("quoted continuation at column 0 is a YAML error", "---\nname: \"a\nb\"\n---\nb", "dir", "b"),
        ("quoted value followed by junk is a YAML error", "---\nname: \"a\" b\n---\nb", "dir", "b"),
        ("quoted value with trailing comment", "---\nname: \"a\" # c\n---\nb", "a", "b"),
        ("quoted keys", "---\n\"name\": qk\n'description': qd\n---\nb", "qk", "qd"),
        ("unquoted ': ' in value is a YAML error", "---\nname: a: b\ndescription: d\n---\nb", "dir", "b"),
        ("unquoted '#' without space is literal", "---\nname: foo#bar\n---\nb", "foo#bar", "b"),
        ("trailing comment", "---\nname: foo # c\ndescription: bar   # c2\n---\nb", "foo", "bar"),
        ("comment-only value is null", "---\nname: # c\ndescription: d\n---\nb", "dir", "d"),
        ("trailing ':' in value is a YAML error", "---\nname: foo:\n---\nb", "dir", "b"),
        ("colon without space is literal", "---\nname: a:b\n---\nb", "a:b", "b"),
        ("literal block scalar", "---\ndescription: |\n  line one\n  line two\n\n  line four\n---\nb", "dir", "line one\nline two\n\nline four"),
        ("folded block scalar", "---\ndescription: >\n  one\n  two\n\n  three\n    more indented\n  four\n---\nb", "dir", "one two\nthree\n  more indented\nfour"),
        ("folded strip chomping", "---\ndescription: >-\n  one\n  two\nname: n\n---\nb", "n", "one two"),
        ("block scalar keep chomping + comment", "---\ndescription: |+ # c\n  kept\n\n---\nb", "dir", "kept"),
        ("block scalar explicit indent", "---\ndescription: |2\n    four spaces\n  two\n---\nb", "dir", "four spaces\ntwo"),
        ("block scalar under-indented first line is a YAML error", "---\nname: |3\n  x\ndescription: d\n---\nb", "dir", "b"),
        ("block scalar with leading blank lines", "---\ndescription: >\n\n  after blank\n---\nb", "dir", "after blank"),
        ("empty block scalar", "---\ndescription: |\nname: n\n---\nb", "n", "b"),
        ("plain multi-line continuation", "---\ndescription: This is\n  a folded\n  plain scalar\n\n  with a break\nname: n\n---\nb", "n", "This is a folded plain scalar\nwith a break"),
        ("value on the next line", "---\nname:\n  next-line\n---\nb", "next-line", "b"),
        ("continuation containing ': ' is a YAML error", "---\nname: foo\n  bar: baz\n---\nb", "dir", "b"),
        ("duplicate keys are a YAML error", "---\nname: one\nname: two\ndescription: d\n---\nb", "dir", "b"),
        ("duplicate keys via quoting are a YAML error", "---\nname: one\n\"name\": two\n---\nb", "dir", "b"),
        ("duplicate nested keys are a YAML error", "---\nname: n\nmetadata:\n  a: 1\n  a: 2\n---\nb", "dir", "b"),
        ("'---' again in the body", "---\nname: n\n---\nintro\n---\nmore\n", "n", "intro"),
        ("'...' then '---' later in body", "---\nname: dots\n...\n# Title\n\nProse.\n\n---\nmore\n", "dots", "more"),
        ("frontmatter terminated only by '...'", "---\nname: dots\ndescription: d\n...\nbody\n", "dir", "name: dots"),
        ("unterminated frontmatter", "---\nname: never-closed\ndescription: d\nbody\n", "dir", "name: never-closed"),
        ("case-sensitive keys", "---\nName: upper\nDESCRIPTION: upper\n---\nbody line\n", "dir", "body line"),
        ("integer name", "---\nname: 123\ndescription: d\n---\nb", "dir", "d"),
        ("boolean name", "---\nname: true\ndescription: false\n---\nbody line", "dir", "body line"),
        ("null / tilde", "---\nname: null\ndescription: ~\n---\nbody line", "dir", "body line"),
        ("float / hex / inf / nan", "---\nname: 1.5\ndescription: 0x1F\nversion: .inf\nx: NaN\n---\nbody line", "dir", "body line"),
        ("YAML 1.1 booleans stay strings", "---\nname: yes\ndescription: True\n---\nb", "yes", "True"),
        ("quoted number stays a string", "---\nname: \"123\"\n---\nb", "123", "b"),
        ("list value is not a string", "---\nname: [a, b]\ndescription:\n  - x\n---\nbody line", "dir", "body line"),
        ("map value is not a string", "---\nname: {a: 1}\ndescription:\n  k: v\n---\nbody line", "dir", "body line"),
        ("unterminated flow is a YAML error", "---\nname: n\nbroken: [unterminated\n---\nb", "dir", "b"),
        ("existing malformed-YAML fixture", "---\nname: : :\nbroken: [unterminated\n---\nbody\n", "dir", "body"),
        ("tab after ':' before a word is a YAML error", "---\nname:\tfoo\ndescription: d\n---\nb", "dir", "b"),
        ("tab after ':' before a quote is fine", "---\nname:\t\"foo\"\n---\nb", "foo", "b"),
        ("tab-indented line is a YAML error", "---\nname: a\n\tb\n---\nb", "dir", "b"),
        ("tab inside value is kept", "---\nname: foo\tbar\n---\nb", "foo\tbar", "b"),
        ("unicode", "---\nname: 技能\ndescription: Ünïcödé ✓ — émoji 🎉\n---\nb", "技能", "Ünïcödé ✓ — émoji 🎉"),
        ("empty name falls back", "---\nname: \"\"\ndescription: '  '\n---\nbody line", "dir", "body line"),
        ("lone CR is a line break", "---\ndescription: \"one\rtwo\"\n---\nb", "dir", "b"),
        ("anchor on value", "---\nname: &a anchored\n---\nb", "anchored", "b"),
        ("!!str tag", "---\nname: !!str 123\ndescription: !!int 5\n---\nbody line", "123", "body line"),
        ("leading '...' before any key", "---\n...\nname: after-dots\n---\nb", "after-dots", "b"),
        ("top-level list is not a map", "---\n- a\n- b\n---\nbody line", "dir", "body line"),
        ("top-level scalar is not a map", "---\njust text\n---\nbody line", "dir", "body line"),
        ("comment lines", "---\n# comment\nname: n # c\n  # indented comment\ndescription: d\n---\nb", "n", "d"),
        ("compact list at column 0", "---\nallowed-tools:\n- Read\n- Write\nname: n\n---\nb", "n", "b"),
        ("list item containing ': ' is a YAML error", "---\nname: n\nallowed-tools:\n  - Bash(ls: *)\n---\nb", "dir", "b"),
        // DIVERGENCE — old: ("dir", "\u{feff}---") — the BOM hid the frontmatter and leaked into the description; now stripped.
        ("DIVERGES: BOM before frontmatter", "\u{feff}---\nname: bom\ndescription: d\n---\nbody\n", "bom", "d"),
        // DIVERGENCE — old: ("shared", "shared") — aliases are not resolved; the block falls back as if unparsable.
        ("DIVERGES: alias to a defined anchor", "---\ndescription: &d shared\nname: *d\n---\nbody line\n", "dir", "body line"),
        // DIVERGENCE — old: ("dir", "body line") — old validated later YAML documents; only the first document is read now.
        ("DIVERGES: invalid YAML after '...'", "---\nname: n\n...\nnot: valid: yaml\n---\nbody line\n", "n", "body line"),
        // DIVERGENCE — old: ("n", "body line") — yaml-rust2 accepted some `: x` lines and rejected others (`: - x`); these are now unsupported and fall back.
        ("DIVERGES: empty-key entry", "---\nname: n\n: odd: value\n---\nbody line\n", "dir", "body line"),
        ("explicit '? key' / ': value' pair", "---\n? name\n: n\n---\nb\n", "n", "b"),
        ("explicit key mixed with plain keys", "---\ndescription: d\n? name\n: n\nx: 1\n---\nb\n", "n", "d"),
        ("explicit key without a value is null", "---\n? name\ndescription: d\n---\nb\n", "dir", "d"),
        ("explicit key duplicating a plain key is a YAML error", "---\nname: a\n? name\n: n\n---\nb\n", "dir", "b"),
        ("embedded NUL ends the YAML input", "---\nname: a\u{0}b\n---\nb\n", "a", "b"),
        ("keys after an embedded NUL are ignored", "---\nname: n\u{0}\ndescription: d\n---\nb\n", "n", "b"),
        ("comment then a deeper line inside a list item is a YAML error", "---\nname: n\nmetadata:\n  - a\n # c\n    deeper\n---\nbody line\n", "dir", "body line"),
        ];
        let mut failures = Vec::new();
        for (label, raw, name, description) in cases {
            let got = parse_meta(raw, "dir");
            if got != (name.to_string(), description.to_string()) {
                failures.push(format!(
                    "{label}: got {got:?}, want ({name:?}, {description:?})"
                ));
            }
        }
        assert!(
            failures.is_empty(),
            "parity failures:\n{}",
            failures.join("\n")
        );
    }

    #[test]
    fn parse_meta_is_linear_in_the_number_of_top_level_keys() {
        // Regression: duplicate-key detection scanned a Vec per key, so 16k
        // keys took ~1s and 200k over a minute. Generous bound for slow CI.
        let mut raw = String::from("---\n");
        for i in 0..50_000 {
            raw.push_str(&format!("key{i}: v\n"));
        }
        raw.push_str("name: many\n---\nbody");
        let start = std::time::Instant::now();
        let got = parse_meta(&raw, "dir");
        let elapsed = start.elapsed();
        assert_eq!(got, ("many".to_string(), "body".to_string()));
        assert!(
            elapsed < std::time::Duration::from_secs(1),
            "50,000 top-level keys took {elapsed:?}"
        );
    }

    #[test]
    fn parse_meta_keeps_very_long_descriptions_whole() {
        let long = vec!["word"; 400].join(" ");
        let raw = format!("---\nname: long\ndescription: {long}\n---\nbody");
        assert_eq!(parse_meta(&raw, "dir"), ("long".to_string(), long));
    }

    #[test]
    fn parse_meta_survives_pathological_nesting() {
        // yaml-rust2 overflowed the stack on this (aborting the app); the
        // depth limit makes it fall back instead.
        let raw = format!("---\nname: deep\nx:\n{}a\n---\nbody", "- ".repeat(100_000));
        assert_eq!(
            parse_meta(&raw, "dir"),
            ("dir".to_string(), "body".to_string())
        );
        let flow = format!(
            "---\nname: deep\nx: {}{}\n---\nbody",
            "[".repeat(100_000),
            "]".repeat(100_000)
        );
        assert_eq!(parse_meta(&flow, "dir").0, "deep");
    }

    /// Serves `prefix` then `fill` repeated up to `total` bytes, counting every
    /// byte handed out — a multi-MB "file" without allocating it.
    struct GenReader {
        data: Vec<u8>,
        fill: &'static [u8],
        total: usize,
        served: usize,
    }

    impl GenReader {
        fn new(prefix: &str, fill: &'static str, total: usize) -> Self {
            Self { data: prefix.as_bytes().to_vec(), fill: fill.as_bytes(), total, served: 0 }
        }
    }

    impl std::io::Read for GenReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let mut n = 0;
            while n < buf.len() && self.served < self.total {
                let byte = match self.data.get(self.served) {
                    Some(&b) => b,
                    None => self.fill[(self.served - self.data.len()) % self.fill.len()],
                };
                buf[n] = byte;
                n += 1;
                self.served += 1;
            }
            Ok(n)
        }
    }

    fn parse_from_reader(reader: &mut GenReader) -> (String, String) {
        let head = read_skill_head(&mut *reader).unwrap().expect("utf-8");
        assert!(head.truncated);
        assert!(head.text.len() <= SKILL_READ_CAP);
        parse_meta_head(&head.text, head.truncated, "dir")
    }

    const FIVE_MB: usize = 5 * 1024 * 1024;

    #[test]
    fn huge_skill_file_reads_only_the_cap_and_keeps_closed_frontmatter() {
        let mut reader = GenReader::new(
            "---\nname: big\ndescription: d\n---\nbody line\n",
            "junk ---\n...\n---\n",
            FIVE_MB,
        );
        let start = std::time::Instant::now();
        let got = parse_from_reader(&mut reader);
        assert_eq!(got, ("big".to_string(), "d".to_string()));
        assert!(reader.served <= SKILL_READ_CAP + 1, "read {} bytes", reader.served);
        assert!(start.elapsed() < std::time::Duration::from_secs(3));

        // No description → the first body line, as before.
        let mut reader = GenReader::new("---\nname: big\n---\n\nfirst\n", "x", FIVE_MB);
        assert_eq!(parse_from_reader(&mut reader), ("big".to_string(), "first".to_string()));
    }

    #[test]
    fn huge_unterminated_frontmatter_falls_back_within_the_cap() {
        // 5 MB of keys that never close: unterminated → folder name + the
        // first line after the opener (the pre-existing fallback).
        let mut reader = GenReader::new("---\nname: open\n", "k: v\n", FIVE_MB);
        let start = std::time::Instant::now();
        let got = parse_from_reader(&mut reader);
        assert_eq!(got, ("dir".to_string(), "name: open".to_string()));
        assert!(reader.served <= SKILL_READ_CAP + 1, "read {} bytes", reader.served);
        assert!(start.elapsed() < std::time::Duration::from_secs(3));

        // Frontmatter that does close, but only past the cap: same fallback.
        let mut prefix = String::from("---\nname: late\n");
        prefix.push_str(&"x: y\n".repeat(SKILL_READ_CAP / 5 + 10));
        prefix.push_str("---\nbody\n");
        let mut reader = GenReader::new(&prefix, "z", prefix.len());
        assert_eq!(parse_from_reader(&mut reader), ("dir".to_string(), "name: late".to_string()));
    }

    #[test]
    fn a_closing_line_cut_by_the_cap_does_not_close_the_frontmatter() {
        // `----` straddling the cap: only `---` is inside it, which must not be
        // read as the closing line.
        let mut prefix = String::from("---\nname: cut\nx: ");
        prefix.push_str(&"y".repeat(SKILL_READ_CAP - 3 - prefix.len() - 1));
        prefix.push('\n');
        assert_eq!(prefix.len(), SKILL_READ_CAP - 3);
        prefix.push_str("----\nmore: 1\n---\nbody\n");
        let mut reader = GenReader::new(&prefix, "z", prefix.len());
        assert_eq!(parse_from_reader(&mut reader), ("dir".to_string(), "name: cut".to_string()));
        // Read whole (below the cap), `----` is not a closing line either: the
        // block runs to the later `---` and is rejected as invalid YAML.
        let small = prefix.replacen(&"y".repeat(1000), "", 1);
        assert_eq!(parse_meta(&small, "dir"), ("dir".to_string(), "body".to_string()));
    }

    #[test]
    fn read_skill_head_handles_utf8_at_the_cap() {
        // A 3-byte character straddling the cap is dropped, not fatal.
        let mut prefix = String::from("---\nname: utf\n---\n");
        prefix.push_str(&"a".repeat(SKILL_READ_CAP - 1 - prefix.len()));
        prefix.push('€');
        let mut reader = GenReader::new(&prefix, "b", prefix.len() + 10);
        let head = read_skill_head(&mut reader).unwrap().expect("utf-8 prefix");
        assert!(head.truncated);
        assert_eq!(head.text.len(), SKILL_READ_CAP - 1);
        // Invalid UTF-8 inside the cap still skips the file, like
        // read_to_string did; a small valid file is read whole.
        let bad: &[u8] = b"---\nname: \xff\n---\n";
        assert!(read_skill_head(bad).unwrap().is_none());
        let ok: &[u8] = b"---\nname: ok\n---\nbody";
        let head = read_skill_head(ok).unwrap().unwrap();
        assert!(!head.truncated);
        assert_eq!(parse_meta_head(&head.text, false, "dir"), ("ok".to_string(), "body".to_string()));
    }

    /// `levels` nested maps under `m`, the deepest filled with `key` lines up
    /// to about `bytes` of frontmatter.
    fn nested_frontmatter(levels: usize, key: impl Fn(usize) -> String, bytes: usize) -> String {
        let mut raw = String::from("---\nname: n\nm:\n");
        for d in 1..levels {
            raw.push_str(&" ".repeat(d));
            raw.push_str("a:\n");
        }
        let mut i = 0;
        loop {
            raw.push_str(&" ".repeat(levels));
            raw.push_str(&key(i));
            raw.push('\n');
            i += 1;
            if raw.len() >= bytes {
                break;
            }
        }
        raw.push_str("---\nbody");
        raw
    }

    #[test]
    fn nested_maps_are_accepted_up_to_max_depth() {
        let distinct = |i: usize| format!("k{i}: v");
        let at_limit = nested_frontmatter(MAX_DEPTH, distinct, 0);
        assert_eq!(parse_meta(&at_limit, "dir"), ("n".to_string(), "body".to_string()));
        let too_deep = nested_frontmatter(MAX_DEPTH + 1, distinct, 0);
        assert_eq!(parse_meta(&too_deep, "dir"), ("dir".to_string(), "body".to_string()));
        // Lists count one level per nesting too.
        let list = |n: usize| format!("---\nname: n\nx:\n{}a\n---\nbody", "- ".repeat(n));
        assert_eq!(parse_meta(&list(MAX_DEPTH), "dir").0, "n");
        assert_eq!(parse_meta(&list(MAX_DEPTH + 1), "dir").0, "dir");
    }

    fn timed(label: &str, raw: &str, want_name: &str) {
        assert!(raw.len() <= SKILL_READ_CAP, "{label}: {} bytes", raw.len());
        let start = std::time::Instant::now();
        let got = parse_meta(raw, "dir");
        let elapsed = start.elapsed();
        eprintln!("{label}: {} bytes in {elapsed:?}", raw.len());
        assert_eq!(got.0, want_name, "{label}");
        assert!(elapsed < std::time::Duration::from_secs(3), "{label} took {elapsed:?}");
    }

    #[test]
    fn cap_sized_adversarial_nesting_stays_fast() {
        // The worst shapes a re-validator found (time ∝ depth × block size),
        // at the largest size the cap lets through. Bounds are for debug builds.
        let size = SKILL_READ_CAP - 256;
        let dup = |_| "a: 1".to_string();
        let distinct = |i: usize| format!("k{i}: 1");
        timed("depth 30, duplicate keys", &nested_frontmatter(30, dup, size), "dir");
        timed("depth 60, duplicate keys", &nested_frontmatter(60, dup, size), "dir");
        timed("depth 60, distinct keys", &nested_frontmatter(60, distinct, size), "n");
        timed("depth 64, distinct keys", &nested_frontmatter(64, distinct, size), "n");
        // Indentation growing by one every line (depth runs past the limit).
        let mut raw = String::from("---\nname: n\nm:\n");
        let mut d = 1;
        while raw.len() + d + 8 < size {
            raw.push_str(&" ".repeat(d));
            raw.push_str("a:\n");
            d += 1;
        }
        raw.push_str("---\nbody");
        timed("indent grows every line", &raw, "dir");
    }

    #[test]
    fn list_skills_scans_vault_paths() {
        let tmp = tempdir().unwrap();
        let root = tmp.path();
        write_skill(
            &root.join(".claude/skills"),
            "summarize",
            "---\ndescription: Sum stuff\n---\nbody",
        );
        write_skill(
            &root.join(".agents/skills"),
            "outline",
            "---\ndescription: Outline\n---\nbody",
        );

        let result = list_skills_impl(Some(root));
        // Plus any user-level skills picked up from $HOME on the test runner.
        let names: Vec<&str> = result.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"summarize"));
        assert!(names.contains(&"outline"));

        let summarize = result.iter().find(|s| s.name == "summarize").unwrap();
        assert!(matches!(summarize.source, SkillSource::VaultClaude));
        assert_eq!(
            summarize.vault_rel_path.as_deref(),
            Some(".claude/skills/summarize/SKILL.md"),
        );
    }

    #[test]
    fn list_skills_skips_dirs_without_skill_md() {
        let tmp = tempdir().unwrap();
        let root = tmp.path();
        let empty = root.join(".claude/skills/empty");
        fs::create_dir_all(&empty).unwrap();
        let result = list_skills_impl(Some(root));
        assert!(result.iter().all(|s| s.name != "empty"));
    }

    #[test]
    fn a_window_can_list_skills_from_its_own_vault() {
        let vault = tempdir().unwrap();
        let unique = format!("mdwriter-scope-own-{}", std::process::id());
        write_skill(
            &vault.path().join(".claude/skills"),
            &unique,
            "---\ndescription: mine\n---\nbody",
        );
        let state = AppState::default();
        state
            .get_or_create("a")
            .set_active_vault(Some(vault.path().canonicalize().unwrap()));

        let result =
            list_skills_scoped(&state, "a", Some(vault.path().to_string_lossy().into_owned()))
                .unwrap();

        assert!(result.iter().any(|s| s.name == unique));
    }

    #[test]
    fn a_window_cannot_list_skills_from_another_windows_vault() {
        // S1.3: window B passing window A's root — a perfectly valid vault path
        // for A — must be rejected rather than silently enumerating A's vault.
        let vault_a = tempdir().unwrap();
        let vault_b = tempdir().unwrap();
        let unique = format!("mdwriter-scope-cross-{}", std::process::id());
        write_skill(
            &vault_a.path().join(".claude/skills"),
            &unique,
            "---\ndescription: a only\n---\nbody",
        );
        let state = AppState::default();
        state
            .get_or_create("a")
            .set_active_vault(Some(vault_a.path().canonicalize().unwrap()));
        state
            .get_or_create("b")
            .set_active_vault(Some(vault_b.path().canonicalize().unwrap()));

        let cross = list_skills_scoped(
            &state,
            "b",
            Some(vault_a.path().to_string_lossy().into_owned()),
        );

        assert!(matches!(cross, Err(crate::errors::AppError::InvalidPath(_))));
        // And B asking for its own (skill-less) vault sees none of A's skills.
        let own = list_skills_scoped(
            &state,
            "b",
            Some(vault_b.path().to_string_lossy().into_owned()),
        )
        .unwrap();
        assert!(own.iter().all(|s| s.name != unique));
    }

    #[test]
    fn a_null_root_still_lists_user_skills_for_a_vaultless_window() {
        // The palette opens before a vault is picked; `rootPath: null` must not
        // become an error just because the window has no active vault.
        let state = AppState::default();

        assert!(list_skills_scoped(&state, "a", None).is_ok());
    }

    #[test]
    fn list_skills_with_none_root_only_scans_user_dirs() {
        // No vault root → should not panic and should return a vec
        // (possibly empty depending on the test runner's $HOME).
        let _ = list_skills_impl(None);
    }

    #[cfg(unix)]
    #[test]
    fn list_skills_dedups_symlinked_directories() {
        use std::os::unix::fs::symlink;
        // Use a unique skill name that can't collide with anything on the
        // developer's real $HOME (which is also scanned). The dedup invariant
        // is "no two returned skills share a canonical path" — easier to assert
        // than "exactly one with name X" given the global state.
        let unique = format!("mdwriter-test-dedup-{}", std::process::id());
        let tmp = tempdir().unwrap();
        let root = tmp.path();
        write_skill(
            &root.join(".claude/skills"),
            &unique,
            "---\ndescription: real\n---\nbody",
        );
        let agents_skills = root.join(".agents/skills");
        std::fs::create_dir_all(&agents_skills).unwrap();
        symlink(
            root.join(format!(".claude/skills/{unique}")),
            agents_skills.join(&unique),
        )
        .unwrap();

        let result = list_skills_impl(Some(root));

        let matches: Vec<_> = result.iter().filter(|s| s.name == unique).collect();
        assert_eq!(matches.len(), 1, "symlinked duplicate should be removed");
        // First-encountered (vault-claude) wins since scan order favors it.
        assert!(matches!(matches[0].source, SkillSource::VaultClaude));

        // No two surviving skills should share a canonical path.
        let mut canonicals = std::collections::HashSet::new();
        for s in &result {
            let canon = std::fs::canonicalize(&s.abs_path).unwrap_or_else(|_| s.abs_path.clone().into());
            assert!(
                canonicals.insert(canon.clone()),
                "duplicate canonical path survived dedup: {canon:?}",
            );
        }
    }
}
