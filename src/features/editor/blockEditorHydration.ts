export type HydrationGate = {
  generation: number
  readyGeneration: number | null
  suppressedGeneration: number | null
}

export function createHydrationGate(): HydrationGate {
  return {
    generation: 0,
    readyGeneration: null,
    suppressedGeneration: null,
  }
}

export function beginHydration(gate: HydrationGate): number {
  gate.generation += 1
  gate.readyGeneration = null
  gate.suppressedGeneration = null
  return gate.generation
}

export function isCurrentHydration(
  gate: HydrationGate,
  generation: number,
): boolean {
  return gate.generation === generation
}

export function runWithHydrationSuppressed(
  gate: HydrationGate,
  generation: number,
  fn: () => void,
): void {
  if (!isCurrentHydration(gate, generation)) return

  gate.suppressedGeneration = generation
  try {
    fn()
  } finally {
    if (gate.suppressedGeneration === generation) {
      gate.suppressedGeneration = null
    }
  }
}

export function finishHydration(
  gate: HydrationGate,
  generation: number,
): void {
  if (!isCurrentHydration(gate, generation)) return
  gate.readyGeneration = generation
}

// Debounced block-mode markdown exports (1B2) must be flushed before anything
// snapshots the open document's text (save flush, navigation, mode switch).
// Mounted BlockEditors register their synchronous flush here so code outside
// the editor tree can force it without importing the lazy editor chunk.
const pendingExportFlushes = new Set<() => void>()

export function registerPendingExportFlush(flush: () => void): () => void {
  pendingExportFlushes.add(flush)
  return () => {
    pendingExportFlushes.delete(flush)
  }
}

/**
 * Synchronously emit any debounced block-editor markdown export.
 *
 * Called from every save / close / reload / apply gate, so a failing export
 * must not stop the save it precedes: each flush is isolated and the caller
 * proceeds with whatever text the store holds.
 */
export function flushPendingBlockExports(): void {
  for (const flush of [...pendingExportFlushes]) {
    try {
      flush()
    } catch (err) {
      console.error("[block editor] pending markdown export flush failed:", err)
    }
  }
}

export function canEmitHydrationChange(
  gate: HydrationGate,
  generation: number,
): boolean {
  return (
    isCurrentHydration(gate, generation) &&
    gate.readyGeneration === generation &&
    gate.suppressedGeneration !== generation
  )
}
