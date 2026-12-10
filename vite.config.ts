import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), tailwindcss()],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },

  build: {
    // Vendor code is split by *when* it's needed so each lazy surface parses
    // only its own dependencies:
    //   react-vendor / vendor   startup (static from the entry)
    //   codemirror-vendor       both editors: ProseMark Live Preview and the raw
    //                           source editor (CodeMirror, Lezer, @prosemark/*)
    //   markdown-vendor         remark/rehype/mdast/hast — the AI chat renderer
    //   shiki-vendor            Shiki core + JS regex engine (AI chat code blocks)
    //   (unassigned)            one chunk per Shiki grammar/theme, loaded on demand
    // Dependency direction is one-way: shiki → markdown → vendor,
    // codemirror → vendor. Nothing static imports a lazy vendor chunk.
    rollupOptions: {
      output: {
        manualChunks(id) {
          // Vite's virtual preload helper is shared by every chunk that uses
          // dynamic import. Pin it to the static vendor chunk — colocated
          // into a lazy vendor chunk it would give the entry a static
          // dependency on that chunk.
          if (id.includes("vite/preload-helper")) return "vendor"
          if (!id.includes("node_modules")) return
          const pkg = packageName(id)
          // React is shared by the entry AND every lazy chunk. Without an
          // explicit assignment Rollup colocates it into a lazy vendor chunk,
          // putting that chunk right back on the first-paint critical path.
          if (pkg === "react" || pkg === "react-dom" || pkg === "scheduler") {
            return "react-vendor"
          }
          // Shiki grammars and themes are dynamically imported one by one
          // (src/lib/shikiHighlighter.ts). Leave them unassigned so Rollup
          // emits a small chunk per language instead of ~3 MB up front.
          if (pkg === "@shikijs/langs-precompiled" || pkg === "@shikijs/themes") return
          if (SHIKI_PACKAGES.has(pkg) || pkg.startsWith("@shikijs/")) return "shiki-vendor"
          // CodeMirror fenced-code grammars from `@codemirror/language-data`
          // are dynamically imported on demand. Leave them unassigned (like
          // Shiki grammars) so Rollup emits one small chunk per language
          // instead of bundling 100+ parsers into codemirror-vendor.
          if (
            pkg === "@codemirror/legacy-modes" ||
            (pkg.startsWith("@codemirror/lang-") && pkg !== "@codemirror/lang-markdown") ||
            (pkg.startsWith("@lezer/") && !CODEMIRROR_CORE_LEZER.has(pkg))
          ) {
            return
          }
          if (
            pkg.startsWith("@codemirror/") ||
            pkg.startsWith("@lezer/") ||
            pkg.startsWith("@prosemark/") ||
            CODEMIRROR_PACKAGES.has(pkg)
          ) {
            return "codemirror-vendor"
          }
          if (
            MARKDOWN_PACKAGES.has(pkg) ||
            MARKDOWN_PREFIXES.some((prefix) => pkg.startsWith(prefix))
          ) {
            return "markdown-vendor"
          }
          // Everything else (zustand, cmdk, radix, floating-ui, phosphor
          // icons, tauri API, shared micro-utils like clsx / tslib /
          // use-sync-external-store / w3c-keyname) is pinned to the static
          // vendor chunk. Leaving them unassigned lets Rollup colocate
          // shared modules into a lazy vendor chunk, which would put a
          // static entry → lazy-chunk edge back on the critical path.
          return "vendor"
        },
      },
    },
    // Shiki grammars are split per language and the editors share one
    // codemirror-vendor chunk, so no chunk should approach this size.
    chunkSizeWarningLimit: 1200,
  },
}))

/** npm package name for a resolved module id (handles pnpm's nested layout). */
function packageName(id: string): string {
  const parts = id.split("node_modules/")
  const rest = parts[parts.length - 1]
  const seg = rest.split("/")
  return seg[0].startsWith("@") ? `${seg[0]}/${seg[1]}` : seg[0]
}

const SHIKI_PACKAGES = new Set([
  "oniguruma-to-es",
  "oniguruma-parser",
  "regex",
  "regex-recursion",
  "regex-utilities",
])

// Core Lezer packages statically needed by Markdown/frontmatter parsing.
// Per-language Lezer grammars (python, rust, cpp, …) are loaded lazily via
// `@codemirror/language-data` and stay unassigned for per-language splitting.
const CODEMIRROR_CORE_LEZER = new Set([
  "@lezer/common",
  "@lezer/highlight",
  "@lezer/lr",
  "@lezer/markdown",
  "@lezer/yaml",
])

// CodeMirror-only helpers, plus @prosemark/core's direct deps (ajv for
// frontmatter schema validation, node-emoji for emoji shortcodes) and their
// transitive deps. `w3c-keyname` stays in the static vendor chunk since the
// entry may share it.
const CODEMIRROR_PACKAGES = new Set([
  "crelt",
  "style-mod",
  "@marijn/find-cluster-break",
  "ajv",
  "fast-deep-equal",
  "fast-uri",
  "json-schema-traverse",
  "require-from-string",
  "node-emoji",
  "@sindresorhus/is",
  "char-regex",
  "emojilib",
  "skin-tone",
])

// The unified / micromark / mdast / hast ecosystem and its micro-deps.
const MARKDOWN_PREFIXES = [
  "remark-",
  "rehype-",
  "micromark",
  "mdast-util-",
  "hast-util-",
  "unist-util-",
  "vfile",
  "estree-util-",
  "character-entities",
]
const MARKDOWN_PACKAGES = new Set([
  "react-markdown",
  "unified",
  "hastscript",
  "parse5",
  "entities",
  "property-information",
  "space-separated-tokens",
  "comma-separated-tokens",
  "decode-named-character-reference",
  "stringify-entities",
  "ccount",
  "devlop",
  "bail",
  "trough",
  "is-plain-obj",
  "zwitch",
  "html-void-elements",
  "html-url-attributes",
  "html-whitespace-sensitive-tag-names",
  "web-namespaces",
  "trim-lines",
  "trim-trailing-lines",
  "markdown-table",
  "longest-streak",
  "style-to-js",
  "style-to-object",
  "inline-style-parser",
  "extend",
  "@ungap/structured-clone",
  "escape-string-regexp",
])
