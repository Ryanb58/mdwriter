/**
 * CodeMirror extension bundle for the ProseMark live-preview editor.
 *
 * `prosemarkBasicSetup()` is deliberately NOT used: it bundles a fold
 * gutter, `searchKeymap` (hijacks Mod-f, which belongs to the app's find
 * bar), `Mod-k` (belongs to the command palette's Ask Agent) and an image
 * widget that can't resolve vault-relative paths to Tauri asset URLs. The
 * modular pieces are assembled here instead.
 */
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete"
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands"
import { markdown } from "@codemirror/lang-markdown"
import { languages } from "@codemirror/language-data"
import { syntaxTree, HighlightStyle, syntaxHighlighting } from "@codemirror/language"
import { Prec, type EditorState, type Extension, type Range } from "@codemirror/state"
import { tags } from "@lezer/highlight"
import {
  Decoration,
  type DecorationSet,
  dropCursor,
  EditorView,
  keymap,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view"
import { GFM } from "@lezer/markdown"
import {
  blockQuoteExtension,
  bulletListExtension,
  codeBlockDecorationsExtension,
  dashExtension,
  defaultHideExtensions,
  emojiExtension,
  fixedTabWidthExtension,
  foldableSyntaxFacet,
  horizonalRuleExtension,
  markdownTags,
  prosemarkBaseThemeSetup,
  prosemarkMarkdownFormattingKeymap,
  prosemarkMarkdownSyntaxExtensions,
  revealBlockOnArrowExtension,
  selectAllDecorationsOnSelectExtension,
  softIndentExtension,
  taskExtension,
  visiblePosAtCoords,
} from "@prosemark/core"
import { convertFileSrc } from "@tauri-apps/api/core"
import { resolveAgainstDocDir } from "../../lib/imagePaste"
import { useStore } from "../../lib/store"
import { fetchVaultNotes, type VaultNote } from "../../lib/vaultNotes"
import { decodeTarget, isInternalHref, resolveLinkTarget } from "../../lib/wikilinkResolve"
import { revealPath } from "../tree/treeLoader"
import { isLinkActivationModifier } from "./linkAffordance"
import { linkDecorationPresentation, rebuildLinkDecorations } from "./wikilinkCM"

type TreeNode = ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]>

// ---------- images -------------------------------------------------------

/**
 * Turn the URL written in an `![alt](url)` into something an `<img>` can
 * load. Remote / data / asset URLs pass through; everything else is a path
 * relative to the open note, served through Tauri's asset protocol.
 */
export function resolveVaultImageSrc(rawUrl: string): string {
  if (/^https?:\/\//i.test(rawUrl)) return rawUrl
  if (rawUrl.startsWith("asset:") || rawUrl.startsWith("data:")) return rawUrl
  const docPath = useStore.getState().openDoc?.path
  if (!docPath) return rawUrl
  let decoded = rawUrl
  try {
    decoded = decodeURIComponent(rawUrl)
  } catch {
    decoded = rawUrl
  }
  return convertFileSrc(resolveAgainstDocDir(docPath, decoded))
}

class VaultImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly block: boolean,
  ) {
    super()
  }
  eq(other: VaultImageWidget) {
    return this.src === other.src && this.alt === other.alt && this.block === other.block
  }
  toDOM() {
    const elem = document.createElement(this.block ? "div" : "span")
    elem.className = this.block ? "cm-image cm-image-block" : "cm-image"
    const img = document.createElement("img")
    img.src = this.src
    img.alt = this.alt
    elem.appendChild(img)
    return elem
  }
  ignoreEvent() {
    return false
  }
}

export const vaultImageExtension: Extension = [
  foldableSyntaxFacet.of({
    nodePath: "Image",
    keepDecorationOnUnfold: true,
    buildDecorations: (state, node, selectionTouchesRange) => {
      let url: string | undefined
      const marks: { from: number; to: number }[] = []
      for (let child = node.node.firstChild; child; child = child.nextSibling) {
        if (child.name === "URL") url = state.doc.sliceString(child.from, child.to)
        else if (child.name === "LinkMark") marks.push({ from: child.from, to: child.to })
      }
      if (!url) return undefined
      if (url.startsWith("<") && url.endsWith(">")) url = url.slice(1, -1)
      const alt =
        marks.length >= 2 ? state.doc.sliceString(marks[0]!.to, marks[1]!.from) : ""
      const line = state.doc.lineAt(node.from)
      const block = node.from === line.from && node.to === line.to
      const widget = new VaultImageWidget(resolveVaultImageSrc(url), alt, block)
      if (selectionTouchesRange) {
        // Keep the preview visible while the syntax is being edited; a block
        // widget needs a positive side to sit below its source line.
        return Decoration.widget({ widget, block, side: block ? 1 : 0 }).range(node.to)
      }
      return Decoration.replace({ widget, block }).range(node.from, node.to)
    },
  }),
  selectAllDecorationsOnSelectExtension("cm-image"),
]

// ---------- wikilinks ----------------------------------------------------

const WIKILINK_RE = /\[\[([^[\]\r\n]+?)\]\]/g
const CODE_NODES = new Set(["FencedCode", "InlineCode", "CodeBlock", "CodeText"])
const hideMark = Decoration.replace({})

function insideCode(state: EditorState, pos: number): boolean {
  for (let n: TreeNode | null = syntaxTree(state).resolveInner(pos, 1); n; n = n.parent) {
    if (CODE_NODES.has(n.name)) return true
  }
  return false
}

function selectionTouches(state: EditorState, from: number, to: number): boolean {
  return state.selection.ranges.some((r) => r.from <= to && r.to >= from)
}

/**
 * Live-preview wikilinks. `[[target]]` / `[[target|alias]]` always carry the
 * `.wikilink` class + `data-target` (so `useLinkActivation`'s modifier-click
 * opens the note); the brackets (and `target|`) are hidden until the caret
 * touches the link.
 */
export function liveWikilinkExtension(getNotes: () => VaultNote[]): Extension {
  class WikilinkPlugin {
    decorations: DecorationSet
    hidden: DecorationSet
    constructor(view: EditorView) {
      const built = this.build(view)
      this.decorations = built.all
      this.hidden = built.hidden
    }
    update(u: ViewUpdate) {
      if (
        u.docChanged ||
        u.viewportChanged ||
        u.selectionSet ||
        syntaxTree(u.startState) !== syntaxTree(u.state) ||
        u.transactions.some((tr) => tr.effects.some((e) => e.is(rebuildLinkDecorations)))
      ) {
        const built = this.build(u.view)
        this.decorations = built.all
        this.hidden = built.hidden
      }
    }
    build(view: EditorView) {
      const { state } = view
      const notes = getNotes()
      const all: Range<Decoration>[] = []
      const hidden: Range<Decoration>[] = []
      const seen = new Set<number>()
      for (const vr of view.visibleRanges) {
        const start = state.doc.lineAt(vr.from).from
        const end = state.doc.lineAt(vr.to).to
        const text = state.doc.sliceString(start, end)
        WIKILINK_RE.lastIndex = 0
        for (let m = WIKILINK_RE.exec(text); m; m = WIKILINK_RE.exec(text)) {
          const from = start + m.index
          const to = from + m[0].length
          if (seen.has(from)) continue
          seen.add(from)
          if (insideCode(state, from)) continue
          const inner = m[1]!
          const pipe = inner.indexOf("|")
          const target = (pipe < 0 ? inner : inner.slice(0, pipe)).trim()
          const presentation = linkDecorationPresentation(target, notes, "cm-wikilink")
          all.push(
            Decoration.mark({
              class: presentation.className,
              attributes: presentation.attributes,
            }).range(from, to),
          )
          if (selectionTouches(state, from, to)) continue
          const labelFrom = pipe < 0 ? from + 2 : from + 2 + pipe + 1
          for (const range of [hideMark.range(from, labelFrom), hideMark.range(to - 2, to)]) {
            if (range.from === range.to) continue
            all.push(range)
            hidden.push(range)
          }
        }
      }
      return { all: Decoration.set(all, true), hidden: Decoration.set(hidden, true) }
    }
  }
  const plugin = ViewPlugin.fromClass(WikilinkPlugin, {
    decorations: (v) => v.decorations,
    provide: (p) =>
      EditorView.atomicRanges.of((view) => view.plugin(p)?.hidden ?? Decoration.none),
  })
  return [
    plugin,
    EditorView.theme({
      ".cm-content .cm-wikilink": { textDecoration: "none", cursor: "pointer" },
    }),
  ]
}

// ---------- markdown links ----------------------------------------------

function linkUrlAt(state: EditorState, pos: number): string | undefined {
  for (let n: TreeNode | null = syntaxTree(state).resolveInner(pos, 0); n; n = n.parent) {
    if (n.name === "URL") return state.doc.sliceString(n.from, n.to)
    if (n.name !== "Link") continue
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (c.name === "URL") return state.doc.sliceString(c.from, c.to)
    }
    return undefined
  }
  return undefined
}

/** Follow a markdown link: vault-internal hrefs open the note, http(s) opens a browser. */
export async function openMarkdownLink(url: string): Promise<void> {
  const href = url.startsWith("<") && url.endsWith(">") ? url.slice(1, -1) : url
  if (isInternalHref(href)) {
    const root = useStore.getState().rootPath
    if (!root) return
    let notes: VaultNote[]
    try {
      notes = await fetchVaultNotes(root)
    } catch {
      return
    }
    if (useStore.getState().rootPath !== root) return
    const resolved = resolveLinkTarget(decodeTarget(href), notes)
    if (!resolved) return
    useStore.getState().setSelected(resolved.path)
    void revealPath(resolved.path)
    return
  }
  if (/^https?:\/\//i.test(href)) {
    window.open(href, "_blank", "noopener,noreferrer")
  }
}

/**
 * Cmd/Ctrl-click follows rendered links and bare URLs. A bare click must
 * keep placing the caret so link text stays editable.
 */
export const linkModifierClickExtension: Extension = [
  syntaxHighlighting(HighlightStyle.define([{ tag: markdownTags.linkURL, class: "cm-url" }])),
  EditorView.domEventHandlers({
    mousedown(event, view) {
      if (!isLinkActivationModifier(event)) return false
      const target = event.target as HTMLElement | null
      if (!target?.closest?.(".cm-rendered-link, .cm-url")) return false
      let pos: number | null = null
      try {
        pos = visiblePosAtCoords(view, { x: event.clientX, y: event.clientY })
      } catch {
        pos = null
      }
      if (pos === null) {
        try {
          pos = view.posAtDOM(target, 0)
        } catch {
          return false
        }
      }
      const url = linkUrlAt(view.state, pos)
      if (!url) return false
      event.preventDefault()
      void openMarkdownLink(url)
      return true
    },
  }),
]

// ---------- headings -----------------------------------------------------

const HEADING_LEVEL_BY_NODE: Record<string, number> = {
  ATXHeading1: 1,
  ATXHeading2: 2,
  ATXHeading3: 3,
  ATXHeading4: 4,
  ATXHeading5: 5,
  ATXHeading6: 6,
  SetextHeading1: 1,
  SetextHeading2: 2,
}

const HEADING_LINE_DECOS = [
  Decoration.line({ class: "cm-heading-1" }),
  Decoration.line({ class: "cm-heading-2" }),
  Decoration.line({ class: "cm-heading-3" }),
  Decoration.line({ class: "cm-heading-4" }),
  Decoration.line({ class: "cm-heading-5" }),
  Decoration.line({ class: "cm-heading-6" }),
]

/**
 * Adds `.cm-heading-1`..`.cm-heading-6` line decorations to ATX and Setext
 * heading lines so `App.css` drives heading font, spacing, and scale.
 */
export const headingLineDecorations: Extension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = this.build(view)
    }
    update(u: ViewUpdate) {
      if (
        u.docChanged ||
        u.viewportChanged ||
        syntaxTree(u.startState) !== syntaxTree(u.state)
      ) {
        this.decorations = this.build(u.view)
      }
    }
    build(view: EditorView): DecorationSet {
      const decos: Range<Decoration>[] = []
      const seenLines = new Set<number>()
      const tree = syntaxTree(view.state)
      for (const vr of view.visibleRanges) {
        tree.iterate({
          from: vr.from,
          to: vr.to,
          enter(node) {
            const level = HEADING_LEVEL_BY_NODE[node.name]
            if (!level) return
            const startLine = view.state.doc.lineAt(node.from)
            const endLine = view.state.doc.lineAt(Math.max(node.from, node.to - 1))
            for (let n = startLine.number; n <= endLine.number; n++) {
              const line = view.state.doc.line(n)
              if (seenLines.has(line.from)) continue
              seenLines.add(line.from)
              decos.push(HEADING_LINE_DECOS[level - 1]!.range(line.from))
            }
          },
        })
      }
      return Decoration.set(decos, true)
    }
  },
  { decorations: (v) => v.decorations },
)

/**
 * Override ProseMark's default em-based heading sizes (`1.6em` / `1.4em` /
 * `1.2em`) with exact px sizes matching `.cm-heading-N` in `App.css` so the
 * inner highlight span never compounds on top of the line's font-size.
 */
const headingHighlightOverride: Extension = Prec.high(
  syntaxHighlighting(
    HighlightStyle.define([
      { tag: tags.heading1, fontSize: "28px", fontFamily: "var(--font-ui)", fontWeight: "600" },
      { tag: tags.heading2, fontSize: "22px", fontFamily: "var(--font-ui)", fontWeight: "600" },
      { tag: tags.heading3, fontSize: "18px", fontFamily: "var(--font-ui)", fontWeight: "600" },
      { tag: tags.heading4, fontSize: "16px", fontFamily: "var(--font-ui)", fontWeight: "600" },
      { tag: tags.heading5, fontSize: "16px", fontFamily: "var(--font-ui)", fontWeight: "600" },
      { tag: tags.heading6, fontSize: "16px", fontFamily: "var(--font-ui)", fontWeight: "600" },
    ]),
  ),
)

/**
 * ProseMark hides syntax marks with `.cm-hidden-token { font-size: 0 }`, but
 * the heading highlight span (which sets its own `font-size`) is nested
 * *inside* that hide span for `HeaderMark`, so the mark's glyphs get their
 * size back. Force the collapse onto every descendant too.
 */
const hiddenTokenCollapse: Extension = EditorView.theme({
  ".cm-hidden-token, .cm-hidden-token *": {
    fontSize: "0px !important",
    letterSpacing: "0 !important",
  },
})

// ---------- legacy zero-width-space lines --------------------------------

/** BlockNote saved blank paragraphs as this entity on its own line. */
const ZWSP_RE = /&#8203;|​/g

class BlankLineWidget extends WidgetType {
  eq(other: BlankLineWidget) {
    return other instanceof BlankLineWidget
  }
  toDOM() {
    // Keeps the line's height while showing nothing.
    const span = document.createElement("span")
    span.className = "cm-legacy-blank"
    span.textContent = "​"
    return span
  }
}
const blankLineWidget = Decoration.replace({ widget: new BlankLineWidget() })

/**
 * Hides legacy `&#8203;` / U+200B filler (whole-line or inline) while the
 * selection is away from it; the document text is never modified.
 */
export const legacyBlankExtension: Extension = (() => {
  function build(view: EditorView) {
    const { state } = view
    const ranges: Range<Decoration>[] = []
    const seen = new Set<number>()
    for (const vr of view.visibleRanges) {
      const start = state.doc.lineAt(vr.from).number
      const end = state.doc.lineAt(vr.to).number
      for (let n = start; n <= end; n++) {
        const line = state.doc.line(n)
        if (!line.text.includes("&#8203;") && !line.text.includes("​")) continue
        const trimmed = line.text.trim()
        const touching = selectionTouches(state, line.from, line.to)
        if (trimmed === "&#8203;" || /^​+$/.test(trimmed)) {
          if (touching || seen.has(line.from) || insideCode(state, line.from)) continue
          seen.add(line.from)
          const lead = line.text.length - line.text.trimStart().length
          ranges.push(blankLineWidget.range(line.from + lead, line.from + lead + trimmed.length))
          continue
        }
        ZWSP_RE.lastIndex = 0
        for (let m = ZWSP_RE.exec(line.text); m; m = ZWSP_RE.exec(line.text)) {
          const from = line.from + m.index
          const to = from + m[0].length
          if (selectionTouches(state, from, to) || insideCode(state, from)) continue
          ranges.push(hideMark.range(from, to))
        }
      }
    }
    return Decoration.set(ranges, true)
  }
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet
      constructor(view: EditorView) {
        this.decorations = build(view)
      }
      update(u: ViewUpdate) {
        if (
          u.docChanged ||
          u.viewportChanged ||
          u.selectionSet ||
          syntaxTree(u.startState) !== syntaxTree(u.state)
        ) {
          this.decorations = build(u.view)
        }
      }
    },
    {
      decorations: (v) => v.decorations,
      provide: (p) =>
        EditorView.atomicRanges.of((view) => view.plugin(p)?.decorations ?? Decoration.none),
    },
  )
  return plugin
})()

// ---------- assembly -----------------------------------------------------

/** ProseMark's formatting shortcuts minus Mod-k (owned by the command palette). */
export const vaultFormattingKeymap = prosemarkMarkdownFormattingKeymap.filter(
  (binding) => binding.key !== "Mod-k",
)

export function prosemarkExtensions(getNotes: () => VaultNote[]): Extension[] {
  return [
    markdown({
      codeLanguages: languages,
      extensions: [GFM, prosemarkMarkdownSyntaxExtensions],
    }),
    defaultHideExtensions,
    blockQuoteExtension,
    bulletListExtension,
    taskExtension,
    emojiExtension,
    horizonalRuleExtension,
    dashExtension,
    vaultImageExtension,
    liveWikilinkExtension(getNotes),
    linkModifierClickExtension,
    headingLineDecorations,
    revealBlockOnArrowExtension,
    fixedTabWidthExtension,
    softIndentExtension,
    codeBlockDecorationsExtension,
    prosemarkBaseThemeSetup(),
    headingHighlightOverride,
    hiddenTokenCollapse,
    legacyBlankExtension,
    history(),
    dropCursor(),
    closeBrackets(),
    EditorView.lineWrapping,
    keymap.of([
      ...vaultFormattingKeymap,
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...historyKeymap,
      indentWithTab,
    ]),
  ]
}
