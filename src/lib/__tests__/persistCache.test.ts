import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createScopedPersistStorage, SHARED_PREFIX, type StorageLike } from "../persistStorage"
import {
  DEFAULT_SETTINGS,
  PERSIST_NORMALIZERS,
  PERSIST_RESOLVERS,
  PERSIST_SCOPES,
  persistedStorageForTests,
  syncSharedPersistedState,
  useStore,
  type PersistedSlice,
} from "../store"

function countingBacking() {
  const map = new Map<string, string>()
  const storage: StorageLike & { reads: number; writes: number; map: Map<string, string> } = {
    map,
    reads: 0,
    writes: 0,
    getItem: (key: string) => {
      storage.reads += 1
      return map.get(key) ?? null
    },
    setItem: (key: string, value: string) => {
      storage.writes += 1
      map.set(key, value)
    },
    removeItem: (key: string) => void map.delete(key),
  }
  return storage
}

function realm(label: string, storage: StorageLike, onMergedWrite = () => {}) {
  return createScopedPersistStorage<PersistedSlice>({
    scopes: PERSIST_SCOPES,
    resolvers: PERSIST_RESOLVERS,
    normalizers: PERSIST_NORMALIZERS,
    windowLabel: label,
    storage,
    onMergedWrite,
  })
}

const slice = (over: Partial<PersistedSlice> = {}): PersistedSlice => ({
  settings: DEFAULT_SETTINGS,
  rightPaneTab: "properties",
  aiAgent: "claude-code",
  aiPermissionMode: "accept-edits",
  pinnedPaths: [],
  recentFilesByVault: {},
  ...over,
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("scoped persist storage reference cache", () => {
  it("setItem does not stringify/read localStorage when no persisted key reference changed", () => {
    const storage = countingBacking()
    const a = realm("w-a", storage)
    const state = slice()
    a.setItem("mdwriter", { state, version: 0 })

    const readsBefore = storage.reads
    const writesBefore = storage.writes
    const stringify = vi.spyOn(JSON, "stringify")
    for (let i = 0; i < 50; i += 1) {
      // persist's partialize builds a fresh outer object every time; only the
      // per-key references are stable.
      a.setItem("mdwriter", { state: { ...state }, version: 0 })
    }
    expect(stringify).not.toHaveBeenCalled()
    expect(storage.reads).toBe(readsBefore)
    expect(storage.writes).toBe(writesBefore)
  })

  it("only re-serializes the key whose reference changed", () => {
    const storage = countingBacking()
    const a = realm("w-a", storage)
    const state = slice()
    a.setItem("mdwriter", { state, version: 0 })

    const stringify = vi.spyOn(JSON, "stringify")
    a.setItem("mdwriter", { state: { ...state, pinnedPaths: ["/v/a.md"] }, version: 0 })
    // One key changed → one serialization (the version is a number and is
    // compared via its own serialization, which also goes through stringify).
    const serializedValues = stringify.mock.calls.map((call) => call[0])
    expect(serializedValues).toContainEqual(["/v/a.md"])
    expect(serializedValues).not.toContainEqual(DEFAULT_SETTINGS)
    expect(JSON.parse(storage.map.get(`${SHARED_PREFIX}pinnedPaths`)!)).toEqual(["/v/a.md"])
  })

  it("still adopts another window's change on the next real write", () => {
    const storage = countingBacking()
    const a = realm("w-a", storage)
    const b = realm("w-b", storage)
    const bState = slice()
    a.setItem("mdwriter", { state: slice(), version: 0 })
    a.getItem("mdwriter")
    b.getItem("mdwriter")
    b.setItem("mdwriter", { state: bState, version: 0 })

    a.setItem("mdwriter", {
      state: slice({ settings: { ...DEFAULT_SETTINGS, theme: "dark" } }),
      version: 0,
    })
    // B's keystroke writes are skipped entirely...
    b.setItem("mdwriter", { state: { ...bState }, version: 0 })
    expect(JSON.parse(storage.map.get(`${SHARED_PREFIX}settings`)!).theme).toBe("dark")
    // ...and B's next genuine change still reconciles every key, so A's theme
    // survives it.
    b.setItem("mdwriter", { state: { ...bState, pinnedPaths: ["/v/b.md"] }, version: 0 })
    expect(JSON.parse(storage.map.get(`${SHARED_PREFIX}settings`)!).theme).toBe("dark")
    expect(JSON.parse(storage.map.get(`${SHARED_PREFIX}pinnedPaths`)!)).toEqual(["/v/b.md"])
  })

  it("keeps reconciling after a merge until this window adopts the result", () => {
    const storage = countingBacking()
    const merged = vi.fn()
    const a = realm("w-a", storage)
    const b = realm("w-b", storage, merged)
    a.setItem("mdwriter", { state: slice(), version: 0 })
    a.getItem("mdwriter")
    b.getItem("mdwriter")

    a.setItem("mdwriter", {
      state: slice({ settings: { ...DEFAULT_SETTINGS, theme: "dark" } }),
      version: 0,
    })
    const bState = slice({ settings: { ...DEFAULT_SETTINGS, showPdfs: true } })
    b.setItem("mdwriter", { state: bState, version: 0 })
    expect(merged).toHaveBeenCalledTimes(1)

    // Same references again, before adopting: must not be short-circuited,
    // because disk holds more than B's memory.
    const readsBefore = storage.reads
    b.setItem("mdwriter", { state: { ...bState }, version: 0 })
    expect(storage.reads).toBeGreaterThan(readsBefore)
    expect(JSON.parse(storage.map.get(`${SHARED_PREFIX}settings`)!)).toMatchObject({
      theme: "dark",
      showPdfs: true,
    })
  })

  it("does not arm the fast path after a write that failed", () => {
    const storage = countingBacking()
    const a = realm("w-a", storage)
    a.setItem("mdwriter", { state: slice(), version: 0 })
    const realSet = storage.setItem
    storage.setItem = () => {
      throw new Error("quota")
    }
    const state = slice({ pinnedPaths: ["/v/x.md"] })
    a.setItem("mdwriter", { state, version: 0 })
    storage.setItem = realSet
    // Disk and memory disagree, so the next write must take the full pass
    // (same behavior as before the cache existed).
    const readsBefore = storage.reads
    a.setItem("mdwriter", { state: { ...state }, version: 0 })
    expect(storage.reads).toBeGreaterThan(readsBefore)
  })
})

describe("store no-op actions", () => {
  beforeEach(() => {
    useStore.setState({
      selectedPath: "/v/a.md",
      selectedPaths: new Set(["/v/a.md"]),
      expandedFolders: new Set(["/v/dir"]),
      loadingFolders: new Set(["/v/loading"]),
      pinnedPaths: ["/v/pinned.md"],
      editorSelection: { text: "hi", sourcePath: "/v/a.md", attached: true },
      headingCommittedPath: null,
    })
  })

  it("returns the same state reference for actions that change nothing", () => {
    const actions = useStore.getState()
    const cases: Array<[string, () => void]> = [
      ["setSelected", () => actions.setSelected("/v/a.md")],
      ["toggleFolderExpanded", () => actions.toggleFolderExpanded("/v/dir", true)],
      ["toggleFolderExpanded collapse", () => actions.toggleFolderExpanded("/v/other", false)],
      ["setFolderLoading", () => actions.setFolderLoading("/v/loading", true)],
      ["setFolderLoading off", () => actions.setFolderLoading("/v/none", false)],
      ["unpinPath", () => actions.unpinPath("/v/not-pinned.md")],
      ["pinPath", () => actions.pinPath("/v/pinned.md")],
      ["setEditorSelection", () => actions.setEditorSelection({ text: "hi", sourcePath: "/v/a.md" })],
      ["setHeadingCommittedPath", () => actions.setHeadingCommittedPath(null)],
    ]
    for (const [name, run] of cases) {
      const before = useStore.getState()
      run()
      expect(useStore.getState(), name).toBe(before)
    }
  })

  it("does not notify subscribers on a no-op", () => {
    const listener = vi.fn()
    const unsub = useStore.subscribe(listener)
    useStore.getState().setSelected("/v/a.md")
    useStore.getState().unpinPath("/v/not-pinned.md")
    unsub()
    expect(listener).not.toHaveBeenCalled()
  })

  it("still applies real changes", () => {
    const actions = useStore.getState()
    actions.setSelected("/v/b.md")
    expect(useStore.getState().selectedPaths).toEqual(new Set(["/v/b.md"]))
    actions.unpinPath("/v/pinned.md")
    expect(useStore.getState().pinnedPaths).toEqual([])
    actions.setEditorSelection(null)
    expect(useStore.getState().editorSelection).toBeNull()
  })

  it("keystroke-frequency setState reads no localStorage once settled", () => {
    persistedStorageForTests.removeItem("mdwriter")
    useStore.setState({ settings: { ...DEFAULT_SETTINGS } })
    // The node environment uses test-setup's plain-object shim; a DOM
    // environment's Storage keeps its methods on the prototype.
    const owner = (Object.prototype.hasOwnProperty.call(localStorage, "getItem")
      ? localStorage
      : Object.getPrototypeOf(localStorage)) as Storage
    const getItem = vi.spyOn(owner, "getItem")
    const setItem = vi.spyOn(owner, "setItem")
    for (let i = 0; i < 20; i += 1) useStore.setState({ docRev: i })
    expect(getItem).not.toHaveBeenCalled()
    expect(setItem).not.toHaveBeenCalled()
  })

  it("syncSharedPersistedState skips setState when nothing differs", () => {
    persistedStorageForTests.removeItem("mdwriter")
    useStore.setState({ settings: { ...DEFAULT_SETTINGS } })
    const before = useStore.getState()
    syncSharedPersistedState()
    expect(useStore.getState()).toBe(before)
  })
})
