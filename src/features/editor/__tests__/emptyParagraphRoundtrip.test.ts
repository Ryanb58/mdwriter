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
})
