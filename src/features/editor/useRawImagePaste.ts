import { useEffect } from "react"
import type { EditorView } from "@codemirror/view"
import { useStore } from "../../lib/store"
import { showToast, errorText } from "../../lib/toast"
import {
  saveImage,
  mimeToExt,
  guessMimeFromName,
  readClipboardImageAsPng,
  encodeMarkdownUrl,
} from "../../lib/imagePaste"

function isImageFile(f: File): boolean {
  return Boolean(mimeToExt(f.type) || guessMimeFromName(f.name))
}

function firstImageFromFiles(files: FileList | null): File | null {
  if (!files) return null
  for (const f of Array.from(files)) {
    if (isImageFile(f)) return f
  }
  return null
}

function firstImageFromItems(items: DataTransferItemList | null): File | null {
  if (!items) return null
  for (const item of Array.from(items)) {
    if (item.kind === "file") {
      const f = item.getAsFile()
      if (f && isImageFile(f)) return f
    }
  }
  return null
}

async function insertImageBytes(
  view: EditorView,
  readBytes: () => Promise<Uint8Array | null>,
  mime: string,
): Promise<void> {
  const { rootPath, openDoc, settings, docRev } = useStore.getState()
  if (!rootPath || !openDoc) return
  // Capture the destination before the first await, including clipboard
  // and File reads. The same CodeMirror view is reused across notes.
  const bytes = await readBytes()
  if (!bytes || !view.dom.isConnected || useStore.getState().docRev !== docRev) return
  const result = await saveImage({
    bytes,
    mime,
    vaultRoot: rootPath,
    docPath: openDoc.path,
    location: settings.imagesLocation,
    template: settings.imageFilenameTemplate,
  })
  console.debug("[paste] image saved", {
    relativePath: result.relativePath,
    absolutePath: result.absolutePath,
  })
  // The raw view survives buffer swaps (it gets a fresh state on docRev
  // change), so a save that finishes after the user switched notes or the
  // note was reloaded must not land in the new buffer. The image stays on
  // disk; only the link insertion is dropped. Renames keep `docRev` (same
  // buffer, same folder), so an auto-rename mid-save still inserts.
  if (!view.dom.isConnected || useStore.getState().docRev !== docRev) {
    console.debug("[paste] buffer changed during save; skipping insertion")
    return
  }
  const insert = `![](${encodeMarkdownUrl(result.relativePath)})`
  const { from, to } = view.state.selection.main
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
  })
}

async function insertImage(view: EditorView, file: File): Promise<void> {
  const mime = file.type || guessMimeFromName(file.name) || "application/octet-stream"
  await insertImageBytes(view, async () => new Uint8Array(await file.arrayBuffer()), mime)
}

export function useRawImagePaste(
  viewRef: React.MutableRefObject<EditorView | null>,
): void {
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const host = view.dom

    function onPaste(e: ClipboardEvent) {
      const cd = e.clipboardData
      const file = firstImageFromItems(cd?.items ?? null) ?? firstImageFromFiles(cd?.files ?? null)
      if (file) {
        e.preventDefault()
        void insertImage(view!, file).catch((err) => {
          console.error("[image paste] raw paste failed:", err)
          showToast(`Couldn't paste image: ${errorText(err)}`, { kind: "error" })
        })
        return
      }
      // WKWebView clipboard fallback: types=["Files"] but items/files empty.
      if (
        cd &&
        cd.items.length === 0 &&
        cd.files.length === 0 &&
        Array.from(cd.types).includes("Files")
      ) {
        e.preventDefault()
        void (async () => {
          try {
            await insertImageBytes(view!, readClipboardImageAsPng, "image/png")
          } catch (err) {
            console.error("[image paste] raw clipboard fallback failed:", err)
            showToast(`Couldn't paste image: ${errorText(err)}`, { kind: "error" })
          }
        })()
      }
    }

    function onDragOver(e: DragEvent) {
      // The drop event only fires if dragover's default is canceled,
      // and without this the WebView navigates to the dropped file.
      if (!e.dataTransfer) return
      if (!Array.from(e.dataTransfer.types).includes("Files")) return
      e.preventDefault()
      e.dataTransfer.dropEffect = "copy"
    }

    function onDrop(e: DragEvent) {
      const file = firstImageFromFiles(e.dataTransfer?.files ?? null)
      if (!file) return
      e.preventDefault()
      void insertImage(view!, file).catch((err) => {
        console.error("[image paste] drop failed:", err)
        showToast(`Couldn't paste image: ${errorText(err)}`, { kind: "error" })
      })
    }

    host.addEventListener("paste", onPaste)
    host.addEventListener("dragover", onDragOver)
    host.addEventListener("drop", onDrop)
    return () => {
      host.removeEventListener("paste", onPaste)
      host.removeEventListener("dragover", onDragOver)
      host.removeEventListener("drop", onDrop)
    }
  }, [viewRef])
}
