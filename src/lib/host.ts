import enBlack from "@/data/en/black_cards.json";
import enWhite from "@/data/en/white_cards.json";
import esBlack from "@/data/es/black_cards.json";
import esWhite from "@/data/es/white_cards.json";
import type { Locale } from "@/i18n/locale";
import { DEFAULT_LOCALE } from "@/i18n/locale";
import {
  asList,
  clampText,
  MAX_AUTHORED_PROMPTS,
  MAX_CARD_ID_LENGTH,
  MAX_CARD_TEXT_LENGTH,
} from "@/lib/limits";
import type {
  BlackCard,
  CountryCode,
  GamePhase,
  GameSettings,
  GameState,
  Player,
  Roster,
  SanitizedGameState,
  Submission,
  WhiteCard,
} from "@/types/game";

export const MIN_PLAYERS = 3;

const isActive = (p: Player): boolean => p.connected && !p.waiting;

const isSeated = (p: Player): boolean => !p.waiting;

const hasQuorum = (state: GameState): boolean =>
  state.players.filter(isSeated).length >= MIN_PLAYERS;

const isInGame = (phase: GamePhase): boolean =>
  phase !== "lobby" && phase !== "game-over";

function draw(deck: WhiteCard[], need: number) {
  if (need <= 0) return { drawn: [] as WhiteCard[], rest: deck };
  const cut = Math.max(0, deck.length - need);
  return { drawn: deck.slice(cut), rest: deck.slice(0, cut) };
}

/** Build the judge's anonymous (shuffled, author-stripped) view of a set. */
function anonymize(submissions: Submission[]) {
  return shuffle(submissions).map((s) => ({ id: s.id, cards: s.cards }));
}

/**
 * Pure, host-side game logic. Every mutation is a function `(state) => state'`
 * so the Zustand store can call them inside its `set(produce(...))`-style
 * updates and broadcast atomically.
 *
 * Nothing in here touches sockets or IndexedDB — that's the store's job.
 *
 * Decks are statically imported per locale and selected by
 * `GameSettings.locale`. Add a new locale by extending `DECKS` and
 * adding the matching JSON files under `src/data/<locale>/`.
 */

const DECKS: Record<Locale, { black: BlackCard[]; white: WhiteCard[] }> = {
  es: { black: esBlack as BlackCard[], white: esWhite as WhiteCard[] },
  en: { black: enBlack as BlackCard[], white: enWhite as WhiteCard[] },
};

/**
 * Whether a card is dealt in a room set to `country`. Cards without an
 * `available` tag (or tagged `"*"`) are global; `country === null` means
 * the room plays with every card ("All countries").
 */
function cardAvailableIn(
  card: { available?: CountryCode[] },
  country: CountryCode | null,
): boolean {
  if (!card.available || card.available.includes("*")) return true;
  if (country === null) return true;
  return card.available.includes(country);
}

function deckFor(locale: Locale, country: CountryCode | null) {
  const deck = DECKS[locale] ?? DECKS[DEFAULT_LOCALE];
  if (country === null) return deck;
  return {
    black: deck.black.filter((c) => cardAvailableIn(c, country)),
    white: deck.white.filter((c) => cardAvailableIn(c, country)),
  };
}

/** Minimum filtered-deck sizes for a country to be offered in the picker. */
const MIN_COUNTRY_WHITE = 40;
const MIN_COUNTRY_BLACK = 10;

/**
 * Countries whose filtered deck is big enough to play: at least 40 white
 * and 10 black cards after applying the `available` tags. Drives the
 * room-creation country select — under-stocked countries are hidden.
 */
export function playableCountries(
  locale: Locale,
  codes: readonly CountryCode[],
): CountryCode[] {
  return codes.filter((code) => {
    const { black, white } = deckFor(locale, code);
    return (
      white.length >= MIN_COUNTRY_WHITE && black.length >= MIN_COUNTRY_BLACK
    );
  });
}

const newId = (prefix: string) =>
  `${prefix}-${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;

export function shuffle<T>(input: readonly T[]): T[] {
  const arr: T[] = [...input];
  for (let i: number = arr.length - 1; i > 0; i--) {
    const j: number = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/* ------------------------------------------------------------------ */
/* Initial state                                                       */
/* ------------------------------------------------------------------ */

export function defaultSettings(locale: Locale = DEFAULT_LOCALE): GameSettings {
  return {
    handSize: 5,
    timeLimitSec: 120,
    judgeTimeLimitSec: 60,
    win: { kind: "score", target: 7 },
    judgeMode: "rotate",
    locale,
    country: null,
    mode: "classic",
    whiteCards: "deck",
    blackCards: "deck",
    blackAuthoring: "host",
    blackTotal: 10,
  };
}

export function createInitialState(args: {
  roomId: string;
  host: Pick<Player, "id" | "name" | "socketId">;
  settings?: GameSettings;
}): GameState {
  const settings: GameSettings = args.settings ?? defaultSettings();
  const { black, white } = deckFor(settings.locale, settings.country ?? null);
  // Custom mode builds its black deck later (host-authored at start, or after
  // the authoring phase). Blank white answers are typed — no dealt deck.
  const builtInBlack: BlackCard[] =
    settings.blackCards === "deck" ? shuffle(black) : [];
  const builtInWhite: WhiteCard[] =
    settings.whiteCards === "blank" ? [] : shuffle(white);
  return {
    roomId: args.roomId,
    version: 1,
    phase: "lobby",
    settings,
    players: [
      {
        ...args.host,
        hand: [],
        score: 0,
        isHost: true,
        isJudge: false,
        connected: true,
        waiting: false,
        lastSeen: Date.now(),
      },
    ],
    banned: [],
    blackDeck: builtInBlack,
    whiteDeck: builtInWhite,
    authoredPrompts: [],
    authoredBy: [],
    authoringQuota: 0,
    round: emptyRound(),
    winnerId: null,
  };
}

/**
 * Build the custom black deck from authored prompts.
 *   - "custom" — authored prompts padded up to `blackTotal` with random
 *                built-in prompts (covers the uneven-split remainder).
 *   - "mix"    — authored prompts shuffled together with the full built-in deck.
 * Authored prompts are single-answer (`spaces: 1`).
 */
function buildCustomBlackDeck(state: GameState): BlackCard[] {
  const authored: BlackCard[] = state.authoredPrompts
    .map((p) => p.text.trim())
    .filter(Boolean)
    .map((text) => ({ id: newId("b"), text, spaces: 1 as const }));
  const builtIn = deckFor(
    state.settings.locale,
    state.settings.country ?? null,
  ).black;
  if (state.settings.blackCards === "mix") {
    return shuffle([...authored, ...builtIn]);
  }
  const need = Math.max(0, state.settings.blackTotal - authored.length);
  const pad = shuffle(builtIn).slice(0, need);
  return shuffle([...authored, ...pad]);
}

function emptyRound(): GameState["round"] {
  return {
    index: 0,
    judgeId: null,
    blackCard: null,
    submissions: [],
    anonymous: [],
    votes: [],
    winnerSubmissionId: null,
    deadline: null,
  };
}

/* ------------------------------------------------------------------ */
/* Lobby                                                               */
/* ------------------------------------------------------------------ */

export function addPlayer(
  state: GameState,
  player: Pick<Player, "id" | "name" | "socketId">,
): GameState {
  if (state.players.some((p) => p.id === player.id)) return state;
  const waiting = state.phase !== "lobby";
  const { drawn, rest } =
    waiting && state.settings.whiteCards !== "blank"
      ? draw(state.whiteDeck, state.settings.handSize)
      : { drawn: [] as WhiteCard[], rest: state.whiteDeck };
  return {
    ...state,
    version: state.version + 1,
    whiteDeck: rest,
    players: [
      ...state.players,
      {
        ...player,
        hand: drawn,
        score: 0,
        isHost: false,
        isJudge: false,
        connected: true,
        waiting,
        lastSeen: Date.now(),
      },
    ],
  };
}

export function removePlayer(state: GameState, playerId: string): GameState {
  const goneSubmissionIds = new Set(
    state.round.submissions
      .filter((s) => s.playerId === playerId)
      .map((s) => s.id),
  );
  return {
    ...state,
    version: state.version + 1,
    players: state.players.filter((p) => p.id !== playerId),
    round: {
      ...state.round,
      submissions: state.round.submissions.filter(
        (s) => s.playerId !== playerId,
      ),
      anonymous: state.round.anonymous.filter(
        (s) => !goneSubmissionIds.has(s.id),
      ),
      votes: state.round.votes.filter(
        (v) => v.voterId !== playerId && !goneSubmissionIds.has(v.submissionId),
      ),
    },
  };
}

export function markConnection(
  state: GameState,
  playerId: string,
  connected: boolean,
): GameState {
  return {
    ...state,
    version: state.version + 1,
    players: state.players.map((p) =>
      p.id === playerId ? { ...p, connected, lastSeen: Date.now() } : p,
    ),
  };
}

export function updateSettings(
  state: GameState,
  patch: Partial<GameSettings>,
): GameState {
  return {
    ...state,
    version: state.version + 1,
    settings: { ...state.settings, ...patch },
  };
}

/* ------------------------------------------------------------------ */
/* Round lifecycle                                                     */
/* ------------------------------------------------------------------ */

/**
 * Whether the current settings require player-authored prompts to be
 * written in a pre-game phase (custom/mix black source + "players" authoring).
 */
function needsAuthoringPhase(state: GameState): boolean {
  const { blackCards, blackAuthoring } = state.settings;
  return (
    (blackCards === "custom" || blackCards === "mix") &&
    blackAuthoring === "players"
  );
}

/** Begin the round(s): deal (classic) or hand off to play, building any deck. */
function beginPlay(state: GameState): GameState {
  const custom =
    state.settings.blackCards === "custom" ||
    state.settings.blackCards === "mix";
  const prepared = custom
    ? { ...state, blackDeck: buildCustomBlackDeck(state) }
    : state;
  const dealt =
    state.settings.whiteCards === "blank"
      ? prepared
      : dealEveryone(prepared, state.settings.handSize);
  return startNextRound(dealt, { firstRound: true });
}

export function startGame(state: GameState): GameState {
  if (state.players.length < MIN_PLAYERS) return state;

  // Custom/mix prompts written by all players: collect them first.
  if (needsAuthoringPhase(state)) {
    const active = state.players.filter(isActive).length;
    const quota = Math.max(
      1,
      Math.floor(state.settings.blackTotal / Math.max(1, active)),
    );
    return {
      ...state,
      version: state.version + 1,
      phase: "authoring",
      authoringQuota: quota,
      authoredPrompts: [],
      authoredBy: [],
    };
  }

  return beginPlay(state);
}

/**
 * Lobby host-authoring editor — replace the host's prompt list. Stored under
 * the host's id; `buildCustomBlackDeck` pads to `blackTotal` at start.
 */
export function setHostPrompts(
  state: GameState,
  hostId: string,
  prompts: string[],
): GameState {
  const others = state.authoredPrompts.filter((p) => p.playerId !== hostId);
  const mine = prompts
    .map((t) => t.trim())
    .filter(Boolean)
    .map((text) => ({ playerId: hostId, text }));
  return {
    ...state,
    version: state.version + 1,
    authoredPrompts: [...others, ...mine],
  };
}

/**
 * Authoring phase — a player submits their share of prompts. When every
 * connected player has submitted, build the deck and start the first round.
 */
export function submitAuthoredBlack(
  state: GameState,
  args: { playerId: string; prompts: string[] },
): GameState {
  if (state.phase !== "authoring") return state;
  if (state.authoredBy.includes(args.playerId)) return state;

  const cleaned = asList(args.prompts)
    .slice(0, MAX_AUTHORED_PROMPTS)
    .map((t) => clampText(String(t).trim(), MAX_CARD_TEXT_LENGTH))
    .filter(Boolean);
  const next: GameState = {
    ...state,
    version: state.version + 1,
    authoredPrompts: [
      ...state.authoredPrompts,
      ...cleaned.map((text) => ({ playerId: args.playerId, text })),
    ],
    authoredBy: [...state.authoredBy, args.playerId],
  };

  return allAuthored(next) ? beginPlay(next) : next;
}

function allAuthored(state: GameState): boolean {
  const active = state.players.filter(isActive);
  const submitted = new Set(state.authoredBy);
  return active.length > 0 && active.every((p) => submitted.has(p.id));
}

function dealEveryone(state: GameState, target: number): GameState {
  // Blank white answers are typed each round — there is no hand to deal.
  if (state.settings.whiteCards === "blank") return state;
  let deck = [...state.whiteDeck];
  const players = state.players.map((p) => {
    if (!p.connected) return p;
    const need = Math.max(0, target - p.hand.length);
    // NB: `slice(-0)` is `slice(0)` — the WHOLE array. `draw` guards need <= 0
    // or a player who needs nothing (e.g. the judge) would be dealt the deck.
    const { drawn, rest } = draw(deck, need);
    deck = rest;
    return { ...p, hand: [...p.hand, ...drawn] };
  });
  return { ...state, version: state.version + 1, players, whiteDeck: deck };
}

export function startNextRound(
  current: GameState,
  opts: { firstRound?: boolean } = {},
): GameState {
  const state: GameState = {
    ...current,
    players: current.players.map((p) => ({ ...p, waiting: false })),
  };

  // Deck depletion is a global win condition. With blank (typed) white
  // answers there is no white deck to deplete — only the black deck ends it.
  const whiteDepleted =
    state.settings.whiteCards !== "blank" && state.whiteDeck.length === 0;
  if (state.blackDeck.length === 0 || whiteDepleted) {
    return endGameByHighScore(state);
  }

  if (!hasQuorum(state)) {
    return endGameByHighScore(state);
  }

  const online = state.players.filter((p) => p.connected);
  const eligible = online.length > 0 ? online : state.players;

  const everybodyJudges = state.settings.judgeMode === "everybody";

  // Rotate judge: pick the next eligible player after the current judge.
  // In "everybody" mode there is no fixed judge — everyone plays and votes.
  const prevJudgeIdx = eligible.findIndex((p) => p.id === state.round.judgeId);
  const nextJudge = everybodyJudges
    ? null
    : opts.firstRound
      ? eligible[Math.floor(Math.random() * eligible.length)]
      : eligible[(prevJudgeIdx + 1) % eligible.length];

  const black = state.blackDeck[state.blackDeck.length - 1];
  const blackDeck = state.blackDeck.slice(0, -1);

  const players = state.players.map((p) => ({
    ...p,
    isJudge: nextJudge ? p.id === nextJudge.id : false,
  }));

  const deadline =
    state.settings.timeLimitSec > 0
      ? Date.now() + state.settings.timeLimitSec * 1000
      : null;

  return {
    ...state,
    version: state.version + 1,
    phase: "submission",
    players,
    blackDeck,
    round: {
      index: state.round.index + 1,
      judgeId: nextJudge?.id ?? null,
      blackCard: black,
      submissions: [],
      anonymous: [],
      votes: [],
      winnerSubmissionId: null,
      deadline,
    },
  };
}

function allSubmitted(state: GameState): boolean {
  const submitted = new Set(state.round.submissions.map((s) => s.playerId));
  return (
    submitted.size > 0 &&
    state.players
      .filter((p) => isActive(p) && p.id !== state.round.judgeId)
      .every((p) => submitted.has(p.id))
  );
}

function allVoted(state: GameState): boolean {
  const voted = new Set(state.round.votes.map((v) => v.voterId));
  return state.round.submissions.every(
    (s) =>
      !state.players.find((p) => p.id === s.playerId)?.connected ||
      voted.has(s.playerId),
  );
}

/** Close the submission phase: shuffle, switch to the judging clock. */
function toJudging(state: GameState): GameState {
  const next: GameState = {
    ...state,
    version: state.version + 1,
    phase: "judging",
    round: {
      ...state.round,
      anonymous: anonymize(state.round.submissions),
      deadline: judgingDeadline(state),
    },
  };
  // Everybody-votes with a single submission can't be voted on — award it.
  if (
    next.settings.judgeMode === "everybody" &&
    next.round.submissions.length <= 1
  ) {
    return resolveVotes(next);
  }
  return next;
}

/** Wall-clock deadline for the judging phase, or null when no time limit. */
function judgingDeadline(state: GameState): number | null {
  return state.settings.judgeTimeLimitSec > 0
    ? Date.now() + state.settings.judgeTimeLimitSec * 1000
    : null;
}

/**
 * Apply a submission. Cards are immediately burned from the player's hand
 * — "instant burn" is part of the UX contract. The anonymous projection
 * is regenerated every time so the judge sees a fresh shuffle when the
 * final submission arrives.
 */
export function submit(
  state: GameState,
  args: { playerId: string; cards: WhiteCard[] },
): GameState {
  if (state.phase !== "submission") return state;
  if (args.playerId === state.round.judgeId) return state;
  const author = state.players.find((p) => p.id === args.playerId);
  if (!author || author.waiting) return state;
  if (state.round.submissions.some((s) => s.playerId === args.playerId))
    return state;

  const spaces = state.round.blackCard?.spaces ?? 1;
  const requested = asList(args.cards).slice(0, spaces);
  let cards: WhiteCard[];
  if (state.settings.whiteCards === "blank") {
    cards = requested.map((c) => ({
      id: clampText(c?.id, MAX_CARD_ID_LENGTH),
      text: clampText(c?.text, MAX_CARD_TEXT_LENGTH),
    }));
  } else {
    const held = requested
      .map((c) => author.hand.find((h) => h.id === c?.id))
      .filter((c): c is WhiteCard => c !== undefined);
    cards = [...new Map(held.map((c) => [c.id, c])).values()];
    if (cards.length < spaces) return state;
  }

  const sub: Submission = {
    id: newId("sub"),
    playerId: args.playerId,
    cards,
  };

  const burnedIds = new Set(cards.map((c) => c.id));
  const players = state.players.map((p) =>
    p.id === args.playerId
      ? { ...p, hand: p.hand.filter((c) => !burnedIds.has(c.id)) }
      : p,
  );

  const next: GameState = {
    ...state,
    version: state.version + 1,
    players,
    round: {
      ...state.round,
      submissions: [...state.round.submissions, sub],
    },
  };

  // Auto-advance to judging when everyone expected has submitted.
  return allSubmitted(next) ? toJudging(next) : next;
}

/**
 * Submission deadline expired. Force the round into judging with whatever
 * was submitted — players who didn't play simply forfeit the round (no
 * submission, no chance to win). If nobody played, skip to the next round.
 */
export function expireSubmissions(state: GameState): GameState {
  if (state.phase !== "submission") return state;
  if (state.round.submissions.length === 0) return startNextRound(state);
  return toJudging(state);
}

/**
 * Judge picks a submission. Award +1, reveal author, hold in "reveal" for
 * a moment before round-end. The store can call `endRound` to move on.
 */
export function judgePick(state: GameState, submissionId: string): GameState {
  if (state.phase !== "judging") return state;
  const sub = state.round.submissions.find((s) => s.id === submissionId);
  if (!sub) return state;

  const players = state.players.map((p) =>
    p.id === sub.playerId ? { ...p, score: p.score + 1 } : p,
  );

  return {
    ...state,
    version: state.version + 1,
    phase: "reveal",
    players,
    round: { ...state.round, winnerSubmissionId: submissionId },
  };
}

/**
 * "Everybody" judge mode — a player votes for one submission. Cannot vote
 * for their own, one vote per player. When every player who played has
 * voted, the votes resolve into a winner.
 */
export function castVote(
  state: GameState,
  args: { voterId: string; submissionId: string },
): GameState {
  if (state.phase !== "judging") return state;
  if (state.settings.judgeMode !== "everybody") return state;

  const sub = state.round.submissions.find((s) => s.id === args.submissionId);
  if (!sub) return state;
  if (sub.playerId === args.voterId) return state; // no self-vote
  if (state.round.votes.some((v) => v.voterId === args.voterId)) return state; // one vote

  const voter = state.players.find((p) => p.id === args.voterId);
  if (!voter?.connected) return state;
  // Only players who actually played get a vote.
  if (!state.round.submissions.some((s) => s.playerId === args.voterId))
    return state;

  const votes = [
    ...state.round.votes,
    { voterId: args.voterId, submissionId: args.submissionId },
  ];
  const withVote: GameState = {
    ...state,
    version: state.version + 1,
    round: { ...state.round, votes },
  };

  // Everyone who played gets a vote. Resolve once they're all in.
  return allVoted(withVote) ? resolveVotes(withVote) : withVote;
}

/**
 * Tally votes and award the round. Highest vote count wins; ties are
 * broken at random so a round can never deadlock.
 */
export function resolveVotes(state: GameState): GameState {
  if (state.phase !== "judging") return state;

  const tally = new Map<string, number>();
  for (const v of state.round.votes) {
    tally.set(v.submissionId, (tally.get(v.submissionId) ?? 0) + 1);
  }

  let best: string[] = [];
  let max = -1;
  for (const sub of state.round.submissions) {
    const count = tally.get(sub.id) ?? 0;
    if (count > max) {
      max = count;
      best = [sub.id];
    } else if (count === max) {
      best.push(sub.id);
    }
  }
  if (best.length === 0) return state;

  const winnerId = best[Math.floor(Math.random() * best.length)];
  return judgePick(state, winnerId);
}

/**
 * Tie-breaker: invoked after the judging deadline if no pick was made.
 * Per spec — random algorithm prevents deadlocks. In "everybody" mode we
 * resolve whatever votes are in; only fall back to random if nobody voted.
 */
export function resolveTieBreaker(state: GameState): GameState {
  if (state.phase !== "judging" || state.round.submissions.length === 0)
    return state;
  if (
    state.settings.judgeMode === "everybody" &&
    state.round.votes.length > 0
  ) {
    return resolveVotes(state);
  }
  const idx = Math.floor(Math.random() * state.round.submissions.length);
  return judgePick(state, state.round.submissions[idx].id);
}

export function endRound(state: GameState): GameState {
  if (state.phase !== "reveal") return state;

  return finishRound(dealEveryone(state, state.settings.handSize));
}

function finishRound(state: GameState): GameState {
  const win = state.settings.win;
  if (win.kind === "score") {
    const winner = state.players.find((p) => p.score >= win.target);
    if (winner) {
      return {
        ...state,
        version: state.version + 1,
        phase: "game-over",
        winnerId: winner.id,
      };
    }
  }
  return startNextRound(state);
}

export function endGameByHighScore(state: GameState): GameState {
  const sorted = [...state.players].sort((a, b) => b.score - a.score);
  return {
    ...state,
    version: state.version + 1,
    phase: "game-over",
    winnerId: sorted[0]?.id ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* Resilience: late joiners, dropped players, host recovery            */
/* ------------------------------------------------------------------ */

/** Re-evaluate round progress after someone went offline or left. */
export function settleRound(state: GameState): GameState {
  const { phase, round, settings } = state;
  const judgeGone =
    settings.judgeMode === "rotate" &&
    !state.players.some((p) => p.id === round.judgeId && p.connected);

  if (phase === "authoring") {
    return allAuthored(state) ? beginPlay(state) : state;
  }

  if (phase === "submission") {
    if (judgeGone) {
      const refunded: GameState =
        settings.whiteCards === "blank"
          ? state
          : {
              ...state,
              players: state.players.map((p) => {
                const back = round.submissions.find((s) => s.playerId === p.id);
                return back ? { ...p, hand: [...p.hand, ...back.cards] } : p;
              }),
            };
      return startNextRound(refunded);
    }
    return allSubmitted(state) ? toJudging(state) : state;
  }

  if (phase === "judging") {
    if (settings.judgeMode === "rotate") {
      return judgeGone ? resolveTieBreaker(state) : state;
    }
    return allVoted(state) ? resolveVotes(state) : state;
  }

  return state;
}

/** Remove a seat for good; end the game if too few players are left. */
export function dropPlayer(state: GameState, playerId: string): GameState {
  const next = removePlayer(state, playerId);
  if (isInGame(next.phase) && !hasQuorum(next)) return endGameByHighScore(next);
  return settleRound(next);
}

/** Align the player list and presence flags with the server's roster. */
export function reconcileRoster(state: GameState, roster: Roster): GameState {
  const rosterIds = new Set(roster.map((r) => r.playerId));
  let next = state;
  for (const seat of roster) {
    if (!next.players.some((p) => p.id === seat.playerId)) {
      next = addPlayer(next, {
        id: seat.playerId,
        name: seat.name,
        socketId: "",
      });
    }
  }
  for (const p of state.players) {
    if (!rosterIds.has(p.id)) next = dropPlayer(next, p.id);
  }
  const online = new Map(roster.map((r) => [r.playerId, r.connected]));
  return settleRound({
    ...next,
    version: next.version + 1,
    players: next.players.map((p) => ({
      ...p,
      connected: online.get(p.id) ?? p.connected,
    })),
  });
}

/**
 * A player reports the cards it still holds (after a reconnect or a host
 * change). Only cards that exist in the room's deck and are not held by anyone
 * else or already played this round are accepted.
 */
export function reclaimHand(
  state: GameState,
  playerId: string,
  cardIds: string[],
): GameState {
  const player = state.players.find((p) => p.id === playerId);
  if (!player || player.hand.length > 0) return state;
  if (state.phase === "lobby" || state.phase === "authoring") return state;
  if (state.settings.whiteCards === "blank") return state;

  const catalog = new Map(
    deckFor(state.settings.locale, state.settings.country ?? null).white.map(
      (c) => [c.id, c],
    ),
  );
  const taken = new Set<string>([
    ...state.players.flatMap((p) => p.hand.map((c) => c.id)),
    ...state.round.submissions.flatMap((s) => s.cards.map((c) => c.id)),
  ]);
  const claimed: WhiteCard[] = [];
  for (const id of new Set(asList(cardIds).slice(0, state.settings.handSize))) {
    const card = catalog.get(id);
    if (card && !taken.has(id)) claimed.push(card);
  }
  const kept = claimed.slice(0, state.settings.handSize);
  const keptIds = new Set(kept.map((c) => c.id));
  const whiteDeck = state.whiteDeck.filter((c) => !keptIds.has(c.id));

  const topUp = draw(whiteDeck, state.settings.handSize - kept.length);

  return {
    ...state,
    version: state.version + 1,
    whiteDeck: topUp.rest,
    players: state.players.map((p) =>
      p.id === playerId ? { ...p, hand: [...kept, ...topUp.drawn] } : p,
    ),
  };
}

/**
 * Rebuild a full host state from the last public view, for a peer promoted
 * to host. Other players' hands are unknown: they come back through
 * `reclaimHand`. An in-flight round is restarted with the same prompt.
 */
export function rebuildFromView(
  view: SanitizedGameState,
  selfId: string,
  ownHand: WhiteCard[],
  roster: Roster,
): GameState {
  const { settings } = view;
  const inGame = view.phase !== "lobby";
  const online = new Map(roster.map((r) => [r.playerId, r.connected]));
  const known = new Set(view.players.map((p) => p.id));

  const fromView: Player[] = view.players
    .filter((p) => online.has(p.id))
    .map((p) => ({
      id: p.id,
      name: p.name,
      socketId: "",
      hand: p.id === selfId ? ownHand : [],
      score: p.score,
      isHost: p.id === selfId,
      isJudge: p.isJudge,
      connected: online.get(p.id) ?? false,
      waiting: p.waiting,
      lastSeen: Date.now(),
    }));
  const joined: Player[] = roster
    .filter((r) => !known.has(r.playerId))
    .map((r) => ({
      id: r.playerId,
      name: r.name,
      socketId: "",
      hand: [],
      score: 0,
      isHost: r.playerId === selfId,
      isJudge: false,
      connected: r.connected,
      waiting: inGame,
      lastSeen: Date.now(),
    }));

  const deck = deckFor(settings.locale, settings.country ?? null);
  const ownIds = new Set(ownHand.map((c) => c.id));
  const currentBlack = view.round.blackCard;
  const whiteDeck: WhiteCard[] =
    settings.whiteCards === "blank"
      ? []
      : shuffle(deck.white.filter((c) => !ownIds.has(c.id))).slice(
          0,
          view.whiteRemaining,
        );
  const blackDeck: BlackCard[] = shuffle(
    deck.black.filter((c) => c.id !== currentBlack?.id),
  ).slice(0, view.blackRemaining);

  const base: GameState = {
    roomId: view.roomId,
    version: view.version + 1,
    phase: view.phase,
    settings,
    players: [...fromView, ...joined],
    banned: [],
    blackDeck,
    whiteDeck,
    authoredPrompts: [],
    authoredBy: [],
    authoringQuota: view.authoringQuota,
    round: {
      ...emptyRound(),
      index: view.round.index,
      judgeId: view.round.judgeId,
      blackCard: currentBlack,
      winnerSubmissionId: view.round.winnerSubmissionId,
      deadline: view.round.deadline,
    },
    winnerId: view.winnerId,
  };

  let rebuilt: GameState = base;
  if (view.phase === "submission" || view.phase === "judging") {
    rebuilt = startNextRound({
      ...base,
      blackDeck: currentBlack ? [...blackDeck, currentBlack] : blackDeck,
    });
  } else if (view.phase === "reveal" || view.phase === "round-end") {
    rebuilt = finishRound(base);
  }

  return isInGame(rebuilt.phase) && !hasQuorum(rebuilt)
    ? endGameByHighScore(rebuilt)
    : rebuilt;
}

/* ------------------------------------------------------------------ */
/* Moderation                                                          */
/* ------------------------------------------------------------------ */

export function kick(state: GameState, playerId: string): GameState {
  const next = dropPlayer(state, playerId);
  return { ...next, banned: [...next.banned, playerId] };
}
