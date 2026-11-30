// @vitest-environment jsdom
import { BlockNoteEditor } from "@blocknote/core"
import { describe, expect, it } from "vitest"
import {
  EMPTY_PARAGRAPH_MARKER,
  encodeEmptyParagraphMarkers,
  prepareBlocksForMarkdownExport,
  restoreEmptyParagraphs,
} from "../emptyParagraphRoundtrip"
import { editorSchema } from "../wikilinkInline"

describe("empty paragraph Markdown round-trip", () => {
  it("preserves an empty paragraph between two text paragraphs", async () => {
    const editor = BlockNoteEditor.create({ schema: editorSchema })
    const blocks = [
      { type: "paragraph", content: "Before" },
      { type: "paragraph", content: [] },
      { type: "paragraph", content: "After" },
    ]

    const markdown = encodeEmptyParagraphMarkers(
      await editor.blocksToMarkdownLossy(prepareBlocksForMarkdownExport(blocks)),
    )
    const reparsed = restoreEmptyParagraphs(
      await editor.tryParseMarkdownToBlocks(markdown),
    )

    expect(markdown).toBe(`Before\n\n${EMPTY_PARAGRAPH_MARKER}\n\nAfter\n`)
    expect(reparsed).toHaveLength(3)
    expect(reparsed[1]).toMatchObject({ type: "paragraph", content: [] })
  })

  it("does not turn a blank separator in ordinary Markdown into a new paragraph", async () => {
    const editor = BlockNoteEditor.create({ schema: editorSchema })

    const reparsed = restoreEmptyParagraphs(
      await editor.tryParseMarkdownToBlocks("Before\n\nAfter\n"),
    )

    expect(reparsed).toHaveLength(2)
  })

  it("returns original references for subtrees without empty paragraphs (1B2)", () => {
    const untouchedChild = { id: "c1", type: "paragraph", content: [{ type: "text", text: "x" }] }
    const untouched = { id: "a", type: "bulletListItem", content: [], children: [untouchedChild] }
    const emptyChild = { id: "c2", type: "paragraph", content: [] }
    const touched = { id: "b", type: "bulletListItem", content: [], children: [emptyChild] }
    const plain = { id: "d", type: "paragraph", content: "Plain" }

    const clean = [untouched, plain]
    expect(prepareBlocksForMarkdownExport(clean)).toBe(clean)

    const mixed = [untouched, touched, plain]
    const out = prepareBlocksForMarkdownExport(mixed) as unknown as typeof mixed
    expect(out).not.toBe(mixed)
    expect(out[0]).toBe(untouched)
    expect(out[2]).toBe(plain)
    expect(out[1]).not.toBe(touched)
    expect((out[1] as { children: unknown[] }).children[0]).toMatchObject({ id: "c2", content: "\u200b" })
    // Never mutates the live editor document.
    expect(emptyChild.content).toEqual([])
  })

  it("produces byte-identical Markdown to the previous full-clone export", async () => {
    const editor = BlockNoteEditor.create({ schema: editorSchema })
    const corpus = [
      "Before\n\n&#8203;\n\nAfter\n",
      "- one\n  - nested\n    - deeper\n- two\n\n1. first\n2. second\n   - mixed child\n",
      "| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n\nAfter table\n",
      "# Title\n\n&#8203;\n\n- item\n\n  &#8203;\n\n> quote\n\n```ts\nconst x = 1\n```\n",
      "Plain **bold** _em_ `code` [link](https://example.com)\n",
    ]
    for (const source of corpus) {
      const parsed = restoreEmptyParagraphs(await editor.tryParseMarkdownToBlocks(source))
      editor.replaceBlocks(editor.document, parsed)
      const live = editor.document as never
      const viaNew = await editor.blocksToMarkdownLossy(prepareBlocksForMarkdownExport(live))
      const viaOld = await editor.blocksToMarkdownLossy(legacyPrepare(live))
      expect(encodeEmptyParagraphMarkers(viaNew)).toBe(encodeEmptyParagraphMarkers(viaOld))
    }
    // Also an editor document with genuinely empty paragraphs, nested.
    editor.replaceBlocks(editor.document, [
      { type: "paragraph", content: "A" },
      { type: "paragraph", content: [] },
      {
        type: "bulletListItem",
        content: "list",
        children: [{ type: "paragraph", content: [] }, { type: "bulletListItem", content: "kid" }],
      },
      { type: "paragraph", content: [] },
    ] as never)
    const live = editor.document as never
    expect(await editor.blocksToMarkdownLossy(prepareBlocksForMarkdownExport(live)))
      .toBe(await editor.blocksToMarkdownLossy(legacyPrepare(live)))
  })
})

type LegacyBlock = { type?: unknown; content?: unknown; children?: LegacyBlock[] }

// The pre-1B2 implementation, kept verbatim as an oracle.
function legacyPrepare(blocks: readonly LegacyBlock[]): never {
  return blocks.map((block) => ({
    ...block,
    ...(block.type === "paragraph" &&
    (block.content === undefined ||
      block.content === "" ||
      (Array.isArray(block.content) && block.content.length === 0))
      ? { content: "\u200b" }
      : {}),
    ...(block.children ? { children: legacyPrepare(block.children) } : {}),
  })) as never
}
