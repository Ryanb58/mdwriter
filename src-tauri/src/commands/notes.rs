use crate::commands::fs::TreeOptions;
use crate::errors::{AppError, Result};
use crate::state::{AppState, WindowState};
use ignore::{WalkBuilder, WalkState};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::State;

#[derive(Serialize, Debug)]
pub struct VaultNoteRecord {
    pub name: String,
    pub path: PathBuf,
    pub rel: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime: Option<i64>,
}

/// Async so the walk runs on the blocking pool, not the main thread. The
/// window's state is resolved before leaving the IPC task.
#[tauri::command]
pub async fn list_markdown_notes<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    state: State<'_, AppState>,
    root: PathBuf,
    options: Option<TreeOptions>,
) -> Result<Vec<VaultNoteRecord>> {
    let window_state = state.get_or_create(window.label());
    let options = options.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        list_markdown_notes_scoped(&window_state, root, options)
    })
    .await
    .map_err(|e| AppError::Io(format!("note listing task failed: {e}")))?
}

fn list_markdown_notes_scoped(
    window: &WindowState,
    root: PathBuf,
    options: TreeOptions,
) -> Result<Vec<VaultNoteRecord>> {
    // Validated against the *calling window's* vault, so window B can't list
    // window A's vault by passing A's root.
    let canonical = window.ensure_within_active_vault(&root)?;
    list_markdown_notes_impl(canonical, options)
}

fn list_markdown_notes_impl(
    root: PathBuf,
    options: TreeOptions,
) -> Result<Vec<VaultNoteRecord>> {
    // Unlike content search, the note list does NOT skip `node_modules/` or
    // `target/` (search's `is_skipped_dir`): notes in a folder that happens to
    // have one of those names would otherwise vanish from Cmd+P, the `[[`
    // popup and wikilink resolution while the tree still shows them (RTC-2).
    // Tradeoff: a vault holding a JS/Rust project now walks its dependency /
    // build tree here (names + metadata only, never contents; the walk is
    // parallel). Users who list those dirs in the vault's .gitignore and turn
    // on "hide gitignored" skip them via the rules below.
    //
    // Ignore rules come from the vault itself only — no .gitignore above the
    // vault root (`parents`) and no global excludes file (`git_global`) — so
    // they match the tree's notion of "gitignored" (RTC-5).
    let mut walker = WalkBuilder::new(&root);
    walker
        .standard_filters(false)
        .hidden(true)
        .git_ignore(options.hide_gitignored)
        .git_global(false)
        .git_exclude(options.hide_gitignored)
        .parents(false)
        .require_git(false);

    let notes = Mutex::new(Vec::new());
    walker.build_parallel().run(|| {
        let root = &root;
        let notes = &notes;
        Box::new(move |entry| {
            let Ok(entry) = entry else {
                return WalkState::Continue;
            };
            if !entry
                .file_type()
                .map(|kind| kind.is_file())
                .unwrap_or(false)
                || !is_markdown(entry.path())
            {
                return WalkState::Continue;
            }
            let path = entry.path().to_path_buf();
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            let name = path
                .file_stem()
                .and_then(|name| name.to_str())
                .unwrap_or_default()
                .to_string();
            // The walker's own metadata: no second path lookup per file.
            // Symlinks are never reached here (not followed, not `is_file`),
            // so this is the same answer `fs::metadata` gave.
            let mtime = entry.metadata().ok().and_then(|meta| mtime_secs(&meta));
            notes.lock().unwrap().push(VaultNoteRecord {
                name,
                mtime,
                path,
                rel,
            });
            WalkState::Continue
        })
    });

    // Parallel discovery order is arbitrary; the sort restores determinism.
    let mut notes = notes.into_inner().unwrap();
    notes.sort_by(|left, right| left.rel.cmp(&right.rel));
    Ok(notes)
}

fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| {
            extension.eq_ignore_ascii_case("md")
                || extension.eq_ignore_ascii_case("markdown")
        })
        .unwrap_or(false)
}

fn mtime_secs(meta: &std::fs::Metadata) -> Option<i64> {
    let modified = meta.modified().ok()?;
    let duration = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    i64::try_from(duration.as_secs()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::fs::TreeOptions;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn lists_markdown_notes_in_deterministic_relative_path_order() {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("nested")).unwrap();
        fs::create_dir(dir.path().join(".hidden")).unwrap();
        fs::write(dir.path().join("z.md"), "# Z").unwrap();
        fs::write(dir.path().join("A.MD"), "# A").unwrap();
        fs::write(dir.path().join("nested/b.markdown"), "# B").unwrap();
        fs::write(dir.path().join("nested/skip.txt"), "skip").unwrap();
        fs::write(dir.path().join(".hidden/secret.md"), "secret").unwrap();

        let notes = list_markdown_notes_impl(dir.path().to_path_buf(), TreeOptions::default())
            .unwrap();

        assert_eq!(
            notes.iter().map(|note| note.rel.as_str()).collect::<Vec<_>>(),
            vec!["A.MD", "nested/b.markdown", "z.md"]
        );
        assert!(notes.iter().all(|note| note.path.is_absolute()));
        assert!(notes.iter().all(|note| note.mtime.is_some()));
    }

    #[test]
    fn honors_gitignore_only_when_requested() {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("drafts")).unwrap();
        fs::write(dir.path().join(".gitignore"), "drafts/\n").unwrap();
        fs::write(dir.path().join("drafts/hidden.md"), "hidden").unwrap();
        fs::write(dir.path().join("visible.md"), "visible").unwrap();

        let visible = list_markdown_notes_impl(
            dir.path().to_path_buf(),
            TreeOptions { hide_gitignored: true, ..Default::default() },
        )
        .unwrap();
        let unfiltered = list_markdown_notes_impl(
            dir.path().to_path_buf(),
            TreeOptions::default(),
        )
        .unwrap();

        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].rel, "visible.md");
        assert_eq!(unfiltered.len(), 2);
    }

    #[test]
    fn scoped_listing_rejects_a_root_outside_the_active_vault() {
        let vault = tempdir().unwrap();
        let outside = tempdir().unwrap();
        fs::write(outside.path().join("secret.md"), "secret").unwrap();
        let state = AppState::default();
        state
            .get_or_create("main")
            .set_active_vault(Some(vault.path().canonicalize().unwrap()));

        let result = list_markdown_notes_scoped(
            &state.get_or_create("main"),
            outside.path().to_path_buf(),
            TreeOptions::default(),
        );

        assert!(matches!(result, Err(AppError::InvalidPath(_))));
    }

    #[test]
    fn scoped_listing_is_scoped_to_the_calling_window() {
        let vault_a = tempdir().unwrap();
        let vault_b = tempdir().unwrap();
        fs::write(vault_a.path().join("a.md"), "a").unwrap();
        fs::write(vault_b.path().join("b.md"), "b").unwrap();
        let state = AppState::default();
        state
            .get_or_create("a")
            .set_active_vault(Some(vault_a.path().canonicalize().unwrap()));
        state
            .get_or_create("b")
            .set_active_vault(Some(vault_b.path().canonicalize().unwrap()));

        let own = list_markdown_notes_scoped(
            &state.get_or_create("a"),
            vault_a.path().to_path_buf(),
            TreeOptions::default(),
        )
        .unwrap();
        let cross = list_markdown_notes_scoped(
            &state.get_or_create("b"),
            vault_a.path().to_path_buf(),
            TreeOptions::default(),
        );

        assert_eq!(own.len(), 1);
        assert_eq!(own[0].rel, "a.md");
        assert!(matches!(cross, Err(AppError::InvalidPath(_))));
    }

    // Inverted from the old `skips_node_modules_and_target_dirs`: the note
    // list must contain every note the tree shows, including ones under a
    // folder named `node_modules/` or `target/` (RTC-2). Content search still
    // skips those (search.rs tests).
    #[test]
    fn lists_notes_under_node_modules_and_target_dirs() {
        let dir = tempdir().unwrap();
        for nested in ["node_modules", "target", "nested/node_modules"] {
            fs::create_dir_all(dir.path().join(nested)).unwrap();
            fs::write(dir.path().join(nested).join("README.md"), "x").unwrap();
        }
        fs::write(dir.path().join("target.md"), "x").unwrap();

        let notes =
            list_markdown_notes_impl(dir.path().to_path_buf(), TreeOptions::default()).unwrap();

        assert_eq!(
            notes
                .iter()
                .map(|note| note.rel.as_str())
                .collect::<Vec<_>>(),
            vec![
                "nested/node_modules/README.md",
                "node_modules/README.md",
                "target.md",
                "target/README.md",
            ]
        );
    }

    #[test]
    fn hide_gitignored_can_still_drop_node_modules() {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("node_modules")).unwrap();
        fs::write(dir.path().join("node_modules/README.md"), "x").unwrap();
        fs::write(dir.path().join(".gitignore"), "node_modules/\n").unwrap();
        fs::write(dir.path().join("note.md"), "x").unwrap();

        let notes = list_markdown_notes_impl(
            dir.path().to_path_buf(),
            TreeOptions {
                hide_gitignored: true,
                ..Default::default()
            },
        )
        .unwrap();

        assert_eq!(
            notes
                .iter()
                .map(|note| note.rel.as_str())
                .collect::<Vec<_>>(),
            vec!["note.md"]
        );
    }

    // RTC-5: the tree only reads the vault's own .gitignore, so a .gitignore
    // ABOVE the vault root must not hide notes from the note list either.
    #[test]
    fn ignores_gitignore_files_above_the_vault_root() {
        let outer = tempdir().unwrap();
        fs::write(outer.path().join(".gitignore"), "*.md\n").unwrap();
        let vault = outer.path().join("vault");
        fs::create_dir(&vault).unwrap();
        fs::write(vault.join("note.md"), "x").unwrap();

        let notes = list_markdown_notes_impl(
            vault,
            TreeOptions {
                hide_gitignored: true,
                ..Default::default()
            },
        )
        .unwrap();

        assert_eq!(
            notes
                .iter()
                .map(|note| note.rel.as_str())
                .collect::<Vec<_>>(),
            vec!["note.md"]
        );
    }

    #[test]
    fn parallel_listing_is_complete_and_ordered() {
        let dir = tempdir().unwrap();
        let mut expected = Vec::new();
        for d in 0..8 {
            fs::create_dir(dir.path().join(format!("d{d}"))).unwrap();
            for f in 0..25 {
                let rel = format!("d{d}/n{f:02}.md");
                fs::write(dir.path().join(&rel), "x").unwrap();
                expected.push(rel);
            }
        }
        expected.sort();

        for _ in 0..3 {
            let notes =
                list_markdown_notes_impl(dir.path().to_path_buf(), TreeOptions::default()).unwrap();
            assert_eq!(
                notes
                    .iter()
                    .map(|note| note.rel.clone())
                    .collect::<Vec<_>>(),
                expected
            );
            assert!(notes.iter().all(|note| note.mtime.is_some()));
        }
    }

    #[cfg(unix)]
    #[test]
    fn scoped_listing_rejects_a_symlink_out_of_the_vault() {
        let vault = tempdir().unwrap();
        let outside = tempdir().unwrap();
        fs::write(outside.path().join("secret.md"), "secret").unwrap();
        std::os::unix::fs::symlink(outside.path(), vault.path().join("link")).unwrap();
        let state = AppState::default();
        let window = state.get_or_create("main");
        window.set_active_vault(Some(vault.path().canonicalize().unwrap()));

        assert!(matches!(
            list_markdown_notes_scoped(&window, vault.path().join("link"), TreeOptions::default()),
            Err(AppError::InvalidPath(_))
        ));
        // And the walk of the vault itself doesn't follow the link out.
        let own =
            list_markdown_notes_scoped(&window, vault.path().to_path_buf(), TreeOptions::default())
                .unwrap();
        assert!(own.is_empty());
    }
}
