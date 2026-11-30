//! Per-vault chat persistence.
//!
//! Chats live at `<vault>/.mdwriter/chats/<id>.json`. The frontend owns the
//! shape — we just round-trip opaque JSON. This keeps the wire contract narrow
//! and lets the TS type evolve without a Rust rebuild.
//!
//! The list endpoint sorts newest-first by `updatedAt` so a typical UI ("most
//! recent at the top") doesn't have to re-sort. The chat's id is always the
//! filename stem — the on-disk `id` field is treated as untrusted metadata.
//!
//! # Listing index
//!
//! Listing used to read and parse every transcript just to pull out three
//! fields. `_index.cache` (in the chats dir) caches those fields per chat,
//! keyed by a stamp of the transcript file (length, mtime, inode). The index is
//! purely a cache and never an authority:
//!
//! - The directory listing is always the source of truth for *which* chats
//!   exist. An index entry is used only when its stamp still matches the file on
//!   disk; anything else (a chat added, edited or replaced behind our back) is
//!   re-parsed, and entries for files that are gone are dropped. A stale index
//!   therefore costs a re-parse — it can never hide or resurrect a chat.
//! - Only files that parse as chats are cached. A file that doesn't is
//!   re-read on every list (they are rare): caching the negative would let an
//!   in-place rewrite that keeps size, mtime and inode hide a now-valid chat.
//! - A missing, unreadable, corrupt or wrong-version index is rebuilt lazily by
//!   the next `list_chats`.
//! - It is written atomically (temp file + rename). It is deliberately *not*
//!   fsynced: a crash can at worst leave a torn file, which is simply rebuilt.
//! - The name has no `.json` extension, so older builds — which list every
//!   `*.json` in this dir as a chat — never mistake it for one.

use crate::errors::{AppError, Result};
use crate::state::AppState;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

const CHATS_SUBDIR: &str = ".mdwriter/chats";
/// Listing cache. See the module docs for why it is not `*.json`.
const INDEX_FILE: &str = "_index.cache";
const INDEX_VERSION: u32 = 1;

/// Serializes index read-modify-write cycles within the process. Not needed
/// for correctness (every entry is validated against the file it describes, so
/// a lost update only costs a re-parse) — it just avoids pointless churn when a
/// write and a list overlap.
static INDEX_LOCK: Mutex<()> = Mutex::new(());

fn chats_dir(vault: &Path) -> PathBuf {
    vault.join(CHATS_SUBDIR)
}

fn chat_path(vault: &Path, id: &str) -> Result<PathBuf> {
    // Defence in depth: chat IDs come from the frontend, and we drop anything
    // path-like (separators, ".."). Without this a hostile chat ID could
    // escape the chats dir.
    if id.is_empty()
        || id.contains('/')
        || id.contains('\\')
        || id.contains("..")
        || id.contains('\0')
    {
        return Err(AppError::InvalidPath(format!("chat id: {id}")));
    }
    Ok(chats_dir(vault).join(format!("{id}.json")))
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ChatSummary {
    pub id: String,
    pub title: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: i64,
    #[serde(rename = "createdAt")]
    pub created_at: i64,
}

/// On-disk shape we care about for listing. The frontend stores chats with
/// camelCase keys (matching the TS `Chat` type), so we rename to match; the
/// snake_case alias is kept so older test fixtures and any future migration
/// path still parse.
#[derive(Debug, Deserialize)]
struct ChatFile {
    #[serde(default)]
    title: String,
    #[serde(default, rename = "createdAt", alias = "created_at")]
    created_at: i64,
    #[serde(default, rename = "updatedAt", alias = "updated_at")]
    updated_at: i64,
}

/// Identity of one version of a transcript file. If any of these differ from
/// what the index recorded, the cached summary is not trusted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct FileStamp {
    len: u64,
    mtime_secs: u64,
    mtime_nanos: u32,
    /// Inode on unix (0 elsewhere). Sync tools usually replace files by rename,
    /// which changes the inode even when size and a coarse mtime don't.
    ino: u64,
}

impl FileStamp {
    /// `None` when the platform can't report an mtime (or reports one before
    /// the epoch): such a file is simply never cached.
    fn of(meta: &std::fs::Metadata) -> Option<Self> {
        let mtime = meta
            .modified()
            .ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?;
        #[cfg(unix)]
        let ino = std::os::unix::fs::MetadataExt::ino(meta);
        #[cfg(not(unix))]
        let ino = 0;
        Some(Self {
            len: meta.len(),
            mtime_secs: mtime.as_secs(),
            mtime_nanos: mtime.subsec_nanos(),
            ino,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct CachedSummary {
    title: String,
    created_at: i64,
    updated_at: i64,
}

impl From<ChatFile> for CachedSummary {
    fn from(file: ChatFile) -> Self {
        Self {
            title: file.title,
            created_at: file.created_at,
            updated_at: file.updated_at,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct IndexEntry {
    stamp: FileStamp,
    /// Only real chats get an entry; see the module docs for why "not a chat"
    /// is never cached.
    summary: CachedSummary,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct ChatIndex {
    version: u32,
    entries: HashMap<String, IndexEntry>,
}

fn index_lock() -> std::sync::MutexGuard<'static, ()> {
    // The guarded data is `()`, so a poisoned lock carries no broken invariant.
    INDEX_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The index for `dir`, or `None` when it is missing, unreadable, corrupt or
/// from another version — all of which mean "rebuild".
fn load_index(dir: &Path) -> Option<ChatIndex> {
    let bytes = std::fs::read(dir.join(INDEX_FILE)).ok()?;
    let index: ChatIndex = serde_json::from_slice(&bytes).ok()?;
    (index.version == INDEX_VERSION).then_some(index)
}

/// Best effort: the index is a cache, so failing to write it must never fail
/// the chat operation that triggered it.
fn save_index(dir: &Path, index: &ChatIndex) {
    let result = (|| -> std::io::Result<()> {
        let bytes = serde_json::to_vec(index).map_err(std::io::Error::other)?;
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        tmp.write_all(&bytes)?;
        tmp.persist(dir.join(INDEX_FILE)).map_err(|e| e.error)?;
        Ok(())
    })();
    if let Err(error) = result {
        log::warn!("could not update chat index in {}: {error}", dir.display());
    }
}

/// Read-modify-write the index. With `create == false` a missing index is left
/// missing (the next list rebuilds it in full).
fn update_index(dir: &Path, create: bool, apply: impl FnOnce(&mut ChatIndex)) {
    let _guard = index_lock();
    let mut index = match load_index(dir) {
        Some(index) => index,
        None if create => ChatIndex {
            version: INDEX_VERSION,
            entries: HashMap::new(),
        },
        None => return,
    };
    apply(&mut index);
    save_index(dir, &index);
}

/// Parse the listing fields out of one transcript. `Err` = could not read it
/// (possibly transient, so not cached); `Ok(None)` = read fine but not a chat.
fn read_summary(path: &Path) -> std::io::Result<Option<CachedSummary>> {
    let text = std::fs::read_to_string(path)?;
    Ok(serde_json::from_str::<ChatFile>(&text)
        .ok()
        .map(CachedSummary::from))
}

// The #[tauri::command] wrappers validate the frontend-supplied vault path
// against the vault the *calling window* has open (set by that window's
// list_tree) before touching disk, so a compromised webview can't aim the chat
// store at an arbitrary directory — nor at another window's vault.
// The *_impl functions hold the real logic and stay directly unit-testable.
//
// All four are `async` and run on the blocking pool: they canonicalize, read,
// parse and fsync, and a sync command would do all of that on the main thread.

/// Vault-scope guard for every chat command, resolved through the calling
/// window's label.
fn ensure_chat_scope(state: &AppState, label: &str, vault_path: &str) -> Result<PathBuf> {
    state
        .get_or_create(label)
        .ensure_within_active_vault(Path::new(vault_path))
}

/// Run `work` on the blocking pool after the vault-scope check (which itself
/// canonicalizes, so it runs there too).
async fn run_scoped<R, T, F>(
    window: tauri::WebviewWindow<R>,
    vault_path: String,
    work: F,
) -> Result<T>
where
    R: tauri::Runtime,
    T: Send + 'static,
    F: FnOnce(String) -> Result<T> + Send + 'static,
{
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        ensure_chat_scope(app.state::<AppState>().inner(), &label, &vault_path)?;
        work(vault_path)
    })
    .await
    .map_err(|e| AppError::Io(format!("chat task failed: {e}")))?
}

#[tauri::command]
pub async fn list_chats<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    vault_path: String,
) -> Result<Vec<ChatSummary>> {
    run_scoped(window, vault_path, list_chats_impl).await
}

/// Returns the transcript as stored, without building a `serde_json::Value`
/// and serializing it again: the file is validated as JSON and handed to the
/// IPC layer as a ready-made JSON body. The frontend receives the same value.
#[tauri::command]
pub async fn read_chat<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    vault_path: String,
    id: String,
) -> Result<tauri::ipc::Response> {
    let text = run_scoped(window, vault_path, move |vault| {
        read_chat_raw_impl(vault, id)
    })
    .await?;
    Ok(tauri::ipc::Response::new(text))
}

#[tauri::command]
pub async fn write_chat<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    vault_path: String,
    id: String,
    data: serde_json::Value,
) -> Result<()> {
    run_scoped(window, vault_path, move |vault| {
        write_chat_impl(vault, id, data)
    })
    .await
}

#[tauri::command]
pub async fn delete_chat<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    vault_path: String,
    id: String,
) -> Result<()> {
    run_scoped(window, vault_path, move |vault| delete_chat_impl(vault, id)).await
}

pub fn list_chats_impl(vault_path: String) -> Result<Vec<ChatSummary>> {
    let root = chats_dir(Path::new(&vault_path));
    let mut summaries: Vec<ChatSummary> = Vec::new();
    let read = match std::fs::read_dir(&root) {
        Ok(it) => it,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(summaries),
        Err(e) => return Err(e.into()),
    };

    let _guard = index_lock();
    let previous = load_index(&root);
    let mut dirty = previous.is_none();
    let mut stale = previous.map(|index| index.entries).unwrap_or_default();
    let mut fresh: HashMap<String, IndexEntry> = HashMap::with_capacity(stale.len());

    for entry in read.flatten() {
        let p = entry.path();
        if p.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        // Always derive the id from the filename — that's the same string
        // `read_chat` and `delete_chat` accept, so a mismatched JSON `id`
        // can't strand the chat from later operations.
        let Some(id) = p.file_stem().and_then(|s| s.to_str()).map(str::to_string) else {
            continue;
        };
        // Stat *before* reading: if the file changes after this, the stamp we
        // record is older than the content and the next list re-parses it.
        // `fs::metadata` follows symlinks, like the read below does.
        let stamp = std::fs::metadata(&p).ok().and_then(|m| FileStamp::of(&m));
        let previous = stale.remove(&id);
        let had_entry = previous.is_some();
        let cached = match (stamp, previous) {
            (Some(stamp), Some(entry)) if entry.stamp == stamp => Some(entry),
            _ => None,
        };
        let summary = match cached {
            Some(entry) => {
                let summary = entry.summary.clone();
                fresh.insert(id.clone(), entry);
                Some(summary)
            }
            None => {
                // An entry we drop (stale stamp) also changes the index.
                dirty |= had_entry;
                let Ok(summary) = read_summary(&p) else {
                    continue;
                };
                if let (Some(stamp), Some(summary)) = (stamp, &summary) {
                    fresh.insert(
                        id.clone(),
                        IndexEntry {
                            stamp,
                            summary: summary.clone(),
                        },
                    );
                    dirty = true;
                }
                summary
            }
        };
        if let Some(summary) = summary {
            summaries.push(ChatSummary {
                id,
                title: summary.title,
                updated_at: summary.updated_at,
                created_at: summary.created_at,
            });
        }
    }
    // Anything left in `stale` describes a chat that is no longer on disk.
    if dirty || !stale.is_empty() {
        save_index(
            &root,
            &ChatIndex {
                version: INDEX_VERSION,
                entries: fresh,
            },
        );
    }
    summaries.sort_by_key(|s| -s.updated_at);
    Ok(summaries)
}

/// The transcript text, validated as JSON (without materializing it).
pub fn read_chat_raw_impl(vault_path: String, id: String) -> Result<String> {
    let path = chat_path(Path::new(&vault_path), &id)?;
    let text = std::fs::read_to_string(&path)?;
    serde_json::from_str::<serde::de::IgnoredAny>(&text)
        .map_err(|e| AppError::Io(e.to_string()))?;
    Ok(text)
}

pub fn write_chat_impl(vault_path: String, id: String, data: serde_json::Value) -> Result<()> {
    let dir = chats_dir(Path::new(&vault_path));
    std::fs::create_dir_all(&dir)?;
    let path = chat_path(Path::new(&vault_path), &id)?;
    let stamp = write_json_atomic(&path, &data)?;
    let summary = ChatFile::deserialize(&data).ok().map(CachedSummary::from);
    update_index(&dir, true, |index| match (stamp, summary) {
        (Some(stamp), Some(summary)) => {
            index.entries.insert(id, IndexEntry { stamp, summary });
        }
        _ => {
            index.entries.remove(&id);
        }
    });
    Ok(())
}

/// Atomic write that overwrites the destination — matches the pattern in
/// `commands/fs.rs::write_bytes_atomic_clobber`. `tempfile`'s `persist`
/// handles the cross-platform clobber semantics (POSIX rename swaps; Windows
/// uses `ReplaceFile`-equivalent), so this works on every supported OS.
///
/// Returns the stamp of the file as written, taken from the temp file before
/// the rename (which preserves it). Stamping the destination *after* the
/// rename could instead describe a concurrent writer's file, pairing it with
/// this write's summary in the index.
fn write_json_atomic(path: &Path, data: &serde_json::Value) -> Result<Option<FileStamp>> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::InvalidPath(path.display().to_string()))?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)
        .map_err(|e| AppError::Io(format!("tempfile: {e}")))?;
    let json = serde_json::to_string_pretty(data).map_err(|e| AppError::Io(e.to_string()))?;
    tmp.write_all(json.as_bytes())?;
    tmp.as_file().sync_all()?;
    let stamp = tmp
        .as_file()
        .metadata()
        .ok()
        .and_then(|m| FileStamp::of(&m));
    tmp.persist(path)
        .map_err(|e| AppError::Io(format!("persist: {}", e.error)))?;
    Ok(stamp)
}

pub fn delete_chat_impl(vault_path: String, id: String) -> Result<()> {
    let path = chat_path(Path::new(&vault_path), &id)?;
    match std::fs::remove_file(&path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    update_index(&chats_dir(Path::new(&vault_path)), false, |index| {
        index.entries.remove(&id);
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn read_chat_value(vault: String, id: &str) -> serde_json::Value {
        serde_json::from_str(&read_chat_raw_impl(vault, id.into()).unwrap()).unwrap()
    }

    #[test]
    fn rejects_traversal_in_id() {
        let tmp = tempdir().unwrap();
        let result = chat_path(tmp.path(), "../escape");
        assert!(result.is_err());
    }

    #[test]
    fn write_then_read_round_trips() {
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        // Use the on-disk camelCase shape produced by the frontend.
        let data = serde_json::json!({
            "id": "abc",
            "title": "hello",
            "createdAt": 1,
            "updatedAt": 2,
            "messages": ["m1"],
        });
        write_chat_impl(vault.clone(), "abc".into(), data.clone()).unwrap();
        let read_back = read_chat_value(vault, "abc");
        assert_eq!(read_back, data);
    }

    #[test]
    fn list_returns_empty_when_dir_missing() {
        let tmp = tempdir().unwrap();
        let list = list_chats_impl(tmp.path().to_string_lossy().to_string()).unwrap();
        assert!(list.is_empty());
    }

    #[test]
    fn list_sorts_newest_first() {
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        write_chat_impl(
            vault.clone(),
            "older".into(),
            serde_json::json!({ "id": "older", "title": "Older", "updatedAt": 100, "createdAt": 1 }),
        )
        .unwrap();
        write_chat_impl(
            vault.clone(),
            "newer".into(),
            serde_json::json!({ "id": "newer", "title": "Newer", "updatedAt": 500, "createdAt": 2 }),
        )
        .unwrap();
        let list = list_chats_impl(vault).unwrap();
        assert_eq!(list[0].id, "newer");
        assert_eq!(list[1].id, "older");
    }

    #[test]
    fn list_uses_filename_for_id_when_json_mismatches() {
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        // JSON id deliberately disagrees with the filename — we trust the
        // filename so callers' subsequent read/delete calls still work.
        write_chat_impl(
            vault.clone(),
            "correct-id".into(),
            serde_json::json!({ "id": "different-id", "title": "X", "updatedAt": 1, "createdAt": 0 }),
        )
        .unwrap();
        let list = list_chats_impl(vault).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "correct-id");
    }

    #[test]
    fn list_accepts_legacy_snake_case_timestamps() {
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        write_chat_impl(
            vault.clone(),
            "legacy".into(),
            serde_json::json!({ "id": "legacy", "title": "L", "updated_at": 42, "created_at": 1 }),
        )
        .unwrap();
        let list = list_chats_impl(vault).unwrap();
        assert_eq!(list[0].updated_at, 42);
    }

    #[test]
    fn write_overwrites_existing_file() {
        // The Windows rename-fails-when-exists hazard, demonstrated to the
        // best of our ability on POSIX too: two writes to the same id must
        // both succeed and leave the second value on disk.
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        write_chat_impl(vault.clone(), "x".into(), serde_json::json!({ "id": "x", "title": "first" }))
            .unwrap();
        write_chat_impl(vault.clone(), "x".into(), serde_json::json!({ "id": "x", "title": "second" }))
            .unwrap();
        let value = read_chat_value(vault, "x");
        assert_eq!(value.get("title").and_then(|v| v.as_str()), Some("second"));
    }

    #[test]
    fn delete_is_idempotent() {
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        delete_chat_impl(vault.clone(), "nope".into()).unwrap();
        // Second call must also succeed.
        delete_chat_impl(vault, "nope".into()).unwrap();
    }

    #[test]
    fn chat_scope_is_per_window() {
        // Every chat command routes through this guard. It used to validate
        // against one process-wide vault, so window B could list, read, write
        // and delete window A's chats by passing A's vault path.
        let vault_a = tempdir().unwrap();
        let vault_b = tempdir().unwrap();
        let state = AppState::default();
        state
            .get_or_create("a")
            .set_active_vault(Some(vault_a.path().canonicalize().unwrap()));
        state
            .get_or_create("b")
            .set_active_vault(Some(vault_b.path().canonicalize().unwrap()));

        let a_path = vault_a.path().to_string_lossy().to_string();
        assert!(ensure_chat_scope(&state, "a", &a_path).is_ok());
        assert!(matches!(
            ensure_chat_scope(&state, "b", &a_path),
            Err(AppError::InvalidPath(_))
        ));
    }

    // ---- read without a Value round trip ----------------------------------

    #[test]
    fn read_returns_the_stored_text_and_rejects_invalid_json() {
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        let dir = chats_dir(tmp.path());
        std::fs::create_dir_all(&dir).unwrap();
        let stored = "{\n  \"id\": \"a\",\n  \"title\": \"T\"\n}";
        std::fs::write(dir.join("a.json"), stored).unwrap();
        assert_eq!(
            read_chat_raw_impl(vault.clone(), "a".into()).unwrap(),
            stored
        );

        // The old path errored on unparseable JSON; so must the new one, rather
        // than handing the IPC layer a body that isn't JSON.
        std::fs::write(dir.join("bad.json"), "{ not json").unwrap();
        assert!(matches!(
            read_chat_raw_impl(vault, "bad".into()),
            Err(AppError::Io(_))
        ));
    }

    // ---- listing index ----------------------------------------------------

    fn ids(list: &[ChatSummary]) -> Vec<&str> {
        let mut ids: Vec<&str> = list.iter().map(|s| s.id.as_str()).collect();
        ids.sort();
        ids
    }

    fn write_external(dir: &Path, id: &str, value: serde_json::Value) {
        // Bypasses `write_chat_impl` (and so the index) — a sync tool, another
        // build of the app, or a user copying files in.
        std::fs::write(dir.join(format!("{id}.json")), value.to_string()).unwrap();
    }

    #[test]
    fn list_builds_the_index_and_reuses_it() {
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        let dir = chats_dir(tmp.path());
        std::fs::create_dir_all(&dir).unwrap();
        // Chats that predate the index entirely (existing vaults).
        write_external(
            &dir,
            "a",
            serde_json::json!({ "title": "A", "updatedAt": 1 }),
        );
        write_external(
            &dir,
            "b",
            serde_json::json!({ "title": "B", "updatedAt": 2 }),
        );
        assert!(!dir.join(INDEX_FILE).exists());

        let first = list_chats_impl(vault.clone()).unwrap();
        assert_eq!(ids(&first), vec!["a", "b"]);
        let index = load_index(&dir).expect("listing builds the index");
        assert_eq!(index.entries.len(), 2);

        // Served from the index: a clean list doesn't rewrite it.
        let before = std::fs::metadata(dir.join(INDEX_FILE)).unwrap();
        let second = list_chats_impl(vault).unwrap();
        assert_eq!(ids(&second), vec!["a", "b"]);
        let after = std::fs::metadata(dir.join(INDEX_FILE)).unwrap();
        assert_eq!(
            FileStamp::of(&before),
            FileStamp::of(&after),
            "a list with nothing changed rewrote the index"
        );
    }

    #[test]
    fn the_index_file_is_never_listed_as_a_chat() {
        // Including by older builds, which list every `*.json` here.
        assert_ne!(
            Path::new(INDEX_FILE).extension().and_then(|e| e.to_str()),
            Some("json")
        );
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        write_chat_impl(
            vault.clone(),
            "a".into(),
            serde_json::json!({ "title": "A" }),
        )
        .unwrap();
        assert_eq!(ids(&list_chats_impl(vault).unwrap()), vec!["a"]);
    }

    #[test]
    fn a_stale_index_never_hides_an_externally_added_chat() {
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        let dir = chats_dir(tmp.path());
        write_chat_impl(
            vault.clone(),
            "a".into(),
            serde_json::json!({ "title": "A", "updatedAt": 1 }),
        )
        .unwrap();
        list_chats_impl(vault.clone()).unwrap();

        write_external(
            &dir,
            "b",
            serde_json::json!({ "title": "B", "updatedAt": 9 }),
        );

        let list = list_chats_impl(vault).unwrap();
        assert_eq!(
            ids(&list),
            vec!["a", "b"],
            "the index hid a chat added behind its back"
        );
        assert_eq!(list[0].id, "b");
        assert_eq!(list[0].title, "B");
        assert!(load_index(&dir).unwrap().entries.contains_key("b"));
    }

    #[test]
    fn a_stale_index_never_resurrects_an_externally_removed_chat() {
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        let dir = chats_dir(tmp.path());
        write_chat_impl(
            vault.clone(),
            "a".into(),
            serde_json::json!({ "title": "A" }),
        )
        .unwrap();
        write_chat_impl(
            vault.clone(),
            "b".into(),
            serde_json::json!({ "title": "B" }),
        )
        .unwrap();
        list_chats_impl(vault.clone()).unwrap();

        std::fs::remove_file(dir.join("b.json")).unwrap();

        assert_eq!(ids(&list_chats_impl(vault).unwrap()), vec!["a"]);
        assert!(
            !load_index(&dir).unwrap().entries.contains_key("b"),
            "a removed chat's entry survived the rebuild"
        );
    }

    #[test]
    fn an_externally_edited_chat_is_reparsed() {
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        let dir = chats_dir(tmp.path());
        write_chat_impl(
            vault.clone(),
            "a".into(),
            serde_json::json!({ "title": "Old", "updatedAt": 1 }),
        )
        .unwrap();
        assert_eq!(list_chats_impl(vault.clone()).unwrap()[0].title, "Old");

        // Different length, so the stamp changes even on a coarse-mtime fs.
        write_external(
            &dir,
            "a",
            serde_json::json!({ "title": "A much newer title", "updatedAt": 2 }),
        );

        let list = list_chats_impl(vault).unwrap();
        assert_eq!(list[0].title, "A much newer title");
        assert_eq!(list[0].updated_at, 2);
    }

    #[test]
    fn an_entry_whose_stamp_mismatches_is_not_trusted() {
        // Simulate the worst stale index: an entry that claims a different
        // title for a file whose stamp no longer matches.
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        let dir = chats_dir(tmp.path());
        write_chat_impl(
            vault.clone(),
            "a".into(),
            serde_json::json!({ "title": "Real" }),
        )
        .unwrap();
        let mut index = load_index(&dir).unwrap();
        let entry = index.entries.get_mut("a").unwrap();
        entry.stamp.len += 1;
        entry.summary = CachedSummary {
            title: "Lie".into(),
            created_at: 0,
            updated_at: 0,
        };
        save_index(&dir, &index);

        assert_eq!(list_chats_impl(vault).unwrap()[0].title, "Real");
    }

    #[test]
    fn a_missing_or_corrupt_index_is_rebuilt() {
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        let dir = chats_dir(tmp.path());
        write_chat_impl(
            vault.clone(),
            "a".into(),
            serde_json::json!({ "title": "A" }),
        )
        .unwrap();
        write_chat_impl(
            vault.clone(),
            "b".into(),
            serde_json::json!({ "title": "B" }),
        )
        .unwrap();

        std::fs::write(dir.join(INDEX_FILE), b"{ torn").unwrap();
        assert_eq!(
            ids(&list_chats_impl(vault.clone()).unwrap()),
            vec!["a", "b"]
        );
        assert_eq!(
            load_index(&dir).unwrap().entries.len(),
            2,
            "corrupt index not rebuilt"
        );

        std::fs::remove_file(dir.join(INDEX_FILE)).unwrap();
        assert_eq!(
            ids(&list_chats_impl(vault.clone()).unwrap()),
            vec!["a", "b"]
        );
        assert_eq!(
            load_index(&dir).unwrap().entries.len(),
            2,
            "missing index not rebuilt"
        );

        // A future/past format is treated as missing, not misread.
        std::fs::write(dir.join(INDEX_FILE), br#"{"version":999,"entries":{}}"#).unwrap();
        assert_eq!(ids(&list_chats_impl(vault).unwrap()), vec!["a", "b"]);
        assert_eq!(load_index(&dir).unwrap().version, INDEX_VERSION);
    }

    #[test]
    fn write_and_delete_keep_the_index_current() {
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        let dir = chats_dir(tmp.path());
        write_chat_impl(
            vault.clone(),
            "a".into(),
            serde_json::json!({ "title": "A", "updatedAt": 5 }),
        )
        .unwrap();
        let entry = load_index(&dir).unwrap().entries["a"].clone();
        let on_disk = FileStamp::of(&std::fs::metadata(dir.join("a.json")).unwrap()).unwrap();
        assert_eq!(
            entry.stamp, on_disk,
            "the write recorded a stamp that isn't the file's"
        );
        assert_eq!(entry.summary.title, "A");

        delete_chat_impl(vault.clone(), "a".into()).unwrap();
        assert!(!load_index(&dir).unwrap().entries.contains_key("a"));
        assert!(list_chats_impl(vault).unwrap().is_empty());
    }

    #[test]
    fn an_unparseable_chat_stays_unlisted_with_or_without_the_index() {
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        let dir = chats_dir(tmp.path());
        write_chat_impl(
            vault.clone(),
            "ok".into(),
            serde_json::json!({ "title": "ok" }),
        )
        .unwrap();
        std::fs::write(dir.join("broken.json"), "not json").unwrap();
        // `title` with the wrong type also failed the old per-file parse.
        write_external(&dir, "typed", serde_json::json!({ "title": 7 }));

        assert_eq!(ids(&list_chats_impl(vault.clone()).unwrap()), vec!["ok"]);
        // Never cached as "not a chat" — re-parsed (and still skipped) on the
        // indexed path, without rewriting the index each time.
        let index = load_index(&dir).unwrap();
        assert!(!index.entries.contains_key("broken"));
        assert!(!index.entries.contains_key("typed"));
        let before = FileStamp::of(&std::fs::metadata(dir.join(INDEX_FILE)).unwrap());
        assert_eq!(ids(&list_chats_impl(vault.clone()).unwrap()), vec!["ok"]);
        let after = FileStamp::of(&std::fs::metadata(dir.join(INDEX_FILE)).unwrap());
        assert_eq!(
            before, after,
            "a broken transcript made every list rewrite the index"
        );

        // Fixed externally: it shows up.
        write_external(&dir, "broken", serde_json::json!({ "title": "fixed now" }));
        assert_eq!(ids(&list_chats_impl(vault).unwrap()), vec!["broken", "ok"]);
    }

    /// Regression: an unparseable transcript fixed IN PLACE with the same
    /// length and its mtime restored (`rsync --inplace -t` style) keeps its
    /// whole stamp — a cached "not a chat" would hide it forever.
    #[test]
    fn a_same_stamp_in_place_fix_is_never_hidden() {
        let tmp = tempdir().unwrap();
        let vault = tmp.path().to_string_lossy().to_string();
        let dir = chats_dir(tmp.path());
        std::fs::create_dir_all(&dir).unwrap();
        let bad = br#"{"title":"Hidden!",,"updatedAt":1}"#;
        let good = br#"{"title":"Hidden!", "updatedAt":1}"#;
        assert_eq!(bad.len(), good.len());
        let path = dir.join("h.json");
        std::fs::write(&path, bad).unwrap();
        let before = std::fs::metadata(&path).unwrap();
        assert!(list_chats_impl(vault.clone()).unwrap().is_empty());

        {
            let mut file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
            file.write_all(good).unwrap();
            file.set_modified(before.modified().unwrap()).unwrap();
        }
        assert_eq!(
            FileStamp::of(&before),
            FileStamp::of(&std::fs::metadata(&path).unwrap()),
            "precondition: the rewrite kept the file's stamp"
        );

        let list = list_chats_impl(vault).unwrap();
        assert_eq!(
            ids(&list),
            vec!["h"],
            "a valid chat was hidden by a cached negative"
        );
        assert_eq!(list[0].title, "Hidden!");
    }
}
