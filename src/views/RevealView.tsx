import { AppFrame } from "@/components/ui/AppFrame";
import { Avatar } from "@/components/ui/Avatar";
import { GameCard, PromptText } from "@/components/ui/GameCard";
import { PillButton } from "@/components/ui/PillButton";
import { type Strings, useT } from "@/i18n";
import { type Role, useGameStore } from "@/store/useGameStore";
import type { SanitizedGameState, SanitizedPlayer } from "@/types/game.ts";

/**
 * Post-judging beat. Surfaces the winning submission as a cobalt-violet
 * featured card — the brand's single permitted "stamp". Host taps the CTA
 * to draw the next round.
 */
export function RevealView() {
  const t: Strings = useT();
  const view: SanitizedGameState | null = useGameStore((s) => s.view);
  const role: Role = useGameStore((s) => s.role);
  const advanceRound = useGameStore((s) => s.advanceRound);

  if (!view) return null;
  const round = view.round;
  const winnerSub = round.anonymous.find(
    (s) => s.id === round.winnerSubmissionId,
  );
  const winner: SanitizedPlayer | undefined = view.players.find(
    (p) => p.id === round.winnerPlayerId,
  );
  const winnerName: string = winner?.name ?? "—";

  return (
    <AppFrame>
      <div className="pt-6 space-y-6">
        <header className="space-y-2">
          <span className="text-label uppercase text-brand">
            {t.reveal.badge}
          </span>
          <h1 className="display text-display-md">
            {t.reveal.takesRound(winnerName)}
          </h1>
        </header>

        {round.blackCard && (
          <div className="rounded-card hairline bg-surface-card p-5">
            <PromptText text={round.blackCard.text} />
          </div>
        )}

        <div className="flex justify-center card-reveal">
          <GameCard tone="featured" meta={t.reveal.winnerTag}>
            {winnerSub?.cards.map((c) => c.text).join(" + ")}
          </GameCard>
        </div>

        {winner && (
          <div className="flex items-center justify-center gap-3">
            <Avatar name={winner.name} size={40} />
            <div>
              <p className="text-body font-semibold">{winner.name}</p>
              <p className="text-label uppercase text-ink-mute">
                {t.reveal.pointPlus}
              </p>
            </div>
          </div>
        )}

        <div className="pt-2">
          <PillButton
            variant="primary"
            size="lg"
            full
            disabled={role !== "host"}
            onClick={advanceRound}
          >
            {role === "host" ? t.reveal.nextRound : t.reveal.waitingHost}
          </PillButton>
        </div>
      </div>
    </AppFrame>
  );
}
