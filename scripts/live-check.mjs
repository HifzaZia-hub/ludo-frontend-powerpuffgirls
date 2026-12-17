// Checks a real game server against our contract (docs/01-contract.md) at the protocol level,
// with no browser and no rules of its own (D5 tasks I3, I5 and I8).
//
//   node scripts/live-check.mjs contract [server]   every REST route and socket command once,
//                                                   compared with the contract field by field
//   node scripts/live-check.mjs game [server]       one whole game against the computer, with a
//                                                   reconnect and a second tab on the way
//
// The server defaults to the backend team's live LGS. Each run makes its own room and leaves it.
// The game client always plays the first legal move the server offers: it never decides a rule.
import { createHash } from "node:crypto";
import { io } from "socket.io-client";

const mode = process.argv[2] ?? "contract";
const BASE = process.argv[3] ?? "https://ludo-game-server-3my6.onrender.com";
const API = BASE + "/api/v1";

const results = [];
// ok: true passed, false failed, null an observation that cannot fail
const note = (ok, what, detail = "") => {
  results.push(ok);
  const tag = ok === true ? "ok   " : ok === false ? "FAIL " : "info ";
  console.log(tag + what + (detail ? "  " + detail : ""));
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const keysOf = (o) => Object.keys(o ?? {}).sort();
const extraKeys = (o, want) => keysOf(o).filter((k) => !want.includes(k));
const shape = (label, o, want, optional = []) => {
  const missing = want.filter((k) => !(k in (o ?? {})));
  const extra = keysOf(o).filter((k) => !want.includes(k) && !optional.includes(k));
  const detail = (missing.length ? "missing " + missing.join(",") : "all present") +
    (extra.length ? "; extra " + extra.join(",") : "");
  note(missing.length === 0, label + ": keys", detail);
};

async function rest(method, path, body) {
  const t0 = Date.now();
  const res = await fetch(API + path, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, ms: Date.now() - t0 };
}

// Every message the socket receives is kept, so a check can look at what came and in which order.
function connect(token, label, onState) {
  const s = io(BASE, {
    auth: { sessionToken: token },
    transports: ["websocket"],
    reconnection: false,
    timeout: 20000,
  });
  s.log = [];
  s.onAny((ev, payload) => {
    s.log.push({ ev, payload });
    if (ev === "game:state" && onState) onState(payload);
  });
  return new Promise((resolve, reject) => {
    s.once("connect", () => resolve(s));
    s.once("connect_error", (e) => reject(new Error(label + ": " + e.message)));
  });
}
const ackTimes = [];
const send = (s, ev, payload) =>
  new Promise((resolve) => {
    const t0 = Date.now();
    const timer = setTimeout(() => resolve({ timeout: true }), 10000);
    s.emit(ev, payload, (ack) => {
      clearTimeout(timer);
      ackTimes.push(Date.now() - t0);
      resolve({ ...ack, ms: Date.now() - t0 });
    });
  });

const RULE_KEYS = ["turnTimerSeconds", "threeSixesForfeit", "bonusOnSix", "bonusOnCapture",
  "bonusOnFinish", "captureToEnterHome", "safeSquares", "autoMoveSingleOption", "aiDelayMs",
  "standInDelayMs"];
const PLAYER_KEYS = ["id", "name", "colour", "isAi", "connected", "isHost", "piecesHome"];
const ROOM_KEYS = ["v", "roomCode", "status", "mode", "rules", "hostId", "seats"];
const STATE_KEYS = ["v", "roomCode", "matchId", "version", "status", "rules", "players", "pieces",
  "turn", "seedHash"];
const TURN_KEYS = ["activePlayerId", "phase", "lastRoll", "sixesInRow", "legalMoves", "deadline"];
const PIECE_KEYS = ["id", "colour", "step", "boardSquare"];

async function contract() {
  const h = await rest("GET", "/health");
  note(h.status === 200, "GET /health", `HTTP ${h.status} in ${h.ms} ms, contract ${h.json?.version}`);
  shape("health", h.json, ["status", "uptimeS", "rooms", "clients", "version"], ["v"]);

  let r = await rest("POST", "/rooms", { displayName: "Check", mode: "HUMAN_VS_HUMAN", seats: 2, colour: "PINK" });
  note(r.status === 400 && r.json?.code === "INVALID_PAYLOAD", "create with colour PINK -> 400 INVALID_PAYLOAD", `${r.status} ${r.json?.code}`);
  shape("REST error body", r.json, ["v", "code", "message"], ["requestId", "details"]);
  r = await rest("POST", "/rooms", { displayName: "Check", mode: "HUMAN_VS_HUMAN", seats: 2, rules: { captureToEnterHome: "yes" } });
  note(r.status === 400 && r.json?.code === "INVALID_RULES", "create with a bad rule -> 400 INVALID_RULES", `${r.status} ${r.json?.code}`);
  r = await rest("POST", "/rooms", { displayName: "", mode: "HUMAN_VS_HUMAN", seats: 2 });
  note(r.status === 400 && ["INVALID_NAME", "INVALID_PAYLOAD"].includes(r.json?.code), "create with an empty name -> 400", `${r.status} ${r.json?.code}`);

  // A 2-seat room whose host is Blue gets Blue and the opposite corner, Green (R1).
  const created = await rest("POST", "/rooms", { displayName: "Contract Check", mode: "HUMAN_VS_HUMAN", seats: 2, colour: "BLUE" });
  note(created.status === 201, "POST /rooms (2 seats, host BLUE)", `HTTP ${created.status} in ${created.ms} ms`);
  shape("create response", created.json, ["v", "roomCode", "playerId", "sessionToken", "room"]);
  shape("RoomSnapshot", created.json?.room, ROOM_KEYS);
  shape("RuleConfig", created.json?.room?.rules, RULE_KEYS);
  const code = created.json?.roomCode ?? "";
  note(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/.test(code), "room code format", code);
  const seatColours = (created.json?.room?.seats ?? []).map((s) => s.colour).join(",");
  note(seatColours === "BLUE,GREEN", "2-seat colours clockwise from the host (R1)", seatColours);
  shape("seat", created.json?.room?.seats?.[0], ["seat", "colour", "player"]);
  shape("Player", created.json?.room?.seats?.[0]?.player, PLAYER_KEYS, ["difficulty"]);
  note(created.json?.room?.rules?.captureToEnterHome === true, "captureToEnterHome on by default (R13)", String(created.json?.room?.rules?.captureToEnterHome));

  const preview = await rest("GET", "/rooms/" + code);
  note(preview.status === 200, "GET /rooms/{code} preview", `HTTP ${preview.status}`);
  shape("preview RoomSnapshot", preview.json, ROOM_KEYS);
  note(!JSON.stringify(preview.json).includes(created.json?.sessionToken), "preview never contains a session token");

  r = await rest("GET", "/rooms/ABCDEF");
  note(r.status === 404 && r.json?.code === "ROOM_NOT_FOUND", "preview of an unknown room -> 404 ROOM_NOT_FOUND", `${r.status} ${r.json?.code}`);
  r = await rest("POST", "/rooms/AB1/join", { displayName: "X" });
  note(r.status === 400 && r.json?.code === "INVALID_CODE", "join with a malformed code -> 400 INVALID_CODE", `${r.status} ${r.json?.code}`);
  r = await rest("POST", `/rooms/${code}/join`, { displayName: "Contract Check" });
  note(r.status === 409 && r.json?.code === "NAME_TAKEN", "join with the host's name -> 409 NAME_TAKEN", `${r.status} ${r.json?.code}`);
  r = await rest("POST", `/rooms/${code}/join`, { displayName: "Guest", colour: "BLUE" });
  note(r.status === 409 && r.json?.code === "COLOUR_TAKEN", "join in the host's colour -> 409 COLOUR_TAKEN", `${r.status} ${r.json?.code}`);
  const joined = await rest("POST", `/rooms/${code.toLowerCase()}/join`, { displayName: "Guest", colour: "GREEN" });
  note(joined.status === 200, "POST /rooms/{code}/join (lower-case code, GREEN)", `HTTP ${joined.status} in ${joined.ms} ms`);
  shape("join response", joined.json, ["v", "playerId", "sessionToken", "room"]);
  r = await rest("POST", `/rooms/${code}/join`, { displayName: "Third" });
  note(r.status === 409 && r.json?.code === "ROOM_FULL", "join a full room -> 409 ROOM_FULL", `${r.status} ${r.json?.code}`);

  const host = await connect(created.json.sessionToken, "host");
  const guest = await connect(joined.json.sessionToken, "guest");
  note(true, "Socket.IO connect with auth.sessionToken (both players)");
  await wait(800);
  const roomUpdated = host.log.find((m) => m.ev === "room:updated");
  note(Boolean(roomUpdated), "room:updated received on connect");
  shape("room:updated RoomSnapshot", roomUpdated?.payload, ROOM_KEYS);

  let ack = await send(guest, "game:start", { fillEmptySeatsWithAi: false });
  note(ack.ok === false && ack.error?.code === "NOT_HOST", "game:start from the guest -> NOT_HOST", ack.error?.code);
  shape("refused Ack", ack, ["v", "ok", "error"], ["requestId", "ms"]);
  ack = await send(host, "game:start", { fillEmptySeatsWithAi: false });
  note(ack.ok === true, "game:start from the host", `ack version ${ack.version} in ${ack.ms} ms`);
  shape("accepted Ack", ack, ["v", "ok", "version"], ["requestId", "ms"]);
  await wait(1000);
  const state = host.log.filter((m) => m.ev === "game:state").at(-1)?.payload;
  note(Boolean(state), "game:state received after start");
  shape("game:state envelope", state, ["v", "version", "snapshot"]);
  const snap = state?.snapshot;
  shape("GameStateSnapshot", snap, STATE_KEYS, ["winnerId", "ranking", "seed"]);
  shape("TurnState", snap?.turn, TURN_KEYS);
  shape("Piece", snap?.pieces?.[0], PIECE_KEYS);
  note(snap?.pieces?.length === 8, "8 pieces in a 2-player game", String(snap?.pieces?.length));
  note(/^[0-9a-f]{64}$/.test(snap?.seedHash ?? ""), "seedHash is 64 lower-case hex digits");
  note(!("seed" in (snap ?? {})), "no seed while the match runs");
  // §5 (decided 2026-12-17): board colour order from Red, so a Blue host with Green gives GREEN,BLUE.
  const playerOrder = (snap?.players ?? []).map((p) => p.colour).join(",");
  note(playerOrder === "GREEN,BLUE", "players in board colour order from Red (host is BLUE)", playerOrder);
  const firstEvent = host.log.find((m) => m.ev === "game:event");
  shape("game:event envelope", firstEvent?.payload, ["v", "version", "type", "data"]);
  note(firstEvent?.payload?.type === "GAME_STARTED", "first event is GAME_STARTED", firstEvent?.payload?.type);
  const eventFirst = host.log.findIndex((m) => m.ev === "game:event") < host.log.findIndex((m) => m.ev === "game:state");
  note(eventFirst, "the change's game:event comes before its game:state");

  // The server picks who starts (R2); the check only follows it.
  const activeId = snap?.turn?.activePlayerId;
  const active = activeId === created.json.playerId ? host : guest;
  const idle = active === host ? guest : host;
  note(null, "first player chosen by the server", active === host ? "host (BLUE)" : "guest (GREEN)");

  ack = await send(idle, "game:roll", { requestId: "check-1" });
  note(ack.ok === false && ack.error?.code === "NOT_YOUR_TURN", "roll by the waiting player -> NOT_YOUR_TURN", ack.error?.code);
  const anyPiece = snap?.pieces?.find((p) => p.colour === (active === host ? "BLUE" : "GREEN"))?.id ?? "";
  ack = await send(active, "game:move", { pieceId: anyPiece });
  note(ack.ok === false && ack.error?.code === "ROLL_REQUIRED", "move before rolling -> ROLL_REQUIRED", ack.error?.code);
  const before = snap?.version ?? 0;
  ack = await send(active, "game:roll", { requestId: "check-2" });
  note(ack.ok === true && ack.requestId === "check-2", "game:roll by the active player, requestId echoed", `ack version ${ack.version} in ${ack.ms} ms`);
  note(ack.version === before + 1, "an accepted change raises the version by exactly 1", `${before} -> ${ack.version}`);
  await wait(600);
  const turn = active.log.filter((m) => m.ev === "game:state").at(-1)?.payload?.snapshot?.turn;
  note(Number.isInteger(turn?.lastRoll) && turn.lastRoll >= 1 && turn.lastRoll <= 6, "lastRoll is 1-6", String(turn?.lastRoll));
  note(turn?.phase === "AWAITING_MOVE", "phase after a roll is AWAITING_MOVE", `${turn?.phase}, ${turn?.legalMoves?.length} legal moves`);
  if (turn?.legalMoves?.length) {
    shape("LegalMove", turn.legalMoves[0], ["pieceId", "fromStep", "toStep", "captures"]);
    ack = await send(active, "game:move", { pieceId: turn.legalMoves[0].pieceId });
    note(ack.ok === true, "game:move with a legal piece", `ack version ${ack.version} in ${ack.ms} ms`);
  } else {
    ack = await send(active, "game:roll", {});
    note(ack.ok === false && ack.error?.code === "ALREADY_ROLLED", "roll again during the no-move pause -> ALREADY_ROLLED", ack.error?.code);
    await wait(2500);
    const types = active.log.filter((m) => m.ev === "game:event").map((m) => m.payload.type);
    note(types.includes("TURN_PASSED") && types.includes("TURN_CHANGED"), "no legal move: TURN_PASSED and TURN_CHANGED follow", types.slice(-3).join(","));
  }
  await wait(800);
  const sync = await send(host, "state:sync", { knownVersion: 0 });
  note(sync.ok === true, "state:sync", `ack version ${sync.version}`);

  const events = host.log.filter((m) => m.ev === "game:event").map((m) => m.payload);
  note(null, "event types seen", [...new Set(events.map((e) => e.type))].join(","));
  const dataKeys = events.map((e) => keysOf(e.data).join("|")).filter(Boolean);
  note(null, "game:event data keys seen (our contract reads none)", [...new Set(dataKeys)].join(" ; ") || "none");
  note(null, "contract version in messages", `${state?.v} / ${snap?.v}`);
  note(null, "Player fields beyond our contract", JSON.stringify(extraKeys(snap?.players?.[0], PLAYER_KEYS)));

  const left = [await send(guest, "room:leave", {}), await send(host, "room:leave", {})];
  note(left.every((a) => a.ok === true), "room:leave for both players");
  host.close();
  guest.close();
  await wait(500);
  const gone = await rest("GET", "/rooms/" + code);
  note(null, "room after both left", `HTTP ${gone.status} ${gone.json?.code ?? ""}`);
}

async function game() {
  const res = await rest("POST", "/rooms", {
    displayName: "Full Game Check",
    mode: "HUMAN_VS_AI",
    seats: 2,
    aiDifficulty: "NORMAL",
    // No pause for the computer and no turn timer, so a whole game takes a minute or two.
    rules: { captureToEnterHome: false, aiDelayMs: 0, turnTimerSeconds: 0 },
  });
  const created = res.json;
  note(res.status === 201, "create HUMAN_VS_AI room, 2 seats", `${res.status} ${created?.roomCode}`);
  const ai = created.room.seats.map((s) => s.player).find((p) => p?.isAi);
  note(Boolean(ai), "the other seat is a computer player at once", ai?.name);

  let latest = null;
  let received = 0;
  let repeats = 0;
  let replaced = false;
  const gaps = [];
  const events = [];
  // Versions must rise by exactly 1 on each connection. A copy of the state we already hold (the
  // answer to state:sync) is a repeat, not a gap: the front end drops it.
  const track = () => {
    let previous = null;
    return (m) => {
      received++;
      if (previous !== null && m.version === previous) repeats++;
      else if (previous !== null && m.version !== previous + 1) gaps.push(previous + "->" + m.version);
      previous = m.version;
      if (!latest || m.version > latest.version || m.snapshot.matchId !== latest.snapshot.matchId) latest = m;
    };
  };
  const join = async () => {
    const s = await connect(created.sessionToken, "player", track());
    s.on("game:event", (m) => events.push(m));
    s.on("session:replaced", () => {
      replaced = true;
    });
    return s;
  };

  let sock = await join();
  let ack = await send(sock, "game:start", { fillEmptySeatsWithAi: true });
  note(ack.ok === true, "game:start", `version ${ack.version}`);
  await wait(500);
  const me = created.playerId;
  const t0 = Date.now();
  let reconnected = false;
  let takenOver = false;
  let myTurns = 0;
  while (Date.now() - t0 < 12 * 60 * 1000) {
    await wait(120);
    if (!latest) continue;
    const snap = latest.snapshot;
    if (snap.status === "FINISHED") break;
    if (snap.turn.activePlayerId !== me) continue;

    // After 10 of our turns, in the middle of our own turn: drop the connection and come back.
    if (myTurns === 10 && !reconnected) {
      sock.close();
      await wait(4000);
      const held = latest.version;
      sock = await join();
      const sync = await send(sock, "state:sync", { knownVersion: held });
      await wait(500);
      note(sync.ok === true, "reconnect with the same session token, then state:sync", `ack version ${sync.version}, held ${held}`);
      reconnected = true;
      continue;
    }
    // After 20 of our turns: a second connection with the same session takes the seat over.
    if (myTurns === 20 && !takenOver) {
      const second = await join();
      await wait(1500);
      note(replaced, "a second connection with the same session -> the first gets session:replaced");
      sock.close();
      sock = second;
      takenOver = true;
      continue;
    }
    if (snap.turn.phase === "AWAITING_ROLL") {
      const a = await send(sock, "game:roll", {});
      if (a.ok) myTurns++;
    } else if (snap.turn.phase === "AWAITING_MOVE" && snap.turn.legalMoves.length) {
      await send(sock, "game:move", { pieceId: snap.turn.legalMoves[0].pieceId });
    }
  }
  await wait(1500);
  const fin = latest.snapshot;
  const secs = Math.round((Date.now() - t0) / 1000);
  note(fin.status === "FINISHED", "the game reaches the end", `${secs} s, ${myTurns} of our turns, final version ${fin.version}`);
  const types = new Set(events.map((e) => e.type));
  note(types.has("GAME_OVER"), "GAME_OVER event received");
  note(Boolean(fin.winnerId), "winnerId in the final snapshot", fin.winnerId === me ? "we won" : "the computer won");
  note(fin.ranking?.length === 2, "ranking in the final snapshot", JSON.stringify(fin.ranking?.map((id) => (id === me ? "us" : "computer"))));
  const hash = fin.seed ? createHash("sha256").update(fin.seed, "utf8").digest("hex") : null;
  note(Boolean(fin.seed) && hash === fin.seedHash, "revealed seed: SHA-256(seed) equals the seedHash published at the start");
  const winner = fin.players.find((p) => p.id === fin.winnerId);
  note(winner?.piecesHome === 4, "the winner has 4 pieces home", String(winner?.piecesHome));
  note(gaps.length === 0, "every new game:state is exactly one version after the last", `${received} states, ${repeats} repeated, gaps: ${gaps.join(" ") || "none"}`);
  note(null, "event types seen", [...types].join(","));
  const times = [...ackTimes].sort((a, b) => a - b);
  const pct = (p) => times[Math.min(times.length - 1, Math.floor((p / 100) * times.length))];
  note(null, "command round trip, network included", `${times.length} commands: median ${pct(50)} ms, 95th ${pct(95)} ms, max ${times.at(-1)} ms`);
  ack = await send(sock, "room:leave", {});
  note(ack.ok === true, "room:leave");
  sock.close();
}

if (mode === "contract") await contract();
else if (mode === "game") await game();
else {
  console.error(`Unknown mode "${mode}". Use contract or game.`);
  process.exit(2);
}
const count = (v) => results.filter((x) => x === v).length;
console.log(`\n${count(true)} ok, ${count(false)} failed, ${count(null)} info`);
process.exit(count(false) ? 1 : 0);
