import { SERVER_TEXT } from "@/feedback/copy";
import type { ServerReadiness } from "@/store/gameStore";

export interface ServerStatusProps {
  status: ServerReadiness;
}

// A free host puts the game server to sleep when nobody plays, and waking it takes up to a
// minute. This says so, so a slow New Game doesn't look broken. Fixed at the bottom of the
// window, so it never moves the page (the front page must fit without scrolling).
export function ServerStatus({ status }: ServerStatusProps) {
  const waking = status === "waking";
  const unreachable = status === "unreachable";

  return (
    // NFR-SYS-08: a live region that is always there, so a screen reader hears the change.
    <div
      role="status"
      className="pointer-events-none fixed inset-x-0 bottom-4 z-40 flex justify-center px-4"
    >
      {(waking || unreachable) && (
        <p
          data-server={status}
          className="toast-in flex max-w-md items-center gap-2 rounded-full border border-soft bg-panel px-4 py-2 text-center text-[13px] text-high shadow-lg"
        >
          {waking ? (
            <span
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-current border-r-transparent"
            />
          ) : (
            // NFR-SYS-07: a sign as well as the words, not a colour alone.
            <span
              aria-hidden="true"
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-danger text-[10px] font-bold text-on-danger"
            >
              !
            </span>
          )}
          {waking ? SERVER_TEXT.waking : SERVER_TEXT.unreachable}
        </p>
      )}
    </div>
  );
}
