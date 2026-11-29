// @vitest-environment node
import { describe, expect, it } from "vitest"

// vite.config.ts belongs to the tsconfig.node.json project, so importing it
// statically from src/ breaks `tsc`. Resolve it at runtime instead.
const VITE_CONFIG = "../../../vite.config"

/**
 * Regression guard for 2.1 / 2.2: the vendor split must keep Shiki grammars
 * out of any manual chunk (so each language is its own lazy chunk) and keep
 * editor / markdown / CodeMirror code out of the startup chunks.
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

  it("splits CodeMirror, markdown and BlockNote into separate lazy vendor chunks", async () => {
    const chunk = await manualChunks()
    expect(chunk(nm("@codemirror/view/dist/index.js"))).toBe("codemirror-vendor")
    expect(chunk(nm("@lezer/markdown/dist/index.js"))).toBe("codemirror-vendor")
    expect(chunk(nm("react-markdown/lib/index.js"))).toBe("markdown-vendor")
    expect(chunk(nm("micromark-core-commonmark/index.js"))).toBe("markdown-vendor")
    expect(chunk(nm("hast-util-to-html/lib/index.js"))).toBe("markdown-vendor")
    expect(chunk(nm("@blocknote/core/dist/blocknote.js"))).toBe("blocknote-vendor")
    expect(chunk(nm("prosemirror-view/dist/index.js"))).toBe("blocknote-vendor")
    expect(chunk(nm("@tiptap/core/dist/index.js"))).toBe("blocknote-vendor")
    expect(chunk(nm("emoji-mart/dist/module.js"))).toBe("blocknote-vendor")
  })

  it("pins React and shared/startup deps to static chunks", async () => {
    const chunk = await manualChunks()
    expect(chunk(nm("react/index.js"))).toBe("react-vendor")
    expect(chunk(nm("react-dom/client.js"))).toBe("react-vendor")
    expect(chunk(nm("zustand/esm/index.mjs"))).toBe("vendor")
    // Shared by CodeMirror and ProseMirror keymaps: must not live in either.
    expect(chunk(nm("w3c-keyname/index.js"))).toBe("vendor")
    expect(chunk("\0vite/preload-helper.js")).toBe("vendor")
    // App code is left to Rollup.
    expect(chunk("/repo/src/App.tsx")).toBeUndefined()
  })
})
