# CLAUDE.md — Al pasto

Off-the-record multiplayer card game. Zero database, peer-hosted, mobile-first PWA.

## Stack snapshot

- **Runtime:** React 19 + React Compiler, Vite, TypeScript strict.
- **State:** Zustand. Three slices: `useGameStore` (host source-of-truth + peer view), `useNetworkStore` (socket lifecycle), `useUIStore` (drag/flip/toasts).
- **Styling:** Tailwind v4 (CSS-first) via `@tailwindcss/vite`. Tokens live in the `@theme` block in `src/index.css` — there is no `tailwind.config.ts`. **Never inline hex** — every color/radius/typography ramp is a token.
- **Motion:** CSS only. Keyframes + `@utility` classes in `src/index.css` (`screen-enter`, `fade-leave`, `card-reveal`) and Tailwind `transition-*`. `src/lib/useExitList.ts` holds a removed node mounted so its exit animation can run - it is the AnimatePresence replacement. No animation library.
- **Persistence:** `idb-keyval` mirrors the host state on every mutation (`src/lib/persist.ts`). The player's seat (`roomId`, `playerId`, token) lives in `localStorage` (`src/lib/session.ts`).
- **Networking:** `socket.io-client` over a WebSocket. The server holds no game state, only seats and routing. It lives in the sibling repo `../al-pasto-signal` (its own git repo, deployed to Render). Run it from there: `pnpm dev` in `../al-pasto-signal`. Client and server share one protocol and must be deployed together.

## Architecture you must internalize before changing anything

There is no database. The **host's Zustand store is the entire source of truth**. Mutations flow:

1. A peer (or the host) sends a `ClientToServer` packet over the wire.
2. The server routes it. `action/*` packets go to the current host only, stamped with `from` (the sender's playerId, set by the server; never trust a playerId inside the payload). Only the host may send `state/broadcast`, `state/private`, `host/decline` and `host/kick`; unknown message types are dropped.
3. The host receives the packet, runs it through a pure reducer in `src/lib/host.ts`, and the store calls `commitHost(next)`.
4. `commitHost` does three things atomically: (a) updates local state, (b) mirrors the full state to IndexedDB, (c) broadcasts the sanitized projection to peers + sends each peer their private hand.
5. Peers receive `state/broadcast` and `state/private` packets and update their local `view` and `privateHand`.

**Seats and grace.** `room/create` and `room/join` return a `playerId` and a token, saved by `src/lib/session.ts`. On every socket connect the client sends `room/rejoin` with that session (`bindSocket`; `App.tsx` calls `resume()` on mount). When a socket drops, the server keeps the seat for `GRACE_MS` (45 s) and tells the host `peer/left`, or, if the host dropped, tells everyone else `host/away`, which `components/ui/ConnectionBanner.tsx` shows. A rejoin within grace returns the same playerId and hand. The server never closes a room for lack of players.

**Host back on the same device.** `room/rejoined` with `host === selfId` runs `resumeHost`: in-memory `hostState` first, then the IndexedDB mirror (`readMirror`), then `reconcileRoster` against the server roster. Messages that arrive while the mirror is being read are queued (`hostBacklog`).

**Host gone for good.** When the grace expires the server removes the seat and `promote`s a random connected seat that has not declined, sending it `host/promote` with the roster and telling the rest `host/changed`.
- The promoted peer runs `promoteSelf`, which rebuilds the host state from its last public view, its own hand and the roster (`rebuildFromView` in `host.ts`). It does not read any mirror: the mirror only exists on the old host's device.
- A peer with no view sends `host/decline`. If every candidate declines, the server sends `host/promote` with `force: true` to the last one, which starts a fresh lobby.
- On `host/changed`, peers set a one-shot `acceptAnyVersion` and call `resyncWithHost`: `action/reclaim-hand` with the card ids they hold (`reclaimHand` in `host.ts`), plus a resend of their authored prompts (`sentPrompts`) while in the authoring phase.
- An in-flight round restarts with the same black card and the judge rotates. Fewer than three seated players (connected or still within the grace window) ends the game (`endGameByHighScore`).

**Late joiners and leavers.** A player who joins outside the lobby is `waiting`: dealt a hand, excluded from round completion (`isActive`), and playing from the next round. `settleRound` / `dropPlayer` re-evaluate the round when someone leaves; a judge leaving mid-submit restarts the round and refunds the cards, and mid-judging picks a random winner. Completion is checked by identity, not by counts: submission closes when every active non-judge player has played (`allSubmitted`), and voting closes when every connected submitter has voted (`allVoted`). A promoted host rebuilding from `reveal` or `round-end` applies the same score-goal check as `endRound` (`finishRound`), so a winner is not skipped.

**Untrusted input.** Everything a peer sends is sanitized on the host with the limits in `src/lib/limits.ts` (card text, card id, authored prompts, name). The server caps one message at 64 KB, so a `state/broadcast` that grows past that disconnects the host.

**Anonymity:** `Submission.playerId` lives only in host-side memory and IndexedDB. The judge sees `AnonymousSubmission[]` produced by `lib/anonymize.ts:anonymizeSubmissions`, which strips author ids and shuffles. Never broadcast a `Submission` — only an `AnonymousSubmission`.

## File layout

```
src/
  App.tsx                    phase-driven screen router
  main.tsx                   bootstrap
  entry-server.tsx           SSR entry for the prerendered marketing routes
  index.css                  Tailwind layers + base resets + the @theme token block
  types/game.ts              all domain types — start here
  i18n/
    index.ts                 dictionary lookup + useT() hook; how-to-add-a-locale steps
    en.ts / es.ts            UI strings per locale
    strings.ts               the Strings type
    locale.ts                locale detection + switching (leaf module)
  lib/
    host.ts                  pure game logic (deal, judge, score, tie-break, kick, country deck filter)
    anonymize.ts             sanitization for broadcast
    persist.ts               IndexedDB mirror
    session.ts               saved seat in localStorage ({ roomId, playerId, token }) for room/rejoin
    limits.ts                input limits (card text, card id, authored prompts, name) + clampText/asList
    network.ts               socket.io-client wrapper
    country.ts               stored country preference (leaf module, mirrors locale.ts)
    qr.ts                    invite QR rendering
  store/
    useGameStore.ts          THE store. Host-side state + peer view + actions
    useNetworkStore.ts       socket handle + wire status
    useUIStore.ts            ephemeral UI state (drag, flip, toasts)
  data/
    countries.json           picker options per locale — { code, label }
    en/ + es/                per-locale decks:
      black_cards.json       prompt deck — { id, text, spaces: 1|2, available?: CountryCode[] }
      white_cards.json       response deck — { id, text, available?: CountryCode[] }
  components/
    ErrorBoundary.tsx        top-level render crash guard
    ui/
      PillButton.tsx         the canonical button
      GameCard.tsx           GameCard + PromptText
      TimerBar.tsx           round timer with rose alert below 25%
      Avatar.tsx             initials-only, hairline ring
      ScoreChip.tsx          teal positive chip
      AppFrame.tsx           mobile-first frame with safe-area insets
      PillLink.tsx           pill-shaped anchor
      LangSwitch.tsx         es/en locale toggle
      ModeTile.tsx           selectable mode tile (aria-pressed)
      PresetRow.tsx          selectable settings row (aria-pressed)
      TextLabel.tsx          uppercase section label
      ConnectionBanner.tsx   pre-mounted role="status" for host-away / reconnecting, in the top tray in App.tsx
  pages/
    LandingPage.tsx          prerendered marketing landing
    RulesPage.tsx            prerendered how-to-play page
    meta.ts                  per-route meta tags
  views/
    HomeView.tsx
    LobbyView.tsx
    GameplayView.tsx
    JudgeView.tsx
    RevealView.tsx
    WinnerView.tsx
    AuthoringView.tsx
scripts/
  prerender.mjs              writes the prerendered marketing routes after build
  validate-decks.mjs         deck JSON sanity checks (pnpm validate:decks)
../al-pasto-signal/
  index.js                   signaling: seats, grace, routing, host election (separate repo, deployed to Render)
  test/multiclient.mjs       end-to-end scenarios with real socket.io clients (node test/multiclient.mjs)
```

## Commands

```bash
pnpm install           # or npm i
pnpm dev               # vite dev server on :5173
pnpm --dir ../al-pasto-signal dev   # passthrough signaling server on :3001 (pnpm install there once)
pnpm build             # tsc -b && vite build (+ SSR build + prerender)
pnpm lint              # biome check .
pnpm format            # biome check --write .
pnpm validate:decks    # deck JSON sanity checks
pnpm validate:exitlist # exit-list reconciliation check (src/lib/useExitList.ts)
```

To run a real local match: open `pnpm dev` in three browser windows (or one phone + two tabs) and have one host + two joiners. The signaling server **must** be running.

## Conventions

- **Tokens, not values.** No `#494fdf`, no `rounded-[16px]` — use `bg-brand`, `rounded-card`. The whole design system is the `@theme` block in `src/index.css` (Tailwind v4). If you need a color or radius that isn't there, add it there as a `--color-*` / `--radius-*` / `--text-*` token first. In CSS, reference tokens as `var(--color-…)`, not the v3 `theme()` function.
- **Display weight = 700, negative tracking.** Headings, card text, scoreboard numerals — Inter 700, `-1.5px`. Everything else is Inter 400 (body) or 600 (UI labels).
- **The white pill on black is the primary CTA.** Cobalt-violet (`bg-brand`) is reserved for: winning-card stamps (RevealView), the active-judge label, the final WinnerView background. Do **not** make brand the primary button color.
- **No drop shadows.** Depth is color-blocking only. `bg-canvas` → `bg-surface-card` (hairline) → `bg-surface-elevated` → `bg-brand`.
- **Touch targets ≥ 48px.** PillButton ships at 48px (`md`); inputs at 48px; bump small chips with padding when on mobile.
- **Host actions are pure.** Add new behavior as a `(state) => state` reducer in `src/lib/host.ts`. The store calls it inside `commitHost`. Never mutate state from a view.
- **Sanitize, then broadcast.** If you add a host-side mutation, make sure `commitHost` still produces a valid `SanitizedGameState`. Update `lib/anonymize.ts` if the public projection needs to expose more.
- **Decks filter by room country.** Rooms carry a `CountryCode | null`; cards without an `available` tag (or tagged `"*"`) are global. `lib/host.ts:deckFor` filters; under-stocked countries are hidden from the picker. New cards default to global — only tag when the joke is regional.
- **Failover is real.** Anything you add to `GameState` will be IndexedDB-mirrored automatically, which covers a host that comes back on the same device. A permanent host loss is different: the new host is rebuilt from `SanitizedGameState` (`rebuildFromView`), so anything not in the public view (hands of others, authored prompts, `banned`) is lost unless peers resend it. If you add host-only state that must survive a promotion, add a resend path like `sentPrompts`. If it can't be reconstructed from a mirror (e.g. a Date pointer to a setTimeout id), keep it out of the store and put it in `useUIStore`.
- **Peers resend what they own.** A peer that holds state the host needs after a promotion (its hand, its authored prompts) sends it from `resyncWithHost`. The host side must be idempotent (`submitAuthoredBlack`) and must validate (`reclaimHand`).
- **Untrusted input is sanitized on the host.** New peer-supplied fields get a limit in `src/lib/limits.ts`, and views use the same constant for `maxLength`.

## What to leave alone unless you understand it

- The `commitHost → mirror → broadcast → fan-out-private-hands` sequence in `useGameStore`. If any step fails, the failover guarantee breaks.
- `anonymizeSubmissions` — the order of "shuffle then strip ids" matters; if you reverse it, position becomes a tell. Submission ids must stay fully random (no time suffix), or the judge can order the plays.
- The server's routing and authorization in `../al-pasto-signal/index.js` (`action/*` to the host only with `from`; `state/*` and `host/kick` host-only). The quorum is not enforced there: `MIN_PLAYERS = 3` lives in `src/lib/host.ts` and ends or blocks the game at `startGame`, `startNextRound`, `dropPlayer` and `rebuildFromView`. The server never terminates a room for lack of players.
- `ConnectionBanner` must stay mounted at all times with only its text changing, and its tray must keep `pointer-events-none` (the banner once swallowed taps for 45 s).

## Token-efficient working rules

Adapted from github.com/drona23/claude-token-efficient (universal + coding profile).

### Approach
- Read existing files before writing. Don't re-read unless changed.
- Thorough in reasoning, concise in output.
- Skip files over 100KB unless required.
- No sycophantic openers or closing fluff.
- No emojis or em-dashes. Plain hyphens and straight quotes only.
- Do not guess APIs, versions, flags, commit SHAs, or package names. Verify by reading code or docs before asserting.

### Output
- Return code first. Explanation after, only if non-obvious.
- No inline prose. Comments only where logic is unclear.
- No boilerplate unless explicitly requested.

### Code
- Simplest working solution. No over-engineering.
- No abstractions for single-use operations. Three similar lines beats a premature abstraction.
- No speculative features or "you might also want...".
- Read the file before modifying it. Never edit blind.
- No docstrings or type annotations on code not being changed.
- No error handling for scenarios that cannot happen.

### Review / debugging
- State the bug. Show the fix. Stop. No suggestions beyond the review's scope, no compliments.
- Never speculate about a bug without reading the relevant code first. One pass: what you found, where, the fix.
- If the cause is unclear, say so. Do not guess.
- Validate before declaring done.
