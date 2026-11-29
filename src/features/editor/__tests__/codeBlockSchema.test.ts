// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest"
import { BlockNoteEditor } from "@blocknote/core"
import { editorSchema } from "../wikilinkInline"

/**
 * Verifies the schema wiring for `@blocknote/code-block`: a fenced
 * `\`\`\`python` block must parse to a `codeBlock` block carrying the
 * `python` language tag. The Shiki tokenizer is exercised at render time
 * by the ProseMirror plugin, but the language tag landing in `props` is
 * the contract we need to keep stable for highlighting to fire.
 */
describe("editorSchema code block", () => {
  it("parses ```python fenced markdown into a codeBlock with language=python", async () => {
    const editor = BlockNoteEditor.create({ schema: editorSchema })
    const md = '```python\ndef func():\n    print("hello")\n```\n'
    const blocks = await editor.tryParseMarkdownToBlocks(md)

    const codeBlocks = blocks.filter((b) => b.type === "codeBlock")
    expect(codeBlocks.length).toBe(1)
    expect((codeBlocks[0] as { props: { language: string } }).props.language).toBe("python")
  })

  it("round-trips a python code block back to fenced markdown", async () => {
    const editor = BlockNoteEditor.create({ schema: editorSchema })
    const md = '```python\ndef func():\n    print("hello")\n```\n'
    const blocks = await editor.tryParseMarkdownToBlocks(md)
    editor.replaceBlocks(editor.document, blocks)
    const out = await editor.blocksToMarkdownLossy()
    expect(out).toMatch(/```python\n/)
    expect(out).toContain('print("hello")')
  })

  // 2.1: the highlighter is lazy (grammar per dynamic import). A mounted
  // editor must still end up with Shiki token decorations for a language
  // that's present in the note, and must not throw for an unknown one.
  it("lazily highlights a python block in a mounted editor", async () => {
    const editor = BlockNoteEditor.create({ schema: editorSchema })
    const host = document.createElement("div")
    document.body.appendChild(host)
    try {
      editor.mount(host)
      const blocks = await editor.tryParseMarkdownToBlocks(
        '```python\ndef func():\n    return "hello"\n```\n\n```brainfuck\n+[-->+<]>.\n```\n',
      )
      editor.replaceBlocks(editor.document, blocks)
      await vi.waitFor(
        () => {
          const tokens = host.querySelectorAll("span.shiki")
          expect(tokens.length).toBeGreaterThan(1)
        },
        { timeout: 5000, interval: 25 },
      )
      const styled = Array.from(host.querySelectorAll<HTMLElement>("span.shiki"))
      expect(styled.some((el) => el.textContent?.includes("def"))).toBe(true)
      // The unknown-language block is still present as plain text.
      expect(host.textContent).toContain("+[-->+<]>.")
    } finally {
      editor.unmount?.()
      host.remove()
    }
  })
})
