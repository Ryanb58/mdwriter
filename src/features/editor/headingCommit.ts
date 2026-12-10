/**
 * Block-mode "title is done" detector for auto-rename.
 *
 * In the block editor, pressing Enter at the end of a leading H1 creates a
 * trailing paragraph block — but BlockNote's markdown export trims it, so the
 * document text never gains a newline. A text-only signal therefore can't see
 * that the user moved past the title; this structural + cursor check can.
 *
 * The heading is "committed" once the cursor sits in a block strictly after
 * the H1 in document order. Requiring the cursor to have moved past it is
 * what guarantees we never fire while the title is still being typed, no
 * matter what trailing blocks the editor keeps around. See `useAutoRename`
 * for how the signal is consumed.
 */

type HeadingShape = {
  type: string
  id?: string
  props?: { level?: number }
  children?: readonly HeadingShape[]
}

function flatten(blocks: readonly HeadingShape[], out: HeadingShape[]): HeadingShape[] {
  for (const b of blocks) {
    out.push(b)
    if (b.children?.length) flatten(b.children, out)
  }
  return out
}

/**
 * Fails closed: an unknown cursor, a cursor on or above the first H1, or a
 * missing H1 are all "not committed". Blocks are walked in document order
 * (depth-first pre-order, children included).
 */
export function headingCommitted(
  blocks: readonly unknown[],
  cursorBlockId: string | null | undefined,
): boolean {
  if (cursorBlockId == null) return false
  const flat = flatten(blocks as readonly HeadingShape[], [])
  const h1Idx = flat.findIndex((b) => b.type === "heading" && b.props?.level === 1)
  if (h1Idx === -1) return false
  const cursorIdx = flat.findIndex((b) => b.id === cursorBlockId)
  return cursorIdx > h1Idx
}
