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
contract check against 1.3.0 is still our D5 task I3.

## How to run it

- The app on your computer against the live server: `npm run dev:live` (uses `.env.live`).
- The browser check against it: `npm run e2e -- live --server https://ludo-game-server-3my6.onrender.com`
  (stop `npm run dev` first: that server only accepts browsers on port 5173).
- The browser check against the deployed site: `npm run e2e -- live --app https://ludo-frontend-powerpuffgirls.vercel.app`.
