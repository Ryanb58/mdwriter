import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../../../lib/ipc", () => {
  const fs: {
    // Mock vault content keyed by path. The test helpers below adapt the
    // old { frontmatter, body } shape to the unified text-buffer model
    // by combining them via the same canonical layout the production
    // helpers emit.
    files: Map<string, string>
    listTreeCalls: number
    listDirectoryCalls: string[]
  } = {
    files: new Map(),
    listTreeCalls: 0,
    listDirectoryCalls: [],
  }
  return {
    __fs: fs,
    ipc: {
      readFile: vi.fn(async (path: string) => {
        const f = fs.files.get(path)
        if (f === undefined) throw new Error(`missing ${path}`)
        // Stand-in for Rust's content digest: any pure function of the bytes
        // will do, and this one is trivially discriminating.
        return { text: f, digest: `digest:${f}` }
      }),
      listTree: vi.fn(async () => {
        fs.listTreeCalls++
        return { kind: "dir" as const, name: "vault", path: "/vault", children: [], loaded: true }
      }),
      listDirectory: vi.fn(async (path: string) => {
        fs.listDirectoryCalls.push(path)
        return {
          kind: "dir" as const,
          name: path.slice(path.lastIndexOf("/") + 1) || "vault",
          path,
          children: [],
          loaded: true,
        }
      }),
    },
  }
})

const cancelSpy = vi.fn()
vi.mock("../../../lib/writeDoc", () => ({
  cancelQueuedOpenDocSave: (path?: string) => cancelSpy(path),
}))

import { handleVaultChange, noteSelfWrite } from "../useExternalChanges"
import { useStore } from "../../../lib/store"
import * as ipcMod from "../../../lib/ipc"
import { registerPendingExportFlush } from "../../editor/blockEditorHydration"
import { analyzeDocument } from "../../../lib/documentAnalysis"

/** Mirrors the digest the mocked `readFile` above hands back. */
function digestOf(text: string): string {
  return `digest:${text}`
}

function fs(): { files: Map<string, string>; listTreeCalls: number; listDirectoryCalls: string[] } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (ipcMod as any).__fs
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

function toText(frontmatter: Record<string, unknown>, body: string): string {
  const keys = Object.keys(frontmatter)
  if (keys.length === 0) return body
  const yaml = keys
    .map((k) => {
      const v = frontmatter[k]
      if (typeof v === "string") return `${k}: ${v}`
      return `${k}: ${String(v)}`
    })
    .join("\n")
  return `---\n${yaml}\n---\n\n${body}`
}

function setFile(path: string, body: string, frontmatter: Record<string, unknown> = {}) {
  fs().files.set(path, toText(frontmatter, body))
}

function openClean(path: string, body: string, frontmatter: Record<string, unknown> = {}) {
  const text = toText(frontmatter, body)
  fs().files.set(path, text)
  useStore.setState({
    rootPath: "/vault",
    openDoc: {
      path,
      text,
      dirty: false,
      savedAt: Date.now(),
      ...analyzeDocument(path, text),
      saveStatus: "clean",
      saveError: null,
      diskDigest: digestOf(text),
    },
    docRev: 0,
  })
}

beforeEach(() => {
  fs().files.clear()
  fs().listTreeCalls = 0
  fs().listDirectoryCalls = []
  vi.mocked(ipcMod.ipc.readFile).mockClear()
  cancelSpy.mockClear()
  useStore.setState({
    rootPath: null,
    openDoc: null,
    docRev: 0,
    tree: null,
  })
})

describe("handleVaultChange — open-doc reload", () => {
  it("reloads the open doc when an external write changes the bytes", async () => {
    openClean("/vault/a.md", "old body")
    setFile("/vault/a.md", "new body from outside")

    await handleVaultChange(["/vault/a.md"])

    const s = useStore.getState()
    expect(s.openDoc?.text).toBe("new body from outside")
    expect(s.openDoc?.dirty).toBe(false)
  })

  it("bumps docRev so the BlockEditor re-initialises from the new content", async () => {
    openClean("/vault/a.md", "old")
    setFile("/vault/a.md", "new")

    await handleVaultChange(["/vault/a.md"])

    // docRev started at 0; a reload must bump it so the editor's
    // `docKey = path#docRev` changes and forces a re-init.
    expect(useStore.getState().docRev).toBe(1)
  })

  it("cancels any pending autosave before applying external content", async () => {
    openClean("/vault/a.md", "old")
    setFile("/vault/a.md", "new")

    await handleVaultChange(["/vault/a.md"])

    expect(cancelSpy).toHaveBeenCalledWith("/vault/a.md")
  })

  it("does nothing when external bytes are identical to the buffer (echo)", async () => {
    openClean("/vault/a.md", "same body")
    // disk still holds same content — this models the post-autosave echo

    await handleVaultChange(["/vault/a.md"])

    const s = useStore.getState()
    expect(s.docRev).toBe(0)
    expect(cancelSpy).not.toHaveBeenCalled()
  })

  it("preserves local edits when the doc is dirty", async () => {
    openClean("/vault/a.md", "buffer content")
    useStore.setState((prev) => ({ openDoc: { ...prev.openDoc!, dirty: true, text: "user typing in flight" } }))
    setFile("/vault/a.md", "external write")

    await handleVaultChange(["/vault/a.md"])

    const s = useStore.getState()
    expect(s.openDoc?.text).toBe("user typing in flight")
    expect(s.docRev).toBe(0)
    expect(cancelSpy).not.toHaveBeenCalled()
  })

  it("does not claim to cancel an active write", async () => {
    openClean("/vault/a.md", "buffer content")
    useStore.setState((prev) => ({
      openDoc: {
        ...prev.openDoc!,
        dirty: true,
        saveStatus: "saving",
        text: "active write bytes",
      },
    }))
    setFile("/vault/a.md", "external write")

    await handleVaultChange(["/vault/a.md"])

    expect(cancelSpy).not.toHaveBeenCalled()
    expect(useStore.getState().openDoc?.text).toBe("active write bytes")
  })

  it("does not overwrite edits made while an external re-read is in flight", async () => {
    openClean("/vault/a.md", "buffer content")
    const read = deferred<{ text: string; digest: string }>()
    vi.mocked(ipcMod.ipc.readFile).mockImplementationOnce(() => read.promise)

    const reload = handleVaultChange(["/vault/a.md"])
    await vi.waitFor(() => expect(ipcMod.ipc.readFile).toHaveBeenCalledWith("/vault/a.md"))
    useStore.getState().editOpenDoc("typed while reading")
    read.resolve({ text: "external write", digest: digestOf("external write") })
    await reload

    expect(useStore.getState().openDoc?.text).toBe("typed while reading")
    expect(useStore.getState().openDoc?.dirty).toBe(true)
    expect(cancelSpy).not.toHaveBeenCalled()
  })

  it("reloads even when the path is inside the self-write window", async () => {
    // Bug 3 regression: a vault-changed event arriving within the
    // self-write window used to be dropped entirely, so an external write
    // that landed right after an autosave was invisible to the editor and
    // got clobbered by the next save. We now always re-read and rely on
    // the bytes-equal check to filter true echoes.
    openClean("/vault/a.md", "old")
    setFile("/vault/a.md", "external")
    noteSelfWrite("/vault/a.md")

    await handleVaultChange(["/vault/a.md"])

    expect(useStore.getState().openDoc?.text).toBe("external")
    expect(useStore.getState().docRev).toBe(1)
  })

  it("treats a frontmatter-only external change as a reload", async () => {
    openClean("/vault/a.md", "same body", { title: "old" })
    setFile("/vault/a.md", "same body", { title: "new" })

    await handleVaultChange(["/vault/a.md"])

    // The new model carries the full file text; assert via the
    // parsed YAML view so the test still expresses the user-facing
    // invariant (Properties reflects the external frontmatter change).
    const text = useStore.getState().openDoc?.text ?? ""
    expect(text).toContain("title: new")
    expect(useStore.getState().docRev).toBe(1)
  })

  it("routes an external replacement through compatibility analysis", async () => {
    openClean("/vault/a.md", "safe body")
    setFile("/vault/a.md", "external footnote[^one]")

    await handleVaultChange(["/vault/a.md"])

    expect(useStore.getState().openDoc?.markdownRisks.map((risk) => risk.code)).toEqual([
      "footnote",
    ])
    expect(useStore.getState().editorMode).toBe("raw")
  })

  it("invalidates an override when external bytes no longer match it", async () => {
    useStore.setState({ rootPath: "/vault" })
    useStore.getState().openAnalyzedDocument(
      "/vault/a.md",
      "initial footnote[^one]",
      "disk",
    )
    useStore.getState().overrideBlockModeForCurrentDoc()
    fs().files.set("/vault/a.md", "different footnote[^two]")

    await handleVaultChange(["/vault/a.md"])

    expect(useStore.getState().blockModeOverrides["/vault/a.md"]).toBeUndefined()
    expect(useStore.getState().editorMode).toBe("raw")
  })

  it("ignores events whose paths don't include the open doc", async () => {
    openClean("/vault/a.md", "old")
    setFile("/vault/a.md", "old")

    await handleVaultChange(["/vault/other.md"])

    expect(useStore.getState().docRev).toBe(0)
  })
})

describe("handleVaultChange — tree refresh", () => {
  it("refreshes only loaded parents affected by external changes", async () => {
    useStore.setState({
      rootPath: "/vault",
      tree: {
        kind: "dir",
        name: "vault",
        path: "/vault",
        loaded: true,
        children: [
          { kind: "dir", name: "loaded", path: "/vault/loaded", loaded: true, children: [] },
          { kind: "dir", name: "cold", path: "/vault/cold", loaded: false, children: [] },
        ],
      },
    })

    await handleVaultChange([
      "/vault/loaded/a.md",
      "/vault/cold/b.md",
      "/vault/root.md",
    ])

    expect(fs().listDirectoryCalls).toEqual(["/vault/loaded", "/vault"])
    expect(fs().listTreeCalls).toBe(0)
  })

  it("does not let a stale refresh replace a newer vault tree", async () => {
    useStore.setState({
      rootPath: "/vault",
      tree: { kind: "dir", name: "vault", path: "/vault", children: [], loaded: true },
    })
    const oldRefresh = deferred<{
      kind: "dir"
      name: string
      path: string
      children: never[]
      loaded: boolean
    }>()
    vi.mocked(ipcMod.ipc.listDirectory).mockImplementationOnce(() => oldRefresh.promise)

    const refreshing = handleVaultChange(["/vault/b.md"])
    await vi.waitFor(() => expect(ipcMod.ipc.listDirectory).toHaveBeenCalled())
    const newerTree = {
      kind: "dir" as const,
      name: "other",
      path: "/other",
      children: [],
      loaded: true,
    }
    useStore.setState({ rootPath: "/other", tree: newerTree })

    oldRefresh.resolve({
      kind: "dir",
      name: "vault",
      path: "/vault",
      children: [],
      loaded: true,
    })
    await refreshing

    expect(useStore.getState().tree).toBe(newerTree)
  })

  it("skips the tree refresh when every path is a recent self-write", async () => {
    openClean("/vault/a.md", "same")
    noteSelfWrite("/vault/a.md")

    await handleVaultChange(["/vault/a.md"])

    expect(fs().listDirectoryCalls).toEqual([])
  })

  it("bails entirely when there's no rootPath", async () => {
    // No openClean — rootPath remains null from beforeEach
    await handleVaultChange(["/vault/a.md"])
    expect(fs().listDirectoryCalls).toEqual([])
  })
})

describe("handleVaultChange — pending block export flush (1B2)", () => {
  it("flushes a pending export before the clean check, keeping local edits", async () => {
    openClean("/vault/a.md", "old body")
    setFile("/vault/a.md", "external body")
    const unregister = registerPendingExportFlush(() => {
      useStore.getState().editOpenDoc("typed locally")
    })
    try {
      await handleVaultChange(["/vault/a.md"])
    } finally {
      unregister()
    }
    const doc = useStore.getState().openDoc
    expect(doc?.text).toBe("typed locally")
    expect(doc?.dirty).toBe(true)
    expect(ipcMod.ipc.readFile).not.toHaveBeenCalled()
  })

  it("catches a flush that becomes pending during the readFile await", async () => {
    openClean("/vault/a.md", "old body")
    setFile("/vault/a.md", "external body")
    let calls = 0
    const unregister = registerPendingExportFlush(() => {
      calls++
      if (calls === 2) useStore.getState().editOpenDoc("typed during read")
    })
    try {
      await handleVaultChange(["/vault/a.md"])
    } finally {
      unregister()
    }
    const doc = useStore.getState().openDoc
    expect(ipcMod.ipc.readFile).toHaveBeenCalledTimes(1)
    expect(doc?.text).toBe("typed during read")
    expect(doc?.dirty).toBe(true)
  })

  it("with nothing pending, a clean doc still reloads", async () => {
    openClean("/vault/a.md", "old body")
    setFile("/vault/a.md", "external body")
    const flush = vi.fn()
    const unregister = registerPendingExportFlush(flush)
    try {
      await handleVaultChange(["/vault/a.md"])
    } finally {
      unregister()
    }
    expect(flush).toHaveBeenCalledTimes(2)
    expect(useStore.getState().openDoc?.text).toBe("external body")
    expect(useStore.getState().openDoc?.dirty).toBe(false)
  })
})
