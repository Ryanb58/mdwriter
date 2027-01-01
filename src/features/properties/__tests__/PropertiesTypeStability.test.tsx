// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it } from "vitest"
import { useStore } from "../../../lib/store"
import { getFrontmatterValues } from "../../../lib/doc"
import { PropertiesPane } from "../PropertiesPane"

// 4.C2: Properties fields must not flip type (and unmount the input) while the
// user types, numbers must allow transient text, and keys must be validated.

function open(text: string, path = "/vault/note.md") {
  act(() => {
    useStore.getState().openAnalyzedDocument(path, text, "disk")
  })
}
const text = () => useStore.getState().openDoc?.text ?? ""
const values = () => getFrontmatterValues(text())

/** Type `final` one character at a time, like a user would. */
function typeInto(input: HTMLElement, final: string) {
  for (let i = 1; i <= final.length; i++) {
    fireEvent.change(input, { target: { value: final.slice(0, i) } })
  }
}

describe("Properties type stability (4.C2)", () => {
  beforeEach(() => {
    useStore.setState({
      openDoc: null,
      editorMode: "block",
      preferredEditorMode: "block",
      loadError: null,
    })
  })

  const cases: Array<[string, string]> = [
    ["1", 'note: "1"'],
    ["12", 'note: "12"'],
    ["123 Main St", "note: 123 Main St"],
    ["true", 'note: "true"'],
    ["null", 'note: "null"'],
    ["2026-11-29", 'note: "2026-11-29"'],
  ]

  it.each(cases)("typing %j keeps the same focused text input and writes a string", (typed, yamlLine) => {
    open("---\nnote: hello\n---\n\nbody")
    render(<PropertiesPane />)
    const input = screen.getByRole("textbox", { name: "note value" })
    input.focus()
    fireEvent.change(input, { target: { value: "" } })

    for (let i = 1; i <= typed.length; i++) {
      fireEvent.change(screen.getByRole("textbox", { name: "note value" }), {
        target: { value: typed.slice(0, i) },
      })
      // Same DOM node, still focused, after every keystroke.
      const now = screen.getByRole("textbox", { name: "note value" })
      expect(now).toBe(input)
      expect(document.activeElement).toBe(input)
    }

    expect(input).toHaveValue(typed)
    expect(text()).toContain(`\n${yamlLine}\n`)
    expect(values()).toEqual({ note: typed })
    expect(text().endsWith("\n\nbody")).toBe(true)
  })

  it("typing into an empty (null) field keeps the same input", () => {
    open("---\nnote: null\n---\n\nbody")
    render(<PropertiesPane />)
    const input = screen.getByRole("textbox", { name: "note value" })
    input.focus()
    typeInto(input, "42")
    expect(screen.getByRole("textbox", { name: "note value" })).toBe(input)
    expect(document.activeElement).toBe(input)
    expect(values()).toEqual({ note: "42" })
  })

  it("number field: clearing writes null (not 0), '-' and '1.' are held as drafts", () => {
    open("---\ncount: 5\n---\n\nbody")
    render(<PropertiesPane />)
    const input = screen.getByRole("textbox", { name: "count value" })
    input.focus()

    fireEvent.change(input, { target: { value: "" } })
    expect(values()).toEqual({ count: null })
    expect(text()).toContain("count: null\n")
    expect(screen.getByRole("textbox", { name: "count value" })).toBe(input)
    expect(input).toHaveValue("")

    fireEvent.change(input, { target: { value: "-" } })
    expect(input).toHaveValue("-")
    expect(values()).toEqual({ count: null })
    expect(text()).not.toMatch(/NaN|count: 0/)

    fireEvent.change(input, { target: { value: "-3" } })
    expect(values()).toEqual({ count: -3 })

    fireEvent.change(input, { target: { value: "-3." } })
    expect(input).toHaveValue("-3.")
    expect(values()).toEqual({ count: -3 })

    fireEvent.change(input, { target: { value: "-3.5" } })
    expect(values()).toEqual({ count: -3.5 })
    expect(screen.getByRole("textbox", { name: "count value" })).toBe(input)
    expect(document.activeElement).toBe(input)

    // Blur drops uncommitted transient text back to the stored value.
    fireEvent.change(input, { target: { value: "-3.5e" } })
    fireEvent.blur(input)
    expect(input).toHaveValue("-3.5")
  })

  it.each([
    ["0.0000001", "count: 0.0000001", 1e-7],
    ["1000000000000000000000", "count: 1000000000000000000000", 1e21],
  ])("number field: %j is written without exponent and stays a number input", (typed, line, num) => {
    open("---\ncount: 5\n---\n\nbody")
    render(<PropertiesPane />)
    const input = screen.getByRole("textbox", { name: "count value" })
    input.focus()
    fireEvent.change(input, { target: { value: "" } })
    for (let i = 1; i <= typed.length; i++) {
      fireEvent.change(screen.getByRole("textbox", { name: "count value" }), {
        target: { value: typed.slice(0, i) },
      })
      expect(screen.getByRole("textbox", { name: "count value" })).toBe(input)
    }
    expect(text()).toContain(`\n${line}\n`)
    expect(text()).not.toMatch(/e[-+]?\d/)
    expect(values()).toEqual({ count: num })
    // Blur redisplays the committed value in the same committable digits.
    fireEvent.blur(input)
    expect(input).toHaveValue(typed)
    expect(input).not.toHaveAttribute("aria-invalid")
  })

  // C2-F2: 309+ digits parse to Infinity, which used to be written as
  // `count: null`. Hold it as an invalid draft instead.
  it("number field: an overflowing digit string is never committed", () => {
    open("---\ncount: 5\n---\n\nbody")
    render(<PropertiesPane />)
    const input = screen.getByRole("textbox", { name: "count value" }) as HTMLInputElement
    input.focus()
    const huge = "9".repeat(400)
    fireEvent.change(input, { target: { value: huge } })
    expect(values()).toEqual({ count: 5 })
    expect(text()).toContain("count: 5\n")
    expect(input).toHaveValue(huge)
    expect(input).toHaveAttribute("aria-invalid", "true")
    expect(screen.getByRole("textbox", { name: "count value" })).toBe(input)

    // Typing digit by digit commits up to the last finite prefix only.
    fireEvent.change(input, { target: { value: "" } })
    typeInto(input, huge)
    const committed = values().count
    expect(typeof committed).toBe("number")
    expect(Number.isFinite(committed)).toBe(true)
    expect(text()).not.toContain("count: null")

    // Blur drops the uncommittable draft back to the stored value.
    fireEvent.blur(input)
    expect(Number(input.value)).toBe(committed)
    expect(input).not.toHaveAttribute("aria-invalid")
  })

  it.each(["a\u2028b", "a\u2029b", "a\u0085b", "\u2028"])(
    "string field: %j with a Unicode line separator keeps the field",
    (typed) => {
      open("---\nnote: hello\n---\n\nbody")
      render(<PropertiesPane />)
      const input = screen.getByRole("textbox", { name: "note value" })
      fireEvent.change(input, { target: { value: typed } })
      expect(text()).not.toMatch(/[\u0085\u2028\u2029]/)
      expect(values()).toEqual({ note: typed })
      expect(screen.getByRole("textbox", { name: "note value" })).toBe(input)
    },
  )

  it("number field picks up external edits", () => {
    open("---\ncount: 5\n---\n\nbody")
    render(<PropertiesPane />)
    act(() => {
      useStore.getState().editOpenDoc("---\ncount: 9\n---\n\nbody")
    })
    expect(screen.getByRole("textbox", { name: "count value" })).toHaveValue("9")
  })

  it("doesn't erase the time or timezone when editing a timestamp's date", () => {
    open("---\ncreated: 2026-06-01T10:15:30+02:00\n---\n\nbody")
    render(<PropertiesPane />)
    fireEvent.change(screen.getByLabelText("created value"), { target: { value: "2026-07-01" } })
    expect(values().created).toBe("2026-07-01T10:15:30+02:00")
  })

  it("date field: clearing keeps the date picker instead of flipping to text", () => {
    open("---\ndue: 2026-11-29\n---\n\nbody")
    const { container } = render(<PropertiesPane />)
    const date = container.querySelector('input[type="date"]') as HTMLInputElement
    expect(date).not.toBeNull()
    fireEvent.change(date, { target: { value: "" } })
    expect(values()).toEqual({ due: "" })
    expect(container.querySelector('input[type="date"]')).toBe(date)
    expect(screen.queryByRole("textbox", { name: "due value" })).toBeNull()
  })
})

describe("Property key validation (4.C2)", () => {
  beforeEach(() => {
    useStore.setState({ openDoc: null, editorMode: "block", loadError: null })
  })

  it("new field: whitespace / colon / duplicate names show a message and write nothing", () => {
    open("---\ntitle: T\n---\n\nbody")
    render(<PropertiesPane />)
    const before = text()
    fireEvent.click(screen.getByRole("button", { name: "Add field" }))
    const name = screen.getByRole("textbox", { name: "New property name" })

    fireEvent.change(name, { target: { value: "my key" } })
    expect(screen.getByRole("alert")).toHaveTextContent(/spaces/)
    fireEvent.keyDown(name, { key: "Enter" })
    // Enter is refused: the draft row stays open, nothing written.
    expect(screen.getByRole("textbox", { name: "New property name" })).toBe(name)
    expect(text()).toBe(before)

    fireEvent.change(name, { target: { value: "a:b" } })
    expect(screen.getByRole("alert")).toHaveTextContent(/colon/)

    fireEvent.change(name, { target: { value: "title" } })
    expect(screen.getByRole("alert")).toHaveTextContent(/already exists/)
    fireEvent.keyDown(name, { key: "Enter" })
    expect(text()).toBe(before)

    fireEvent.change(name, { target: { value: "status" } })
    expect(screen.queryByRole("alert")).toBeNull()
    fireEvent.keyDown(name, { key: "Enter" })
    expect(values()).toEqual({ title: "T", status: "" })
  })

  it("rename: invalid / duplicate names show a message; Enter refused, blur reverts", () => {
    open("---\ntitle: T\ntags: x\n---\n\nbody")
    render(<PropertiesPane />)
    const before = text()
    fireEvent.click(screen.getByTitle(/^title — click to rename/))
    const input = screen.getByRole("textbox", { name: "Property name" })

    fireEvent.change(input, { target: { value: "my title" } })
    expect(screen.getByRole("alert")).toHaveTextContent(/spaces/)
    fireEvent.keyDown(input, { key: "Enter" })
    expect(screen.getByRole("textbox", { name: "Property name" })).toBe(input)
    expect(text()).toBe(before)

    fireEvent.change(input, { target: { value: "tags" } })
    expect(screen.getByRole("alert")).toHaveTextContent(/already exists/)
    fireEvent.blur(input)
    expect(screen.queryByRole("textbox", { name: "Property name" })).toBeNull()
    expect(text()).toBe(before)

    fireEvent.click(screen.getByTitle(/^title — click to rename/))
    const again = screen.getByRole("textbox", { name: "Property name" })
    fireEvent.change(again, { target: { value: "heading" } })
    fireEvent.keyDown(again, { key: "Enter" })
    expect(values()).toEqual({ heading: "T", tags: "x" })
  })

  it("an open draft row is dropped when the document changes", () => {
    open("---\ntitle: T\n---\n\nbody", "/vault/a.md")
    render(<PropertiesPane />)
    fireEvent.click(screen.getByRole("button", { name: "Add field" }))
    fireEvent.change(screen.getByRole("textbox", { name: "New property name" }), {
      target: { value: "half" },
    })
    open("---\nother: 1\n---\n\nbody", "/vault/b.md")
    expect(screen.queryByRole("textbox", { name: "New property name" })).toBeNull()
    expect(screen.getByRole("button", { name: "Add field" })).toBeInTheDocument()
  })
})
