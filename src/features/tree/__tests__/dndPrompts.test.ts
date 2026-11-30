import { beforeEach, describe, expect, it } from "vitest"
import { requestCollision, requestConfirm, usePromptStore } from "../dndPrompts"

const req = (title: string) => ({ title, message: "m", confirmLabel: "OK", cancelLabel: "Cancel" })

beforeEach(() => {
  usePromptStore.setState({ confirm: null, collision: null })
})

describe("single prompt slot never strands a caller (RTC-1)", () => {
  it("a second requestConfirm settles the pending one as false", async () => {
    const first = requestConfirm(req("first"))
    const second = requestConfirm(req("second"))
    await expect(first).resolves.toBe(false)
    expect(usePromptStore.getState().confirm?.title).toBe("second")
    usePromptStore.getState().confirm!.resolve(true)
    await expect(second).resolves.toBe(true)
  })

  it("a second requestCollision settles the pending one as cancel", async () => {
    const c = { targetDir: "/v", suggestedRename: "a-1.md", remaining: 0 }
    const first = requestCollision({ name: "a.md", ...c })
    void requestCollision({ name: "b.md", ...c })
    await expect(first).resolves.toEqual({ choice: "cancel", applyToRest: false })
    expect(usePromptStore.getState().collision?.name).toBe("b.md")
  })
})
