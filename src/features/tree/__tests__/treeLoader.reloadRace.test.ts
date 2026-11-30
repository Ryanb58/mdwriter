import { beforeEach, describe, expect, it, vi } from "vitest"
import type { TreeNode } from "../../../lib/ipc"

const harness = vi.hoisted(() => ({
  listDirectory: vi.fn(),
  listTree: vi.fn(),
}))

vi.mock("../../../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/ipc")>()
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      listDirectory: harness.listDirectory,
      listTree: harness.listTree,
    },
  }
})

import { useStore } from "../../../lib/store"
import { findNode } from "../findNode"
import {
  loadDirectory,
  refreshDirectories,
  reloadLoadedDirectories,
} from "../treeLoader"

const file = (path: string): TreeNode => ({
  kind: "file",
  name: path.slice(path.lastIndexOf("/") + 1),
  path,
})

const dir = (
  path: string,
  children: TreeNode[] = [],
  loaded = true,
): TreeNode => ({
  kind: "dir",
  name: path.slice(path.lastIndexOf("/") + 1) || path,
  path,
  children,
  loaded,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const tick = () => new Promise((r) => setTimeout(r, 0))

/**
 * F-TREE-1: reloadLoadedDirectories builds its tree locally and commits once.
 * Anything loadDirectory/refreshDirectories commits while the reload is in
 * flight must survive that commit.
 */
describe("reloadLoadedDirectories vs concurrent directory loads", () => {
  beforeEach(() => {
    harness.listDirectory.mockReset()
    harness.listTree.mockReset()
    useStore.setState({
      rootPath: "/vault",
      tree: dir("/vault", [
        dir("/vault/a", [file("/vault/a/x.md")], true),
        dir("/vault/b", [], false),
      ]),
      expandedFolders: new Set(["/vault/a"]),
      loadingFolders: new Set(),
      folderLoadErrors: {},
    })
  })

  /** Start a reload and park it on its `/vault/a` listing. */
  async function startParkedReload(rootListing: TreeNode = dir("/vault", [
    dir("/vault/a", [], false),
    dir("/vault/b", [], false),
  ])) {
    const rootList = deferred<TreeNode>()
    const aList = deferred<TreeNode>()
    harness.listTree.mockReturnValue(rootList.promise)
    const reload = reloadLoadedDirectories()
    await Promise.resolve()
    rootList.resolve(rootListing)
    await tick()
    return { reload, aList }
  }

  it("a folder expanded (loaded) mid-reload keeps its children after the commit", async () => {
    const aList = deferred<TreeNode>()
    harness.listDirectory.mockImplementation((p: string) => {
      if (p === "/vault/a") return aList.promise
      if (p === "/vault/b") return Promise.resolve(dir("/vault/b", [file("/vault/b/new.md")], true))
      throw new Error("unexpected " + p)
    })
    const { reload } = await startParkedReload()
    useStore.getState().toggleFolderExpanded("/vault/b", true)
    expect(await loadDirectory("/vault/b")).toBe("loaded")
    aList.resolve(dir("/vault/a", [file("/vault/a/x.md")], true))
    await reload

    const s = useStore.getState()
    expect(findNode(s.tree, "/vault/b/new.md")).toBeTruthy()
    expect(findNode(s.tree, "/vault/b")).toMatchObject({ loaded: true })
    expect(findNode(s.tree, "/vault/a/x.md")).toBeTruthy()
    expect(s.loadingFolders.size).toBe(0)
  })

  it("a file created (refreshDirectories) mid-reload survives a stale reload listing", async () => {
    const aList = deferred<TreeNode>()
    let aCalls = 0
    harness.listDirectory.mockImplementation((p: string) => {
      if (p !== "/vault/a") throw new Error("unexpected " + p)
      aCalls++
      if (aCalls === 1) return aList.promise
      return Promise.resolve(dir("/vault/a", [file("/vault/a/x.md"), file("/vault/a/untitled.md")], true))
    })
    const { reload } = await startParkedReload()
    await refreshDirectories(["/vault/a"])
    expect(findNode(useStore.getState().tree, "/vault/a/untitled.md")).toBeTruthy()
    aList.resolve(dir("/vault/a", [file("/vault/a/x.md")], true)) // read before the create
    await reload
    expect(findNode(useStore.getState().tree, "/vault/a/untitled.md")).toBeTruthy()
  })

  it("a rename mid-reload is not reverted by the reload's older listing", async () => {
    const aList = deferred<TreeNode>()
    let aCalls = 0
    harness.listDirectory.mockImplementation((p: string) => {
      if (p !== "/vault/a") throw new Error("unexpected " + p)
      aCalls++
      if (aCalls === 1) return aList.promise
      return Promise.resolve(dir("/vault/a", [file("/vault/a/renamed.md")], true))
    })
    const { reload } = await startParkedReload()
    await refreshDirectories(["/vault/a"]) // what useTreeActions.rename does
    aList.resolve(dir("/vault/a", [file("/vault/a/x.md")], true))
    await reload
    const tree = useStore.getState().tree
    expect(findNode(tree, "/vault/a/renamed.md")).toBeTruthy()
    expect(findNode(tree, "/vault/a/x.md")).toBeNull()
  })

  it("a delete mid-reload is not resurrected by the reload's older listing", async () => {
    const aList = deferred<TreeNode>()
    let aCalls = 0
    harness.listDirectory.mockImplementation((p: string) => {
      if (p !== "/vault/a") throw new Error("unexpected " + p)
      aCalls++
      if (aCalls === 1) return aList.promise
      return Promise.resolve(dir("/vault/a", [], true))
    })
    const { reload } = await startParkedReload()
    await refreshDirectories(["/vault/a"]) // what trash does
    aList.resolve(dir("/vault/a", [file("/vault/a/x.md")], true))
    await reload
    expect(findNode(useStore.getState().tree, "/vault/a/x.md")).toBeNull()
  })

  it("a folder load still in flight at commit keeps its loading flag and lands afterwards", async () => {
    const aList = deferred<TreeNode>()
    const bList = deferred<TreeNode>()
    harness.listDirectory.mockImplementation((p: string) => {
      if (p === "/vault/a") return aList.promise
      if (p === "/vault/b") return bList.promise
      throw new Error("unexpected " + p)
    })
    const { reload } = await startParkedReload()
    const userLoad = loadDirectory("/vault/b")
    aList.resolve(dir("/vault/a", [file("/vault/a/x.md")], true))
    await reload
    expect(useStore.getState().loadingFolders.has("/vault/b")).toBe(true)
    bList.resolve(dir("/vault/b", [file("/vault/b/late.md")], true))
    expect(await userLoad).toBe("loaded")
    const s = useStore.getState()
    expect(findNode(s.tree, "/vault/b/late.md")).toBeTruthy()
    expect(s.loadingFolders.has("/vault/b")).toBe(false)
  })

  it("an error recorded by a mid-reload folder load survives the commit", async () => {
    const aList = deferred<TreeNode>()
    harness.listDirectory.mockImplementation((p: string) => {
      if (p === "/vault/a") return aList.promise
      if (p === "/vault/b") return Promise.reject(new Error("EACCES"))
      throw new Error("unexpected " + p)
    })
    const { reload } = await startParkedReload()
    expect(await loadDirectory("/vault/b")).toBe("missing")
    aList.resolve(dir("/vault/a", [file("/vault/a/x.md")], true))
    await reload
    expect(useStore.getState().folderLoadErrors["/vault/b"]).toMatch(/EACCES/)
  })

  it("a vault switch mid-reload commits nothing into the new vault", async () => {
    const aList = deferred<TreeNode>()
    harness.listDirectory.mockReturnValue(aList.promise)
    const { reload } = await startParkedReload(dir("/vault", [dir("/vault/a", [], false)]))
    const other = dir("/other", [file("/other/o.md")])
    useStore.setState({ rootPath: "/other", tree: other, folderLoadErrors: {} })
    aList.resolve(dir("/vault/a", [], true))
    await reload
    expect(useStore.getState().tree).toBe(other)
  })

  it("partial failure: failing folder records an error, siblings still load", async () => {
    useStore.setState({
      tree: dir("/vault", [dir("/vault/a", [], true), dir("/vault/c", [], true)]),
    })
    harness.listTree.mockResolvedValue(dir("/vault", [dir("/vault/a", [], false), dir("/vault/c", [], false)]))
    harness.listDirectory.mockImplementation(async (p: string) => {
      if (p === "/vault/a") throw new Error("EACCES")
      return dir("/vault/c", [file("/vault/c/c.md")], true)
    })
    await reloadLoadedDirectories()
    const s = useStore.getState()
    expect(findNode(s.tree, "/vault/c/c.md")).toBeTruthy()
    expect(Object.keys(s.folderLoadErrors)).toEqual(["/vault/a"])
  })
})
