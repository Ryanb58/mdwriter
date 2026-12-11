import { describe, expect, it } from "vitest"
import tauriConfig from "../../../src-tauri/tauri.conf.json"

describe("main window configuration", () => {
  it("starts visible with a usable minimum size", () => {
    const mainWindow = tauriConfig.app.windows[0]

    expect(mainWindow).toMatchObject({
      visible: true,
      minWidth: 480,
      minHeight: 360,
    })
  })
})

describe("content security policy", () => {
  // CodeMirror / ProseMark inject their themes at runtime as nonce-less
  // <style> tags (style-mod). In production builds Tauri adds a nonce to
  // style-src, and per CSP3 a nonce makes the browser ignore 'unsafe-inline'
  // — every editor theme rule is then blocked: heading marks stay visible,
  // task checkboxes and list bullets break onto their own line, raw-mode
  // gutters misalign. Keeping Tauri's hands off style-src lets
  // 'unsafe-inline' apply.
  it("lets runtime-injected editor styles load in production", () => {
    const security = tauriConfig.app.security

    expect(security.csp["style-src"]).toContain("'unsafe-inline'")
    expect(security.dangerousDisableAssetCspModification).toEqual(["style-src"])
  })
})
