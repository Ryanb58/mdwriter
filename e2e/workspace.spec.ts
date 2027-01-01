import { expect, test } from "@playwright/test"

// Browser-only Vite run: use the real workspace, editor and save coordinator
// with a small in-memory vault behind the desktop IPC facade.
test.beforeEach(async ({ page }) => {
  await page.goto("/")
  await expect(page.getByText("Open a folder to start writing.")).toBeVisible()
  await page.evaluate(async () => {
    const { ipc } = await import("/src/lib/ipc.ts")
    const { useStore } = await import("/src/lib/store.ts")
    const notes = new Map([
      ["/vault/Alpha.md", "---\r\ntitle: Hello\r\n---\r\n\r\n# Alpha\r\nneedle needle\r\nlast needle"],
      ["/vault/Beta.md", "# Beta\nOther note"],
    ])
    ipc.readFile = async (path: string) => ({ text: notes.get(path), digest: path })
    ipc.writeFile = async (path: string, text: string) => {
      notes.set(path, text)
      return path
    }
    ipc.listChats = async () => []
    ipc.listMarkdownNotes = async () => [...notes.keys()].map((path) => ({
      path, rel: path.slice("/vault/".length), name: path.slice("/vault/".length, -3),
    }))
    ipc.searchVault = async () => ({
      hits: [
        { path: "/vault/Alpha.md", line: 6, colStart: 0, colEnd: 6, snippet: "needle needle" },
        { path: "/vault/Alpha.md", line: 7, colStart: 5, colEnd: 11, snippet: "last needle" },
      ],
      truncated: false, filesScanned: 2,
    })
    useStore.setState({
      rootPath: "/vault",
      tree: {
        kind: "dir", name: "vault", path: "/vault", loaded: true,
        children: [...notes.keys()].map((path) => ({ kind: "file", path, name: path.split("/").pop() })),
      },
    })
  })
  await page.getByRole("treeitem", { name: /Alpha/ }).click()
  await expect(page.locator(".prosemark-editor .cm-content")).toContainText("last needle")
})

test("editing and switching files preserves the heading, YAML and Windows line breaks", async ({ page }) => {
  const editor = page.locator(".cm-content")
  await expect(editor).not.toContainText("title:")
  await editor.press("ControlOrMeta+End")
  await page.keyboard.type(" edited")
  await page.getByRole("treeitem", { name: /Beta/ }).click()
  await expect(editor).toContainText("Other note")
  await page.getByRole("treeitem", { name: /Alpha/ }).click()
  await expect(editor).toContainText("last needle edited")
  await page.getByRole("tab", { name: "Raw markdown" }).click()
  await expect(editor).toContainText("title: Hello")
  const saved = await page.evaluate(async () => {
    const { ipc } = await import("/src/lib/ipc.ts")
    return (await ipc.readFile("/vault/Alpha.md")).text
  })
  expect(saved).toBe("---\r\ntitle: Hello\r\n---\r\n\r\n# Alpha\r\nneedle needle\r\nlast needle edited")
})

test("vault search navigates by matching line and supersedes in-note Find", async ({ page }) => {
  await page.keyboard.press("Control+f")
  await page.getByLabel("Find in note").fill("last")
  await expect(page.locator(".cm-find-match-exact")).toHaveText("last")
  await page.keyboard.press("Control+Shift+f")
  const search = page.getByRole("combobox", { name: "Search the vault" })
  await search.fill("needle")
  await expect(page.getByRole("option")).toHaveCount(2)
  await search.press("ArrowDown")
  await search.press("Enter")
  await expect(page.getByLabel("Find in note")).toHaveCount(0)
  await expect(page.locator(".cm-content")).toBeFocused()
  await expect.poll(() => page.evaluate(() =>
    window.getSelection()?.anchorNode?.parentElement?.closest(".cm-line")?.textContent,
  )).toBe("last needle")
})

test("arrow navigation targets the focused file for rename and trash", async ({ page }) => {
  const alpha = page.getByRole("treeitem", { name: /Alpha/ })
  await alpha.focus()
  await alpha.press("ArrowDown")
  await page.keyboard.press("F2")
  await expect(page.getByLabel("Rename file", { exact: true })).toHaveValue("Beta")
  await page.keyboard.press("Escape")
  await page.keyboard.press("Delete")
  await expect(page.getByRole("dialog")).toContainText('Move "Beta.md" to trash?')
  await page.getByRole("button", { name: "Cancel" }).click()
  await expect(alpha).toHaveAttribute("aria-selected", "true")
})

test("a hidden YAML hit offers a jump to source without switching modes automatically", async ({ page }) => {
  await page.evaluate(async () => {
    const { ipc } = await import("/src/lib/ipc.ts")
    ipc.searchVault = async () => ({
      hits: [{ path: "/vault/Alpha.md", line: 2, colStart: 7, colEnd: 12, snippet: "title: Hello" }],
      truncated: false, filesScanned: 2,
    })
  })
  await page.keyboard.press("Control+Shift+f")
  const search = page.getByRole("combobox", { name: "Search the vault" })
  await search.fill("Hello")
  await expect(page.getByRole("option")).toHaveCount(1)
  await search.press("Enter")
  const source = page.getByRole("button", { name: "View source" })
  await expect(source).toBeVisible()
  await expect(page.locator(".prosemark-editor .cm-content")).not.toContainText("title:")
  await source.click()
  await expect(page.getByRole("tab", { name: "Raw markdown" })).toHaveAttribute("aria-selected", "true")
  await expect.poll(() => page.evaluate(() =>
    window.getSelection()?.anchorNode?.parentElement?.closest(".cm-line")?.textContent,
  )).toBe("title: Hello")
})

test("a failed read names the inaccessible file and lets you return to the prior note", async ({ page }) => {
  await page.evaluate(async () => {
    const { ipc } = await import("/src/lib/ipc.ts")
    ipc.readFile = async () => { throw new Error("Permission denied") }
  })
  await page.getByRole("treeitem", { name: /Beta/ }).click()
  await expect(page.getByRole("alert")).toContainText("Beta.md")
  await page.getByRole("button", { name: "Back to note" }).click()
  await expect(page.locator(".cm-content")).toContainText("last needle")
  await expect(page.getByRole("treeitem", { name: /Alpha/ })).toHaveAttribute("aria-selected", "true")
})

test("a save conflict keeps shortcuts and focus out of the palette underneath", async ({ page }) => {
  await page.keyboard.press("ControlOrMeta+p")
  const palette = page.getByRole("dialog", { name: "Open file" })
  const input = palette.getByRole("combobox")
  await input.fill("Alpha")

  // Deliver the conflict after the palette opens without racing the autosave timer.
  await page.evaluate(async () => {
    const { useStore } = await import("/src/lib/store.ts")
    useStore.getState().setSaveConflict({
      path: "/vault/Alpha.md", expectedDigest: "original", actualDigest: "external", dismissed: false,
    })
  })
  const keepEditing = page.getByRole("button", { name: "Keep editing" })
  await expect(keepEditing).toBeFocused()
  await page.keyboard.press("ControlOrMeta+Shift+f")
  await expect(keepEditing).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(input).toBeFocused()
  await expect(input).toHaveValue("Alpha")
})

test("Settings owns focus and restores it without opening a second dialog", async ({ page }) => {
  await page.locator(".cm-content").focus()
  await page.keyboard.press("Control+,")
  const settings = page.getByRole("dialog", { name: "Settings" })
  await expect(settings.getByRole("button", { name: "Close" })).toBeFocused()
  await page.keyboard.press("Control+p")
  await expect(page.getByRole("dialog")).toHaveCount(1)
  await page.keyboard.press("Escape")
  await expect(settings).toHaveCount(0)
  await expect(page.locator(".cm-content")).toBeFocused()
})
