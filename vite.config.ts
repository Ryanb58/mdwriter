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
    //   blocknote-vendor        block editor (BlockNote, ProseMirror, tiptap, Mantine)
    //   codemirror-vendor       raw editor (CodeMirror, Lezer)
    //   markdown-vendor         remark/rehype/mdast/hast — the AI chat renderer and
    //                           BlockNote's markdown import/export both use it
    //   shiki-vendor            Shiki core + JS regex engine (editor + chat)
    //   (unassigned)            one chunk per Shiki grammar/theme, loaded on demand
    // Dependency direction is one-way: blocknote → markdown → vendor,
    // shiki → markdown, codemirror → vendor. Nothing static imports a lazy
    // vendor chunk.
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
          if (pkg.startsWith("@codemirror/") || pkg.startsWith("@lezer/") || CODEMIRROR_PACKAGES.has(pkg)) {
            return "codemirror-vendor"
          }
          if (
            MARKDOWN_PACKAGES.has(pkg) ||
            MARKDOWN_PREFIXES.some((prefix) => pkg.startsWith(prefix))
          ) {
            return "markdown-vendor"
          }
          if (
            pkg.startsWith("@blocknote/") ||
            pkg.startsWith("@tiptap/") ||
            pkg.startsWith("@mantine/") ||
            pkg.startsWith("@tanstack/") ||
            pkg.startsWith("prosemirror-") ||
            pkg.startsWith("@handlewithcare/") ||
            BLOCKNOTE_PACKAGES.has(pkg)
          ) {
            return "blocknote-vendor"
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
    // The largest chunk is now blocknote-vendor (~1.7 MB raw incl.
    // react-icons). Shiki grammars are split per language.
    chunkSizeWarningLimit: 2500,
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

// CodeMirror-only helpers. (`w3c-keyname` is shared with prosemirror-keymap,
// so it stays in the static vendor chunk to avoid a blocknote → codemirror edge.)
const CODEMIRROR_PACKAGES = new Set(["crelt", "style-mod", "@marijn/find-cluster-break"])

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

// BlockNote's own transitive deps that nothing at startup needs.
const BLOCKNOTE_PACKAGES = new Set([
  "yjs",
  "y-prosemirror",
  "y-protocols",
  "lib0",
  "orderedmap",
  "rope-sequence",
  "react-icons",
  "emoji-mart",
  "@emoji-mart/data",
  "@emoji-mart/react",
  "uuid",
  "linkifyjs",
  "fast-deep-equal",
])
