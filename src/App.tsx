import { MotionConfig } from "framer-motion";
import { useEffect, useRef } from "react";
import { useStore } from "zustand";
import { useAdapterSubscription } from "@/adapter/useAdapterSubscription";
import { Button } from "@/components/Button";
import { ConnectionBanner } from "@/components/ConnectionBanner";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ServerStatus } from "@/components/ServerStatus";
import { SessionReplacedCard } from "@/components/SessionReplacedCard";
import { ToastRegion } from "@/components/ToastRegion";
import { SETTINGS_TEXT } from "@/feedback/copy";
import { useAppNavigation } from "@/interaction/useAppNavigation";
import { GameScreen } from "@/screens/GameScreen";
import { LobbyScreen } from "@/screens/LobbyScreen";
import { MainScreen } from "@/screens/MainScreen";
import { RejoiningScreen } from "@/screens/RejoiningScreen";
import { RulesModal } from "@/screens/RulesModal";
import { SettingsModal } from "@/screens/SettingsModal";
import { SetupScreen } from "@/screens/SetupScreen";
import { StoppedScreen } from "@/screens/StoppedScreen";
import { WinScreen } from "@/screens/WinScreen";
import type { GameStore } from "@/store/gameStore";
import { useSettingsStore } from "@/store/settingsStore";
import { useUiStore } from "@/store/uiStore";

interface AppProps {
  store: GameStore;
}

// The game server's free host puts it to sleep after about 15 idle minutes. Asking it again this
// often while the page is open keeps it awake, so nobody waits a minute to start a game.
const KEEP_AWAKE_MS = 10 * 60 * 1000;

// Cards light up softly where the pointer is (theme.css .glow-panel). One listener for the whole
// page: it tells whichever card is under the pointer where, in that card, the pointer is.
function followPointerOverCards(event: PointerEvent) {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const panel = target.closest<HTMLElement>(".glow-panel");
  if (!panel) return;
  const box = panel.getBoundingClientRect();
  panel.style.setProperty("--mx", `${event.clientX - box.left}px`);
  panel.style.setProperty("--my", `${event.clientY - box.top}px`);
}

export function App({ store }: AppProps) {
  useAdapterSubscription(store);
  useAppNavigation(store);

  const screen = useUiStore((state) => state.screen);
  const openModal = useUiStore((state) => state.openModal);
  const toasts = useStore(store, (state) => state.toasts);
  const dismissToast = useStore(store, (state) => state.dismissToast);
  const snapshot = useStore(store, (state) => state.snapshot);
  const resync = useStore(store, (state) => state.resync);
  const connection = useStore(store, (state) => state.connection);
  const sessionReplaced = useStore(store, (state) => state.sessionReplaced);
  const reconnect = useStore(store, (state) => state.reconnect);
  const server = useStore(store, (state) => state.server);
  const animation = useSettingsStore((state) => state.animation);

  // Wakes the server as soon as the page opens, while the player is still on the front page, and
  // again whenever they come back to the tab or every few minutes while they look at it.
  useEffect(() => {
    const wake = () => void store.getState().wakeServer();
    const wakeIfShown = () => {
      if (document.visibilityState === "visible") wake();
    };
    wake();
    const timer = setInterval(wakeIfShown, KEEP_AWAKE_MS);
    document.addEventListener("visibilitychange", wakeIfShown);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", wakeIfShown);
    };
  }, [store]);

  useEffect(() => {
    window.addEventListener("pointermove", followPointerOverCards, { passive: true });
    return () => window.removeEventListener("pointermove", followPointerOverCards);
  }, []);

  const screenRef = useRef<HTMLDivElement>(null);
  const showing = sessionReplaced ? "replaced" : screen;
  const lastShowing = useRef(showing);
  const resumed = useRef(false);

  // After the two hooks above, so the store is already listening when the connection opens.
  useEffect(() => {
    if (resumed.current) return;
    resumed.current = true;
    store.getState().resumeSession();
  }, [store]);

  // NFR-SYS-08: the button just pressed no longer exists, so put keyboard and screen-reader users
  // at the top of the new screen. Compared rather than run once so StrictMode can't trigger it.
  useEffect(() => {
    if (lastShowing.current === showing) return;
    lastShowing.current = showing;
    screenRef.current?.querySelector("h1")?.focus();
  }, [showing]);

  const offline = connection === "reconnecting" || connection === "lost" ? connection : null;

  return (
    // Framer Motion follows the Animations setting too: with Off, its movement is skipped.
    <MotionConfig reducedMotion={animation === "off" ? "always" : "user"}>
      <ConnectionBanner status={sessionReplaced ? null : offline} onRetry={reconnect} />

      <div ref={screenRef}>
        {sessionReplaced ? (
          <SessionReplacedCard onPlayHere={reconnect} />
        ) : (
          // NFR-SYS-03: around every screen. Out here so it also catches a crash in the store
          // selectors a screen reads.
          <ErrorBoundary resetKey={snapshot ?? screen} onResync={() => void resync()}>
            {/* A new key for each screen, so each one eases in as it opens. */}
            <div key={screen} className="screen-enter">
              {screen === "main" && <MainScreen store={store} />}
              {screen === "setup" && <SetupScreen store={store} />}
              {screen === "lobby" && <LobbyScreen store={store} />}
              {screen === "game" && <GameScreen store={store} />}
              {screen === "win" && <WinScreen store={store} />}
              {screen === "stopped" && <StoppedScreen store={store} />}
              {screen === "rejoining" && <RejoiningScreen store={store} />}
            </div>
          </ErrorBoundary>
        )}
      </div>

      {/* After the screen in the page, so it is the last stop when tabbing. FR-SYS-10.
          The game screen has Settings in its top bar. */}
      {screen !== "game" && (
        <div className="fixed right-4 top-4">
          <Button variant="ghost" size="sm" onClick={() => openModal("settings")}>
            {/* U+FE0E asks for the plain glyph, so it takes the theme's text colour, not an emoji's. */}
            <span aria-hidden="true">{"⚙︎"}</span>
            {SETTINGS_TEXT.title}
          </Button>
        </div>
      )}

      {/* Before a game, where a sleeping server would make New Game or Join slow. During one the
          live connection keeps the server awake, and the connection banner covers any trouble. */}
      <ServerStatus
        status={sessionReplaced || screen === "game" || screen === "win" ? "unknown" : server}
      />

      <SettingsModal />
      <RulesModal store={store} />
      <ToastRegion toasts={toasts} onDismiss={dismissToast} />
    </MotionConfig>
  );
}
