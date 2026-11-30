import { describe, it, expect } from "vitest"
import { basename, parent, joinPath, isMarkdown, relativeTo, remapPath, pathIsWithin } from "../paths"
import { useStore } from "../store"

describe("paths", () => {
  it("basename returns last segment", () => {
    expect(basename("/a/b/c.md")).toBe("c.md")
    expect(basename("c.md")).toBe("c.md")
  })

  it("parent returns parent dir", () => {
    expect(parent("/a/b/c.md")).toBe("/a/b")
    expect(parent("/a")).toBe("")
  })

  it("joinPath joins with separator", () => {
    expect(joinPath("/a/b", "c.md")).toBe("/a/b/c.md")
    expect(joinPath("/a/b/", "c.md")).toBe("/a/b/c.md")
  })

  it("isMarkdown detects md extensions", () => {
    expect(isMarkdown("a.md")).toBe(true)
    expect(isMarkdown("a.markdown")).toBe(true)
    expect(isMarkdown("a.txt")).toBe(false)
  })

  describe("relativeTo", () => {
    it("returns path under root", () => {
      expect(relativeTo("/vault", "/vault/notes/a.md")).toBe("notes/a.md")
    })

    it("returns empty string when path equals root", () => {
      expect(relativeTo("/vault", "/vault")).toBe("")
    })

    it("strips trailing separator on root", () => {
      expect(relativeTo("/vault/", "/vault/a.md")).toBe("a.md")
    })

    it("returns path unchanged when outside root", () => {
      expect(relativeTo("/vault", "/other/a.md")).toBe("/other/a.md")
    })

    it("does not match sibling sharing a prefix", () => {
      // "/vault-2/a.md" must not be mistaken for a child of "/vault"
      expect(relativeTo("/vault", "/vault-2/a.md")).toBe("/vault-2/a.md")
    })

    it("supports windows-style backslash separators", () => {
      expect(relativeTo("C:\\vault", "C:\\vault\\notes\\a.md")).toBe("notes\\a.md")
    })

    it("does not treat backslash in posix path as separator", () => {
      // On POSIX, backslash is a valid filename character; only root's style
      // should determine the separator.
      expect(relativeTo("/vault", "/vault/notes\\weird.md")).toBe(
        "notes\\weird.md",
      )
    })
  })
})

describe("remapPath (single shared implementation)", () => {
  it("maps the root itself and its descendants", () => {
    expect(remapPath("/v/old", "/v/old", "/v/new")).toBe("/v/new")
    expect(remapPath("/v/old/a/b.md", "/v/old", "/v/new")).toBe("/v/new/a/b.md")
    expect(remapPath("C:\\v\\old\\a.md", "C:\\v\\old", "C:\\v\\new")).toBe("C:\\v\\new\\a.md")
  })

  it("does not treat a sibling with a shared prefix as a descendant", () => {
    expect(remapPath("/v/old-2/a.md", "/v/old", "/v/new")).toBeNull()
    expect(remapPath("/v/other.md", "/v/old", "/v/new")).toBeNull()
  })

  it("honours a trailing separator on the source root", () => {
    // The store's former copy built `from + "/"` unconditionally, so `/v/old/`
    // looked for `/v/old//` and silently missed every descendant.
    expect(remapPath("/v/old/a.md", "/v/old/", "/v/new/")).toBe("/v/new/a.md")
    expect(remapPath("/note.md", "/", "/archive")).toBe("/archive/note.md")
  })

  it("does not double the separator when only the target has one", () => {
    expect(remapPath("/v/old/a.md", "/v/old", "/v/new/")).toBe("/v/new/a.md")
  })

  it("agrees with pathIsWithin on membership", () => {
    const cases: Array<[string, string]> = [
      ["/v/old", "/v/old"],
      ["/v/old/a", "/v/old"],
      ["/v/old/a", "/v/old/"],
      ["/v/old-2", "/v/old"],
      ["/x", "/"],
      ["C:\\v\\a", "C:\\v"],
    ]
    for (const [path, root] of cases) {
      expect(remapPath(path, root, root) !== null).toBe(pathIsWithin(path, root))
    }
  })
})

describe("store path remaps use the shared remapPath", () => {
  it("remapPinnedPath follows a rename given with a trailing separator", () => {
    useStore.setState({ pinnedPaths: ["/v/old/a.md", "/v/keep.md"] })
    useStore.getState().remapPinnedPath("/v/old/", "/v/new/")
    expect(useStore.getState().pinnedPaths).toEqual(["/v/new/a.md", "/v/keep.md"])
  })

  it("removePinnedUnder honours a trailing separator", () => {
    useStore.setState({ pinnedPaths: ["/v/gone/a.md", "/v/keep.md"] })
    useStore.getState().removePinnedUnder(["/v/gone/"])
    expect(useStore.getState().pinnedPaths).toEqual(["/v/keep.md"])
  })

  it("remapBlockModeOverride follows a folder rename", () => {
    useStore.setState({ blockModeOverrides: { "/v/old/a.md": "fp" } })
    useStore.getState().remapBlockModeOverride("/v/old/", "/v/new")
    expect(useStore.getState().blockModeOverrides).toEqual({ "/v/new/a.md": "fp" })
  })
})
