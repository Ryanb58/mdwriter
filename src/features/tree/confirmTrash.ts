import { basename } from "../../lib/paths"
import { errorText, showToast } from "../../lib/toast"
import { requestConfirm } from "./dndPrompts"
import { useTreeActions } from "./useTreeActions"

/**
 * Ask (in the app's own modal, not window.confirm) before trashing, then trash.
 * Failures surface as a toast instead of vanishing into the console.
 */
export async function confirmAndTrash(paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return
  const single = paths.length === 1
  const ok = await requestConfirm({
    title: single ? "Move to Trash" : "Move items to Trash",
    message: single
      ? `Move "${basename(paths[0])}" to trash?`
      : `Move ${paths.length} items to trash?`,
    confirmLabel: "Move to Trash",
    cancelLabel: "Cancel",
    details: single ? undefined : paths.map(basename),
  })
  if (!ok) return
  const actions = useTreeActions()
  try {
    await (single ? actions.trash(paths[0]) : actions.trashMany(paths))
  } catch (error) {
    showToast(`Couldn't move to trash: ${errorText(error)}`, { kind: "error" })
  }
}
