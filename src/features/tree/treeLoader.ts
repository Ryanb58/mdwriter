import { ipc, type TreeNode } from "../../lib/ipc"
import { useStore, treeOptionsFromSettings } from "../../lib/store"
import { errorText } from "../../lib/toast"
import { parent } from "../../lib/paths"
import { findNode } from "./findNode"
import {
  ancestorDirectories,
  loadedDirectoryPaths,
  replaceDirectory,
} from "./lazyTree"
import { runVaultListingExclusive } from "../../lib/vaultTransactions"
import { DirectoryRequestGuards } from "./directoryRequestGuards"

type LoadResult = "loaded" | "missing" | "stale"
type RevealResult = "found" | "missing" | "stale"

const inFlight = new Map<string, Promise<LoadResult>>()
const requestGuards = new DirectoryRequestGuards()

/**
 * Monotonic sequence of loadDirectory outcomes (listing committed or error
 * recorded), keyed by `${root}\0${path}`. reloadLoadedDirectories snapshots
 * the sequence when it starts and, at its single commit, re-applies every
 * directory a concurrent loadDirectory/refreshDirectories touched after that
 * point — otherwise the reload's locally built tree would overwrite them
 * (expanded folder left empty, freshly created file vanishing).
 */
let outcomeSeq = 0
const directoryOutcomes = new Map<string, number>()

function recordOutcome(key: string) {
  directoryOutcomes.set(key, ++outcomeSeq)
}

function invalidateDirectoryRequests(root: string) {
  const prefix = `${root}\0`
  requestGuards.invalidateRoot(root)
  for (const key of inFlight.keys()) {
    if (key.startsWith(prefix)) inFlight.delete(key)
  }
  for (const key of directoryOutcomes.keys()) {
    if (key.startsWith(prefix)) directoryOutcomes.delete(key)
  }
}

export function loadDirectory(path: string): Promise<LoadResult> {
  const root = useStore.getState().rootPath
  if (!root) return Promise.resolve("stale")
  const key = `${root}\0${path}`
  const existing = inFlight.get(key)
  if (existing) return existing

  const node = findNode(useStore.getState().tree, path)
  if (node?.kind !== "dir") return Promise.resolve("missing")

  const token = requestGuards.begin(key)
  const { setFolderLoading, setFolderLoadError } = useStore.getState()
  setFolderLoading(path, true)
  setFolderLoadError(path, null)

  const request = (async (): Promise<LoadResult> => {
    try {
      const options = treeOptionsFromSettings(useStore.getState().settings)
      const listing = await ipc.listDirectory(path, options)
      const current = useStore.getState()
      if (
        current.rootPath !== root ||
        !requestGuards.isCurrent(key, token)
      ) {
        return "stale"
      }
      if (findNode(current.tree, path)?.kind !== "dir") return "missing"
      const tree = replaceDirectory(current.tree, listing)
      if (tree === current.tree) return "missing"
      useStore.setState({ tree })
      recordOutcome(key)
      return "loaded"
    } catch (error) {
      const current = useStore.getState()
      if (
        current.rootPath !== root ||
        !requestGuards.isCurrent(key, token)
      ) {
        return "stale"
      }
      current.setFolderLoadError(path, errorText(error))
      recordOutcome(key)
      return "missing"
    } finally {
      const current = useStore.getState()
      if (
        current.rootPath === root &&
        requestGuards.isCurrent(key, token)
      ) {
        current.setFolderLoading(path, false)
      }
      if (requestGuards.finish(key, token)) inFlight.delete(key)
    }
  })()

  inFlight.set(key, request)
  return request
}

export async function revealPath(path: string): Promise<RevealResult> {
  const root = useStore.getState().rootPath
  if (!root) return "stale"
  const ancestors = ancestorDirectories(root, path)
  if (parent(path) !== root && ancestors.length === 0) return "missing"

  for (const directory of ancestors) {
    if (useStore.getState().rootPath !== root) return "stale"
    const node = findNode(useStore.getState().tree, directory)
    if (node?.kind !== "dir") return "missing"
    if (!node.loaded) {
      const result = await loadDirectory(directory)
      if (result !== "loaded") return result === "stale" ? "stale" : "missing"
    }
    useStore.getState().toggleFolderExpanded(directory, true)
  }

  if (useStore.getState().rootPath !== root) return "stale"
  return findNode(useStore.getState().tree, path)?.kind === "file"
    ? "found"
    : "missing"
}

export async function refreshDirectories(paths: readonly string[]): Promise<void> {
  const unique = [...new Set(paths)]
  await Promise.all(unique.map(refreshDirectory))
}

async function refreshDirectory(path: string): Promise<void> {
  const root = useStore.getState().rootPath
  if (!root) return
  const key = `${root}\0${path}`
  const node = findNode(useStore.getState().tree, path)
  if (node?.kind !== "dir") return

  const pending = inFlight.get(key)
  if (!node.loaded && !pending) return
  if (pending) await pending

  if (useStore.getState().rootPath !== root) return
  const current = findNode(useStore.getState().tree, path)
  if (current?.kind === "dir" && current.loaded) await loadDirectory(path)
}

function pathDepth(path: string): number {
  return path.split(/[\\/]/).filter(Boolean).length
}

/**
 * Re-list the root, then re-list every previously loaded descendant. Folders
 * at the same depth are listed in parallel (a parent must land before its
 * children so they exist in the working tree); all results are applied to a
 * local tree and committed with ONE store write, so the sidebar never renders
 * the intermediate collapsed state or re-renders once per folder.
 *
 * loadDirectory is NOT serialized behind the reload (expanding a folder must
 * not wait for a whole-vault re-list). Instead, the commit merges onto the
 * current store: any directory a loadDirectory touched after the reload began
 * keeps that newer listing/error, and loading flags of requests still in
 * flight survive.
 */
export async function reloadLoadedDirectories(): Promise<void> {
  await runVaultListingExclusive(async () => {
    const state = useStore.getState()
    const root = state.rootPath
    if (!root) return
    const loaded = loadedDirectoryPaths(state.tree)
    const options = treeOptionsFromSettings(state.settings)
    invalidateDirectoryRequests(root)
    const startSeq = outcomeSeq
    let tree: TreeNode | null = await ipc.listTree(root, options)
    if (useStore.getState().rootPath !== root) return

    const byDepth = new Map<number, string[]>()
    for (const path of loaded) {
      if (path === root) continue
      const depth = pathDepth(path)
      const level = byDepth.get(depth)
      if (level) level.push(path)
      else byDepth.set(depth, [path])
    }

    const errors: Record<string, string> = {}
    for (const depth of [...byDepth.keys()].sort((a, b) => a - b)) {
      const level = byDepth.get(depth)!.filter((path) => {
        const node = findNode(tree, path)
        return node?.kind === "dir" && !node.loaded
      })
      const results = await Promise.all(
        level.map(async (path) => {
          try {
            return { path, listing: await ipc.listDirectory(path, options), error: null }
          } catch (error) {
            return { path, listing: null, error: errorText(error) }
          }
        }),
      )
      if (useStore.getState().rootPath !== root) return
      for (const result of results) {
        if (result.listing) tree = replaceDirectory(tree, result.listing)
        else if (result.error) errors[result.path] = result.error
      }
    }

    const current = useStore.getState()
    if (current.rootPath !== root) return
    const prefix = `${root}\0`
    const touched: string[] = []
    for (const [key, seq] of directoryOutcomes) {
      if (seq > startSeq && key.startsWith(prefix)) touched.push(key.slice(prefix.length))
    }
    touched.sort((a, b) => pathDepth(a) - pathDepth(b))
    for (const path of touched) {
      const node = findNode(current.tree, path)
      if (node?.kind === "dir" && node.loaded) tree = replaceDirectory(tree, node)
      const error = current.folderLoadErrors[path]
      if (error) errors[path] = error
      else delete errors[path]
    }
    const loadingFolders = new Set<string>()
    for (const key of inFlight.keys()) {
      if (key.startsWith(prefix)) loadingFolders.add(key.slice(prefix.length))
    }

    useStore.setState({
      tree,
      loadingFolders,
      folderLoadErrors: errors,
    })
  })
}
