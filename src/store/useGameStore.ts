import { create } from "zustand";
import { subscribeWithSelector } from "zustand/middleware";
import { getStrings } from "@/i18n";
import { sanitizeState } from "@/lib/anonymize";
import {
  addPlayer,
  castVote,
  createInitialState,
  dropPlayer,
  endRound,
  expireSubmissions,
  judgePick,
  kick,
  markConnection,
  rebuildFromView,
  reclaimHand,
  reconcileRoster,
  resolveTieBreaker,
  setHostPrompts,
  settleRound,
  startGame,
  startNextRound,
  submit,
  submitAuthoredBlack,
  updateSettings,
} from "@/lib/host";
import { clampText, MAX_NAME_LENGTH } from "@/lib/limits";
import type { CortaSocket } from "@/lib/network";
import { mirrorState, readMirror } from "@/lib/persist";
import { clearSession, readSession, writeSession } from "@/lib/session";
import { useNetworkStore } from "@/store/useNetworkStore";
import { useUIStore } from "@/store/useUIStore";
import type {
  GameSettings,
  GameState,
  PlayerId,
  RoomId,
  Roster,
  SanitizedGameState,
  ServerToClient,
  WhiteCard,
} from "@/types/game";

/**
 * The single Zustand store that holds:
 *
 *   - Host-side `GameState` (only populated when `selfIsHost === true`)
 *   - Peer-side `SanitizedGameState` (the broadcasted projection)
 *   - The player's own hand (private packet, never broadcast)
 *
 * The host runs every mutation through `lib/host.ts`, mirrors to
 * IndexedDB, and broadcasts. Peers are pure receivers: they accept
 * `state/broadcast` and `state/private` and store the result.
 *
 * Failover: on `host/promote`, the promoted peer rebuilds the host state
 * from its last public view + its own hand + the server roster, then
 * broadcasts it. The IndexedDB mirror only restores the SAME device's host
 * after a reload (`room/rejoined`).
 */

export type Role = "host" | "peer";

interface GameStoreShape {
  /** Local identity */
  selfId: PlayerId | null;
  selfName: string | null;
  role: Role;
  roomId: RoomId | null;

  /** Host-only — full source of truth. */
  hostState: GameState | null;

  /** Settings chosen at create time, consumed when `room/created` arrives. */
  pendingSettings: GameSettings | null;

  /** The host's socket dropped and is inside its grace window. */
  hostAway: boolean;

  /** Peer-side projection — what everyone but the host actually reads. */
  view: SanitizedGameState | null;

  /** Private hand (peer-side). For the host, the hand lives inside hostState. */
  privateHand: WhiteCard[];

  sentPrompts: string[] | null;

  /* lifecycle */
  bindSocket: () => void;
  /** Reattach to the saved session (page reload). No-op without a session. */
  resume: () => void;
  createRoom: (name: string, settings: GameSettings) => void;
  joinRoom: (roomId: RoomId, name: string) => void;
  leave: () => void;

  /* host actions */
  setSettings: (patch: Partial<GameSettings>) => void;
  /** Host-only — write/replace the host's authored prompts in the lobby. */
  setPrompts: (prompts: string[]) => void;
  start: () => void;
  pick: (submissionId: string) => void;
  kickPlayer: (playerId: PlayerId) => void;
  advanceRound: () => void;
  forceTieBreak: () => void;
  /** Host-only — force the submission phase closed when the timer expires. */
  expireSubmission: () => void;

  /* peer actions */
  submitCards: (cards: WhiteCard[]) => void;
  /** Everybody-judge mode — cast a vote for a submission. */
  vote: (submissionId: string) => void;
  /** Authoring phase — submit this player's share of black prompts. */
  authorBlack: (prompts: string[]) => void;

  /** Test/devtools helper — never called in production. */
  __setHostState: (state: GameState) => void;
}

export const useGameStore = create<GameStoreShape>()(
  subscribeWithSelector((set, get) => {
    /* ---------------------------------------------------------- */
    /* helpers                                                    */
    /* ---------------------------------------------------------- */

    /** The socket whose handlers are already wired — connect() reuses sockets. */
    let boundSocket: CortaSocket | null = null;

    let hostBacklog: ServerToClient[] | null = null;
    let acceptAnyVersion = false;
    let joiningRoom = false;

    const clearSentOutsideAuthoring = (phase: GameState["phase"]) =>
      phase === "authoring" ? {} : { sentPrompts: null };

    /** Persist + broadcast after every host-side mutation. */
    const commitHost = (next: GameState) => {
      set({
        hostState: next,
        view: sanitizeState(next),
        ...clearSentOutsideAuthoring(next.phase),
      });
      mirrorState(next);

      const socket = useNetworkStore.getState().socket;
      if (!socket) return;
      socket.send({ t: "state/broadcast", state: sanitizeState(next) });

      // Push private hands to each peer.
      for (const p of next.players) {
        if (!p.connected) continue;
        if (p.id === get().selfId) continue; // host reads its own hand directly
        socket.send({
          t: "state/private",
          target: p.id,
          payload: { playerId: p.id, hand: p.hand },
        });
      }
    };

    const homeState = {
      selfId: null,
      roomId: null,
      role: "peer" as Role,
      hostState: null,
      view: null,
      privateHand: [] as WhiteCard[],
      hostAway: false,
      sentPrompts: null,
    };

    const resetToHome = () => {
      hostBacklog = null;
      acceptAnyVersion = false;
      joiningRoom = false;
      clearSession();
      useUIStore.getState().setPendingRoom(false);
      useNetworkStore.getState().disconnect();
      set(homeState);
    };

    const resyncWithHost = () => {
      const socket = useNetworkStore.getState().socket;
      socket?.send({
        t: "action/reclaim-hand",
        cardIds: get().privateHand.map((c) => c.id),
      });
      const { sentPrompts, view } = get();
      if (sentPrompts && view?.phase === "authoring") {
        socket?.send({ t: "action/author-black", prompts: sentPrompts });
      }
    };

    const resendUnconfirmedPrompts = (view: SanitizedGameState) => {
      const { sentPrompts, selfId } = get();
      const self = view.players.find((p) => p.id === selfId);
      if (sentPrompts && view.phase === "authoring" && self && !self.authored) {
        useNetworkStore
          .getState()
          .socket?.send({ t: "action/author-black", prompts: sentPrompts });
      }
    };

    const adoptHost = (state: GameState): GameState => {
      const me = get().selfId;
      const socketId = useNetworkStore.getState().socket?.id;
      return {
        ...state,
        players: state.players.map((p) => ({
          ...p,
          isHost: p.id === me,
          socketId: p.id === me && socketId ? socketId : p.socketId,
        })),
      };
    };

    const becomeHost = (state: GameState) => {
      const { selfId, sentPrompts } = get();
      set({ role: "host", hostAway: false });
      commitHost(
        selfId && sentPrompts
          ? submitAuthoredBlack(state, {
              playerId: selfId,
              prompts: sentPrompts,
            })
          : state,
      );
      const queued = hostBacklog ?? [];
      hostBacklog = null;
      for (const msg of queued) handleHostMessage(msg);
    };

    /** Host-side handler for inbound server messages. */
    const handleHostMessage = (msg: ServerToClient) => {
      const state = get().hostState;
      if (!state) {
        hostBacklog?.push(msg);
        return;
      }

      switch (msg.t) {
        case "peer/joined": {
          commitHost(
            addPlayer(state, {
              id: msg.playerId,
              name: msg.name,
              socketId: msg.socketId,
            }),
          );
          return;
        }
        case "peer/left": {
          commitHost(settleRound(markConnection(state, msg.playerId, false)));
          return;
        }
        case "peer/rejoined": {
          commitHost(markConnection(state, msg.playerId, true));
          return;
        }
        case "peer/gone": {
          commitHost(dropPlayer(state, msg.playerId));
          return;
        }
        case "action/submit": {
          commitHost(submit(state, { playerId: msg.from, cards: msg.cards }));
          return;
        }
        case "action/author-black": {
          commitHost(
            submitAuthoredBlack(state, {
              playerId: msg.from,
              prompts: msg.prompts,
            }),
          );
          return;
        }
        case "action/pick": {
          if (msg.from !== state.round.judgeId) return;
          commitHost(judgePick(state, msg.submissionId));
          return;
        }
        case "action/vote": {
          commitHost(
            castVote(state, {
              voterId: msg.from,
              submissionId: msg.submissionId,
            }),
          );
          return;
        }
        case "action/reclaim-hand": {
          commitHost(reclaimHand(state, msg.from, msg.cardIds));
          return;
        }
        default:
      }
    };

    /** Rebuild the host from the last public view when this peer is promoted. */
    const promoteSelf = (roster: Roster, roomId: RoomId, force?: true) => {
      const me = get().selfId;
      if (!me) return;
      const view = get().view;
      if (!view && !force) {
        useNetworkStore.getState().socket?.send({ t: "host/decline" });
        return;
      }
      const rebuilt = view
        ? rebuildFromView(view, me, get().privateHand, roster)
        : reconcileRoster(
            createInitialState({
              roomId,
              host: {
                id: me,
                name: roster.find((r) => r.playerId === me)?.name ?? "",
                socketId: "",
              },
            }),
            roster,
          );
      becomeHost(adoptHost(rebuilt));
    };

    /** Same-device host coming back: in-memory state first, then the mirror. */
    const resumeHost = async (roomId: RoomId, roster: Roster) => {
      hostBacklog = [];
      const recovered = get().hostState ?? (await readMirror(roomId));
      if (!recovered) {
        get().leave();
        return;
      }
      becomeHost(adoptHost(reconcileRoster(recovered, roster)));
    };

    /** Peer-side handler. */
    const handlePeerMessage = (msg: ServerToClient) => {
      switch (msg.t) {
        case "state/broadcast": {
          const current = get().view;
          if (
            current &&
            !acceptAnyVersion &&
            msg.state.version <= current.version
          )
            return;
          acceptAnyVersion = false;
          const wasAway = get().hostAway;
          set({
            view: msg.state,
            hostAway: false,
            ...clearSentOutsideAuthoring(msg.state.phase),
          });
          if (wasAway) resendUnconfirmedPrompts(msg.state);
          return;
        }
        case "state/private": {
          if (msg.payload.playerId !== get().selfId) return;
          set({ privateHand: msg.payload.hand });
          return;
        }
        case "host/promote": {
          promoteSelf(msg.roster, msg.roomId, msg.force);
          return;
        }
        case "host/changed": {
          if (get().role === "peer") {
            acceptAnyVersion = true;
            resyncWithHost();
          }
          return;
        }
        case "host/away": {
          set({ hostAway: true });
          return;
        }
        case "room/terminated": {
          const ui = useUIStore.getState();
          ui.toast({ kind: "warn", text: getStrings(ui.locale).errors.kicked });
          resetToHome();
          return;
        }
        default:
      }
    };

    /* ---------------------------------------------------------- */
    /* public actions                                             */
    /* ---------------------------------------------------------- */

    return {
      selfId: null,
      selfName: null,
      role: "peer",
      roomId: null,
      hostState: null,
      pendingSettings: null,
      view: null,
      privateHand: [],
      hostAway: false,
      sentPrompts: null,

      bindSocket: () => {
        const socket = useNetworkStore.getState().connect();
        if (socket === boundSocket) return;
        boundSocket = socket;

        // Server unreachable while a join/create is in flight → fail fast, once.
        socket.onConnectError(() => {
          joiningRoom = false;
          const ui = useUIStore.getState();
          if (!ui.pendingRoom) return; // fires on every retry; pendingRoom is the once-guard
          ui.setPendingRoom(false);
          ui.toast({
            kind: "danger",
            text: getStrings(ui.locale).errors.serverUnreachable,
          });
          // Drop the buffered room/create|join so it can't fire against a future server.
          useNetworkStore.getState().disconnect();
        });

        socket.onConnect(() => {
          const session = readSession();
          if (!session || joiningRoom) return;
          socket.send({ t: "room/rejoin", ...session });
        });

        socket.on((msg) => {
          // route based on role at message-time
          if (get().role === "host") {
            handleHostMessage(msg);
          }
          handlePeerMessage(msg);

          // Bootstrap messages — handled regardless of role.
          if (
            msg.t === "room/created" ||
            msg.t === "room/joined" ||
            msg.t === "error"
          ) {
            joiningRoom = false;
          }
          if (msg.t === "room/created") {
            useUIStore.getState().setPendingRoom(false);
            writeSession({
              roomId: msg.roomId,
              playerId: msg.selfId,
              token: msg.token,
            });
            set({ roomId: msg.roomId, selfId: msg.selfId, role: "host" });
            const name = get().selfName ?? "Host";
            const hostState = createInitialState({
              roomId: msg.roomId,
              host: { id: msg.selfId, name, socketId: socket.id ?? "" },
              settings: get().pendingSettings ?? undefined,
            });
            commitHost(hostState);
          }
          if (msg.t === "room/joined") {
            useUIStore.getState().setPendingRoom(false);
            writeSession({
              roomId: msg.roomId,
              playerId: msg.selfId,
              token: msg.token,
            });
            set({
              roomId: msg.roomId,
              selfId: msg.selfId,
              role: msg.host === msg.selfId ? "host" : "peer",
            });
          }
          if (msg.t === "room/rejoined") {
            useUIStore.getState().setPendingRoom(false);
            const isHost = msg.host === msg.selfId;
            set({
              roomId: msg.roomId,
              selfId: msg.selfId,
              role: isHost ? "host" : "peer",
            });
            if (isHost) void resumeHost(msg.roomId, msg.roster);
            else resyncWithHost();
          }
          if (msg.t === "error" && msg.code === "no-such-session") {
            const ui = useUIStore.getState();
            ui.toast({
              kind: "warn",
              text: getStrings(ui.locale).errors.sessionExpired,
            });
            resetToHome();
          } else if (msg.t === "error") {
            const ui = useUIStore.getState();
            ui.setPendingRoom(false);
            const errors = getStrings(ui.locale).errors;
            ui.toast({
              kind: "danger",
              text:
                msg.code === "no-such-room"
                  ? errors.roomNotFound
                  : errors.handlerFailed,
            });
          }
        });
      },

      resume: () => {
        if (!readSession()) return;
        useUIStore.getState().setPendingRoom(true);
        get().bindSocket();
      },

      createRoom: (rawName, settings) => {
        const name = clampText(rawName.trim(), MAX_NAME_LENGTH);
        joiningRoom = true;
        useUIStore.getState().setPendingRoom(true);
        set({ selfName: name, pendingSettings: settings });
        get().bindSocket();
        useNetworkStore
          .getState()
          .socket?.send({ t: "room/create", name, settings });
      },

      joinRoom: (roomId, rawName) => {
        const name = clampText(rawName.trim(), MAX_NAME_LENGTH);
        joiningRoom = true;
        useUIStore.getState().setPendingRoom(true);
        set({ selfName: name });
        get().bindSocket();
        useNetworkStore
          .getState()
          .socket?.send({ t: "room/join", roomId, name });
      },

      leave: () => {
        useNetworkStore.getState().socket?.send({ t: "room/leave" });
        resetToHome();
      },

      setSettings: (patch) => {
        const state = get().hostState;
        if (!state) return;
        commitHost(updateSettings(state, patch));
      },

      setPrompts: (prompts) => {
        const state = get().hostState;
        const me = get().selfId;
        if (!state || !me) return;
        commitHost(setHostPrompts(state, me, prompts));
      },

      start: () => {
        const state = get().hostState;
        if (!state) return;
        commitHost(startGame(state));
      },

      pick: (submissionId) => {
        const state = get().hostState;
        if (!state) {
          useNetworkStore
            .getState()
            .socket?.send({ t: "action/pick", submissionId });
          return;
        }
        commitHost(judgePick(state, submissionId));
      },

      forceTieBreak: () => {
        const state = get().hostState;
        if (!state) return;
        commitHost(resolveTieBreaker(state));
      },

      expireSubmission: () => {
        const state = get().hostState;
        if (!state) return;
        commitHost(expireSubmissions(state));
      },

      advanceRound: () => {
        const state = get().hostState;
        if (!state) return;
        if (state.phase === "reveal") commitHost(endRound(state));
        else if (state.phase === "round-end") commitHost(startNextRound(state));
      },

      kickPlayer: (playerId) => {
        const state = get().hostState;
        if (!state) return;
        commitHost(kick(state, playerId));
        useNetworkStore.getState().socket?.send({ t: "host/kick", playerId });
      },

      submitCards: (cards) => {
        const me = get().selfId;
        if (!me) return;

        // Host short-circuits the wire — submit locally then broadcast.
        if (get().role === "host") {
          const state = get().hostState;
          if (!state) return;
          commitHost(submit(state, { playerId: me, cards }));
          return;
        }

        // Optimistic local hide of the cards from the private hand.
        set((s) => ({
          privateHand: s.privateHand.filter(
            (c) => !cards.some((picked) => picked.id === c.id),
          ),
        }));

        useNetworkStore.getState().socket?.send({ t: "action/submit", cards });
      },

      vote: (submissionId) => {
        const me = get().selfId;
        if (!me) return;

        // Host short-circuits the wire — apply locally then broadcast.
        if (get().role === "host") {
          const state = get().hostState;
          if (!state) return;
          commitHost(castVote(state, { voterId: me, submissionId }));
          return;
        }

        useNetworkStore
          .getState()
          .socket?.send({ t: "action/vote", submissionId });
      },

      authorBlack: (prompts) => {
        const me = get().selfId;
        if (!me) return;

        set({ sentPrompts: prompts });

        if (get().role === "host") {
          const state = get().hostState;
          if (!state) return;
          commitHost(submitAuthoredBlack(state, { playerId: me, prompts }));
          return;
        }

        useNetworkStore
          .getState()
          .socket?.send({ t: "action/author-black", prompts });
      },

      __setHostState: (state) =>
        set({ hostState: state, view: sanitizeState(state) }),
    };
  }),
);

/**
 * Convenience selector — returns the local player's name + score from
 * whichever projection we have (host or peer).
 */
export function useSelfPlayer() {
  return useGameStore((s) => {
    if (!s.view || !s.selfId) return null;
    return s.view.players.find((p) => p.id === s.selfId) ?? null;
  });
}

/**
 * True while an action sent now would be lost: the host is inside its grace
 * window or this client's own socket is reconnecting.
 */
export function useLinkDown(): boolean {
  const hostAway = useGameStore((s) => s.hostAway && s.role === "peer");
  const reconnecting = useNetworkStore((s) => s.status === "reconnecting");
  return hostAway || reconnecting;
}

/** Hand selector — host reads from hostState; peer reads from privateHand. */
export function useSelfHand(): WhiteCard[] {
  return useGameStore((s) => {
    if (s.role === "host" && s.hostState && s.selfId) {
      return s.hostState.players.find((p) => p.id === s.selfId)?.hand ?? [];
    }
    return s.privateHand;
  });
}
