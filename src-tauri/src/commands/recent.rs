//! Recently-opened folders.
//!
//! Deliberately **not** window-scoped: the recents list is one per user, shared
//! by every window, and the two commands below take no path that could be aimed
//! at another window's vault (`get` reads the shared list, `push` prepends the
//! folder the user just picked). Windows are meant to see each other's history
//! here — it is also what lets "open a folder already open elsewhere" focus the
//! window that has it (reference behavior S1.5).
//!
//! Two windows opening a vault at the same moment both read-modify-write
//! `recent.json`. `push_recent_at` serializes that under a process-wide lock
//! and replaces the file atomically (temp file + rename in the same
//! directory), so neither a lost update nor a torn, half-written file can
//! reset the list.

use super::fs::run_blocking;
use crate::errors::Result;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

/// Serializes every read-modify-write of `recent.json` in this process. All
/// windows live in one process, so this is what closes the lost-update race.
static RECENT_LOCK: Mutex<()> = Mutex::new(());

const RECENT_FILENAME: &str = "recent.json";
const MAX_RECENT: usize = 10;

fn recent_path(app: &tauri::AppHandle) -> Result<PathBuf> {
    let dir = app.path().app_config_dir()
        .map_err(|e| crate::errors::AppError::Io(e.to_string()))?;
    std::fs::create_dir_all(&dir)?;
    Ok(dir.join(RECENT_FILENAME))
}

fn load(path: &std::path::Path) -> Vec<String> {
    match std::fs::read_to_string(path) {
        Ok(s) => serde_json::from_str(&s).unwrap_or_else(|e| {
            // A corrupt file (partial write, manual edit) resets the list —
            // leave a trace so the vanished history is explainable.
            log::warn!("recent.json unreadable, resetting: {e}");
            Vec::new()
        }),
        Err(e) => {
            if e.kind() != std::io::ErrorKind::NotFound {
                log::warn!("failed to read recent.json: {e}");
            }
            Vec::new()
        }
    }
}

/// Replace `path` atomically: write a temp file in the same directory, flush
/// it to disk, then rename over the target. A reader (or a crash) sees either
/// the old list or the new one, never a truncated file that `load` would treat
/// as corrupt and reset.
fn save(path: &Path, list: &[String]) -> Result<()> {
    let json = serde_json::to_string_pretty(list)
        .map_err(|e| crate::errors::AppError::Io(e.to_string()))?;
    let dir = path
        .parent()
        .ok_or_else(|| crate::errors::AppError::InvalidPath(path.display().to_string()))?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)
        .map_err(|e| crate::errors::AppError::Io(format!("tempfile: {e}")))?;
    tmp.write_all(json.as_bytes())?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)
        .map_err(|e| crate::errors::AppError::Io(format!("persist: {}", e.error)))?;
    Ok(())
}

/// Prepend `folder` to the list stored at `path`, under `RECENT_LOCK`.
fn push_recent_at(path: &Path, folder: String) -> Result<()> {
    // A poisoned lock only means another push panicked; the file is still
    // whole (atomic replace), so carry on.
    let _held = RECENT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let updated = push(load(path), folder);
    save(path, &updated)
}

fn push(mut list: Vec<String>, folder: String) -> Vec<String> {
    list.retain(|p| p != &folder);
    list.insert(0, folder);
    list.truncate(MAX_RECENT);
    list
}

/// Async + blocking pool: the `is_dir` probe below stats every remembered
/// folder, and a dead network mount in the list can stall that for seconds —
/// which used to freeze launch, since this is one of the first startup calls.
#[tauri::command]
pub async fn get_recent_folders(app: tauri::AppHandle) -> Result<Vec<String>> {
    run_blocking(move || {
        let path = recent_path(&app)?;
        // No lock needed: `save` replaces the file atomically, so a read sees
        // a complete old or new list.
        let mut list = load(&path);
        list.retain(|p| std::path::Path::new(p).is_dir());
        Ok(list)
    })
    .await
}

#[tauri::command]
pub async fn push_recent_folder(app: tauri::AppHandle, folder: String) -> Result<()> {
    run_blocking(move || {
        let path = recent_path(&app)?;
        push_recent_at(&path, folder)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::{load, push, push_recent_at};

    #[test]
    fn concurrent_pushes_leave_valid_json_with_no_lost_updates() {
        // Two windows opening vaults at once used to race an unlocked
        // read-modify-write plus a non-atomic `fs::write`: one push could
        // vanish, or a reader could catch a truncated file and reset the list.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("recent.json");
        const N: usize = 8; // <= MAX_RECENT so every push must survive.

        for round in 0..16 {
            let _ = std::fs::remove_file(&path);
            let handles: Vec<_> = (0..N)
                .map(|i| {
                    let path = path.clone();
                    std::thread::spawn(move || push_recent_at(&path, format!("/v/{i}")).unwrap())
                })
                .collect();
            for h in handles {
                h.join().unwrap();
            }

            let raw = std::fs::read_to_string(&path).unwrap();
            let list: Vec<String> = serde_json::from_str(&raw)
                .unwrap_or_else(|e| panic!("round {round}: invalid JSON {e}: {raw}"));
            let mut sorted = list.clone();
            sorted.sort();
            let mut expected: Vec<String> = (0..N).map(|i| format!("/v/{i}")).collect();
            expected.sort();
            assert_eq!(sorted, expected, "round {round}: lost update");
            assert_eq!(load(&path), list);
        }

        // Only recent.json remains: no temp files left behind.
        let names: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names, vec![std::ffi::OsString::from("recent.json")]);
    }

    #[test]
    fn push_puts_new_at_front() {
        let result = push(vec!["a".into(), "b".into()], "c".into());
        assert_eq!(result, vec!["c", "a", "b"]);
    }

    #[test]
    fn push_dedupes() {
        let result = push(vec!["a".into(), "b".into(), "a".into()], "a".into());
        assert_eq!(result, vec!["a", "b"]);
    }

    #[test]
    fn push_caps_at_ten() {
        let mut list: Vec<String> = (0..10).map(|i| i.to_string()).collect();
        list = push(list, "new".into());
        assert_eq!(list.len(), 10);
        assert_eq!(list[0], "new");
    }
}
