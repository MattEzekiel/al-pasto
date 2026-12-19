import { type ReactNode, useEffect, useMemo } from "react";
import { ConnectionBanner } from "@/components/ui/ConnectionBanner";
import { FloatingSupport } from "@/components/ui/FloatingSupport";
import { useExitList } from "@/lib/useExitList";
import { useGameStore } from "@/store/useGameStore";
import { type Toast, useUIStore } from "@/store/useUIStore";
import type { SanitizedGameState } from "@/types/game.ts";
import { AuthoringView } from "@/views/AuthoringView";
import { GameplayView } from "@/views/GameplayView";
import { HomeView } from "@/views/HomeView";
import { JudgeView } from "@/views/JudgeView";
import { LobbyView } from "@/views/LobbyView";
import { RevealView } from "@/views/RevealView";
import { WinnerView } from "@/views/WinnerView";

/**
 * Phase-driven router. There is no URL routing inside the game — the
 * authoritative state.phase determines what the player sees, and that
 * matches the Host-as-server contract: routing logic that lived on the
 * server in a normal app lives in the broadcast state here.
 */
type Screen =
  "home" | "lobby" | "authoring" | "player" | "judge" | "reveal" | "winner";

function pickScreen(phase: string | undefined, hasRoom: boolean): Screen {
  if (!hasRoom) return "home";
  switch (phase) {
    case "lobby":
      return "lobby";
    case "authoring":
      return "authoring";
    case "submission":
      return "player";
    case "judging":
      return "judge";
    case "reveal":
    case "round-end":
      return "reveal";
    case "game-over":
      return "winner";
    default:
      return "lobby";
  }
}

const SCREENS: Record<Screen, () => ReactNode> = {
  home: () => <HomeView joinHint={readJoinHint() ?? undefined} />,
  lobby: () => <LobbyView />,
  authoring: () => <AuthoringView />,
  player: () => <GameplayView />,
  judge: () => <JudgeView />,
  reveal: () => <RevealView />,
  winner: () => <WinnerView />,
};

function readJoinHint(): string | null {
  if (typeof window === "undefined") return null;
  const p = new URLSearchParams(window.location.search);
  return p.get("room");
}

export default function App() {
  const view: SanitizedGameState | null = useGameStore((s) => s.view);
  const hasRoom: boolean = !!useGameStore((s) => s.roomId);
  const toasts: Toast[] = useUIStore((s) => s.toasts);
  const [items, dropToast] = useExitList(toasts);
  const resume = useGameStore((s) => s.resume);

  useEffect(() => {
    resume();
  }, [resume]);

  const screen = useMemo(
    () => pickScreen(view?.phase, hasRoom),
    [view?.phase, hasRoom],
  );

  // Clean URL once the room is in-flight so a refresh hits Home cleanly.
  useEffect(() => {
    if (!hasRoom) return;
    const url = new URL(window.location.href);
    if (url.searchParams.has("room")) {
      url.searchParams.delete("room");
      window.history.replaceState({}, "", url.toString());
    }
  }, [hasRoom]);

  const Screen: () => React.ReactNode = SCREENS[screen];

  return (
    <>
      {/*
       * Render the phase-driven screen directly. The keyed wrapper remounts on
       * every phase change, which re-fires the `screen-enter` CSS animation.
       */}
      <div key={screen} className="screen-enter">
        {Screen()}
      </div>

      {screen === "home" && <FloatingSupport />}

      <div
        className="fixed inset-x-0 mx-auto max-w-md px-rail flex flex-col pointer-events-none z-50"
        style={{ top: "max(env(safe-area-inset-top), 12px)" }}
      >
        <ConnectionBanner />
        {items.map(({ item: t, key, leaving }) => (
          <div
            key={key}
            onAnimationEnd={() => leaving && dropToast(key)}
            className={[
              "mb-2 pointer-events-auto rounded-card hairline bg-surface-card px-4 py-3",
              "text-body",
              leaving ? "fade-leave" : "screen-enter",
              t.kind === "danger" && "border-accent-rose text-accent-rose",
              t.kind === "warn" && "border-accent-amber text-accent-amber",
              t.kind === "success" && "border-accent-teal text-accent-teal",
            ]
              .filter(Boolean)
              .join(" ")}
          >
            {t.text}
          </div>
        ))}
      </div>
    </>
  );
}
