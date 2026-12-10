// @vitest-environment node
import { describe, expect, it } from "vitest"

// vite.config.ts belongs to the tsconfig.node.json project, so importing it
// statically from src/ breaks `tsc`. Resolve it at runtime instead.
const VITE_CONFIG = "../../../vite.config"

/**
 * Regression guard for 2.1 / 2.2: the vendor split must keep Shiki grammars
 * out of any manual chunk (so each language is its own lazy chunk) and keep
 * editor (ProseMark + CodeMirror) / markdown code out of the startup chunks.
 */
type ManualChunks = (id: string) => string | undefined

async function manualChunks(): Promise<ManualChunks> {
  const viteConfig: unknown = (await import(/* @vite-ignore */ VITE_CONFIG)).default
  const resolved = typeof viteConfig === "function"
    ? await (viteConfig as (env: unknown) => Promise<unknown>)({ command: "build", mode: "production" })
    : viteConfig
  const output = (resolved as { build: { rollupOptions: { output: { manualChunks: ManualChunks } } } })
    .build.rollupOptions.output
  return output.manualChunks
}

const nm = (pkgPath: string) =>
  `/repo/node_modules/.pnpm/x@1.0.0/node_modules/${pkgPath}`

describe("vite manualChunks", () => {
  it("leaves Shiki grammars and themes unassigned so they split per language", async () => {
    const chunk = await manualChunks()
    expect(chunk(nm("@shikijs/langs-precompiled/dist/python.mjs"))).toBeUndefined()
    expect(chunk(nm("@shikijs/langs-precompiled/dist/cpp.mjs"))).toBeUndefined()
    expect(chunk(nm("@shikijs/themes/dist/github-dark.mjs"))).toBeUndefined()
    expect(chunk(nm("@shikijs/core/dist/index.mjs"))).toBe("shiki-vendor")
    expect(chunk(nm("@shikijs/engine-javascript/dist/engine-raw.mjs"))).toBe("shiki-vendor")
    expect(chunk(nm("oniguruma-to-es/dist/esm/index.js"))).toBe("shiki-vendor")
  })

  it("routes CodeMirror and ProseMark into one lazy chunk, markdown into another", async () => {
    const chunk = await manualChunks()
    expect(chunk(nm("@codemirror/view/dist/index.js"))).toBe("codemirror-vendor")
    expect(chunk(nm("@codemirror/lang-markdown/dist/index.js"))).toBe("codemirror-vendor")
    expect(chunk(nm("@lezer/markdown/dist/index.js"))).toBe("codemirror-vendor")
    expect(chunk(nm("@prosemark/core/dist/main.js"))).toBe("codemirror-vendor")
    expect(chunk(nm("ajv/dist/ajv.js"))).toBe("codemirror-vendor")
    expect(chunk(nm("node-emoji/lib/index.js"))).toBe("codemirror-vendor")
    // Lazy fenced-code grammars from @codemirror/language-data split per language.
    expect(chunk(nm("@codemirror/lang-python/dist/index.js"))).toBeUndefined()
    expect(chunk(nm("@codemirror/legacy-modes/mode/shell.js"))).toBeUndefined()
    expect(chunk(nm("@lezer/python/dist/index.js"))).toBeUndefined()
    expect(chunk(nm("react-markdown/lib/index.js"))).toBe("markdown-vendor")
    expect(chunk(nm("micromark-core-commonmark/index.js"))).toBe("markdown-vendor")
    expect(chunk(nm("hast-util-to-html/lib/index.js"))).toBe("markdown-vendor")
  })

  it("no longer emits a blocknote-vendor chunk", async () => {
    const chunk = await manualChunks()
    const ids = [
      "@blocknote/core/dist/blocknote.js",
      "prosemirror-view/dist/index.js",
      "@tiptap/core/dist/index.js",
      "@mantine/core/esm/index.mjs",
      "emoji-mart/dist/module.js",
      "react-markdown/lib/index.js",
      "@codemirror/view/dist/index.js",
      "@prosemark/core/dist/main.js",
      "zustand/esm/index.mjs",
    ]
    for (const id of ids) expect(chunk(nm(id))).not.toBe("blocknote-vendor")
  })

  it("pins React and shared/startup deps to static chunks", async () => {
    const chunk = await manualChunks()
    expect(chunk(nm("react/index.js"))).toBe("react-vendor")
    expect(chunk(nm("react-dom/client.js"))).toBe("react-vendor")
    expect(chunk(nm("zustand/esm/index.mjs"))).toBe("vendor")
    // Shared micro-dep that must stay in the static chunk, not a lazy editor chunk.
    expect(chunk(nm("w3c-keyname/index.js"))).toBe("vendor")
    expect(chunk("\0vite/preload-helper.js")).toBe("vendor")
    // App code is left to Rollup.
    expect(chunk("/repo/src/App.tsx")).toBeUndefined()
  })
})
