import { describe, expect, it } from "vitest"
import {
  formatYamlNumber,
  getFrontmatterValues,
  parseDoc,
  setFrontmatterField,
  validatePropertyKey,
  yamlScalar,
} from "../doc"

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

describe("yamlScalar numbers and Unicode separators (4.C2)", () => {
  it.each([
    [1e-7, "0.0000001"],
    [1e21, "1000000000000000000000"],
    [123456789012345678901234, "123456789012345690000000"],
    [0.1 + 0.2, "0.30000000000000004"],
    [-1.5e-10, "-0.00000000015"],
    [1.5e300, `15${"0".repeat(299)}`],
    [5e-324, `0.${"0".repeat(323)}5`],
    [-0, "0"],
    [42, "42"],
    [-3.25, "-3.25"],
  ])("formats %d without exponent notation and reads it back", (n, expected) => {
    expect(formatYamlNumber(n)).toBe(expected)
    expect(yamlScalar(n)).toBe(expected)
    const text = setFrontmatterField("body", "k", n)
    expect(text).toContain(`k: ${expected}\n`)
    expect(getFrontmatterValues(text)).toEqual({ k: Object.is(n, -0) ? 0 : n })
  })

  it("writes non-finite numbers as null", () => {
    expect(yamlScalar(Number.NaN)).toBe("null")
    expect(yamlScalar(Number.POSITIVE_INFINITY)).toBe("null")
  })

  it.each(["\u2028", "a\u2028b", "a\u2029b", "a\u0085b", "x\u0080y\u009f", "\u2028\u2029\u0085"])(
    "escapes %j as \\uXXXX inside a double-quoted scalar and round-trips",
    (v) => {
      const out = yamlScalar(v)
      expect(out.startsWith('"')).toBe(true)
      expect(out).not.toMatch(/[\u0080-\u009f\u2028\u2029]/)
      expect(out).toMatch(/\\u(?:2028|2029|0085|0080|009f)/)
      expect(JSON.parse(out)).toBe(v)
      const text = setFrontmatterField("---\nother: 1\n---\n\nbody", "k", v)
      expect(getFrontmatterValues(text)).toEqual({ other: 1, k: v })
      expect(getFrontmatterValues(setFrontmatterField("body", "k", [v, "z"]))).toEqual({ k: [v, "z"] })
    },
  )

  // C2-F1: DEL was quoted but left raw, and PyYAML rejected the whole
  // frontmatter ("special characters are not allowed"). Same for U+FFFE/U+FFFF.
  it.each(["a\u007fb", "\u007f", "x\ufffey", "x\uffffy", "\u007f\u0080\u009f"])(
    "escapes non-printable %j and round-trips through parseDoc",
    (v) => {
      const out = yamlScalar(v)
      expect(out.startsWith('"')).toBe(true)
      expect(out).not.toMatch(/[\u007f-\u009f\ufffe\uffff]/)
      expect(JSON.parse(out)).toBe(v)
      const text = setFrontmatterField("---\nother: 1\n---\n\nbody", "k", v)
      expect(text).not.toMatch(/[\u007f-\u009f\ufffe\uffff]/)
      const parsed = parseDoc(text)
      expect(parsed.parseError).toBeNull()
      expect(parsed.values).toEqual({ other: 1, k: v })
      expect(parseDoc(setFrontmatterField("body", "k", [v, "z"])).values).toEqual({ k: [v, "z"] })
    },
  )
})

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
