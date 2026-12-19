import { useEffect, useState } from "react";
import { AppFrame } from "@/components/ui/AppFrame";
import { GameCard, PromptText } from "@/components/ui/GameCard";
import { PillButton } from "@/components/ui/PillButton";
import { TimerBar } from "@/components/ui/TimerBar";
import { useT } from "@/i18n";
import { useGameStore, useLinkDown, useSelfPlayer } from "@/store/useGameStore";
import { useUIStore } from "@/store/useUIStore";

/**
 * Voting Matrix — Judge / Vote View.
 *
 * Anonymous submissions arrive shuffled with author ids stripped. A voter
 * taps a card to flip it (3D rotateY), and taps again to confirm.
 *
 *   - rotate mode    — only the rotating judge picks; everyone else waits.
 *   - everybody mode — every player who played votes; the player's own
 *                      submission (matched locally by card id) is locked.
 *
 * Tie-break / deadline: if the judging deadline passes, the host fires
 * `forceTieBreak` after a 5s grace window — see `lib/host.ts`.
 */
export function JudgeView() {
  const t = useT();
  const view = useGameStore((s) => s.view);
  const pick = useGameStore((s) => s.pick);
  const vote = useGameStore((s) => s.vote);
  const forceTieBreak = useGameStore((s) => s.forceTieBreak);
  const role = useGameStore((s) => s.role);
  const self = useSelfPlayer();
  const flipped = useUIStore((s) => s.flippedSubmissionId);
  const flip = useUIStore((s) => s.flip);
  const submittedCardIds = useUIStore((s) => s.submittedCardIds);
  const linkDown = useLinkDown();
  const [pendingVoteVersion, setPendingVoteVersion] = useState(-1);

  // Host-only — auto-resolve when the judging clock runs out (if one is set).
  useEffect(() => {
    if (role !== "host") return;
    if (view?.phase !== "judging") return;
    if (!view.round.deadline) return;
    const id = window.setTimeout(
      forceTieBreak,
      Math.max(0, view.round.deadline - Date.now()),
    );
    return () => window.clearTimeout(id);
  }, [role, view?.phase, view?.round.deadline, forceTieBreak]);

  if (!view || !self) return null;
  const round = view.round;
  const everybody = view.settings.judgeMode === "everybody";
  const isJudge = self.isJudge;
  const expectedVoters = round.anonymous.length;

  // Locally match the player's own submission so they can't vote for it.
  const ownId =
    everybody && self.submitted && submittedCardIds.length > 0
      ? (round.anonymous.find(
          (s) =>
            s.cards.length === submittedCardIds.length &&
            s.cards.every((c) => submittedCardIds.includes(c.id)),
        )?.id ?? null)
      : null;
  const playedThisRound = self.submitted;
  const hasVoted = self.voted || pendingVoteVersion === view.version;

  /* -------------------- Waiting / spectator screens -------------------- */

  if (self.waiting) {
    return (
      <WaitScreen
        title={t.player.waitingNextTitle}
        subtitle={t.player.waitingNext}
        dimmed
        deadline={round.deadline}
        totalMs={view.settings.judgeTimeLimitSec * 1000}
        timerOn={view.settings.judgeTimeLimitSec > 0}
      />
    );
  }

  // Rotate mode: non-judges wait for the judge to pick.
  if (!everybody && !isJudge) {
    return (
      <WaitScreen
        title={t.judge.judgingHeader}
        subtitle={t.judge.waiting}
        deadline={round.deadline}
        totalMs={view.settings.judgeTimeLimitSec * 1000}
        timerOn={view.settings.judgeTimeLimitSec > 0}
      />
    );
  }

  // Everybody mode: forfeiters spectate; voters wait once they've voted.
  if (everybody && (!playedThisRound || hasVoted)) {
    return (
      <WaitScreen
        title={t.judge.judgingHeader}
        subtitle={playedThisRound ? t.judge.votedWaiting : t.judge.waiting}
        progress={t.judge.votesProgress(round.voteCount, expectedVoters)}
        deadline={round.deadline}
        totalMs={view.settings.judgeTimeLimitSec * 1000}
        timerOn={view.settings.judgeTimeLimitSec > 0}
      />
    );
  }

  /* -------------------- Active matrix (pick or vote) ------------------- */

  const headerLabel = everybody ? t.judge.voteHeader : t.judge.youAreJudge;
  const tapMeta = everybody ? t.judge.tapToVote : t.judge.tapToPick;
  const footerHint = everybody
    ? t.judge.tapACardToVote
    : flipped
      ? t.judge.tapAgainToConfirm
      : t.judge.tapACardToReveal;

  const confirm = (id: string) => {
    if (everybody) {
      vote(id);
      setPendingVoteVersion(view.version);
    } else {
      pick(id);
    }
  };

  return (
    <AppFrame
      header={
        <div className="pt-3 pb-4 flex items-center justify-between">
          <span className="text-label uppercase text-brand">{headerLabel}</span>
          <span className="text-label uppercase text-ink-mute">
            {t.judge.round(round.index)}
          </span>
        </div>
      }
    >
      {/* Prompt */}
      <section aria-label={t.judge.round(round.index)} className="pt-2">
        <div className="rounded-card hairline bg-surface-card p-5">
          {round.blackCard && <PromptText text={round.blackCard.text} />}
        </div>
      </section>

      {/* Matrix */}
      <section
        aria-label={
          everybody ? t.judge.tapACardToVote : t.judge.tapACardToReveal
        }
        className="mt-5 grid grid-cols-2 gap-3"
      >
        {round.anonymous.map((sub, idx) => {
          const isFlipped = flipped === sub.id;
          const isOwn = sub.id === ownId;
          const label = isFlipped
            ? sub.cards.map((c) => c.text).join(" + ")
            : t.judge.cardOrdinal(idx + 1);
          return (
            <button
              key={sub.id}
              type="button"
              aria-label={label}
              aria-pressed={isFlipped}
              disabled={isOwn || linkDown}
              onClick={() => (isFlipped ? confirm(sub.id) : flip(sub.id))}
              className="relative aspect-3/4 perspective-[1000px] rounded-card focus:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <div
                className={[
                  "absolute inset-0 transform-3d",
                  "transition-transform duration-300 ease-spring",
                  isFlipped
                    ? "transform-[rotateY(180deg)]"
                    : "transform-[rotateY(0deg)]",
                ].join(" ")}
              >
                <div className="absolute inset-0 backface-hidden">
                  <GameCard tone="black" faceDown>
                    {""}
                  </GameCard>
                </div>
                <div className="absolute inset-0 transform-[rotateY(180deg)] backface-hidden">
                  <GameCard tone="white" meta={isOwn ? undefined : tapMeta}>
                    {sub.cards.map((c) => c.text).join(" + ")}
                  </GameCard>
                </div>
              </div>
            </button>
          );
        })}
      </section>

      <div className="mt-6">
        <PillButton variant="ghost" size="md" full disabled>
          {footerHint}
        </PillButton>
      </div>
    </AppFrame>
  );
}

/** Waiting screen shared across judge/vote idle states. */
function WaitScreen({
  title,
  subtitle,
  progress,
  dimmed = false,
  deadline,
  totalMs,
  timerOn,
}: {
  title: string;
  subtitle: string;
  progress?: string;
  dimmed?: boolean;
  deadline: number | null;
  totalMs: number;
  timerOn: boolean;
}) {
  return (
    <AppFrame>
      <div
        className={[
          "flex-1 flex flex-col justify-center items-center text-center gap-4 px-rail",
          dimmed ? "text-ink-mute" : "",
        ].join(" ")}
      >
        <span className="text-label uppercase text-ink-mute">{title}</span>
        <p className="display text-display-md max-w-xs">{subtitle}</p>
        {progress && (
          <span className="display text-display-lg tabular-nums mt-1">
            {progress}
          </span>
        )}
        {deadline && timerOn && (
          <div className="w-48 mt-4">
            <TimerBar deadline={deadline} totalMs={totalMs} />
          </div>
        )}
      </div>
    </AppFrame>
  );
}
