import { describe, expect, it } from "vitest"
import { getFrontmatterValues, setFrontmatterField, validatePropertyKey, yamlScalar } from "../doc"

// 4.C2: a string written by the Properties pane must read back as the very
// same string — never as a number, boolean, null or anything else.
const AMBIGUOUS = [
  "1", "12", "-1", "+1", "1.5", "-0.5", ".5", "1.", "1e3", "1E-3", "1_000",
  "0x1F", "0o17", "0b101", ".inf", "-.Inf", ".nan",
  "true", "false", "True", "FALSE", "null", "Null", "NULL", "~",
  "yes", "No", "on", "OFF", "y", "N",
  "2026-11-29", "2026-11-29T10:00:00Z", "2026-1-2",
  "[a", "{a", "&anchor", "*alias", "!tag", "|", ">", "%x", "@x", "`x", "?", ",x",
  "'x", "\"x", "a: b", "a #b", "- item", " lead", "trail ", "line\nbreak", "tab\there",
]
const PLAIN = ["draft", "123 Main St", "hello world", "a\"b", "nullable", "trueish", "v1", "1st"]

describe("yamlScalar (4.C2)", () => {
  it.each(AMBIGUOUS)("quotes %j so it reads back as the same string", (v) => {
    const out = yamlScalar(v)
    expect(out.startsWith('"')).toBe(true)
    expect(JSON.parse(out)).toBe(v)
    const text = setFrontmatterField("body", "k", v)
    expect(getFrontmatterValues(text)).toEqual({ k: v })
  })

  it.each(PLAIN)("leaves unambiguous %j plain and round-trips it", (v) => {
    expect(yamlScalar(v)).toBe(v)
    const text = setFrontmatterField("body", "k", v)
    expect(text).toContain(`k: ${v}\n`)
    expect(getFrontmatterValues(text)).toEqual({ k: v })
  })

  it("keeps the empty string as a bare key", () => {
    expect(setFrontmatterField("---\nk: x\n---\nb", "k", "")).toBe("---\nk: \n---\nb")
    expect(getFrontmatterValues(setFrontmatterField("b", "k", ""))).toEqual({ k: "" })
  })

  it("still writes real numbers, booleans and null unquoted", () => {
    expect(yamlScalar(3)).toBe("3")
    expect(yamlScalar(-2.5)).toBe("-2.5")
    expect(yamlScalar(true)).toBe("true")
    expect(yamlScalar(null)).toBe("null")
    expect(yamlScalar(Number.NaN)).toBe("null")
  })
})

describe("validatePropertyKey (4.C2)", () => {
  it("accepts ordinary keys", () => {
    expect(validatePropertyKey("status")).toBeNull()
    expect(validatePropertyKey("due_date")).toBeNull()
    expect(validatePropertyKey("a.b-c")).toBeNull()
  })
  it("rejects empty, whitespace, colons and leading indicators", () => {
    expect(validatePropertyKey("")).toMatch(/empty/)
    expect(validatePropertyKey("my key")).toMatch(/spaces/)
    expect(validatePropertyKey("a\tb")).toMatch(/spaces/)
    expect(validatePropertyKey("a:b")).toMatch(/colon/)
    expect(validatePropertyKey("#x")).toMatch(/start with/)
    expect(validatePropertyKey("-x")).toMatch(/start with/)
    expect(validatePropertyKey("[x")).toMatch(/start with/)
  })
  it("rejects duplicates except the key being renamed", () => {
    expect(validatePropertyKey("tags", ["tags", "title"])).toMatch(/already exists/)
    expect(validatePropertyKey("tags", ["tags", "title"], "tags")).toBeNull()
  })
})
