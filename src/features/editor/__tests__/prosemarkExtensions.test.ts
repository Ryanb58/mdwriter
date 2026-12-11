// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EditorState } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { markdown } from "@codemirror/lang-markdown"
import { ensureSyntaxTree } from "@codemirror/language"
import { GFM } from "@lezer/markdown"
import { useStore } from "../../../lib/store"
import type { VaultNote } from "../../../lib/vaultNotes"

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (p: string) => `asset://localhost/${encodeURIComponent(p)}`,
}))

import {
  legacyBlankExtension,
  liveWikilinkExtension,
  prosemarkExtensions,
  resolveVaultImageSrc,
  vaultFormattingKeymap,
} from "../prosemarkExtensions"

const notes: VaultNote[] = [{ name: "Alpha", path: "/vault/Alpha.md", rel: "Alpha.md" }]

function mount(doc: string, anchor = 0) {
  const parent = document.createElement("div")
  document.body.appendChild(parent)
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      selection: { anchor },
      extensions: [markdown({ extensions: [GFM] }), liveWikilinkExtension(() => notes)],
    }),
  })
  ensureSyntaxTree(view.state, view.state.doc.length, 5000)
  // Re-dispatch so the plugin rebuilds against a complete syntax tree.
  view.dispatch({ selection: { anchor } })
  return view
}

const lineText = (view: EditorView) => view.contentDOM.textContent ?? ""

afterEach(() => {
  document.body.innerHTML = ""
})

describe("resolveVaultImageSrc", () => {
  beforeEach(() => {
    useStore.setState({ openDoc: { path: "/vault/notes/a.md" } as never })
  })

  it("passes http, https, data and asset URLs through", () => {
    for (const u of [
      "http://x.com/a.png",
      "HTTPS://x.com/a.png",
      "data:image/png;base64,AAAA",
      "asset://localhost/foo.png",
    ]) {
      expect(resolveVaultImageSrc(u)).toBe(u)
    }
  })

  it("resolves relative paths against the open doc via convertFileSrc", () => {
    expect(resolveVaultImageSrc("img/a.png")).toBe(
      `asset://localhost/${encodeURIComponent("/vault/notes/img/a.png")}`,
    )
    expect(resolveVaultImageSrc("../assets/b.png")).toBe(
      `asset://localhost/${encodeURIComponent("/vault/assets/b.png")}`,
    )
  })

  it("decodes percent-encoded paths before resolving", () => {
    expect(resolveVaultImageSrc("my%20pic%20(1).png")).toBe(
      `asset://localhost/${encodeURIComponent("/vault/notes/my pic (1).png")}`,
    )
  })

  it("tolerates malformed percent-encoding", () => {
    expect(resolveVaultImageSrc("100%.png")).toBe(
      `asset://localhost/${encodeURIComponent("/vault/notes/100%.png")}`,
    )
  })

  it("returns the raw URL when no document is open", () => {
    useStore.setState({ openDoc: null })
    expect(resolveVaultImageSrc("img/a.png")).toBe("img/a.png")
  })
})

describe("liveWikilinkExtension", () => {
  it("hides brackets when the cursor is away", () => {
    const view = mount("hello\n\nsee [[Alpha]] now", 0)
    expect(lineText(view)).toContain("see Alpha now")
    expect(lineText(view)).not.toContain("[[")
    view.destroy()
  })

  it("hides `target|` for aliases, showing only the label", () => {
    const view = mount("hello\n\nsee [[Alpha|the first]] now", 0)
    const text = lineText(view)
    expect(text).toContain("see the first now")
    expect(text).not.toContain("Alpha|")
    view.destroy()
  })

  it("reveals the raw brackets when the cursor touches the link", () => {
    const doc = "hello\n\nsee [[Alpha|the first]] now"
    const view = mount(doc, doc.indexOf("Alpha") + 2)
    expect(lineText(view)).toContain("[[Alpha|the first]]")
    // Moving away hides them again.
    view.dispatch({ selection: { anchor: 0 } })
    expect(lineText(view)).not.toContain("[[")
    view.destroy()
  })

  it("attaches classes, data-target and title", () => {
    const view = mount("x\n\n[[Alpha|label]] and [[Missing]]", 0)
    const links = view.contentDOM.querySelectorAll<HTMLElement>(".wikilink")
    expect(links).toHaveLength(2)
    expect(links[0]!.dataset.target).toBe("Alpha")
    expect(links[0]!.classList.contains("wikilink--resolved")).toBe(true)
    expect(links[0]!.classList.contains("cm-wikilink")).toBe(true)
    expect(links[0]!.getAttribute("title")).toBeTruthy()
    expect(links[1]!.dataset.target).toBe("Missing")
    expect(links[1]!.classList.contains("wikilink--unknown")).toBe(true)
    view.destroy()
  })

  it("skips wikilinks inside inline code and fenced code", () => {
    const doc = "x\n\n`[[Alpha]]`\n\n```\n[[Alpha]]\n```\n"
    const view = mount(doc, 0)
    expect(view.contentDOM.querySelectorAll(".wikilink")).toHaveLength(0)
    expect(lineText(view)).toContain("[[Alpha]]")
    view.destroy()
  })
})

describe("legacyBlankExtension", () => {
  function mountFull(doc: string, anchor = 0) {
    const parent = document.createElement("div")
    document.body.appendChild(parent)
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc,
        selection: { anchor },
        extensions: [markdown({ extensions: [GFM] }), legacyBlankExtension],
      }),
    })
    ensureSyntaxTree(view.state, view.state.doc.length, 5000)
    view.dispatch({ selection: { anchor } })
    return view
  }
  const visible = (v: EditorView) => (v.contentDOM.textContent ?? "").replace(/​/g, "")

  it("hides a lone &#8203; line until the caret touches it, without editing the doc", () => {
    const doc = "hello\n\n&#8203;\n\nworld"
    const view = mountFull(doc, 0)
    expect(visible(view)).not.toContain("&#8203;")
    expect(view.contentDOM.querySelectorAll(".cm-line")).toHaveLength(5)
    view.dispatch({ selection: { anchor: doc.indexOf("&#8203;") + 3 } })
    expect(visible(view)).toContain("&#8203;")
    view.dispatch({ selection: { anchor: 0 } })
    expect(visible(view)).not.toContain("&#8203;")
    expect(view.state.doc.toString()).toBe(doc)
    view.destroy()
  })

  it("hides inline entities and U+200B characters", () => {
    const view = mountFull("a\n\nfoo&#8203;bar​baz", 0)
    expect(visible(view)).toContain("foobarbaz")
    expect(visible(view)).not.toContain("&#8203;")
    view.destroy()
  })

  it("leaves &#8203; inside code visible", () => {
    const view = mountFull("a\n\n`&#8203;`\n\n```\n&#8203;\n```\n", 0)
    expect(visible(view).match(/&#8203;/g)).toHaveLength(2)
    view.destroy()
  })
})

describe("hidden-token collapse", () => {
  it("forces font-size 0 on descendants of hidden marks (heading # regression)", () => {
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "x\n\n## Title", extensions: prosemarkExtensions(() => notes) }),
    })
    const css = Array.from(document.querySelectorAll("style"))
      .map((s) => s.textContent ?? "")
      .join("\n")
    expect(css).toMatch(/\.cm-hidden-token \*[^{]*\{[^}]*font-size: 0px !important/)
    view.destroy()
  })
})

describe("vaultFormattingKeymap", () => {
  const keys = vaultFormattingKeymap.map((b) => b.key)
  it("includes the formatting shortcuts", () => {
    for (const k of ["Mod-b", "Mod-i", "Mod-`", "Mod-Shift-x"]) {
      expect(keys).toContain(k)
    }
  })
  it("excludes Mod-k (owned by the command palette)", () => {
    expect(keys).not.toContain("Mod-k")
  })
})

describe("prosemarkExtensions", () => {
  it("builds a working editor state without search/fold-gutter bindings", () => {
    const state = EditorState.create({
      doc: "# Hi\n\n## Sub\n\n### Third",
      extensions: prosemarkExtensions(() => notes),
    })
    expect(state.doc.toString()).toBe("# Hi\n\n## Sub\n\n### Third")
    const parent = document.createElement("div")
    document.body.appendChild(parent)
    const view = new EditorView({ state, parent })
    expect(view.dom.querySelector(".cm-foldGutter")).toBeNull()
    expect(view.contentDOM.querySelector(".cm-heading-1")?.textContent).toContain("Hi")
    expect(view.contentDOM.querySelector(".cm-heading-2")?.textContent).toContain("Sub")
    expect(view.contentDOM.querySelector(".cm-heading-3")?.textContent).toContain("Third")
    view.destroy()
  })
})
