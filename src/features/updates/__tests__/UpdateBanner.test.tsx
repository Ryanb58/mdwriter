// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { UpdateBanner } from "../UpdateBanner"

afterEach(cleanup)
const noop = () => {}

describe("UpdateBanner a11y", () => {
  it("downloading: progressbar with aria-valuenow", () => {
    render(<UpdateBanner status={{ kind: "downloading", bytes: 50, total: 200 }} onInstall={noop} onDismiss={noop} />)
    const bar = screen.getByRole("progressbar")
    expect(bar).toHaveAttribute("aria-valuenow", "25")
    expect(bar).toHaveAttribute("aria-valuemin", "0")
    expect(bar).toHaveAttribute("aria-valuemax", "100")
  })

  it("downloading with unknown total: indeterminate (no valuenow) and animated", () => {
    const { container } = render(
      <UpdateBanner status={{ kind: "downloading", bytes: 50, total: null }} onInstall={noop} onDismiss={noop} />,
    )
    const bar = screen.getByRole("progressbar")
    expect(bar).not.toHaveAttribute("aria-valuenow")
    expect(container.querySelector(".animate-pulse")).not.toBeNull()
  })

  it("error: role=alert with a working Retry; non-error is role=status", () => {
    const onRetry = vi.fn()
    const { rerender } = render(
      <UpdateBanner status={{ kind: "error", message: "boom" }} onInstall={noop} onDismiss={noop} onRetry={onRetry} />,
    )
    expect(screen.getByRole("alert")).toHaveTextContent("boom")
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(onRetry).toHaveBeenCalledTimes(1)

    rerender(<UpdateBanner status={{ kind: "ready" }} onInstall={noop} onDismiss={noop} />)
    expect(screen.getByRole("status")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("all buttons are type=button", () => {
    render(
      <UpdateBanner
        status={{ kind: "available", update: { version: "1", body: "n" } as never }}
        onInstall={noop}
        onDismiss={noop}
      />,
    )
    for (const b of screen.getAllByRole("button")) expect(b).toHaveAttribute("type", "button")
  })
})
