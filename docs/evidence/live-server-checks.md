# The front end on the backend's live server

Run on 2026-11-30 in Chrome 158 (headless). The backend team's Ludo Game Server runs on a free
Render host at `https://ludo-game-server-3my6.onrender.com`; the team's front end is deployed on
Vercel at `https://ludo-frontend-powerpuffgirls.vercel.app`. This is the first connection our D4
and D5 plan for (D5 tasks I4 and I5).

## Results

| Check | Result |
|---|---|
| `GET /api/v1/health` | 200, `{"status":"ok","version":"1.3.0"}`; after sleeping, it answered within a minute |
| Browser access (CORS) from `http://localhost:5173` | allowed, for REST and Socket.IO |
| Browser access from `https://ludo-frontend-powerpuffgirls.vercel.app` | allowed, for REST and Socket.IO |
| Browser access from any other site | refused, as it should be (Vercel's per-PR preview addresses are among these) |
| The deployed Vercel build | built with `VITE_SERVER_URL` set to the live server |
| `npm run e2e -- live --server https://ludo-game-server-3my6.onrender.com` (this branch, on port 5173) | passed: a game against the computer started, 4 rolls and 2 moves went through, no error screen, no console errors, and it left the game and its room |
| `npm run e2e -- live --app https://ludo-frontend-powerpuffgirls.vercel.app` (the deployed site) | passed: the same, with 14 rolls and 2 moves |
| Creating a room with `rules.captureToEnterHome: false` | accepted; a value that isn't true or false is refused with `INVALID_RULES` |

## Waking the server

A free Render host puts the server to sleep after a few idle minutes, and the first request then
takes up to a minute. The app now asks the server's health route as soon as the page opens, again
every 10 minutes while the page is shown, and whenever the player comes back to the tab. If the
answer takes more than a second and a half, the front page says "Waking up the game server… This
can take up to a minute.", and if the server can't be reached it says so. During a game the live
connection keeps the server awake.

## Differences seen on the live server

It reports contract 1.3.0 where ours says 1.0.0. It adds data to `game:event`, a `difficulty` on
computer players, and `rules.captureToEnterHome`; the app ignores what it doesn't use, and all of
the checks above passed. It sends `TURN_PASSED` with the roll and `TURN_CHANGED` about a second
later as its own change, where our mock sends both together; the app handles both. The full
contract check against 1.3.0 was still our D5 task I3 then; it was done on 2026-12-16 (below).

## Checked again on 2026-12-16, with the contract check (D5 task I3)

`scripts/live-check.mjs` talks to the server directly, with no browser and no rules of its own. Each
run makes its own room and leaves it.

| Check | Result |
|---|---|
| `npm run e2e -- live --app https://ludo-frontend-powerpuffgirls.vercel.app` (the deployed site) | passed: 5 rolls and 2 moves in 28 s, Chrome 158 |
| `npm run e2e -- live --server https://ludo-game-server-3my6.onrender.com` (this repository, port 5173) | passed: 24 rolls and 2 moves in 173 s, Chrome 158 |
| `node scripts/live-check.mjs contract`: every REST route, connecting, and the commands of a game's start and first turn, each reply compared with this contract field by field | **53 ok, 0 failed**, 7 observations. 25 REST checks (shapes, rule settings, the code alphabet, colours clockwise from the host, R13 on by default, no token in the preview, and `INVALID_PAYLOAD`, `INVALID_RULES`, `ROOM_NOT_FOUND`, `INVALID_CODE`, `NAME_TAKEN`, `COLOUR_TAKEN`, `ROOM_FULL`); 3 on connecting; 10 on commands and acks (`NOT_HOST`, `NOT_YOUR_TURN`, `ROLL_REQUIRED`, `ALREADY_ROLLED`, `requestId` echoed, `state:sync`, `room:leave`); 15 on game states and events (shapes, 64-digit `seedHash`, no `seed` during the match, `GAME_STARTED` first, event before state, version up by exactly 1, `TURN_PASSED` and `TURN_CHANGED` after a roll with no move) |
| `node scripts/live-check.mjs game`, run twice: a whole game against the computer, with a reconnect during our own turn and a second connection with the same session | **13 ok, 0 failed** each time. 98 s and 94 s; final versions 299 and 290; the computer won both. The revealed seed matched the published hash; the stand-in played while we were away and `state:sync` brought us back (versions 38 to 43, and 34 to 45); the first connection got `session:replaced`; every new `game:state` was exactly one version after the last (297 and 282 states; the one repeat is the copy sent in answer to `state:sync`, which the app drops) |
| Command round trip from a laptop to Render, internet included | medians 329 and 331 ms, 95th percentiles 605 and 710 ms |

Not checked on the live server yet: `room:addAi`, `game:restart`, a turn timer running out, and the
browser-level refresh and second-tab checks. All of them pass on our mock server.

The one difference from this contract: the live server lists `players` in board colour order from
Red (`GREEN,BLUE` when the host is Blue), where this contract says seat order from the host. Turns
still go round in the same cycle, so only the first name in the status panel differs. On
2026-12-17 we adopted the server's order into the contract and the mock server (below).

## Checked again on 2026-12-17, after adopting the server's order of `players`

| Check | Result |
|---|---|
| `GET /api/v1/health` | 200 in 0.96 s, `{"status":"ok","version":"1.3.0"}` |
| `npm run e2e -- live --app https://ludo-frontend-powerpuffgirls.vercel.app` (the deployed site) | passed: 24 rolls and 2 moves in 228 s, no error screen, no console errors, Chrome 158 |
| `node scripts/live-check.mjs contract`, before the change | **53 ok, 0 failed**, 7 observations, as on 2026-12-16 |
| `node scripts/live-check.mjs contract`, after the change: the order of `players` is now a check | **54 ok, 0 failed**, 6 observations; `players` came as `GREEN,BLUE` |
| The same check against our mock server (`npm run mock`, then `node scripts/live-check.mjs contract http://localhost:3001`) | **54 ok, 0 failed**: the mock and the live server agree on every check |

## How to run it

- The app on your computer against the live server: `npm run dev:live` (uses `.env.live`).
- The browser check against it: `npm run e2e -- live --server https://ludo-game-server-3my6.onrender.com`
  (stop `npm run dev` first: that server only accepts browsers on port 5173).
- The browser check against the deployed site: `npm run e2e -- live --app https://ludo-frontend-powerpuffgirls.vercel.app`.
- The contract check: `node scripts/live-check.mjs contract` (add a server address to check another server).
- A whole game: `node scripts/live-check.mjs game`.
