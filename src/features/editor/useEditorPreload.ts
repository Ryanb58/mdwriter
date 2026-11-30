import { useEffect } from "react"
import { useStore } from "../../lib/store"

export type EditorPreloaders = {
  block: () => Promise<unknown>
  raw: () => Promise<unknown>
}

const defaultPreloaders: EditorPreloaders = {
  block: () => import("./BlockEditor"),
  raw: () => import("./RawEditor"),
}

/**
 * Warm the lazy editor chunk the user is about to need, without putting it
 * on the startup critical path:
 *
 * - Nothing loads while there's no vault (empty state / picker) or while
 *   startup restore is still deciding — those screens never show an editor.
 * - Once a vault is open, the *preferred* editor is imported when the
 *   browser is idle: RawEditor (CodeMirror) for raw users, BlockEditor
 *   (BlockNote + Shiki core) otherwise.
 *
 * `import()` is memoised by the module loader, so re-running is free.
 */
export function useEditorPreload(preloaders: EditorPreloaders = defaultPreloaders) {
  const rootPath = useStore((s) => s.rootPath)
  const startupRestoring = useStore((s) => s.startupRestoring)
  const preferredEditorMode = useStore((s) => s.preferredEditorMode)

  useEffect(() => {
    if (!rootPath || startupRestoring) return
    const load = preferredEditorMode === "raw" ? preloaders.raw : preloaders.block
    return whenIdle(() => {
      load().catch(() => {
        /* the real lazy() import will retry and surface errors */
      })
    })
  }, [rootPath, startupRestoring, preferredEditorMode, preloaders])
}

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
  cancelIdleCallback?: (handle: number) => void
}

function whenIdle(cb: () => void): () => void {
  const w = window as IdleWindow
  if (typeof w.requestIdleCallback === "function") {
    const handle = w.requestIdleCallback(cb, { timeout: 2000 })
    return () => w.cancelIdleCallback?.(handle)
  }
  // WKWebView (macOS) has no requestIdleCallback.
  const handle = window.setTimeout(cb, 200)
  return () => window.clearTimeout(handle)
}
