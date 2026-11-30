import { render, screen } from "@testing-library/react";
import { ServerStatus } from "@/components/ServerStatus";
import { SERVER_TEXT } from "@/feedback/copy";

describe("ServerStatus", () => {
  it("says the server is waking, as a status a screen reader hears", () => {
    render(<ServerStatus status="waking" />);

    expect(screen.getByRole("status").textContent).toBe(SERVER_TEXT.waking);
  });

  it("says what to do when the server can't be reached", () => {
    render(<ServerStatus status="unreachable" />);

    expect(screen.getByRole("status").textContent).toContain(SERVER_TEXT.unreachable);
  });

  // The region stays, so the next change is still announced.
  it.each(["unknown", "awake"] as const)("is empty but present when the server is %s", (status) => {
    render(<ServerStatus status={status} />);

    expect(screen.getByRole("status").textContent).toBe("");
  });
});
