import { createHighlighterCore } from "@shikijs/core"
import { createJavaScriptRawEngine } from "@shikijs/engine-javascript/raw"
import type {
  HighlighterCore,
  LanguageRegistration,
  ThemedToken,
  TokensResult,
} from "@shikijs/core"

/**
 * One lazily-built Shiki highlighter shared by the BlockNote code block and
 * the assistant chat renderer.
 *
 * Why not `@blocknote/code-block`'s `codeBlockOptions`: its highlighter is
 * fine, but every grammar must stay behind its own `import()` so Rollup
 * emits one chunk per language. Owning the registry here means the editor,
 * the chat panel, and the Vite chunk config all agree on that.
 *
 * - Engine: the JavaScript *raw* engine — `@shikijs/langs-precompiled` ships
 *   grammars whose regexes are already compiled to native JS RegExp, so no
 *   Oniguruma WASM and no runtime regex translation.
 * - Grammars: loaded on first use per language via dynamic import.
 * - Unknown / failed languages: tokenised as plain text, never thrown.
 */

type LangModule = { default: LanguageRegistration[] }
type LangLoader = () => Promise<LangModule>

/**
 * Canonical language id → lazy grammar import. Each entry MUST be a literal
 * `import("…")` so the bundler can split it into its own chunk.
 */
const LANGUAGE_LOADERS: Record<string, LangLoader> = {
  c: () => import("@shikijs/langs-precompiled/c"),
  cpp: () => import("@shikijs/langs-precompiled/cpp"),
  css: () => import("@shikijs/langs-precompiled/css"),
  glsl: () => import("@shikijs/langs-precompiled/glsl"),
  graphql: () => import("@shikijs/langs-precompiled/graphql"),
  haml: () => import("@shikijs/langs-precompiled/haml"),
  html: () => import("@shikijs/langs-precompiled/html"),
  java: () => import("@shikijs/langs-precompiled/java"),
  javascript: () => import("@shikijs/langs-precompiled/javascript"),
  json: () => import("@shikijs/langs-precompiled/json"),
  jsonc: () => import("@shikijs/langs-precompiled/jsonc"),
  jsonl: () => import("@shikijs/langs-precompiled/jsonl"),
  jsx: () => import("@shikijs/langs-precompiled/jsx"),
  julia: () => import("@shikijs/langs-precompiled/julia"),
  less: () => import("@shikijs/langs-precompiled/less"),
  markdown: () => import("@shikijs/langs-precompiled/markdown"),
  mdx: () => import("@shikijs/langs-precompiled/mdx"),
  php: () => import("@shikijs/langs-precompiled/php"),
  postcss: () => import("@shikijs/langs-precompiled/postcss"),
  pug: () => import("@shikijs/langs-precompiled/pug"),
  python: () => import("@shikijs/langs-precompiled/python"),
  r: () => import("@shikijs/langs-precompiled/r"),
  regexp: () => import("@shikijs/langs-precompiled/regexp"),
  sass: () => import("@shikijs/langs-precompiled/sass"),
  scss: () => import("@shikijs/langs-precompiled/scss"),
  shellscript: () => import("@shikijs/langs-precompiled/shellscript"),
  sql: () => import("@shikijs/langs-precompiled/sql"),
  svelte: () => import("@shikijs/langs-precompiled/svelte"),
  typescript: () => import("@shikijs/langs-precompiled/typescript"),
  vue: () => import("@shikijs/langs-precompiled/vue"),
  "vue-html": () => import("@shikijs/langs-precompiled/vue-html"),
  wasm: () => import("@shikijs/langs-precompiled/wasm"),
  wgsl: () => import("@shikijs/langs-precompiled/wgsl"),
  xml: () => import("@shikijs/langs-precompiled/xml"),
  yaml: () => import("@shikijs/langs-precompiled/yaml"),
  tsx: () => import("@shikijs/langs-precompiled/tsx"),
  haskell: () => import("@shikijs/langs-precompiled/haskell"),
  csharp: () => import("@shikijs/langs-precompiled/csharp"),
  latex: () => import("@shikijs/langs-precompiled/latex"),
  lua: () => import("@shikijs/langs-precompiled/lua"),
  mermaid: () => import("@shikijs/langs-precompiled/mermaid"),
  ruby: () => import("@shikijs/langs-precompiled/ruby"),
  rust: () => import("@shikijs/langs-precompiled/rust"),
  scala: () => import("@shikijs/langs-precompiled/scala"),
  swift: () => import("@shikijs/langs-precompiled/swift"),
  kotlin: () => import("@shikijs/langs-precompiled/kotlin"),
  "objective-c": () => import("@shikijs/langs-precompiled/objective-c"),
}

/**
 * Languages offered in the BlockNote code-block language picker. Same set
 * (and display names / aliases) `@blocknote/code-block` shipped, so existing
 * notes keep their language labels. `text` is plain and has no grammar.
 */
export const SUPPORTED_CODE_LANGUAGES: Record<string, { name: string; aliases?: string[] }> = {
  text: { name: "Plain Text", aliases: ["text", "txt", "plain"] },
  c: { name: "C", aliases: ["c"] },
  cpp: { name: "C++", aliases: ["cpp", "c++"] },
  css: { name: "CSS", aliases: ["css"] },
  glsl: { name: "GLSL", aliases: ["glsl"] },
  graphql: { name: "GraphQL", aliases: ["graphql", "gql"] },
  haml: { name: "Ruby Haml", aliases: ["haml"] },
  html: { name: "HTML", aliases: ["html"] },
  java: { name: "Java", aliases: ["java"] },
  javascript: { name: "JavaScript", aliases: ["javascript", "js"] },
  json: { name: "JSON", aliases: ["json"] },
  jsonc: { name: "JSON with Comments", aliases: ["jsonc"] },
  jsonl: { name: "JSON Lines", aliases: ["jsonl"] },
  jsx: { name: "JSX", aliases: ["jsx"] },
  julia: { name: "Julia", aliases: ["julia", "jl"] },
  less: { name: "Less", aliases: ["less"] },
  markdown: { name: "Markdown", aliases: ["markdown", "md"] },
  mdx: { name: "MDX", aliases: ["mdx"] },
  php: { name: "PHP", aliases: ["php"] },
  postcss: { name: "PostCSS", aliases: ["postcss"] },
  pug: { name: "Pug", aliases: ["pug", "jade"] },
  python: { name: "Python", aliases: ["python", "py"] },
  r: { name: "R", aliases: ["r"] },
  regexp: { name: "RegExp", aliases: ["regexp", "regex"] },
  sass: { name: "Sass", aliases: ["sass"] },
  scss: { name: "SCSS", aliases: ["scss"] },
  shellscript: { name: "Shell", aliases: ["shellscript", "bash", "sh", "shell", "zsh"] },
  sql: { name: "SQL", aliases: ["sql"] },
  svelte: { name: "Svelte", aliases: ["svelte"] },
  typescript: { name: "TypeScript", aliases: ["typescript", "ts"] },
  vue: { name: "Vue", aliases: ["vue"] },
  "vue-html": { name: "Vue HTML", aliases: ["vue-html"] },
  wasm: { name: "WebAssembly", aliases: ["wasm"] },
  wgsl: { name: "WGSL", aliases: ["wgsl"] },
  xml: { name: "XML", aliases: ["xml"] },
  yaml: { name: "YAML", aliases: ["yaml", "yml"] },
  tsx: { name: "TSX", aliases: ["tsx", "typescriptreact"] },
  haskell: { name: "Haskell", aliases: ["haskell", "hs"] },
  csharp: { name: "C#", aliases: ["c#", "csharp", "cs"] },
  latex: { name: "LaTeX", aliases: ["latex"] },
  lua: { name: "Lua", aliases: ["lua"] },
  mermaid: { name: "Mermaid", aliases: ["mermaid", "mmd"] },
  ruby: { name: "Ruby", aliases: ["ruby", "rb"] },
  rust: { name: "Rust", aliases: ["rust", "rs"] },
  scala: { name: "Scala", aliases: ["scala"] },
  swift: { name: "Swift", aliases: ["swift"] },
  kotlin: { name: "Kotlin", aliases: ["kotlin", "kt", "kts"] },
  "objective-c": { name: "Objective C", aliases: ["objective-c", "objc"] },
}

const ALIAS_TO_ID: Map<string, string> = (() => {
  const m = new Map<string, string>()
  for (const [id, { aliases }] of Object.entries(SUPPORTED_CODE_LANGUAGES)) {
    m.set(id, id)
    for (const a of aliases ?? []) m.set(a.toLowerCase(), id)
  }
  return m
})()

/** Map a fence info string / alias to a canonical grammar id, or null. */
export function resolveShikiLanguage(lang: string | null | undefined): string | null {
  if (!lang) return null
  const id = ALIAS_TO_ID.get(lang.trim().toLowerCase())
  if (!id || !(id in LANGUAGE_LOADERS)) return null
  return id
}

export const SHIKI_DARK_THEME = "github-dark"
/**
 * Lines at least this long are emitted as one uncoloured token instead of
 * being tokenized. Shiki's grammars are roughly quadratic in line length (an
 * unbroken 10,000-char line took ~7 s on the main thread), and every caller,
 * including BlockNote code blocks, goes through `codeToTokens` below.
 */
export const SHIKI_MAX_LINE_LENGTH = 1_500
export const SHIKI_LIGHT_THEME = "github-light"

/**
 * Whole-block budget. Per-line capping alone isn't enough: 40 lines of 1,499
 * chars each stay under `SHIKI_MAX_LINE_LENGTH` but froze the editor ~7 s.
 * Lines of `SHIKI_LONG_LINE_LENGTH`+ chars (that are still tokenized, i.e. not
 * over the per-line cap) share an aggregate budget of `SHIKI_MAX_LONG_LINE_CHARS`.
 */
export const SHIKI_LONG_LINE_LENGTH = 500
export const SHIKI_MAX_LONG_LINE_CHARS = 6_000
/** Total-size cap for `codeToTokens` (editor code blocks). */
export const SHIKI_MAX_TOTAL_CHARS = 60_000

export interface TokenizeBudget {
  /** Over this many chars → over budget. */
  maxChars: number
  /** Over this many lines → over budget (default: unlimited). */
  maxLines?: number
  /**
   * Any line longer than this → over budget (default: unlimited — such lines
   * are emitted plain by the per-line cap and are cheap, so they don't count
   * toward the long-line budget either).
   */
  maxLineLength?: number
}

/**
 * Would tokenizing `code` blow the budget? One indexOf pass over the
 * newlines; no split, no per-line strings. Shared by the chat renderer and
 * the `codeToTokens` wrapper so both apply the same long-line rule.
 */
export function exceedsTokenizeBudget(code: string, budget: TokenizeBudget): boolean {
  if (code.length > budget.maxChars) return true
  const maxLines = budget.maxLines ?? Infinity
  const maxLineLength = budget.maxLineLength ?? Infinity
  let lines = 0
  let longChars = 0
  for (let start = 0; ; ) {
    const nl = code.indexOf("\n", start)
    const end = nl === -1 ? code.length : nl
    const len = end - start
    if (++lines > maxLines || len > maxLineLength) return true
    if (
      len >= SHIKI_LONG_LINE_LENGTH &&
      // Shiki skips lines of >= tokenizeMaxLineLength; only tokenized lines cost.
      len < SHIKI_MAX_LINE_LENGTH &&
      (longChars += len) > SHIKI_MAX_LONG_LINE_CHARS
    ) {
      return true
    }
    if (nl === -1) return false
    start = nl + 1
  }
}

const TOTAL_BUDGET: TokenizeBudget = { maxChars: SHIKI_MAX_TOTAL_CHARS }

/**
 * A HighlighterCore whose `loadLanguage` also accepts language *names*
 * (BlockNote's lazy plugin calls `loadLanguage("python")`), and which treats
 * languages that failed to load as plain text instead of throwing.
 */
export type AppHighlighter = HighlighterCore & {
  /** Resolve once `lang` is ready; returns its canonical id or null if unavailable. */
  ensureLanguage: (lang: string | null | undefined) => Promise<string | null>
  /** Synchronous: is `lang` loaded and usable right now? Returns canonical id or null. */
  readyLanguage: (lang: string | null | undefined) => string | null
}

let highlighterPromise: Promise<AppHighlighter> | null = null

export function getShikiHighlighter(): Promise<AppHighlighter> {
  if (!highlighterPromise) {
    highlighterPromise = createAppHighlighter().catch((e) => {
      // Let a later call retry instead of caching the rejection forever.
      highlighterPromise = null
      throw e
    })
  }
  return highlighterPromise
}

/** Test-only: drop the cached highlighter. */
export function __resetShikiHighlighterForTests() {
  highlighterPromise = null
}

async function createAppHighlighter(): Promise<AppHighlighter> {
  const core = await createHighlighterCore({
    // Order matters: prosemirror-highlight uses the first loaded theme.
    themes: [import("@shikijs/themes/github-dark"), import("@shikijs/themes/github-light")],
    langs: [],
    engine: createJavaScriptRawEngine(),
  })

  const loaded = new Set<string>()
  const failed = new Set<string>()
  const inflight = new Map<string, Promise<string | null>>()

  const ensureLanguage = (lang: string | null | undefined): Promise<string | null> => {
    const id = resolveShikiLanguage(lang)
    if (!id) return Promise.resolve(null)
    if (loaded.has(id)) return Promise.resolve(id)
    if (failed.has(id)) return Promise.resolve(null)
    let p = inflight.get(id)
    if (!p) {
      p = LANGUAGE_LOADERS[id]()
        .then((mod) => core.loadLanguage(mod.default))
        .then(
          () => {
            loaded.add(id)
            return id
          },
          (e: unknown) => {
            failed.add(id)
            console.warn(`[shiki] couldn't load grammar for "${id}"`, e)
            return null
          },
        )
        .finally(() => inflight.delete(id))
      inflight.set(id, p)
    }
    return p
  }

  const readyLanguage = (lang: string | null | undefined): string | null => {
    const id = resolveShikiLanguage(lang)
    return id && loaded.has(id) ? id : null
  }

  const plainIfUnavailable = <T extends { lang?: unknown }>(opts: T): T => {
    const lang = typeof opts.lang === "string" ? opts.lang : null
    if (lang && !core.getLoadedLanguages().includes(lang)) return { ...opts, lang: "text" }
    return opts
  }

  /** Callers may lower the per-line cap but never lift or disable it. */
  const capLineLength = <T extends { tokenizeMaxLineLength?: number }>(opts: T): T => {
    const asked = opts.tokenizeMaxLineLength
    const limit = asked && asked > 0 && asked < SHIKI_MAX_LINE_LENGTH ? asked : SHIKI_MAX_LINE_LENGTH
    return { ...opts, tokenizeMaxLineLength: limit }
  }

  return {
    ...core,
    ensureLanguage,
    readyLanguage,
    loadLanguage: async (...langs) => {
      for (const l of langs) {
        if (typeof l === "string") await ensureLanguage(l)
        else await core.loadLanguage(l)
      }
    },
    // BlockNote's lazy plugin re-calls loadLanguage until the language shows
    // up here. Report failed grammars as "loaded" so it stops retrying, and
    // map them to plain text in the tokenizers below.
    getLoadedLanguages: () => [...core.getLoadedLanguages(), ...failed],
    codeToTokens: ((code: string, opts: Parameters<HighlighterCore["codeToTokens"]>[1]) =>
      // Over the whole-block budget: Shiki's plain-text path (one token per
      // line, theme fg/bg) — same result shape, no grammar tokenization.
      exceedsTokenizeBudget(code, TOTAL_BUDGET)
        ? core.codeToTokens(code, { ...opts, lang: "text" })
        : core.codeToTokens(code, capLineLength(plainIfUnavailable(opts)))) as HighlighterCore["codeToTokens"],
  }
}

export type { ThemedToken, TokensResult }
