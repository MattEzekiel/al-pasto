import type { PlayerId, RoomId } from "@/types/game";

export interface Session {
  roomId: RoomId;
  playerId: PlayerId;
  token: string;
}

const STORAGE_KEY = "al-pasto:session";

export function readSession(): Session | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed: Partial<Session> = JSON.parse(raw);
    return parsed.roomId && parsed.playerId && parsed.token
      ? {
          roomId: parsed.roomId,
          playerId: parsed.playerId,
          token: parsed.token,
        }
      : null;
  } catch {
    return null;
  }
}

export function writeSession(session: Session): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    return;
  }
}

export function clearSession(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    return;
  }
}
