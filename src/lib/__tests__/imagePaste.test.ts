// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

const readImage = vi.fn()
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readImage: () => readImage(),
}))

import { invoke } from "@tauri-apps/api/core"
import {
  mimeToExt,
  guessMimeFromName,
  resolveImageDir,
  generateFilename,
  relativeFromDocDir,
  encodeMarkdownUrl,
  saveImage,
  readClipboardImageAsPng,
  MAX_IMAGE_BYTES,
  MAX_NUMBERED_ATTEMPTS,
  MAX_RANDOM_ATTEMPTS,
} from "../imagePaste"
import { bytesToBase64 } from "../ipc"

describe("mimeToExt", () => {
  it("maps supported image MIME types", () => {
    expect(mimeToExt("image/png")).toBe("png")
    expect(mimeToExt("image/jpeg")).toBe("jpg")
    expect(mimeToExt("image/gif")).toBe("gif")
    expect(mimeToExt("image/webp")).toBe("webp")
    expect(mimeToExt("image/svg+xml")).toBe("svg")
    expect(mimeToExt("image/avif")).toBe("avif")
    expect(mimeToExt("image/bmp")).toBe("bmp")
  })

  it("returns null for unsupported MIME", () => {
    expect(mimeToExt("image/heic")).toBeNull()
    expect(mimeToExt("application/octet-stream")).toBeNull()
    expect(mimeToExt("")).toBeNull()
  })

  it("is case-insensitive", () => {
    expect(mimeToExt("IMAGE/PNG")).toBe("png")
  })
})

describe("guessMimeFromName", () => {
  it("maps common image extensions", () => {
    expect(guessMimeFromName("foo.png")).toBe("image/png")
    expect(guessMimeFromName("FOO.JPG")).toBe("image/jpeg")
    expect(guessMimeFromName("foo.jpeg")).toBe("image/jpeg")
    expect(guessMimeFromName("path/to/img.webp")).toBe("image/webp")
  })

  it("returns null for unknown or missing extensions", () => {
    expect(guessMimeFromName("foo")).toBeNull()
    expect(guessMimeFromName("foo.heic")).toBeNull()
    expect(guessMimeFromName("")).toBeNull()
  })
})

describe("resolveImageDir", () => {
  it("vault-assets returns <vault>/assets regardless of note depth", () => {
    expect(resolveImageDir("/Vault", "/Vault/note.md", "vault-assets"))
      .toBe("/Vault/assets")
    expect(resolveImageDir("/Vault", "/Vault/sub/deep/note.md", "vault-assets"))
      .toBe("/Vault/assets")
  })

  it("same-folder returns the note's directory", () => {
    expect(resolveImageDir("/Vault", "/Vault/note.md", "same-folder"))
      .toBe("/Vault")
    expect(resolveImageDir("/Vault", "/Vault/sub/post.md", "same-folder"))
      .toBe("/Vault/sub")
  })

  it("works with Windows-style separators", () => {
    expect(resolveImageDir("C:\\Vault", "C:\\Vault\\sub\\note.md", "vault-assets"))
      .toBe("C:\\Vault\\assets")
    expect(resolveImageDir("C:\\Vault", "C:\\Vault\\sub\\note.md", "same-folder"))
      .toBe("C:\\Vault\\sub")
  })
})

describe("generateFilename", () => {
  const now = new Date("2026-05-10T14:30:52")
  const rand = () => "a3f1"

  it("default template produces YYYY-MM-DD-HHMMSS-<hex>.<ext>", () => {
    const name = generateFilename("image/png", "{date}-{time}-{rand}", {
      docPath: "/Vault/note.md",
      now,
      rand,
    })
    expect(name).toBe("2026-05-10-143052-a3f1.png")
  })

  it("supports {note} token with slugified note stem", () => {
    const name = generateFilename("image/png", "{note}-{rand}", {
      docPath: "/Vault/My Post! Title.md",
      now,
      rand,
    })
    expect(name).toBe("my-post-title-a3f1.png")
  })

  it("leaves unknown tokens literal", () => {
    const name = generateFilename("image/png", "{date}-{xyz}-{rand}", {
      docPath: "/Vault/note.md",
      now,
      rand,
    })
    expect(name).toBe("2026-05-10-{xyz}-a3f1.png")
  })

  it("strips illegal filename characters", () => {
    const name = generateFilename("image/png", "a<b>c:d/e\\f|g.h", {
      docPath: "/Vault/note.md",
      now,
      rand,
    })
    expect(name).toBe("abcdefg.h.png")
  })

  it("falls back to default template when sanitized template is empty", () => {
    const name = generateFilename("image/png", "///", {
      docPath: "/Vault/note.md",
      now,
      rand,
    })
    expect(name).toBe("2026-05-10-143052-a3f1.png")
  })

  it("throws when MIME is unsupported", () => {
    expect(() =>
      generateFilename("image/heic", "{date}", { docPath: "/x.md", now, rand }),
    ).toThrow(/unsupported/i)
  })

  it("uses jpg for image/jpeg", () => {
    const name = generateFilename("image/jpeg", "{rand}", {
      docPath: "/note.md",
      now,
      rand,
    })
    expect(name).toBe("a3f1.jpg")
  })
})

describe("relativeFromDocDir", () => {
  it("note at vault root, image in assets/", () => {
    expect(relativeFromDocDir("/Vault/note.md", "/Vault/assets/x.png"))
      .toBe("assets/x.png")
  })

  it("note in nested folder, image at vault assets/", () => {
    expect(relativeFromDocDir("/Vault/notes/sub/note.md", "/Vault/assets/x.png"))
      .toBe("../../assets/x.png")
  })

  it("note and image in same folder", () => {
    expect(relativeFromDocDir("/Vault/note.md", "/Vault/x.png"))
      .toBe("x.png")
  })

  it("sibling .assets folder", () => {
    expect(relativeFromDocDir("/Vault/notes/post.md", "/Vault/notes/post.assets/x.png"))
      .toBe("post.assets/x.png")
  })

  it("emits POSIX separators even on Windows paths", () => {
    expect(relativeFromDocDir("C:\\Vault\\note.md", "C:\\Vault\\assets\\x.png"))
      .toBe("assets/x.png")
  })
})

describe("encodeMarkdownUrl", () => {
  it("encodes spaces, parens, brackets, angle brackets", () => {
    expect(encodeMarkdownUrl("a b")).toBe("a%20b")
    expect(encodeMarkdownUrl("(x)")).toBe("%28x%29")
    expect(encodeMarkdownUrl("[a]")).toBe("%5Ba%5D")
    expect(encodeMarkdownUrl("<a>")).toBe("%3Ca%3E")
  })

  it("leaves path separators and safe chars alone", () => {
    expect(encodeMarkdownUrl("assets/foo-bar.png")).toBe("assets/foo-bar.png")
    expect(encodeMarkdownUrl("a/b/c.png")).toBe("a/b/c.png")
  })

  it("encodes only the troublesome chars in a mixed path", () => {
    expect(encodeMarkdownUrl("assets/my note (1).png"))
      .toBe("assets/my%20note%20%281%29.png")
  })
})

describe("saveImage", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset()
  })

  it("writes bytes and returns absolute + relative paths", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined)
    const bytes = new Uint8Array([1, 2, 3])
    const result = await saveImage({
      bytes,
      mime: "image/png",
      vaultRoot: "/Vault",
      docPath: "/Vault/note.md",
      location: "vault-assets",
      template: "{rand}",
      now: new Date("2026-05-10T14:30:52"),
      rand: () => "a3f1",
    })
    expect(result.relativePath).toBe("assets/a3f1.png")
    expect(result.absolutePath).toBe("/Vault/assets/a3f1.png")
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith("write_image", {
      path: "/Vault/assets/a3f1.png",
      // Bytes are base64-encoded; assert shape, not exact encoding.
      bytesB64: expect.any(String),
    })
  })

  it("appends -1, -2, … on collision", async () => {
    let n = 0
    vi.mocked(invoke).mockImplementation(async () => {
      if (n++ === 0) throw { kind: "Io", message: "already exists: /Vault/assets/a3f1.png" }
    })
    const result = await saveImage({
      bytes: new Uint8Array([0]),
      mime: "image/png",
      vaultRoot: "/Vault",
      docPath: "/Vault/note.md",
      location: "vault-assets",
      template: "{rand}",
      now: new Date("2026-05-10T14:30:52"),
      rand: () => "a3f1",
    })
    expect(result.relativePath).toBe("assets/a3f1-1.png")
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  it("throws on unsupported MIME without calling invoke", async () => {
    await expect(
      saveImage({
        bytes: new Uint8Array([0]),
        mime: "image/heic",
        vaultRoot: "/Vault",
        docPath: "/Vault/note.md",
        location: "vault-assets",
        template: "{rand}",
      }),
    ).rejects.toThrow(/unsupported/i)
    expect(invoke).not.toHaveBeenCalled()
  })

  // 4.S8: templates without {rand} ({note}, {date}) collide on every paste
  // into the same note/day. The old cap of 4 attempts failed the 5th paste.
  it("keeps numbering past the 5th collision for {note} templates", async () => {
    const taken = new Set(["/Vault/assets/note.png"])
    for (let i = 1; i <= 9; i++) taken.add(`/Vault/assets/note-${i}.png`)
    vi.mocked(invoke).mockImplementation(async (_cmd, args) => {
      const path = (args as { path: string }).path
      if (taken.has(path)) throw { kind: "Io", message: `already exists: ${path}` }
    })
    const result = await saveImage({
      bytes: new Uint8Array([0]),
      mime: "image/png",
      vaultRoot: "/Vault",
      docPath: "/Vault/note.md",
      location: "vault-assets",
      template: "{note}",
    })
    expect(result.relativePath).toBe("assets/note-10.png")
    expect(invoke).toHaveBeenCalledTimes(11)
  })

  it("falls back to a random suffix once numbered suffixes are exhausted", async () => {
    vi.mocked(invoke).mockImplementation(async (_cmd, args) => {
      const path = (args as { path: string }).path
      if (!path.includes("-rnd")) throw { kind: "Io", message: `already exists: ${path}` }
    })
    const result = await saveImage({
      bytes: new Uint8Array([0]),
      mime: "image/png",
      vaultRoot: "/Vault",
      docPath: "/Vault/note.md",
      location: "vault-assets",
      template: "{note}",
      rand: () => "rnd",
    })
    expect(result.relativePath).toBe("assets/note-rnd.png")
    expect(invoke).toHaveBeenCalledTimes(MAX_NUMBERED_ATTEMPTS + 1)
  })

  it("gives up after numbered and random suffixes all collide", async () => {
    vi.mocked(invoke).mockRejectedValue({ kind: "Io", message: "already exists: x" })
    await expect(
      saveImage({
        bytes: new Uint8Array([0]),
        mime: "image/png",
        vaultRoot: "/Vault",
        docPath: "/Vault/note.md",
        location: "vault-assets",
        template: "{rand}",
        now: new Date("2026-05-10T14:30:52"),
        rand: () => "a3f1",
      }),
    ).rejects.toThrow(/unique filename/i)
    expect(invoke).toHaveBeenCalledTimes(MAX_NUMBERED_ATTEMPTS + MAX_RANDOM_ATTEMPTS)
  })

  it("rethrows non-collision write errors immediately", async () => {
    vi.mocked(invoke).mockRejectedValue({ kind: "Io", message: "permission denied" })
    await expect(
      saveImage({
        bytes: new Uint8Array([1, 2, 3]),
        mime: "image/png",
        vaultRoot: "/Vault",
        docPath: "/Vault/note.md",
        location: "vault-assets",
        template: "{rand}",
        now: new Date("2026-05-10T14:30:52"),
        rand: () => "a3f1",
      }),
    ).rejects.toMatchObject({ message: "permission denied" })
    expect(invoke).toHaveBeenCalledTimes(1)
  })

  it("rejects empty byte buffers without calling invoke", async () => {
    await expect(
      saveImage({
        bytes: new Uint8Array([]),
        mime: "image/png",
        vaultRoot: "/Vault",
        docPath: "/Vault/note.md",
        location: "vault-assets",
        template: "{rand}",
      }),
    ).rejects.toThrow(/empty image/i)
    expect(invoke).not.toHaveBeenCalled()
  })

  it("rejects oversize images without calling invoke", async () => {
    // Avoid actually allocating 64 MiB: fake the length getter.
    const huge = { length: MAX_IMAGE_BYTES + 1 } as unknown as Uint8Array
    await expect(
      saveImage({
        bytes: huge,
        mime: "image/png",
        vaultRoot: "/Vault",
        docPath: "/Vault/note.md",
        location: "vault-assets",
        template: "{rand}",
      }),
    ).rejects.toThrow(/too large/i)
    expect(invoke).not.toHaveBeenCalled()
  })
})

describe("readClipboardImageAsPng", () => {
  beforeEach(() => {
    readImage.mockReset()
  })

  function fakeImage(opts: {
    rgba?: Uint8Array | (() => Promise<Uint8Array>)
    size?: { width: number; height: number } | (() => Promise<{ width: number; height: number }>)
  }) {
    const rgba = opts.rgba
    const size = opts.size ?? { width: 1, height: 1 }
    return {
      rgba: () =>
        typeof rgba === "function"
          ? rgba()
          : Promise.resolve(rgba ?? new Uint8Array(0)),
      size: () => (typeof size === "function" ? size() : Promise.resolve(size)),
      close: vi.fn(() => Promise.resolve()),
    }
  }

  // jsdom has no ImageData; a minimal stand-in that records what it adopted.
  class FakeImageData {
    static last: FakeImageData | null = null
    constructor(
      public data: Uint8ClampedArray,
      public width: number,
      public height: number,
    ) {
      FakeImageData.last = this
    }
  }

  function stubCanvas(opts: { toBlob?: (cb: (b: Blob | null) => void) => void } = {}) {
    const fakeCtx = { putImageData: vi.fn(), createImageData: vi.fn() }
    const sizes: Array<[number, number]> = []
    const canvas = {
      _w: 0,
      _h: 0,
      get width() { return this._w },
      set width(v: number) { this._w = v; sizes.push([this._w, this._h]) },
      get height() { return this._h },
      set height(v: number) { this._h = v; sizes.push([this._w, this._h]) },
      getContext: () => fakeCtx,
      toBlob:
        opts.toBlob ??
        ((cb: (b: Blob | null) => void) => cb(new Blob([new Uint8Array([137, 80, 78, 71])]))),
    }
    const spy = vi
      .spyOn(document, "createElement")
      .mockReturnValue(canvas as unknown as HTMLCanvasElement)
    return { canvas, fakeCtx, sizes, restore: () => spy.mockRestore() }
  }

  beforeEach(() => {
    vi.stubGlobal("ImageData", FakeImageData)
    FakeImageData.last = null
    return () => vi.unstubAllGlobals()
  })

  it("returns null when no image is on the clipboard", async () => {
    readImage.mockRejectedValue(new Error("no image"))
    expect(await readClipboardImageAsPng()).toBeNull()
  })

  it("returns null for a zero-dimension image and still closes the native handle", async () => {
    const img = fakeImage({ size: { width: 0, height: 0 } })
    readImage.mockResolvedValue(img)
    expect(await readClipboardImageAsPng()).toBeNull()
    expect(img.close).toHaveBeenCalledTimes(1)
  })

  it("throws when the RGBA buffer length doesn't match the dimensions (and closes)", async () => {
    const img = fakeImage({ size: { width: 2, height: 2 }, rgba: new Uint8Array(8) }) // expected 16
    readImage.mockResolvedValue(img)
    await expect(readClipboardImageAsPng()).rejects.toThrow(/malformed/i)
    expect(img.close).toHaveBeenCalledTimes(1)
  })

  it("throws when reading the image data fails (and closes)", async () => {
    const img = {
      rgba: () => Promise.reject(new Error("boom")),
      size: () => Promise.resolve({ width: 1, height: 1 }),
      close: vi.fn(() => Promise.resolve()),
    }
    readImage.mockResolvedValue(img)
    await expect(readClipboardImageAsPng()).rejects.toThrow(/Failed to read clipboard image/i)
    expect(img.close).toHaveBeenCalledTimes(1)
  })

  it("throws when the image exceeds the pixel cap", async () => {
    readImage.mockResolvedValue(
      fakeImage({ size: { width: 100000, height: 100000 }, rgba: new Uint8Array(4) }),
    )
    await expect(readClipboardImageAsPng()).rejects.toThrow(/too large/i)
  })

  it("a failing close() does not mask the result", async () => {
    const img = fakeImage({ size: { width: 0, height: 0 } })
    img.close.mockImplementation(() => Promise.reject(new Error("already closed")))
    readImage.mockResolvedValue(img)
    expect(await readClipboardImageAsPng()).toBeNull()
  })

  it("encodes a valid RGBA buffer to PNG bytes without copying the pixels", async () => {
    const { fakeCtx, sizes, canvas, restore } = stubCanvas()
    try {
      const rgba = new Uint8Array([1, 2, 3, 4])
      const img = fakeImage({ size: { width: 1, height: 1 }, rgba })
      readImage.mockResolvedValue(img)
      const out = await readClipboardImageAsPng()
      expect(out).toBeInstanceOf(Uint8Array)
      expect(out!.length).toBeGreaterThan(0)
      // ImageData adopts a view over the IPC buffer: no second RGBA copy.
      expect(FakeImageData.last).not.toBeNull()
      expect(FakeImageData.last!.data.buffer).toBe(rgba.buffer)
      expect(fakeCtx.createImageData).not.toHaveBeenCalled()
      expect(fakeCtx.putImageData).toHaveBeenCalledWith(FakeImageData.last, 0, 0)
      // Canvas backing store is released after encoding.
      expect(sizes[1]).toEqual([1, 1])
      expect(canvas.width).toBe(0)
      expect(canvas.height).toBe(0)
      expect(img.close).toHaveBeenCalledTimes(1)
    } finally {
      restore()
    }
  })

  it("zeroes the canvas and closes the handle when PNG encoding fails", async () => {
    const { canvas, restore } = stubCanvas({ toBlob: (cb) => cb(null) })
    try {
      const img = fakeImage({ size: { width: 1, height: 1 }, rgba: new Uint8Array(4) })
      readImage.mockResolvedValue(img)
      await expect(readClipboardImageAsPng()).rejects.toThrow(/re-encode/i)
      expect(canvas.width).toBe(0)
      expect(canvas.height).toBe(0)
      expect(img.close).toHaveBeenCalledTimes(1)
    } finally {
      restore()
    }
  })
})

describe("bytesToBase64", () => {
  it("encodes bytes without the data-URL prefix", async () => {
    expect(await bytesToBase64(new Uint8Array([104, 105]))).toBe("aGk=")
    expect(await bytesToBase64(new Uint8Array([]))).toBe("")
  })
})
