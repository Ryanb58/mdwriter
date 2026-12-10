import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { PartialBlock } from "@blocknote/core"
import { useCreateBlockNote, SuggestionMenuController } from "@blocknote/react"
import { BlockNoteView } from "@blocknote/mantine"
import "@blocknote/mantine/style.css"
import { convertFileSrc } from "@tauri-apps/api/core"
import { readText } from "@tauri-apps/plugin-clipboard-manager"
import { useResolvedTheme } from "../settings/useTheme"
import { useStore } from "../../lib/store"
import {
  saveImage,
  guessMimeFromName,
  readClipboardImageAsPng,
  resolveAgainstDocDir,
} from "../../lib/imagePaste"
import { plainPasteToBlocks } from "../../lib/plainPaste"
import { editorSchema, setWikilinkNotes } from "./wikilinkInline"
import {
  hydrateWikilinkBlocks,
  preprocessWikilinks,
  postprocessWikilinks,
} from "./wikilinkRoundtrip"
import { useLinkActivation } from "./useLinkActivation"
import { fetchVaultNotes, useLoadedVaultNotes, type VaultNote } from "../../lib/vaultNotes"
import { WikilinkSuggestionMenu } from "./WikilinkSuggestionMenu"
import { findTargetShouldScroll, isFindOpen, useFindState } from "./findState"
import { showToast, errorText } from "../../lib/toast"
import { buildBlockTextIndex, findRenderedBlockMatches } from "./blockTextSearch"
import { flashHighlight } from "./flashHighlight"
import { highlightBlockFindTarget } from "./blockFindHighlight"
import { headingCommitted } from "./headingCommit"
import { headingCommitRelevant } from "./useAutoRename"
import { filterMarkdownSlashMenuItems } from "./markdownSlashMenu"
import { MarkdownTableHandles } from "./markdownTables"
import {
  MarkdownFormattingToolbar,
  MarkdownSideMenu,
  isUnsupportedMarkdownShortcut,
} from "./MarkdownEditorUi"
import {
  beginHydration,
  canEmitHydrationChange,
  createHydrationGate,
  finishHydration,
  isCurrentHydration,
  registerPendingExportFlush,
  runWithHydrationSuppressed,
} from "./blockEditorHydration"
import {
  encodeEmptyParagraphMarkers,
  prepareBlocksForMarkdownExport,
  restoreEmptyParagraphs,
} from "./emptyParagraphRoundtrip"
import type { BlockTextIndex } from "../../lib/store"

/** Trailing debounce for block → markdown export (1B2). */
export const MARKDOWN_EXPORT_DEBOUNCE_MS = 200
/** Trailing debounce for republishing the Find index while Find is open. */
export const FIND_INDEX_DEBOUNCE_MS = 150

export function BlockEditor({
  initialMarkdown,
  onChangeMarkdown,
  docKey,
}: {
  initialMarkdown: string
  onChangeMarkdown: (md: string) => void
  docKey: string
}) {
  const initializedKey = useRef<string | null>(null)
  const hydrationGate = useRef(createHydrationGate())
  // True while the init effect is awaiting the async parse — see usage below.
  const parsing = useRef(false)
  const lastEmitted = useRef<string>("")
  // S17-F1: the current note failed to load (parse or replaceBlocks threw).
  // Nothing typed would ever be saved (exports stay blocked), so lock the
  // editor and tell the user instead of silently dropping their edits.
  const [hydrationFailed, setHydrationFailed] = useState(false)
  const theme = useResolvedTheme()
  const hostRef = useRef<HTMLDivElement | null>(null)
  const activeFindCleanup = useRef<(() => void) | null>(null)
  const activeFindTimer = useRef<number | null>(null)
  const handledFindRequest = useRef<number | null>(null)
  const loadedNotes = useLoadedVaultNotes()
  // Latest callback without re-subscribing every effect that may flush.
  const onChangeMarkdownRef = useRef(onChangeMarkdown)
  onChangeMarkdownRef.current = onChangeMarkdown
  // 1B2: debounced export state. `exportSeq` increases per export started;
  // a result only commits when it is newer than the last committed one.
  const exportTimer = useRef<number | null>(null)
  const exportPendingGeneration = useRef<number | null>(null)
  const exportSeq = useRef(0)
  const committedExportSeq = useRef(0)
  // Find index cache: invalidated by every editor change so a fresh index is
  // built at most once per document version (1B6).
  const blockIndexCache = useRef<BlockTextIndex | null>(null)
  const indexTimer = useRef<number | null>(null)
  // [[ popup: one vault walk per open menu session (1B8).
  const noteSession = useRef(createVaultNoteSessionCache(fetchVaultNotes))

  // Keep the inline-content renderer's module-local note list in sync with
  // the live vault. The renderer can't `useStore` because BlockNote renders
  // it outside our React tree.
  useEffect(() => {
    setWikilinkNotes(loadedNotes)
  }, [loadedNotes])

  const editor = useCreateBlockNote(
    useMemo(
      () => ({
        schema: editorSchema,
        uploadFile: async (file: File): Promise<string> => {
          try {
            const { rootPath, openDoc, settings } = useStore.getState()
            if (!rootPath || !openDoc) throw new Error("No vault or doc context")
            const bytes = new Uint8Array(await file.arrayBuffer())
            const mime =
              file.type || guessMimeFromName(file.name) || "application/octet-stream"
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
            return result.relativePath
          } catch (err) {
            // BlockNote leaves its loading block in place when uploadFile
            // rejects; without this log a paste failure looks identical
            // to a paste still in flight.
            console.error("[image paste] uploadFile failed:", err)
            showToast(`Couldn't paste image: ${errorText(err)}`, { kind: "error" })
            throw err
          }
        },
        resolveFileUrl: async (stored: string): Promise<string> => {
          if (/^https?:\/\//i.test(stored)) return stored
          if (stored.startsWith("asset:") || stored.startsWith("data:")) return stored
          const { openDoc } = useStore.getState()
          if (!openDoc) return stored
          return convertFileSrc(resolveAgainstDocDir(openDoc.path, stored))
        },
        tables: {
          splitCells: false,
          cellBackgroundColor: false,
          cellTextColor: false,
          headers: false,
        },
      }),
      [],
    ),
  )

  const currentBlockIndex = useCallback((path: string): BlockTextIndex => {
    const cached = blockIndexCache.current
    if (cached && cached.path === path && cached.docKey === docKey) return cached
    const next = buildBlockTextIndex(path, docKey, editor.document)
    blockIndexCache.current = next
    return next
  }, [docKey, editor])

  // Only Find consumes the published index, so skip the walk while closed.
  const publishBlockTextIndex = useCallback(() => {
    if (indexTimer.current !== null) {
      window.clearTimeout(indexTimer.current)
      indexTimer.current = null
    }
    if (!isFindOpen()) return
    const { openDoc, setBlockTextIndex } = useStore.getState()
    if (!openDoc) return
    setBlockTextIndex(currentBlockIndex(openDoc.path))
  }, [currentBlockIndex])

  const scheduleBlockTextIndex = useCallback(() => {
    if (!isFindOpen()) return
    if (indexTimer.current !== null) window.clearTimeout(indexTimer.current)
    indexTimer.current = window.setTimeout(() => {
      indexTimer.current = null
      publishBlockTextIndex()
    }, FIND_INDEX_DEBOUNCE_MS)
  }, [publishBlockTextIndex])

  // Run the markdown export now. Synchronous whenever BlockNote's export is
  // (it is in 0.50); an async export still commits in sequence order.
  const runExport = useCallback(() => {
    if (exportTimer.current !== null) {
      window.clearTimeout(exportTimer.current)
      exportTimer.current = null
    }
    const generation = exportPendingGeneration.current
    exportPendingGeneration.current = null
    if (generation === null) return
    if (!canEmitHydrationChange(hydrationGate.current, generation)) return
    const seq = ++exportSeq.current
    const commit = (md: string) => {
      if (!canEmitHydrationChange(hydrationGate.current, generation)) return
      // A slower, older export must never overwrite newer text.
      if (seq <= committedExportSeq.current) return
      committedExportSeq.current = seq
      // The export path emits our wikilinks as bracketed text already
      // (via the inline spec's toExternalHTML); the postprocess only
      // matters if BlockNote's HTML→markdown step escapes a bracket.
      const out = encodeEmptyParagraphMarkers(postprocessWikilinks(md))
      if (out !== lastEmitted.current) {
        lastEmitted.current = out
        onChangeMarkdownRef.current(out)
      }
    }
    const result = editor.blocksToMarkdownLossy(
      prepareBlocksForMarkdownExport(editor.document) as never,
    ) as string | Promise<string>
    if (typeof result === "string") commit(result)
    else void Promise.resolve(result).then(commit, (err) => {
      console.error("[block editor] markdown export failed:", err)
    })
  }, [editor])

  const flushExport = useCallback(() => {
    if (exportPendingGeneration.current === null) return
    runExport()
  }, [runExport])

  const scheduleExport = useCallback((generation: number) => {
    exportPendingGeneration.current = generation
    if (exportTimer.current !== null) window.clearTimeout(exportTimer.current)
    exportTimer.current = window.setTimeout(() => {
      exportTimer.current = null
      runExport()
    }, MARKDOWN_EXPORT_DEBOUNCE_MS)
  }, [runExport])

  const clearBlockFindHighlight = useCallback(() => {
    activeFindCleanup.current?.()
    activeFindCleanup.current = null
    if (activeFindTimer.current !== null) {
      window.clearTimeout(activeFindTimer.current)
      activeFindTimer.current = null
    }
  }, [])

  function tryConsumePendingScroll() {
    const { pendingScroll, openDoc, setPendingScroll } = useStore.getState()
    if (!pendingScroll || !openDoc || openDoc.path !== pendingScroll.path) return
    if (pendingScroll.kind === "find-raw") return

    if (pendingScroll.kind === "find-block") {
      if (handledFindRequest.current === pendingScroll.requestId) return
      handledFindRequest.current = pendingScroll.requestId
      // A newly-selected result supersedes the old visual immediately, even
      // if its own BlockNote node is still rendering (or disappeared).
      clearBlockFindHighlight()
      const request = pendingScroll
      waitForBlockNode(hostRef, request.blockId, () => {
        const current = useStore.getState().pendingScroll
        if (
          current?.kind !== "find-block" ||
          current.path !== request.path ||
          current.requestId !== request.requestId
        ) {
          return
        }
        const host = hostRef.current
        if (!host) return
        const result = highlightBlockFindTarget(host, {
          blockId: request.blockId,
          from: request.from,
          to: request.to,
          scroll: findTargetShouldScroll(request.requestId),
        })
        activeFindCleanup.current = result.cleanup
        activeFindTimer.current = window.setTimeout(() => {
          if (handledFindRequest.current !== request.requestId) return
          activeFindCleanup.current?.()
          activeFindCleanup.current = null
          activeFindTimer.current = null
        }, 1700)
      })
      return
    }

    clearBlockFindHighlight()
    handledFindRequest.current = null
    const docBlocks = editor.document as unknown as SearchableEditorBlock[]
    const index = currentBlockIndex(openDoc.path)
    const matches = findRenderedBlockMatches(index.blocks, pendingScroll.matchText, {
      caseSensitive: pendingScroll.caseSensitive,
    })
    const match = matches[Math.min(pendingScroll.occurrence, matches.length - 1)]
    // Fall back to the first block when the match isn't in any block — the
    // matchText may live in frontmatter (which BlockNote strips on parse)
    // or in a block type our text extractor doesn't reach.
    let target = match ? findEditorBlockById(docBlocks, match.blockId) : null
    if (!target) {
      const first = docBlocks[0]
      if (!first?.id) {
        setPendingScroll(null)
        return
      }
      target = first
    }
    try {
      editor.setTextCursorPosition(target as never, "start")
    } catch {
      // Block may have been removed in a race; clearing pendingScroll below
      // still lets the next hit succeed.
    }
    const id = target.id
    setPendingScroll(null)
    if (!id) return
    waitForBlockNode(hostRef, id, (node) => {
      // Instant (not smooth) scroll so the flash paints at the settled
      // viewport position rather than chasing an in-flight smooth scroll.
      node.scrollIntoView({ block: "center", behavior: "auto" })
      requestAnimationFrame(() => flashHighlight(node))
    })
  }

  useEffect(() => {
    if (initializedKey.current === docKey) return
    const generation = beginHydration(hydrationGate.current)
    let disposed = false
    let focusFrame: number | null = null
    // A reused editor may receive a byte-identical replacement. Re-parsing
    // would only disturb its live cursor, so skip it after the first init.
    // On first init the editor is still in its empty-default state, so the
    // parse + focus pass must run even when both strings happen to be "".
    const isFirstInit = initializedKey.current === null
    if (!isFirstInit && initialMarkdown === lastEmitted.current) {
      initializedKey.current = docKey
      parsing.current = false
      finishHydration(hydrationGate.current, generation)
      setHydrationFailed(false)
      revealHost(hostRef.current)
      publishBlockTextIndex()
      return
    }
    parsing.current = true
    const failHydration = (err: unknown, what: string) => {
      console.error(`[block editor] ${what} failed:`, err)
      setHydrationFailed(true)
      showToast("Couldn't load this note in block mode — switch to raw to edit it.", { kind: "error" })
    }
    ;(async () => {
      let hydrated: PartialBlock[]
      try {
        const pre = preprocessWikilinks(initialMarkdown)
        const parsed = (await editor.tryParseMarkdownToBlocks(pre)) as PartialBlock[]
        hydrated = restoreEmptyParagraphs(
          hydrateWikilinkBlocks(parsed),
        ) as PartialBlock[]
      } catch (err) {
        // Never leave the pre-hydration host hidden after a failed parse.
        if (!disposed && isCurrentHydration(hydrationGate.current, generation)) {
          revealHost(hostRef.current)
          failHydration(err, "markdown parse")
        } else {
          console.error("[block editor] markdown parse failed:", err)
        }
        return
      }
      // A newer docKey may have taken over while the parse awaited (file
      // switch, external reload bumping docRev). Mutating the editor now
      // would load this stale parse's blocks into the new document. The
      // newer effect run owns `parsing` — leave it untouched.
      if (disposed || !isCurrentHydration(hydrationGate.current, generation)) return
      // 4.S17: from here on this is the current hydration, so whatever
      // happens (replaceBlocks throwing on an invalid block, a failing index
      // publish, …) the host must not stay visibility:hidden forever. The
      // happy path still reveals explicitly before placing the caret.
      try {
        // Only replace when there's actual content to load. For a brand-new
        // empty file, BlockNote's editor already has the default empty
        // paragraph it created in useCreateBlockNote — replacing it with a
        // freshly-built paragraph swaps plugin state in a way that makes
        // the heading input rule silently no-op against it.
        if (hydrated.length > 0) {
          try {
            runWithHydrationSuppressed(hydrationGate.current, generation, () => {
              editor.replaceBlocks(editor.document, hydrated)
            })
          } catch (err) {
            // Treat like a parse failure: leave the doc un-initialized and
            // `parsing` set so no export of the (possibly partial / default)
            // editor content ever overwrites the file.
            failHydration(err, "loading parsed blocks")
            return
          }
        }
        // Strict Mode can dispose and replay this effect while parsing. Mark
        // the key only after hydration so the replay still loads the note.
        initializedKey.current = docKey
        lastEmitted.current = initialMarkdown
        parsing.current = false
        finishHydration(hydrationGate.current, generation)
        setHydrationFailed(false)
        // The hydrated blocks are committed: show the host before placing the
        // caret / focusing (a visibility:hidden element cannot take focus).
        blockIndexCache.current = null
        revealHost(hostRef.current)
        publishBlockTextIndex()
        // If a search/palette jump is queued, it owns cursor + focus. Also bail
        // when the editor is already focused — happens when an external reload
        // (file watcher / AI apply) lands while the user is typing. Otherwise
        // land the cursor in the first block so the first keystroke after open
        // goes somewhere.
        const hadPendingScroll = !!useStore.getState().pendingScroll
        tryConsumePendingScroll()
        if (
          !hadPendingScroll &&
          !editor.isFocused() &&
          canAutoFocusEditor(hostRef.current)
        ) {
          // For freshly-created files (createNewFile sets pendingCursorAtEnd
          // to the new path), land the cursor at the end of the first block —
          // which for a `# ` seed is inside the empty H1, ready for the user's
          // title keystrokes. For any other open, "start" keeps the prior
          // behavior.
          const { openDoc, pendingCursorAtEnd, setPendingCursorAtEnd } = useStore.getState()
          const placement: "start" | "end" =
            pendingCursorAtEnd && openDoc && pendingCursorAtEnd === openDoc.path ? "end" : "start"
          if (placement === "end") setPendingCursorAtEnd(null)
          const firstBlock = (editor.document as Array<{ id?: string }>)[0]
          if (firstBlock) {
            try {
              editor.setTextCursorPosition(firstBlock as never, placement)
              focusFrame = requestAnimationFrame(() => {
                focusFrame = null
                if (!disposed && canAutoFocusEditor(hostRef.current)) {
                  editor.focus()
                }
              })
            } catch {
              // Block went away mid-frame; nothing to recover.
            }
          }
        }
      } catch (err) {
        console.error("[block editor] hydration failed:", err)
      } finally {
        if (!disposed && isCurrentHydration(hydrationGate.current, generation)) {
          revealHost(hostRef.current)
        }
      }
    })()
    return () => {
      disposed = true
      if (focusFrame !== null) cancelAnimationFrame(focusFrame)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey, initialMarkdown, editor, publishBlockTextIndex])

  // `parsing` guards against racing the init effect — when switching files,
  // the new blocks aren't in `editor.document` until the async parse above
  // resolves, so firing earlier would walk the previous file's tree.
  const pendingScroll = useStore((s) => s.pendingScroll)
  useEffect(() => {
    if (!pendingScroll) {
      handledFindRequest.current = null
      clearBlockFindHighlight()
      return
    }
    if (initializedKey.current !== docKey) return
    if (parsing.current) return
    tryConsumePendingScroll()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingScroll, docKey, clearBlockFindHighlight])

  useEffect(() => () => {
    // Emit the final debounced keystrokes while this document is still the
    // current one (unmount, mode switch, docKey change).
    flushExport()
    if (indexTimer.current !== null) {
      window.clearTimeout(indexTimer.current)
      indexTimer.current = null
    }
    // Invalidate any markdown export still awaiting BlockNote serialization.
    // Without a successor hydration generation, an unmounted editor's async
    // onChange could otherwise publish into the next open note.
    beginHydration(hydrationGate.current)
    clearBlockFindHighlight()
    const { blockTextIndex, setBlockTextIndex } = useStore.getState()
    if (blockTextIndex?.docKey === docKey) setBlockTextIndex(null)
  }, [docKey, clearBlockFindHighlight, flushExport])

  // Flush the debounced export before anything else reads the document:
  // blur, a mode switch or file navigation (both observed synchronously as
  // the store changes, before React unmounts us), page hide, and any save
  // flush that calls `flushPendingBlockExports`.
  useEffect(() => {
    const host = hostRef.current
    const unregister = registerPendingExportFlush(flushExport)
    const unsubscribe = useStore.subscribe((state, prev) => {
      if (
        state.editorMode !== prev.editorMode ||
        state.selectedPath !== prev.selectedPath ||
        state.openDoc?.path !== prev.openDoc?.path
      ) {
        flushExport()
      }
    })
    host?.addEventListener("focusout", flushExport)
    window.addEventListener("pagehide", flushExport)
    window.addEventListener("beforeunload", flushExport)
    return () => {
      unregister()
      unsubscribe()
      host?.removeEventListener("focusout", flushExport)
      window.removeEventListener("pagehide", flushExport)
      window.removeEventListener("beforeunload", flushExport)
    }
  }, [flushExport])

  // Publish the Find index once when Find opens; drop it when Find closes.
  useEffect(() => useFindState.subscribe((state, prev) => {
    if (state.open === prev.open) return
    if (state.open) {
      if (initializedKey.current === docKey && !parsing.current) publishBlockTextIndex()
      return
    }
    if (indexTimer.current !== null) {
      window.clearTimeout(indexTimer.current)
      indexTimer.current = null
    }
    const { blockTextIndex, setBlockTextIndex } = useStore.getState()
    if (blockTextIndex?.docKey === docKey) setBlockTextIndex(null)
  }), [docKey, publishBlockTextIndex])

  // Pre-hydration frame (4.S17): BlockNote mounts with a default empty
  // paragraph before the async parse lands. Hide the host before first paint
  // and reveal it when hydration commits, so the blank frame never shows.
  useLayoutEffect(() => {
    const host = hostRef.current
    if (host && initializedKey.current === null) host.style.visibility = "hidden"
  }, [])

  // WKWebView reports clipboard images as types=["Files"] with empty
  // items/files. BlockNote's paste plugin never fires uploadFile, so
  // catch it ourselves and insert via the editor API.
  useEffect(() => {
    async function onPaste(e: ClipboardEvent) {
      // Document-level capture sees every paste in the window. Only handle
      // the ones aimed at this editor (not the AI composer, Properties, …).
      const host = hostRef.current
      if (!host || !(e.target instanceof Node) || !host.contains(e.target)) return
      const cd = e.clipboardData
      if (!cd) return
      // WKWebView surfaces a clipboard image as types=["Files"] with empty
      // items/files. Anything else (text, html, real files) is left to the
      // default handler.
      const types = Array.from(cd.types)
      const isWkImagePaste =
        cd.items.length === 0 && cd.files.length === 0 && types.includes("Files")
      if (!isWkImagePaste) {
        // Not the WKWebView empty-clipboard case. If the clipboard carries
        // image bytes directly, BlockNote's own paste plugin handles it via
        // uploadFile (which logs its own "image saved" line); otherwise the
        // default handler takes the text/markdown/etc.
        const hasImage =
          Array.from(cd.items).some((it) => it.type.startsWith("image/")) ||
          Array.from(cd.files).some((f) => f.type.startsWith("image/"))
        if (hasImage) {
          console.debug("[paste] image → BlockNote uploadFile")
        } else if (types.includes("text/plain")) {
          console.debug("[paste] plain text → default handler")
        } else {
          console.debug("[paste] non-image paste → default handler", { types })
        }
        return
      }
      const { rootPath, openDoc, settings } = useStore.getState()
      if (!rootPath || !openDoc) return
      e.preventDefault()
      try {
        const bytes = await readClipboardImageAsPng()
        if (!bytes) return
        const result = await saveImage({
          bytes,
          mime: "image/png",
          vaultRoot: rootPath,
          docPath: openDoc.path,
          location: settings.imagesLocation,
          template: settings.imageFilenameTemplate,
        })
        console.debug("[paste] image saved", {
          relativePath: result.relativePath,
          absolutePath: result.absolutePath,
        })
        const cursor = editor.getTextCursorPosition()
        editor.insertBlocks(
          [{ type: "image", props: { url: result.relativePath } }],
          cursor.block,
          "after",
        )
      } catch (err) {
        console.error("[image paste] clipboard fallback failed:", err)
        showToast(`Couldn't paste image: ${errorText(err)}`, { kind: "error" })
      }
    }
    document.addEventListener("paste", onPaste, true)
    return () => document.removeEventListener("paste", onPaste, true)
  }, [editor])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    function onKeyDown(event: KeyboardEvent) {
      if (!isUnsupportedMarkdownShortcut(event)) return
      event.preventDefault()
      event.stopPropagation()
    }

    host.addEventListener("keydown", onKeyDown, true)
    return () => host.removeEventListener("keydown", onKeyDown, true)
  }, [])

  // Cmd/Ctrl+Shift+V → paste without formatting. WKWebView doesn't fire a
  // native paste event for this shortcut, so we read the clipboard text
  // ourselves and bypass BlockNote's markdown/HTML detection by inserting
  // the text directly via the editor API.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    async function onKeyDown(e: KeyboardEvent) {
      const mod = e.metaKey || e.ctrlKey
      if (!mod || !e.shiftKey) return
      if (e.key !== "v" && e.key !== "V") return
      // BlockNote's own inputs (link URL, etc.) keep the native paste.
      const target = e.target as Element | null
      if (target?.closest?.("input, textarea")) return
      e.preventDefault()
      e.stopPropagation()
      try {
        const text = await readText()
        if (!text) return
        console.debug("[paste] plain text pasted (no-format)", { chars: text.length })
        const { firstLine, tailBlocks } = plainPasteToBlocks(text)
        const cursor = editor.getTextCursorPosition()
        if (firstLine) editor.insertInlineContent(firstLine)
        if (tailBlocks.length > 0) {
          const inserted = editor.insertBlocks(tailBlocks, cursor.block, "after")
          const last = inserted[inserted.length - 1]
          if (last) editor.setTextCursorPosition(last, "end")
        }
      } catch (err) {
        console.error("[plain paste] failed:", err)
        showToast(`Couldn't paste as plain text: ${errorText(err)}`, { kind: "error" })
      }
    }
    host.addEventListener("keydown", onKeyDown, true)
    return () => host.removeEventListener("keydown", onKeyDown, true)
  }, [editor])

  useLinkActivation(hostRef)

  // BlockNote mounts the suggestion component only while the `[[` menu is
  // open, so its unmount marks the end of a popup session.
  const wikilinkMenu = useMemo(() => {
    const session = noteSession.current
    function WikilinkMenuSession(props: Parameters<typeof WikilinkSuggestionMenu>[0]) {
      useEffect(() => () => session.end(), [])
      return <WikilinkSuggestionMenu {...props} />
    }
    return WikilinkMenuSession
  }, [])

  // Publish the auto-rename "title is done" signal: the first H1 is committed
  // once the cursor has left the heading block (Enter pressed / clicked away).
  // Block mode trims the trailing paragraph from the markdown export, so the
  // doc text never changes — this is the only reliable signal. Path-keyed so
  // it can't leak to another document.
  const publishHeadingCommit = useCallback(() => {
    const path = useStore.getState().openDoc?.path ?? null
    if (!path) return
    // 1B9: only auto-rename consumes this; skip the cursor lookup + scan
    // for every note it can't act on.
    if (!headingCommitRelevant(path)) return
    let cursorBlockId: string | undefined
    try {
      cursorBlockId = editor.getTextCursorPosition()?.block?.id
    } catch {
      cursorBlockId = undefined
    }
    const committed = headingCommitted(editor.document, cursorBlockId)
    // The export is debounced: push the latest H1 text into the store (and
    // mark the doc dirty) BEFORE publishing the commit, or auto-rename would
    // see a clean doc whose text still lacks the user's latest keystrokes.
    if (committed && exportPendingGeneration.current !== null) flushExport()
    useStore.getState().setHeadingCommittedPath(committed ? path : null)
  }, [editor, flushExport])

  // Push the current selection text into the store so the AI composer can
  // surface it as a context chip. Empty selections clear the chip; an unmount
  // (e.g. switching to raw mode) clears as well.
  useEffect(() => {
    const setSel = useStore.getState().setEditorSelection
    const fire = () => {
      const text = editor.getSelectedText()
      const path = useStore.getState().openDoc?.path ?? null
      setSel(text ? { text, sourcePath: path } : null)
      // Moving the cursor out of the heading is the "title is done" moment.
      publishHeadingCommit()
    }
    const unsub = editor.onSelectionChange(fire)
    return () => {
      unsub()
      useStore.getState().setEditorSelection(null)
    }
  }, [editor, publishHeadingCommit])

  return (
    <div ref={hostRef} className="relative h-full overflow-y-auto">
      <BlockNoteView
        editor={editor}
        theme={theme}
        editable={!hydrationFailed}
        formattingToolbar={false}
        sideMenu={false}
        slashMenu={false}
        emojiPicker={false}
        tableHandles={false}
        onChange={() => {
          // Any document change (hydration included) invalidates the index.
          blockIndexCache.current = null
          const generation = hydrationGate.current.generation
          if (!canEmitHydrationChange(hydrationGate.current, generation)) return
          scheduleBlockTextIndex()
          // Serializing the whole document per transaction is the hot path
          // (1B2): debounce it, flushing on blur / navigation / unmount.
          scheduleExport(generation)
          // Keep the auto-rename commitment signal fresh on structural edits
          // too (e.g. the Enter that adds the block after the heading). Runs
          // after scheduleExport so a commit can flush the pending export.
          publishHeadingCommit()
        }}
      >
        <MarkdownFormattingToolbar />
        <MarkdownSideMenu />
        <SuggestionMenuController
          triggerCharacter="/"
          getItems={async (query: string) =>
            filterMarkdownSlashMenuItems(editor, query)
          }
          shouldOpen={(state) =>
            !state.selection.$from.parent.type.isInGroup("tableContent")
          }
        />
        <MarkdownTableHandles />
        <SuggestionMenuController
          triggerCharacter="[["
          getItems={async (query: string) => {
            const root = useStore.getState().rootPath
            if (!root) return []
            try {
              const notes = await noteSession.current.get(root)
              if (useStore.getState().rootPath !== root) return []
              return filterForMenu(notes, query)
            } catch {
              return []
            }
          }}
          suggestionMenuComponent={wikilinkMenu}
          onItemClick={(item) => {
            // BlockNote's SuggestionMenuWrapper has already deleted the
            // `[[` trigger plus any query characters before invoking us.
            // Insert our atomic wikilink node followed by a space so the
            // user can keep typing without a no-break-space surprise.
            editor.insertInlineContent([
              {
                type: "wikilink",
                props: { target: item.target, alias: "" },
              },
              " ",
            ] as never)
          }}
        />
      </BlockNoteView>
    </div>
  )
}

type SearchableEditorBlock = {
  id?: string
  content?: unknown
  children?: SearchableEditorBlock[]
}

function findEditorBlockById(
  blocks: readonly SearchableEditorBlock[],
  blockId: string,
): SearchableEditorBlock | null {
  for (const block of blocks) {
    if (block.id === blockId) return block
    if (block.children) {
      const child = findEditorBlockById(block.children, blockId)
      if (child) return child
    }
  }
  return null
}

// Even after `replaceBlocks`, BlockNote may not have rendered the new block
// nodes by the time we look them up. Poll a few frames for the DOM to catch
// up before giving up.
const MAX_BLOCK_NODE_POLL_FRAMES = 10
function waitForBlockNode(
  hostRef: React.RefObject<HTMLDivElement | null>,
  id: string,
  cb: (node: HTMLElement) => void,
  attempt = 0,
) {
  const host = hostRef.current
  if (host) {
    const node = host.querySelector(`[data-id="${CSS.escape(id)}"]`)
    if (node instanceof HTMLElement) {
      cb(node)
      return
    }
  }
  if (attempt >= MAX_BLOCK_NODE_POLL_FRAMES) return
  requestAnimationFrame(() => waitForBlockNode(hostRef, id, cb, attempt + 1))
}

type WikilinkMenuItem = {
  title: string
  subtitle: string
  target: string
}

/**
 * Substring match against note name and rel path. BlockNote strips the
 * full multi-character trigger (`[[`) before passing the query, so we get
 * the raw user-typed text after the brackets.
 */
function filterForMenu(notes: VaultNote[], query: string): WikilinkMenuItem[] {
  const q = query.trim().toLowerCase()
  const scored: { item: WikilinkMenuItem; score: number }[] = []
  for (const n of notes) {
    const name = n.name.toLowerCase()
    const rel = n.rel.toLowerCase()
    const nameIdx = name.indexOf(q)
    const relIdx = rel.indexOf(q)
    if (q && nameIdx < 0 && relIdx < 0) continue
    const score = !q ? 0 : nameIdx >= 0 ? nameIdx : 1000 + relIdx
    scored.push({
      item: {
        title: n.name,
        subtitle: n.rel,
        target: n.name,
      },
      score,
    })
  }
  scored.sort((a, b) => a.score - b.score || a.item.title.localeCompare(b.item.title))
  return scored.slice(0, 12).map((s) => s.item)
}

function revealHost(host: HTMLElement | null) {
  if (host && host.style.visibility === "hidden") host.style.visibility = ""
}

/**
 * 4.S2: mount-time auto-focus must not steal focus from another surface
 * the user is working in (AI composer, Properties, a modal, …). Focus on the
 * body, inside this editor's pane (except the Find bar), or inside the file
 * tree is fair game; an editable control or modal elsewhere is not.
 */
export function canAutoFocusEditor(host: HTMLElement | null): boolean {
  const active = document.activeElement as HTMLElement | null
  if (!active || active === document.body || active === document.documentElement) return true
  if (active.closest("[data-find-bar]")) return false
  if (host && host.contains(active)) return true
  if (active.closest('[aria-modal="true"]')) return false
  const pane = host?.parentElement
  if (pane && pane.contains(active)) return true
  if (active.closest("[data-file-tree]")) return true
  const editable =
    active.tagName === "INPUT" ||
    active.tagName === "TEXTAREA" ||
    active.tagName === "SELECT" ||
    active.isContentEditable ||
    active.closest('[contenteditable="true"], [contenteditable=""]') !== null
  return !editable
}

/**
 * 1B8: one vault-note fetch per `[[` popup session instead of one per typed
 * character. `end()` (menu closed) or a vault switch starts a new session;
 * a failed fetch is not cached so the next keystroke retries.
 */
export function createVaultNoteSessionCache(
  fetchNotes: (root: string) => Promise<VaultNote[]>,
) {
  let session: { root: string; notes: Promise<VaultNote[]> } | null = null
  return {
    get(root: string): Promise<VaultNote[]> {
      if (session && session.root === root) return session.notes
      const current = { root, notes: fetchNotes(root) }
      session = current
      current.notes.catch(() => {
        if (session === current) session = null
      })
      return current.notes
    },
    end() {
      session = null
    },
  }
}
