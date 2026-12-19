import { useT } from "@/i18n";
import { useGameStore } from "@/store/useGameStore";
import { useNetworkStore } from "@/store/useNetworkStore";

export function ConnectionBanner() {
  const t = useT();
  const hasRoom = useGameStore((s) => !!s.roomId);
  const hostAway = useGameStore((s) => s.hostAway && s.role === "peer");
  const reconnecting = useNetworkStore((s) => s.status === "reconnecting");

  if (!hasRoom) return null;
  const text = reconnecting
    ? t.game.reconnecting
    : hostAway
      ? t.game.hostAway
      : null;

  return (
    <div role="status">
      {text && (
        <div className="mb-2 rounded-card hairline bg-surface-card px-4 py-3 text-body border-accent-amber text-accent-amber screen-enter">
          {text}
        </div>
      )}
    </div>
  );
}
