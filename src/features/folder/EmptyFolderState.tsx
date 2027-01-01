import { useFolderPicker } from "./useFolderPicker"
import { errorText, showToast } from "../../lib/toast"
import { useState } from "react"
import { isMacPlatform } from "../editor/useEditorMode"

export function EmptyFolderState() {
  const pick = useFolderPicker()
  const [opening, setOpening] = useState(false)
  const modifier = isMacPlatform() ? "⌘" : "Ctrl+"
  async function chooseFolder() {
    setOpening(true)
    try {
      await pick()
    } catch (error) {
      showToast(`Couldn't open folder: ${errorText(error)}`, { kind: "error" })
    } finally {
      setOpening(false)
    }
  }
  return (
    <div className="flex h-screen w-full items-center justify-center bg-bg text-text">
      <div className="max-w-md px-8">
        <div className="text-[11px] uppercase tracking-[0.18em] text-text-subtle mb-6">mdwriter</div>
        <h1 className="text-2xl font-semibold tracking-tight leading-tight mb-3">
          Open a folder to start writing.
        </h1>
        <p className="text-text-muted leading-relaxed mb-8">
          Pick any folder of markdown files. mdwriter reads them in place and
          remembers it for next time.
        </p>
        <button
          onClick={chooseFolder}
          disabled={opening}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-md bg-accent text-accent-fg font-medium text-sm hover:opacity-90 transition-opacity"
        >
          {opening ? "Opening…" : "Choose folder…"}
        </button>
        <div className="mt-10 text-xs text-text-subtle">
          <span className="font-mono">{modifier}P</span> to jump between files ·
          <span className="font-mono ml-2">{modifier}N</span> for a new note ·
          <span className="font-mono ml-2">{modifier}E</span> for raw markdown
        </div>
      </div>
    </div>
  )
}
