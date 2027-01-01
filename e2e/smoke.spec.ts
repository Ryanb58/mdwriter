import { test, expect } from "@playwright/test"

test("loads empty state when no recent folder", async ({ page }) => {
  const errors: Error[] = []
  page.on("pageerror", (error) => errors.push(error))
  await page.goto("/")
  await expect(page.getByText("Open a folder to start writing.")).toBeVisible()
  expect(errors).toEqual([])
})
