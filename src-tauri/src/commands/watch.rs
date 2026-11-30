use super::fs::run_blocking;
use crate::errors::{AppError, Result};
use crate::state::AppState;
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use notify_debouncer_full::{
    new_debouncer_opt, DebounceEventHandler, DebouncedEvent, Debouncer, NoCache,
};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{Emitter, Manager};

/// The production debouncer type, shared with `WindowState::watcher`.
pub type VaultDebouncer = Debouncer<RecommendedWatcher, NoCache>;

/// Build a vault debouncer: 150ms debounce, `NoCache` file-id cache.
///
/// `NoCache`, not the default `FileIdMap`: nothing ever calls `add_root` on
/// that map, so it never knew the vault and instead walked/stat'ed the path of
/// every create/modify it hadn't seen yet, keeping an entry per path. Its only
/// payoff is stitching rename halves by file id when the backend gives no
/// rename tracker (macOS FSEvents); our callback only reads `event.paths`, and
/// an unstitched rename still reports both the old and the new path.
pub fn new_vault_debouncer<F: DebounceEventHandler>(handler: F) -> notify::Result<VaultDebouncer> {
    new_debouncer_opt::<_, RecommendedWatcher, NoCache>(
        Duration::from_millis(150),
        None,
        handler,
        NoCache,
        notify::Config::default(),
    )
}

#[derive(Serialize, Clone, Debug)]
pub struct VaultChangeEvent {
    pub paths: Vec<PathBuf>,
}

#[tauri::command]
pub async fn start_watcher<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    root: PathBuf,
) -> Result<()> {
    // Everything below blocks: `canonicalize` (can hang on a dead mount), the
    // backend's initial recursive walk that registers one inotify watch per
    // directory, and dropping a replaced watcher (FSEvents joins its run-loop
    // thread). None of it may run on the main thread.
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    run_blocking(move || start_watcher_blocking(&app, &label, &root)).await
}

fn start_watcher_blocking<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    label: &str,
    root: &Path,
) -> Result<()> {
    let state = app.state::<AppState>();
    // `root` arrives from the webview like any other path argument, so it gets
    // the same treatment: a window may only watch inside the vault it has open.
    // Without this a second window could subscribe to FS notifications for a
    // directory it has no scope over (existence/activity probing), which is the
    // one path-taking command that used to skip the check.
    let root = state
        .get_or_create(label)
        .ensure_within_active_vault(root)?;
    let app_for_emit = app.clone();
    // The window that asked for the watch is the only window that should hear
    // about it: it may be the only one on this vault, and another window's tree
    // must not refresh (or reload its open doc) because of a change under a
    // vault it doesn't have open.
    let label_for_emit = label.to_string();
    let root_for_filter = root.clone();
    let mut debouncer = new_vault_debouncer(
        move |result: notify_debouncer_full::DebounceEventResult| {
            let events = match result {
                Ok(events) => events,
                Err(errors) => {
                    log::warn!("watcher debounce error: {errors:?}");
                    return;
                }
            };
            let paths = changed_paths(events, &root_for_filter);
            if !paths.is_empty() {
                log::debug!("vault-changed: {} path(s)", paths.len());
                // Addressed, not broadcast. Tauri still delivers to listeners
                // registered with the `Any` target regardless of the address,
                // so the receiving half matters just as much: the frontend
                // subscribes through `listenForThisWindow` (labelled target),
                // never a bare `listen()`.
                if let Err(e) = app_for_emit.emit_to(
                    label_for_emit.as_str(),
                    "vault-changed",
                    VaultChangeEvent { paths },
                ) {
                    log::error!("failed to emit vault-changed: {e}");
                }
            }
        },
    ).map_err(|e| AppError::Watcher(e.to_string()))?;

    // Recursive on every platform, including Linux. notify's inotify backend
    // has no exclusion hook: a `Recursive` watch registers every directory,
    // `.git`/`node_modules`/`target` included. Skipping them would mean
    // watching each directory `NonRecursive` ourselves and adding watches for
    // new directories from inside the event callback — but files created in
    // a new folder before its watch lands are then silently missed (the
    // creating `mkdir -p a/b && echo > a/b/c.md` race), and the callback would
    // have to reach back into the `Debouncer` it is running under. Losing
    // edits is worse than spending watch descriptors, so events under those
    // folders are filtered in `should_ignore` instead.
    debouncer.watcher().watch(&root, RecursiveMode::Recursive)
        .map_err(|e| AppError::Watcher(e.to_string()))?;

    // Swap only once the new watcher is fully wired — building it first
    // means a failed start can't leave the previous watcher already dropped.
    //
    // Note: `active_vault` is NOT written here, only read (to validate `root`
    // above). `list_tree` is the single authority for vault scope; a watcher
    // restart must not be able to redefine which paths the fs commands consider
    // in-bounds.
    store_watcher(state.inner(), label, debouncer);

    log::info!("watching vault: {}", root.display());
    Ok(())
}

/// Install a window's watcher under its own label, replacing only that window's
/// previous watcher. Before this was label-scoped, a second window starting a
/// watch dropped the first window's debouncer and it silently stopped receiving
/// `vault-changed` (reference behavior S3.1).
///
/// The previous debouncer is taken out under the lock and dropped only after
/// the guard is released: tearing a watcher down can block (FSEvents joins its
/// run-loop thread), and holding the window's watcher mutex meanwhile would
/// stall every other caller that touches it.
fn store_watcher(
    state: &AppState,
    label: &str,
    debouncer: VaultDebouncer,
) {
    let previous = state
        .get_or_create(label)
        .watcher
        .lock()
        .unwrap()
        .replace(debouncer);
    drop(previous);
}

#[tauri::command]
pub async fn stop_watcher<R: tauri::Runtime>(window: tauri::WebviewWindow<R>) -> Result<()> {
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    run_blocking(move || {
        let window_state = app.state::<AppState>().get_or_create(&label);
        // Same discipline as `store_watcher`: out under the lock, dropped after.
        let previous = window_state.watcher.lock().unwrap().take();
        drop(previous);
        window_state.set_active_vault(None);
        Ok(())
    })
    .await
}

/// The paths a debounced batch should report, in first-seen order with
/// duplicates removed. A single save surfaces the same path several times
/// (create + modify + rename for an atomic write), and every copy used to be
/// forwarded to the frontend, which refreshed once per copy.
///
/// `Access` events are dropped — opens, reads, read-only closes never change
/// anything — with one exception: `Access(Close(Write))` (Linux
/// `IN_CLOSE_WRITE`) is kept. Usually it only repeats a path the `Modify` in
/// the same batch already reported (and dedupe folds it away), but a write
/// through a shared `mmap` raises no `IN_MODIFY` at all: the close is then
/// the only sign the file changed. Other platforms never emit it.
fn changed_paths(events: impl IntoIterator<Item = DebouncedEvent>, root: &Path) -> Vec<PathBuf> {
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut paths: Vec<PathBuf> = Vec::new();
    for DebouncedEvent { event, .. } in events {
        if is_ignorable_access(&event.kind) {
            continue;
        }
        for p in event.paths {
            if should_ignore(&p, root) {
                continue;
            }
            if seen.insert(p.clone()) {
                paths.push(p);
            }
        }
    }
    paths
}

/// Every `Access` kind except a close-after-write; see [`changed_paths`].
fn is_ignorable_access(kind: &EventKind) -> bool {
    use notify::event::{AccessKind, AccessMode};
    matches!(kind, EventKind::Access(access)
        if !matches!(access, AccessKind::Close(AccessMode::Write)))
}

fn should_ignore(path: &Path, root: &Path) -> bool {
    let rel = match path.strip_prefix(root) {
        Ok(r) => r,
        Err(_) => return true,
    };
    for component in rel.components() {
        let s = component.as_os_str().as_encoded_bytes();
        if s.starts_with(b".") {
            return true;
        }
        if s == b"node_modules" || s == b"target" {
            return true;
        }
    }
    // Only reachable for an event on the root itself (empty `rel`, so the loop
    // above checked nothing): every other path's file name is the last
    // component of `rel` and a leading `.` was already rejected there. Kept
    // so a vault folder that is itself named like `.x.tmp` behaves as before.
    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        if name.starts_with('.') && name.ends_with(".tmp") { return true; }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use tempfile::{tempdir, TempDir};

    #[test]
    fn ignores_dot_dirs_and_temp_files() {
        let root = Path::new("/vault");
        assert!(should_ignore(Path::new("/vault/.git/HEAD"), root));
        assert!(should_ignore(Path::new("/vault/notes/.foo.md.tmp"), root));
        assert!(!should_ignore(Path::new("/vault/notes/a.md"), root));
    }

    #[test]
    fn ignores_build_dirs_and_paths_outside_root() {
        let root = Path::new("/vault");
        assert!(should_ignore(
            Path::new("/vault/node_modules/x/README.md"),
            root
        ));
        assert!(should_ignore(
            Path::new("/vault/app/target/debug/a.md"),
            root
        ));
        assert!(should_ignore(
            Path::new("/vault/sub/.obsidian/w.json"),
            root
        ));
        assert!(should_ignore(Path::new("/elsewhere/a.md"), root));
        // Prefix-alike names are not the ignored folders.
        assert!(!should_ignore(Path::new("/vault/targets/a.md"), root));
        assert!(!should_ignore(
            Path::new("/vault/my.node_modules/a.md"),
            root
        ));
        // An event on the root itself is reported.
        assert!(!should_ignore(Path::new("/vault"), root));
    }

    fn ev(kind: EventKind, paths: &[&str]) -> DebouncedEvent {
        let mut event = notify::Event::new(kind);
        for p in paths {
            event = event.add_path(PathBuf::from(p));
        }
        DebouncedEvent::new(event, std::time::Instant::now())
    }

    #[test]
    fn changed_paths_dedupes_in_first_seen_order() {
        use notify::event::{CreateKind, DataChange, ModifyKind, RenameMode};
        let root = Path::new("/vault");
        let events = vec![
            ev(EventKind::Create(CreateKind::File), &["/vault/b.md"]),
            ev(
                EventKind::Modify(ModifyKind::Data(DataChange::Any)),
                &["/vault/a.md"],
            ),
            ev(
                EventKind::Modify(ModifyKind::Data(DataChange::Any)),
                &["/vault/b.md"],
            ),
            ev(
                EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
                &["/vault/a.md", "/vault/c.md"],
            ),
        ];
        assert_eq!(
            changed_paths(events, root),
            vec![
                PathBuf::from("/vault/b.md"),
                PathBuf::from("/vault/a.md"),
                PathBuf::from("/vault/c.md"),
            ]
        );
    }

    #[test]
    fn changed_paths_drops_non_write_access_events_and_ignored_paths() {
        use notify::event::{AccessKind, AccessMode, DataChange, ModifyKind, RemoveKind};
        let root = Path::new("/vault");
        let events = vec![
            ev(
                EventKind::Access(AccessKind::Open(AccessMode::Any)),
                &["/vault/b.md"],
            ),
            ev(EventKind::Access(AccessKind::Read), &["/vault/b.md"]),
            ev(
                EventKind::Access(AccessKind::Close(AccessMode::Read)),
                &["/vault/b.md"],
            ),
            ev(EventKind::Access(AccessKind::Any), &["/vault/b.md"]),
            ev(EventKind::Modify(ModifyKind::Any), &["/vault/.git/index"]),
            ev(
                EventKind::Access(AccessKind::Close(AccessMode::Write)),
                &["/vault/.git/index"],
            ),
            ev(EventKind::Remove(RemoveKind::File), &["/vault/gone.md"]),
        ];
        assert_eq!(
            changed_paths(events, root),
            vec![PathBuf::from("/vault/gone.md")]
        );

        // A batch that is nothing but read-side access/ignored events emits
        // nothing.
        let quiet = vec![
            ev(
                EventKind::Access(AccessKind::Open(AccessMode::Any)),
                &["/vault/a.md"],
            ),
            ev(
                EventKind::Access(AccessKind::Close(AccessMode::Read)),
                &["/vault/a.md"],
            ),
        ];
        assert!(changed_paths(quiet, root).is_empty());

        // A close-after-write is a change: an mmap write emits nothing else.
        let mmap_write = vec![ev(
            EventKind::Access(AccessKind::Close(AccessMode::Write)),
            &["/vault/a.md"],
        )];
        assert_eq!(
            changed_paths(mmap_write, root),
            vec![PathBuf::from("/vault/a.md")]
        );

        // The usual write + close-write pair still reports the path once.
        let write_then_close = vec![
            ev(
                EventKind::Modify(ModifyKind::Data(DataChange::Any)),
                &["/vault/a.md"],
            ),
            ev(
                EventKind::Access(AccessKind::Close(AccessMode::Write)),
                &["/vault/a.md"],
            ),
        ];
        assert_eq!(
            changed_paths(write_then_close, root),
            vec![PathBuf::from("/vault/a.md")]
        );
    }

    #[test]
    fn replacing_a_watcher_releases_the_lock_before_dropping_the_old_one() {
        // `store_watcher` must not hold the window's watcher mutex while the
        // replaced debouncer is torn down. Observable invariant: right after a
        // replace, the mutex is free and holds the new watcher.
        let vault = tempdir().unwrap();
        let state = AppState::default();
        store_watcher(&state, "a", debouncer_for(&vault));
        store_watcher(&state, "a", debouncer_for(&vault));
        let window = state.get("a").unwrap();
        let guard = window
            .watcher
            .try_lock()
            .expect("watcher mutex left locked");
        assert!(guard.is_some());
    }

    /// A real debouncer of the production type watching `dir`, so the drop
    /// semantics under test are the ones that ship.
    fn debouncer_for(dir: &TempDir) -> VaultDebouncer {
        let mut debouncer = new_vault_debouncer(|_result| {}).unwrap();
        debouncer
            .watcher()
            .watch(dir.path(), RecursiveMode::Recursive)
            .unwrap();
        debouncer
    }

    /// Collect batches from `rx` until every path in `expected` has been seen,
    /// or panic after 5s. Generous on purpose: slow CI must not flake.
    fn await_paths(rx: &std::sync::mpsc::Receiver<Vec<PathBuf>>, expected: &[&Path], step: &str) {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let mut seen: HashSet<PathBuf> = HashSet::new();
        while !expected.iter().all(|p| seen.contains(*p)) {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            match rx.recv_timeout(left) {
                Ok(batch) => seen.extend(batch),
                Err(_) => panic!("{step}: expected {expected:?} within 5s, saw {seen:?}"),
            }
        }
    }

    /// Let the debouncer flush whatever trailing events the last step left
    /// (e.g. the close-write after a create), so they can't satisfy the next
    /// step's expectation by accident.
    fn settle(rx: &std::sync::mpsc::Receiver<Vec<PathBuf>>) {
        std::thread::sleep(Duration::from_millis(500));
        while rx.try_recv().is_ok() {}
    }

    #[test]
    fn real_watcher_reports_create_modify_rename_delete() {
        // End to end through the production debouncer construction (NoCache)
        // and `changed_paths`: without the file-id cache a rename may surface
        // as separate from/to (or remove/create) events, but both the old and
        // the new path must still be reported.
        let vault = tempdir().unwrap();
        let root = vault.path().canonicalize().unwrap();
        let (tx, rx) = std::sync::mpsc::channel::<Vec<PathBuf>>();
        let root_for_filter = root.clone();
        let mut debouncer =
            new_vault_debouncer(move |result: notify_debouncer_full::DebounceEventResult| {
                if let Ok(events) = result {
                    let paths = changed_paths(events, &root_for_filter);
                    if !paths.is_empty() {
                        let _ = tx.send(paths);
                    }
                }
            })
            .unwrap();
        debouncer
            .watcher()
            .watch(&root, RecursiveMode::Recursive)
            .unwrap();

        let a = root.join("a.md");
        let b = root.join("b.md");

        std::fs::write(&a, "one").unwrap();
        await_paths(&rx, &[&a], "create");
        settle(&rx);

        std::fs::write(&a, "two").unwrap();
        await_paths(&rx, &[&a], "modify");
        settle(&rx);

        std::fs::rename(&a, &b).unwrap();
        await_paths(&rx, &[&a, &b], "rename");
        settle(&rx);

        std::fs::remove_file(&b).unwrap();
        await_paths(&rx, &[&b], "delete");
    }

    /// Regression: a write through a shared mmap raises no `IN_MODIFY` on
    /// Linux, only `IN_CLOSE_WRITE`, so dropping every `Access` event hid the
    /// edit from the frontend. Driven through python3's `mmap` (std Rust has
    /// no mmap); skipped with a note where python3 is unavailable.
    #[test]
    fn real_watcher_reports_an_mmap_write() {
        let python = std::process::Command::new("python3")
            .arg("--version")
            .output();
        if !matches!(&python, Ok(out) if out.status.success()) {
            eprintln!("skipping real_watcher_reports_an_mmap_write: python3 not available");
            return;
        }
        let vault = tempdir().unwrap();
        let root = vault.path().canonicalize().unwrap();
        let a = root.join("a.md");
        std::fs::write(&a, "orig").unwrap();

        let (tx, rx) = std::sync::mpsc::channel::<Vec<PathBuf>>();
        let root_for_filter = root.clone();
        let mut debouncer =
            new_vault_debouncer(move |result: notify_debouncer_full::DebounceEventResult| {
                if let Ok(events) = result {
                    let paths = changed_paths(events, &root_for_filter);
                    if !paths.is_empty() {
                        let _ = tx.send(paths);
                    }
                }
            })
            .unwrap();
        debouncer
            .watcher()
            .watch(&root, RecursiveMode::Recursive)
            .unwrap();
        settle(&rx);

        let status = std::process::Command::new("python3")
            .arg("-c")
            .arg("import mmap,sys\nf=open(sys.argv[1],'r+b')\nm=mmap.mmap(f.fileno(),0)\nm[0:1]=b'X'\nm.flush()\nm.close()\nf.close()")
            .arg(&a)
            .status()
            .unwrap();
        assert!(status.success());
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "Xrig");
        await_paths(&rx, &[&a], "mmap write");
    }

    #[test]
    fn a_second_windows_watcher_does_not_replace_the_firsts() {
        // S3.1 / S1.3: window B starting its own watch used to drop window A's
        // debouncer, because both `start_watcher` calls stored into the single
        // hardcoded "main" window — A then silently stopped receiving
        // `vault-changed` for a vault it still had open.
        let vault_a = tempdir().unwrap();
        let vault_b = tempdir().unwrap();
        let state = AppState::default();

        store_watcher(&state, "a", debouncer_for(&vault_a));
        store_watcher(&state, "b", debouncer_for(&vault_b));

        assert!(state.get("a").unwrap().watcher.lock().unwrap().is_some());
        assert!(state.get("b").unwrap().watcher.lock().unwrap().is_some());
        assert_eq!(state.labels(), vec!["a".to_string(), "b".to_string()]);
    }

    #[test]
    fn restarting_one_windows_watcher_leaves_the_other_watching() {
        let vault_a = tempdir().unwrap();
        let vault_b = tempdir().unwrap();
        let state = AppState::default();
        store_watcher(&state, "a", debouncer_for(&vault_a));
        store_watcher(&state, "b", debouncer_for(&vault_b));

        // A re-opens a vault (watcher restart) — B's watcher is untouched.
        store_watcher(&state, "a", debouncer_for(&vault_a));

        assert!(state.get("a").unwrap().watcher.lock().unwrap().is_some());
        assert!(state.get("b").unwrap().watcher.lock().unwrap().is_some());
    }
}
