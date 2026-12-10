import { describe, it, expect } from "vitest"
import { headingCommitted } from "../headingCommit"

const h1 = { type: "heading", id: "h1", props: { level: 1 } }
const h2 = { type: "heading", id: "h2", props: { level: 2 } }
const para = (id: string) => ({ type: "paragraph", id, props: {} })

describe("headingCommitted", () => {
  it("is false for a lone H1, cursor inside it (still typing the title)", () => {
    expect(headingCommitted([h1], "h1")).toBe(false)
  })

  it("is false when a block exists after the H1 but the cursor is still in the heading", () => {
    // BlockNote may keep a trailing block; while the cursor is in the heading
    // the user is still typing the title, so we must not commit.
    expect(headingCommitted([h1, para("p1")], "h1")).toBe(false)
  })

  it("is true once the cursor has left the heading (Enter pressed)", () => {
    expect(headingCommitted([h1, para("p1")], "p1")).toBe(true)
  })

  it("fails closed when the cursor is unknown", () => {
    expect(headingCommitted([h1, para("p1")], null)).toBe(false)
    expect(headingCommitted([h1, para("p1")], undefined)).toBe(false)
    expect(headingCommitted([h1], null)).toBe(false)
  })

  it("is false when the cursor id is not in the document", () => {
    expect(headingCommitted([h1, para("p1")], "nope")).toBe(false)
  })

  it("is false when the cursor is above the H1", () => {
    expect(headingCommitted([para("p0"), h1, para("p1")], "p0")).toBe(false)
  })

  it("is false with the cursor on the H1 when blocks precede and follow it", () => {
    expect(headingCommitted([para("p0"), h1, para("p1")], "h1")).toBe(false)
  })

  it("is true when the cursor is after the H1, even with blocks above it", () => {
    expect(headingCommitted([para("p0"), h1, para("p1")], "p1")).toBe(true)
  })

  it("walks nested children in document order", () => {
    const nestedH1 = { ...h1, children: [para("c1")] }
    expect(headingCommitted([nestedH1, para("p1")], "c1")).toBe(true)
    expect(headingCommitted([nestedH1, para("p1")], "h1")).toBe(false)
    const parent = { type: "paragraph", id: "parent", props: {}, children: [h1, para("c2")] }
    expect(headingCommitted([parent, para("p1")], "parent")).toBe(false)
    expect(headingCommitted([parent, para("p1")], "c2")).toBe(true)
    expect(headingCommitted([parent, para("p1")], "p1")).toBe(true)
  })

  it("is false when there is no level-1 heading", () => {
    expect(headingCommitted([h2, para("p1")], "p1")).toBe(false)
    expect(headingCommitted([para("p1")], "p1")).toBe(false)
  })

  it("is false for an empty document", () => {
    expect(headingCommitted([], null)).toBe(false)
  })

  it("only counts blocks after the H1, not before", () => {
    expect(headingCommitted([para("p0"), h1], "h1")).toBe(false)
  })
})
