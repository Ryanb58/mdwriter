import { parseDoc } from "./doc"

export type DocumentAnalysis = {
  parseError: string | null
  contentFingerprint: string
}

/** A deterministic, non-cryptographic identity for the full document text. */
export function fingerprintDocument(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${text.length.toString(36)}-${(hash >>> 0).toString(36)}`
}

/** Analyze a full Markdown file without changing its bytes. */
export function analyzeDocument(text: string): DocumentAnalysis {
  return {
    parseError: parseDoc(text).parseError,
    contentFingerprint: fingerprintDocument(text),
  }
}
