// End-to-end checks for P12 (NFR-SYS-01 to NFR-SYS-10), run against the mock server in a real
// Chrome, Edge or Firefox. It drives Chrome and Edge over the DevTools Protocol and Firefox over
// WebDriver BiDi, using only Node's built-ins, so it adds no library.
//
//   npm run e2e -- <mode> [--browser chrome|edge|firefox] [--count 5] [--fast] [--build] [--save] [--headed]
//
// Every mode runs in all three browsers except grayscale, perf and motion, which need Chrome or Edge.
//
// Modes
//   keyboard   a whole game with no mouse: setup, lobby, roll, choose, move, restart, leave (NFR-SYS-08)
//   games      --count full games against the computer, one after another (NFR-SYS-02, NFR-SYS-03)
//   sizes      main, setup, lobby and game screens at three window sizes (NFR-SYS-10)
//   grayscale  game and win screens with colour vision turned off, in both themes (NFR-SYS-07)
//   contrast   the contrast of every piece of text on every screen, in every theme
//   themes     the game screen in every theme, and the Settings window's theme choice
//   die3d      the 3D die loads, lands on the server's value and still rolls from the keyboard
//   colours    a host and a friend each choose a colour, and play in them (FR-SYS-01)
//   motion     the entrances and game motion play, settle, and stop with Off or reduced motion (FR-SYS-10)
//   perf       time from pressing Roll or Move to the next frame drawn (NFR-SYS-01)
//   invalid    fast repeated presses, and presses for moves that aren't on offer (NFR-SYS-04)
//   boundary   the dev-only broken fixture shows the error screen (NFR-SYS-03)
//   smoke      start, roll, move and win (NFR-SYS-09)
//   live       a game against the computer on a real server, a few turns, then leave. Uses no
//              debug routes, so it runs against the backend's live LGS (with --server or --app)
//
// Flags
//   --fast     the computer waits 30 ms instead of the default, through the mock's debug route
//   --build    serve the production build instead of the dev server (no dev-only checks)
//   --save     write screenshots into docs/evidence instead of a temporary folder (the perf
//              trace always goes to a temporary folder; open it in DevTools → Performance)
//   --headed   show the browser window
//   --server   a real game server instead of our mock, e.g. the backend's live LGS. The app then
//              runs on port 5173, the only local address that server accepts. Live mode only.
//   --app      an app that is already running, e.g. https://ludo-frontend-powerpuffgirls.vercel.app,
//              which brings its own server address. Live mode only.
//
// It starts its own mock (port 3101), app (5198) and browser (9333) and stops them at the end, so
// it never touches `npm run mock` or `npm run dev`. It needs Node 22 or later, for WebSocket.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MOCK_PORT = 3101;
const TEST_APP_PORT = 5198;
const DEBUG_PORT = 9333;
const MOCK = `http://localhost:${MOCK_PORT}`;
const FAST_RULES = { aiDelayMs: 30, turnTimerSeconds: 0 };
const TIMING_TAG = "[NFR-SYS-02]"; // src/feedback/aiTimings.ts
const SIZES = [
  [1024, 768],
  [1366, 768],
  [1920, 1080],
];

// ---------------------------------------------------------------------------------------------
// Command line

const VALUE_FLAGS = new Set(["browser", "count", "server", "app"]);
const positional = [];
const flags = new Map();
{
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (VALUE_FLAGS.has(name)) flags.set(name, args[++i]);
    else flags.set(name, true);
  }
}
const mode = positional[0] ?? "smoke";
const browserName = flags.get("browser") ?? "chrome";
const count = Number(flags.get("count") ?? 5);
const fast = flags.has("fast");
const build = flags.has("build");
const headed = flags.has("headed");
const SERVER = flags.get("server") ?? null;
const EXTERNAL_APP = flags.get("app") ?? null;
// The live LGS only accepts browsers from its own list of addresses; locally that is port 5173.
const APP_PORT = SERVER && !EXTERNAL_APP ? 5173 : TEST_APP_PORT;
const APP = EXTERNAL_APP ?? `http://localhost:${APP_PORT}`;
const GAME_SERVER = SERVER ?? MOCK;
const OUT = flags.has("save")
  ? path.join(ROOT, "docs/evidence")
  : mkdtempSync(path.join(os.tmpdir(), "ludo-e2e-"));

const BROWSERS = {
  chrome: [
    process.env.CHROME_PATH,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    process.env.LOCALAPPDATA && `${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
  ],
  edge: [
    process.env.EDGE_PATH,
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/microsoft-edge",
  ],
  firefox: [
    process.env.FIREFOX_PATH,
    "C:/Program Files/Mozilla Firefox/firefox.exe",
    "C:/Program Files (x86)/Mozilla Firefox/firefox.exe",
    process.env.LOCALAPPDATA && `${process.env.LOCALAPPDATA}/Mozilla Firefox/firefox.exe`,
    "/Applications/Firefox.app/Contents/MacOS/firefox",
    "/usr/bin/firefox",
  ],
};
const FIREFOX = browserName === "firefox";
// These modes use DevTools features that Firefox doesn't have: vision emulation, tracing and
// the reduced-motion preference.
const CHROMIUM_ONLY = new Set(["grayscale", "perf", "motion"]);

// ---------------------------------------------------------------------------------------------
// Small helpers

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const problems = [];
function problem(text) {
  problems.push(text);
  console.log(`PROBLEM: ${text}`);
}
function check(what, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail ? ` (${detail})` : ""}`);
  if (!ok) problems.push(what);
  return ok;
}

async function waitFor(url, label, tries = 240) {
  for (let i = 0; i < tries; i++) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
    } catch {
      // not up yet
    }
    await sleep(250);
  }
  throw new Error(`${label} did not start`);
}

async function ensureFree(port, label) {
  try {
    await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(800) });
  } catch {
    return;
  }
  throw new Error(`port ${port} (${label}) is already in use. Stop whatever is using it first.`);
}

async function debugPost(route, body) {
  const response = await fetch(`${MOCK}/debug/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`debug/${route} ${response.status}: ${await response.text()}`);
  return response.json();
}

// ---------------------------------------------------------------------------------------------
// Processes

const children = [];
function startNode(args, env = {}) {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    stdio: "ignore",
    env: { ...process.env, ...env },
  });
  children.push(child);
  return child;
}
function stop(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    try {
      execFileSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      // already gone
    }
  } else {
    child.kill("SIGTERM");
  }
}

// ---------------------------------------------------------------------------------------------
// DevTools Protocol

async function connect() {
  const response = await waitFor(`http://127.0.0.1:${DEBUG_PORT}/json/version`, "the browser");
  const { webSocketDebuggerUrl } = await response.json();
  const socket = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let nextId = 1;
  const waiting = new Map();
  const listeners = new Map();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.id !== undefined) {
      const entry = waiting.get(message.id);
      if (!entry) return;
      waiting.delete(message.id);
      if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
      else entry.resolve(message.result);
      return;
    }
    listeners.get(message.sessionId ?? "")?.(message);
  });
  // If the browser stops answering, fail with the call's name instead of waiting forever.
  socket.addEventListener("close", () => {
    for (const { reject, method } of waiting.values()) reject(new Error(`${method}: the browser went away`));
    waiting.clear();
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`${method}: no answer from the browser in 60 s`));
      }, 60000);
      const settle = (fn) => (value) => {
        clearTimeout(timer);
        fn(value);
      };
      waiting.set(id, { resolve: settle(resolve), reject: settle(reject), method });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  return { send, listeners, close: () => socket.close() };
}

const KEYS = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  r: { key: "r", code: "KeyR", keyCode: 82, text: "r" },
};
for (const digit of "123456789") {
  KEYS[digit] = { key: digit, code: `Digit${digit}`, keyCode: 48 + Number(digit), text: digit };
}

async function openPage(cdp, width = 1280, height = 720) {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const call = (method, params) => cdp.send(method, params, sessionId);
  const page = { errors: [], logs: [], traceEvents: [], traceDone: null, call };

  cdp.listeners.set(sessionId, ({ method, params }) => {
    if (method === "Runtime.consoleAPICalled") {
      const text = params.args.map((arg) => arg.value ?? arg.description ?? "").join(" ");
      (params.type === "error" ? page.errors : page.logs).push(text);
    } else if (method === "Runtime.exceptionThrown") {
      const details = params.exceptionDetails;
      page.errors.push(details.exception?.description ?? details.text);
    } else if (method === "Tracing.dataCollected") {
      page.traceEvents.push(...params.value);
    } else if (method === "Tracing.tracingComplete") {
      page.traceDone?.();
    }
  });
  await call("Page.enable");
  await call("Runtime.enable");
  await call("Emulation.setFocusEmulationEnabled", { enabled: true });

  page.evaluate = async (expression) => {
    const { result, exceptionDetails } = await call("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    return result.value;
  };
  page.navigate = (url) => call("Page.navigate", { url });
  page.size = (w, h) =>
    call("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  page.capture = async () => {
    // A tab in the background draws no frames, so capturing it can wait forever.
    await call("Page.bringToFront");
    return (await call("Page.captureScreenshot", { format: "png" })).data;
  };
  page.preload = (source) => call("Page.addScriptToEvaluateOnNewDocument", { source });
  page.press = async (name, { shift = false, pause = 120 } = {}) => {
    const { key, code, keyCode, text } = KEYS[name];
    const common = { key, code, windowsVirtualKeyCode: keyCode, modifiers: shift ? 8 : 0 };
    await call("Input.dispatchKeyEvent", { type: "keyDown", ...common, ...(text ? { text } : {}) });
    await call("Input.dispatchKeyEvent", { type: "keyUp", ...common });
    if (pause) await sleep(pause);
  };
  page.type = async (text) => {
    for (const char of text) await call("Input.dispatchKeyEvent", { type: "char", text: char });
    await sleep(100);
  };
  page.click = async (x, y, pause = 200) => {
    const event = { x, y, button: "left", clickCount: 1 };
    await call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await call("Input.dispatchMouseEvent", { type: "mousePressed", ...event });
    await call("Input.dispatchMouseEvent", { type: "mouseReleased", ...event });
    if (pause) await sleep(pause);
  };
  page.close = () => cdp.send("Target.closeTarget", { targetId });

  addHelpers(page);
  await page.size(width, height);
  return page;
}

/** What every page can do, built on the few calls each protocol provides. */
function addHelpers(page) {
  page.waitUntil = async (expression, label, ms = 30000) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (await page.evaluate(expression)) return;
      await sleep(60);
    }
    // Leave something to look at: what the page said, and a picture of it.
    const text = await page.evaluate(`document.body.innerText.replace(/\\s+/g, ' ').slice(0, 300)`);
    const picture = await page.shot(`timeout-${label.replace(/[^a-z0-9]+/gi, "-")}.png`);
    throw new Error(`timed out waiting for ${label}. The page said: "${text}". Screenshot: ${picture}`);
  };
  page.goto = async (url, ready) => {
    await page.navigate(url);
    await page.waitUntil(ready, url);
    await sleep(300);
  };
  page.shot = async (name) => {
    const data = await Promise.race([page.capture(), sleep(15000).then(() => null)]);
    if (!data) {
      problem(`screenshot timed out: ${name}`);
      return null;
    }
    const file = path.join(OUT, name);
    writeFileSync(file, Buffer.from(data, "base64"));
    return file;
  };
  // Waits for the element and everything around it to stop moving first, as a person would: a
  // screen easing in or a button lifting under the pointer would otherwise be measured mid-move
  // and the click would land beside it. The endless loops (sparkles, the turn pulse) never end,
  // so they don't count, and it gives up waiting after a second.
  page.centreOf = (expression) =>
    page.evaluate(`(async () => {
      const moving = document.getAnimations().filter((a) => {
        const end = a.effect?.getComputedTiming().endTime;
        return a.playState === 'running' && Number.isFinite(end);
      });
      await Promise.race([
        Promise.allSettled(moving.map((a) => a.finished)),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
      const el = ${expression};
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
  page.clickButton = async (name, scope = "document") => {
    const centre = await page.centreOf(`(() => {
      const buttons = [...${scope}.querySelectorAll('button')].filter((b) => b.getClientRects().length > 0);
      const label = (b) => (b.getAttribute('aria-label') || b.textContent).trim();
      return buttons.find((b) => label(b) === ${JSON.stringify(name)}) ?? buttons.find((b) => label(b).includes(${JSON.stringify(name)}));
    })()`);
    if (!centre) throw new Error(`no button named ${name}`);
    await page.click(centre.x, centre.y);
  };
}

// ---------------------------------------------------------------------------------------------
// WebDriver BiDi, for Firefox, which no longer speaks the DevTools Protocol. Its pages have the
// same methods as the DevTools ones, so no mode needs to know which browser it is driving.

async function connectBidi() {
  let socket = null;
  for (let i = 0; i < 160 && socket === null; i++) {
    socket = await new Promise((resolve) => {
      const attempt = new WebSocket(`ws://127.0.0.1:${DEBUG_PORT}/session`);
      attempt.addEventListener("open", () => resolve(attempt), { once: true });
      attempt.addEventListener("error", () => resolve(null), { once: true });
    });
    if (socket === null) await sleep(250);
  }
  if (socket === null) throw new Error("Firefox did not start");

  let nextId = 1;
  const waiting = new Map();
  const listeners = new Map();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.type === "event") {
      if (message.method === "log.entryAdded") listeners.get(message.params.source?.context)?.(message.params);
      return;
    }
    const entry = waiting.get(message.id);
    if (!entry) return;
    waiting.delete(message.id);
    if (message.type === "error") entry.reject(new Error(`${entry.method}: ${message.error}: ${message.message}`));
    else entry.resolve(message.result);
  });
  socket.addEventListener("close", () => {
    for (const { reject, method } of waiting.values()) reject(new Error(`${method}: the browser went away`));
    waiting.clear();
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`${method}: no answer from the browser in 60 s`));
      }, 60000);
      const settle = (fn) => (value) => {
        clearTimeout(timer);
        fn(value);
      };
      waiting.set(id, { resolve: settle(resolve), reject: settle(reject), method });
      socket.send(JSON.stringify({ id, method, params }));
    });

  const { capabilities } = await send("session.new", { capabilities: {} });
  await send("session.subscribe", { events: ["log.entryAdded"] });
  return {
    send,
    listeners,
    product: `Firefox/${capabilities.browserVersion}`,
    close: () => socket.close(),
  };
}

// WebDriver's codes for keys that aren't characters.
const BIDI_KEYS = {
  Enter: "",
  Tab: "",
  Escape: "",
  Space: " ",
  ArrowLeft: "",
  ArrowUp: "",
  ArrowRight: "",
  ArrowDown: "",
};
const SHIFT = "";

async function openBidiPage(bidi, width = 1280, height = 720) {
  const { context } = await bidi.send("browsingContext.create", { type: "tab" });
  const page = { errors: [], logs: [], traceEvents: [], traceDone: null };
  bidi.listeners.set(context, ({ level, text }) => (level === "error" ? page.errors : page.logs).push(text ?? ""));

  page.call = (method) => {
    throw new Error(`${method} needs Chrome or Edge`);
  };
  page.evaluate = async (expression) => {
    // Values come back as JSON text, which is simpler than reading BiDi's own value format.
    const outcome = await bidi.send("script.evaluate", {
      expression: `(async () => { const value = await (${expression}); return value === undefined ? undefined : JSON.stringify(value); })()`,
      target: { context },
      awaitPromise: true,
      resultOwnership: "none",
    });
    if (outcome.type === "exception") throw new Error(outcome.exceptionDetails?.text ?? "exception");
    return outcome.result.type === "string" ? JSON.parse(outcome.result.value) : undefined;
  };
  page.navigate = (url) => bidi.send("browsingContext.navigate", { context, url, wait: "complete" });
  page.size = (w, h) => bidi.send("browsingContext.setViewport", { context, viewport: { width: w, height: h } });
  page.capture = async () => {
    await bidi.send("browsingContext.activate", { context });
    return (await bidi.send("browsingContext.captureScreenshot", { context })).data;
  };
  page.preload = (source) =>
    bidi.send("script.addPreloadScript", { functionDeclaration: `() => { ${source}; }`, contexts: [context] });
  const keys = (actions) =>
    bidi.send("input.performActions", { context, actions: [{ type: "key", id: "keyboard", actions }] });
  page.press = async (name, { shift = false, pause = 120 } = {}) => {
    const value = BIDI_KEYS[name] ?? KEYS[name].key;
    const strokes = [{ type: "keyDown", value }, { type: "keyUp", value }];
    await keys(shift ? [{ type: "keyDown", value: SHIFT }, ...strokes, { type: "keyUp", value: SHIFT }] : strokes);
    if (pause) await sleep(pause);
  };
  page.type = async (text) => {
    await keys([...text].flatMap((value) => [{ type: "keyDown", value }, { type: "keyUp", value }]));
    await sleep(100);
  };
  page.click = async (x, y, pause = 200) => {
    await bidi.send("input.performActions", {
      context,
      actions: [
        {
          type: "pointer",
          id: "mouse",
          parameters: { pointerType: "mouse" },
          actions: [
            { type: "pointerMove", x: Math.round(x), y: Math.round(y) },
            { type: "pointerDown", button: 0 },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
    if (pause) await sleep(pause);
  };
  page.close = () => bidi.send("browsingContext.close", { context });

  addHelpers(page);
  await page.size(width, height);
  return page;
}

// ---------------------------------------------------------------------------------------------
// What the page shows

const DIE = `document.querySelector('button[aria-label*="ice"]')`;
const LIST = `document.querySelector('section[aria-label="Your moves"]')`;
const CAN_ROLL = `(() => { const d = ${DIE}; return !!d && !d.hasAttribute('aria-disabled') && !d.hasAttribute('aria-busy'); })()`;
const OPTIONS_OPEN = `(() => { const l = ${LIST}; const b = l?.querySelector('li button'); return !!b && !b.hasAttribute('aria-disabled'); })()`;
const CRASHED = `[...document.querySelectorAll('[role="alert"]')].some((el) => el.textContent.includes('Something went wrong'))`;
const HEADING = `(document.querySelector('h1')?.textContent ?? '')`;
const WON = `${HEADING}.includes('wins')`;
const BUTTON_NAMES = `[...document.querySelectorAll('button')].map((b) => (b.getAttribute('aria-label') || b.textContent).trim())`;
const ON_MAIN = `(${BUTTON_NAMES}).includes('New Game')`;
const IN_LOBBY = `document.body.innerText.includes('Start game')`;
const ON_BOARD = `document.querySelector('[data-piece]') !== null`;
const DIALOG_OPEN = `document.querySelector('dialog[open]') !== null`;
const PIECE_POSITIONS = `JSON.stringify(Object.fromEntries([...document.querySelectorAll('[data-piece]')].map((el) => [el.dataset.piece, el.style.left + ' ' + el.style.top])))`;
const PROGRESS = `[...document.querySelectorAll('section[aria-label="Players"] li')].map((li) => [...li.querySelectorAll('dd')].map((d) => d.textContent).join('/'))`;
const ALL_IN_BASE = `(() => { const p = ${PROGRESS}; return p.length > 0 && p.every((x) => x === '4/0/0'); })()`;
const STATE = `(() => {
  const list = ${LIST};
  const turn = document.querySelector('header p');
  return {
    crashed: ${CRASHED},
    finished: ${WON},
    canRoll: ${CAN_ROLL},
    open: ${OPTIONS_OPEN},
    options: list ? [...list.querySelectorAll('li button')].map((b) => b.textContent.replace('✓', '').trim()) : [],
    movable: [...document.querySelectorAll('[data-piece] button')].map((b) => b.closest('[data-piece]').dataset.piece),
    pressed: document.querySelector('[data-piece] button[aria-pressed="true"]')?.closest('[data-piece]').dataset.piece ?? null,
    turn: turn ? turn.innerText.replace(/\\s+/g, ' ').trim() : null,
  };
})()`;
const ACTIVE = `(() => {
  const a = document.activeElement;
  if (!a || a === document.body) return { tag: 'BODY', name: '', role: null, checked: null, piece: null, card: false, pressed: null, inDialog: false, pageFocused: document.hasFocus() };
  return {
    tag: a.tagName,
    name: (a.getAttribute('aria-label') || a.textContent || '').trim(),
    role: a.getAttribute('role'),
    checked: a.getAttribute('aria-checked'),
    piece: a.closest('[data-piece]')?.dataset.piece ?? null,
    card: !!a.closest('section[aria-label="Your moves"]') && a.tagName === 'BUTTON' && a.textContent.trim() !== 'Move',
    pressed: a.getAttribute('aria-pressed'),
    inDialog: !!a.closest('dialog[open]'),
    pageFocused: document.hasFocus(),
  };
})()`;
const WIN_PAGE = `(() => {
  const places = document.querySelector('section[aria-label="Final places"]');
  return {
    heading: ${HEADING},
    places: places ? [...places.querySelectorAll('li')].map((li) => li.textContent.trim()) : null,
    playAgain: (${BUTTON_NAMES}).includes('Play again'),
  };
})()`;
// The game screen's parts, and whether each is fully inside the window (FR-SYS-09, NFR-SYS-10).
const GAME_LAYOUT = `(() => {
  const de = document.documentElement;
  const parts = { topBar: 'header', board: 'section[aria-label="Game board"] > div', players: 'section[aria-label="Players"]', dice: 'button[aria-label*="ice"]', messages: 'section[aria-label="Messages"]', moves: 'section[aria-label="Your moves"]' };
  const out = { sideways: de.scrollWidth > de.clientWidth, taller: de.scrollHeight > de.clientHeight, hidden: [] };
  for (const [name, selector] of Object.entries(parts)) {
    const el = document.querySelector(selector);
    const r = el?.getBoundingClientRect();
    if (!r || r.left < 0 || r.top < 0 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5) out.hidden.push(name);
  }
  return out;
})()`;
// Any screen: does the page scroll, and which controls are outside the window?
const PAGE_LAYOUT = `(() => {
  const de = document.documentElement;
  const controls = [...document.querySelectorAll('button, input, a[href]')].filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
  const outside = controls.filter((el) => { const r = el.getBoundingClientRect(); return r.left < 0 || r.top < 0 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5; });
  return { sideways: de.scrollWidth > de.clientWidth, taller: de.scrollHeight > de.clientHeight, controls: controls.length, outOfView: outside.map((el) => (el.getAttribute('aria-label') || el.value || el.textContent || el.tagName).trim().slice(0, 30)) };
})()`;

// ---------------------------------------------------------------------------------------------
// Getting around

async function mainScreen(page) {
  await page.goto(APP, ON_MAIN);
}

async function setTheme(page, label) {
  await page.clickButton("Settings");
  await page.waitUntil(DIALOG_OPEN, "the settings");
  await page.evaluate(`[...document.querySelectorAll('dialog[open] [role="radio"]')].find((b) => b.textContent.trim() === '${label}').click()`);
  await page.press("Escape");
  await sleep(250);
}

// Only the room code leaves the page. The session token stays in it (CLAUDE.md §4).
const ROOM_CODE = `JSON.parse(sessionStorage.getItem('ludo-session') ?? 'null')?.roomCode ?? null`;

async function setUp(page, type, name = "Rida") {
  await page.clickButton("New Game");
  await page.waitUntil(`document.querySelector('input') !== null`, "the setup screen");
  await page.clickButton(type);
  await page.evaluate(`document.querySelector('input').focus()`);
  await page.type(name);
  await page.clickButton("Start");
}

/** A game against the computer. The mock starts it at once, with no waiting room. */
async function computerGame(page, rules = fast ? FAST_RULES : null) {
  await mainScreen(page);
  await setUp(page, "Play with computer");
  await page.waitUntil(ON_BOARD, "the board");
  const code = await page.evaluate(ROOM_CODE);
  if (rules) {
    // The mock's rules route changes the next match, so start a new one to use them.
    await debugPost("rules", { roomCode: code, ...rules });
    await page.clickButton("Menu");
    await page.clickButton("Restart");
    await page.waitUntil(DIALOG_OPEN, "the restart question");
    await page.clickButton("Restart", "document.querySelector('dialog[open]')");
    await page.waitUntil(`!${DIALOG_OPEN} && ${ALL_IN_BASE}`, "the restarted match");
  }
  await sleep(400);
  return code;
}

/** The waiting room of a game with friends, whose empty seats will get computer players. */
async function hostLobby(page) {
  await mainScreen(page);
  await setUp(page, "Play with friends");
  await page.waitUntil(IN_LOBBY, "the waiting room");
  return page.evaluate(ROOM_CODE);
}

async function startHosted(page, code, rules = FAST_RULES) {
  await debugPost("rules", { roomCode: code, ...rules });
  await page.clickButton("Fill empty seats");
  await page.clickButton("Start game");
  await page.waitUntil(ON_BOARD, "the board");
  await sleep(400);
}

const pieceNumber = (option) => option.match(/Piece (\d)/)?.[1] ?? null;

async function tabUntil(page, test, label, { back = false, limit = 80 } = {}) {
  for (let i = 0; i < limit; i++) {
    await page.press("Tab", { shift: back });
    const active = await page.evaluate(ACTIVE);
    // Headless Firefox doesn't give the page its focus back after Tab passes the end of it, and
    // from then on Enter and Space press nothing. A real Firefox window does, so this is the test's
    // problem, not the app's: say so rather than fail somewhere later.
    if (FIREFOX && !active.pageFocused) {
      throw new Error(`Tab went past the end of the page while looking for ${label}, which headless Firefox can't come back from. Go the other way.`);
    }
    if (test(active)) return active;
  }
  throw new Error(`Tab never reached ${label}`);
}

// The list of moves closes, or locks, once the move has gone to the server.
async function moveWentThrough(page) {
  for (let i = 0; i < 40; i++) {
    if (!(await page.evaluate(OPTIONS_OPEN))) return true;
    await sleep(50);
  }
  return false;
}

async function clickCardThenMove(page) {
  const card = await page.centreOf(`${LIST}.querySelector('li button')`);
  await page.click(card.x, card.y);
  await page.clickButton("Move");
}

/** Plays my turns until the match ends, or until `stopAfter` moves. */
async function play(page, { label, keyboardOnly = false, stopAfter = Infinity }) {
  const started = Date.now();
  const stats = { rolls: 0, moves: 0, oddPresses: 0, missed: 0 };
  let missedInARow = 0;
  for (;;) {
    const state = await page.evaluate(STATE);
    if (state.crashed) throw new Error(`${label}: the error screen appeared`);
    if (state.finished || stats.moves >= stopAfter) break;
    // At the default speed a four-player game can take a quarter of an hour.
    const minutes = (Date.now() - started) / 60000;
    if (minutes > 40) throw new Error(`${label}: no winner after 40 minutes. ${JSON.stringify(stats)}`);
    if (stats.rolls > 0 && stats.rolls % 50 === 0 && state.canRoll) {
      console.log(`${label}: ${stats.rolls} rolls, ${stats.moves} moves, ${Math.round(minutes * 60)} s`);
    }
    if (state.canRoll) {
      if (keyboardOnly || stats.rolls % 2 === 0) await page.press("r");
      else {
        const die = await page.centreOf(DIE);
        await page.click(die.x, die.y);
      }
      stats.rolls += 1;
      continue;
    }
    if (state.open) {
      const way = (stats.moves + stats.missed) % 3;
      if (keyboardOnly && way === 1) {
        const active = await tabUntil(page, ({ piece }) => piece !== null, "a piece", { back: true });
        if ((await page.evaluate(STATE)).pressed !== active.piece) stats.oddPresses += 1;
        await page.press("Enter");
      } else if (keyboardOnly && way === 2) {
        const active = await tabUntil(page, ({ card }) => card, "a card");
        if (active.pressed !== "true") stats.oddPresses += 1;
        await page.press("Enter");
      } else if (!keyboardOnly && way === 2) {
        await clickCardThenMove(page);
      } else {
        await page.press(pieceNumber(state.options[0]));
        if (!(await page.evaluate(STATE)).pressed) stats.oddPresses += 1;
        await page.press("Enter");
      }
      // Count a move only once it has really gone, so a press that did nothing can't pass as one.
      if (await moveWentThrough(page)) {
        stats.moves += 1;
        missedInARow = 0;
      } else {
        stats.missed += 1;
        missedInARow += 1;
        if (missedInARow >= 3) throw new Error(`${label}: 3 moves in a row didn't go through. ${JSON.stringify(stats)}`);
      }
      continue;
    }
    await sleep(25);
  }
  stats.seconds = Math.round((Date.now() - started) / 1000);
  return stats;
}

/** Puts my next move one roll from winning, then plays it. */
async function winNow(page, code) {
  await page.waitUntil(CAN_ROLL, "my roll", 60000);
  await debugPost("scenario", { roomCode: code, name: "near-win" });
  await sleep(300);
  await page.press("r");
  await page.waitUntil(OPTIONS_OPEN, "the winning move");
  const { options } = await page.evaluate(STATE);
  await page.press(pieceNumber(options[0]));
  await page.press("Enter");
  await page.waitUntil(WON, "the win screen", 30000);
  await sleep(1200);
}

function reportErrors(page, label, allowed = 0) {
  check(`${label}: no console errors`, page.errors.length <= allowed, page.errors.slice(0, 3).join(" | "));
}

// ---------------------------------------------------------------------------------------------
// Modes

async function keyboard(browser) {
  const page = await browser.page();
  await mainScreen(page);
  await tabUntil(page, ({ name }) => name.includes("New Game"), "New Game");
  await page.press("Enter");
  await page.waitUntil(`document.querySelector('input') !== null`, "the setup screen");
  // A game with friends, because only that has a waiting room. Its empty seats get computers.
  const GAME_TYPES = ["Play with friends", "Play with computer"];
  let type = await tabUntil(page, (a) => a.role === "radio" && GAME_TYPES.includes(a.name), "the game type");
  for (let i = 0; i < 2 && !(type.name === GAME_TYPES[0] && type.checked === "true"); i++) {
    await page.press("ArrowLeft");
    type = await page.evaluate(ACTIVE);
  }
  check("setup: the arrow keys choose the game type", type.name === GAME_TYPES[0] && type.checked === "true");
  await tabUntil(page, ({ tag }) => tag === "INPUT", "the name field");
  await page.type("Rida");
  await tabUntil(page, ({ tag, name }) => tag === "BUTTON" && name === "Start", "Start");
  await page.press("Enter");
  await page.waitUntil(IN_LOBBY, "the waiting room");
  const code = await page.evaluate(ROOM_CODE);
  check("lobby reached by keyboard", code !== null);
  if (fast) await debugPost("rules", { roomCode: code, ...FAST_RULES });
  const fill = await tabUntil(page, ({ name }) => name.includes("Fill empty seats"), "Fill empty seats");
  await page.press("Space");
  const filled = await page.evaluate(ACTIVE);
  check("Space turns on Fill empty seats", filled.checked !== fill.checked, `${fill.checked} → ${filled.checked}`);
  await tabUntil(page, ({ name }) => name.includes("Start game"), "Start game");
  await page.press("Enter");
  await page.waitUntil(ON_BOARD, "the board");
  await sleep(400);

  const early = await play(page, { label: "keyboard", keyboardOnly: true, stopAfter: 3 });
  check("roll, choose and move by keyboard", early.moves === 3, JSON.stringify(early));

  await menuItem(page, "Restart");
  const restartFocus = await page.evaluate(ACTIVE);
  check("the restart question starts on Cancel", restartFocus.name === "Cancel" && restartFocus.inDialog);
  await tabUntil(page, ({ name, inDialog }) => inDialog && name === "Restart", "the Restart button");
  await page.press("Enter");
  await page.waitUntil(ALL_IN_BASE, "the new match", 15000);
  check("restart by keyboard starts a new match", true);

  const game = await play(page, { label: "keyboard", keyboardOnly: true });
  const win = await page.evaluate(WIN_PAGE);
  check("a whole game by keyboard ends on the win screen", win.heading.includes("wins"), `${JSON.stringify(game)} ${win.heading}`);
  await tabUntil(page, ({ name }) => name === "Play again", "Play again");
  await page.press("Enter");
  await page.waitUntil(`${ALL_IN_BASE} && !${WON}`, "the next match", 15000);
  check("Play again by keyboard", true);

  await menuItem(page, "Leave game");
  const leaveFocus = await page.evaluate(ACTIVE);
  check("the leave question starts on Cancel", leaveFocus.name === "Cancel" && leaveFocus.inDialog);
  await page.press("Enter");
  await sleep(400);
  check("Cancel keeps the game", !(await page.evaluate(DIALOG_OPEN)) && (await page.evaluate(ON_BOARD)));
  await menuItem(page, "Leave game");
  await tabUntil(page, ({ name, inDialog }) => inDialog && name === "Leave", "the Leave button");
  await page.press("Enter");
  await page.waitUntil(ON_MAIN, "the main screen", 15000);
  check("leave by keyboard goes back to the main screen", true);
  console.log("the driver sent no mouse events in this mode");
  reportErrors(page, "keyboard");
  await page.close();
}

const MENU_OPEN = `[...document.querySelectorAll('button[aria-expanded]')].some((b) => b.textContent.includes('Menu') && b.getAttribute('aria-expanded') === 'true')`;

async function menuItem(page, item) {
  // Towards the Menu without passing either end of the page: backwards if focus is below it, and
  // not at all if focus is already on it, as it is after Cancel.
  const where = await page.evaluate(`(() => {
    const menu = [...document.querySelectorAll('button[aria-expanded]')].find((b) => b.textContent.includes('Menu'));
    const here = document.activeElement;
    if (!menu || here === menu) return 'on';
    return here !== document.body && menu.compareDocumentPosition(here) & Node.DOCUMENT_POSITION_FOLLOWING ? 'below' : 'above';
  })()`);
  const isMenu = ({ tag, name }) => tag === "BUTTON" && name.includes("Menu");
  if (where !== "on") await tabUntil(page, isMenu, "Menu", { back: where === "below" });
  await page.press("Enter");
  if (!(await page.evaluate(MENU_OPEN))) throw new Error("Enter on Menu didn't open it");
  await tabUntil(page, ({ name }) => name === item, item, { limit: 6 });
  await page.press("Enter");
  await page.waitUntil(DIALOG_OPEN, `the question after ${item}`);
}

async function games(browser) {
  const page = await browser.page();
  await computerGame(page);
  const results = [];
  for (let i = 1; i <= count; i++) {
    const stats = await play(page, { label: `game ${i}` });
    const win = await page.evaluate(WIN_PAGE);
    results.push({ game: i, ...stats, winner: win.heading });
    console.log(`game ${i}: ${win.heading} in ${stats.seconds} s, ${stats.rolls} rolls, ${stats.moves} moves`);
    if (i < count) {
      await page.clickButton("Play again");
      await page.waitUntil(`${ALL_IN_BASE} && !${WON}`, "the next match", 15000);
    }
  }
  const games = count === 1 ? "1 game" : `${count} games in a row`;
  check(`${games} reached a winner with no error screen`, results.length === count);
  reportErrors(page, "games");

  const timings = page.logs
    .filter((line) => line.startsWith(TIMING_TAG))
    .map((line) => Number(line.match(/took (\d+) ms/)?.[1]))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  if (timings.length > 0) {
    const median = timings[Math.floor(timings.length / 2)];
    const over = timings.filter((ms) => ms > 2000).length;
    console.log(`computer turns: ${timings.length}, fastest ${timings[0]} ms, median ${median} ms, slowest ${timings.at(-1)} ms, over 2 s: ${over}`);
    check("every computer turn took 2 s or less", over === 0);
  } else if (!build) {
    problem("no computer turn timings were logged");
  }
  await page.close();
}

async function sizes(browser) {
  const page = await browser.page();
  const record = async (screen, layout = PAGE_LAYOUT) => {
    for (const [w, h] of SIZES) {
      await page.size(w, h);
      await sleep(350);
      const result = await page.evaluate(layout);
      const hidden = result.hidden ?? result.outOfView;
      console.log(`${screen} ${w}x${h}: sideways scroll ${result.sideways}, taller than the window ${result.taller}, out of view: ${hidden.length ? hidden.join(", ") : "nothing"}`);
      check(`${screen} at ${w}x${h} has no sideways scroll and nothing out of view`, !result.sideways && hidden.length === 0);
      await page.shot(`NFR-SYS-10-${screen}-${w}x${h}.png`);
    }
  };
  await mainScreen(page);
  await record("main");
  // The front page never scrolls: checked at the sizes above and at the window a browser really
  // has on common laptops once its own bars are counted, a short window, and two phones.
  for (const [w, h] of [...SIZES, [1536, 730], [1366, 657], [1280, 600], [1280, 480], [390, 844], [360, 640]]) {
    await page.size(w, h);
    await sleep(350);
    const { taller, sideways, outOfView } = await page.evaluate(PAGE_LAYOUT);
    check(`main at ${w}x${h} fits the window with no scrolling`, !taller && !sideways && outOfView.length === 0, outOfView.join(", "));
  }
  await page.size(1280, 720);
  await page.clickButton("New Game");
  await page.waitUntil(`document.querySelector('input') !== null`, "the setup screen");
  await record("setup");
  await page.size(1280, 720);
  const code = await hostLobby(page);
  await record("lobby");
  await page.size(1280, 720);
  await startHosted(page, code);
  await page.waitUntil(CAN_ROLL, "my roll");
  // Two turns in, so the log and the list of moves have something in them.
  await play(page, { label: "sizes", stopAfter: 2 });
  for (;;) {
    await page.waitUntil(`${CAN_ROLL} || ${OPTIONS_OPEN}`, "my turn", 60000);
    if (await page.evaluate(OPTIONS_OPEN)) break;
    await page.press("r");
    await sleep(800);
  }
  await record("game", GAME_LAYOUT);
  reportErrors(page, "sizes");
  await page.close();
}

async function grayscale(browser) {
  const page = await browser.page();
  const code = await computerGame(page, FAST_RULES);
  await play(page, { label: "grayscale", stopAfter: 4 });
  for (;;) {
    await page.waitUntil(`${CAN_ROLL} || ${OPTIONS_OPEN}`, "my turn", 60000);
    if (await page.evaluate(OPTIONS_OPEN)) break;
    await page.press("r");
    await sleep(800);
  }
  await page.call("Emulation.setEmulatedVisionDeficiency", { type: "achromatopsia" });
  await setTheme(page, "Dark");
  await page.shot("NFR-SYS-07-game-dark.png");
  await setTheme(page, "Light");
  await page.shot("NFR-SYS-07-game-light.png");
  const { options } = await page.evaluate(STATE);
  await page.press(pieceNumber(options[0]));
  await page.press("Enter");
  await winNow(page, code);
  await page.shot("NFR-SYS-07-win-light.png");
  await setTheme(page, "Dark");
  await page.shot("NFR-SYS-07-win-dark.png");
  await page.call("Emulation.setEmulatedVisionDeficiency", { type: "none" });
  check("grayscale screenshots taken", true, OUT);
  reportErrors(page, "grayscale");
  await page.close();
}

// WCAG 2.1 AA: 4.5:1 for normal text, 3:1 for large text. Disabled controls are exempt.
const CONTRAST = `(() => {
  const toRgba = (value) => {
    let m = value.match(/^rgba?\\(([^)]+)\\)$/);
    if (m) { const p = m[1].split(/[\\s,\\/]+/).filter(Boolean).map(parseFloat); return [p[0], p[1], p[2], p[3] ?? 1]; }
    m = value.match(/^color\\(srgb ([^)]+)\\)$/);
    if (m) { const p = m[1].split(/[\\s\\/]+/).filter(Boolean).map(parseFloat); return [p[0] * 255, p[1] * 255, p[2] * 255, p[3] ?? 1]; }
    return null;
  };
  const over = (top, bottom) => {
    const a = top[3] + bottom[3] * (1 - top[3]);
    return [0, 1, 2].map((i) => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / a).concat(a);
  };
  const lum = ([r, g, b]) => {
    const f = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const results = [];
  for (const el of document.querySelectorAll('body *')) {
    const text = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
    if (!text || el.getClientRects().length === 0) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden') continue;
    const chain = [];
    for (let node = el; node; node = node.parentElement) chain.push(node);
    let bg = [255, 255, 255, 1];
    let unknown = false;
    let faded = false;
    for (const node of chain.reverse()) {
      const s = getComputedStyle(node);
      if (s.backgroundImage !== 'none') unknown = true;
      if (parseFloat(s.opacity) < 1) faded = true;
      const colour = toRgba(s.backgroundColor);
      if (colour === null) unknown = true;
      else if (colour[3] > 0) bg = over(colour, bg);
    }
    const fg = toRgba(style.color);
    const size = parseFloat(style.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
    results.push({
      text: text.slice(0, 40),
      ratio: fg ? Math.round(ratio(over(fg, bg), bg) * 100) / 100 : null,
      need: large ? 3 : 4.5,
      disabled: !!el.closest('[disabled], [aria-disabled="true"]'),
      unknown,
      faded,
      fg: style.color,
      bg: 'rgb(' + bg.slice(0, 3).map(Math.round).join(', ') + ')',
    });
  }
  return results;
})()`;

async function contrast(browser) {
  // Every theme the Settings window offers, so a new one is checked without changing this.
  const first = await browser.page();
  await mainScreen(first);
  await first.clickButton("Settings");
  await first.waitUntil(DIALOG_OPEN, "the settings");
  const themes = await first.evaluate(`[...document.querySelectorAll('dialog[open] [role="radiogroup"][aria-label="Theme"] [role="radio"]')].map((b) => b.textContent.trim())`);
  await first.close();
  console.log(`themes: ${themes.join(", ")}`);
  for (const theme of themes) {
    const page = await browser.page();
    const failures = [];
    const unsure = [];
    const closest = [];
    let checked = 0;
    const audit = async (screen) => {
      await sleep(700); // let fades finish
      const results = await page.evaluate(CONTRAST);
      const failed = results.filter((r) => r.ratio !== null && r.ratio < r.need && !r.disabled);
      checked += results.length;
      for (const r of results) if ((r.unknown || r.faded) && !r.disabled) unsure.push({ screen, ...r });
      for (const r of results) if (r.ratio !== null && !r.disabled) closest.push({ screen, ...r, margin: r.ratio / r.need });
      for (const r of failed) failures.push({ screen, ...r });
      console.log(`${theme} ${screen}: ${results.length} texts, ${failed.length} below the target`);
    };
    await mainScreen(page);
    // The checker must catch grey on grey, or a pass would mean nothing.
    const probe = await page.evaluate(`(() => {
      const p = document.createElement('p');
      p.textContent = 'contrast probe';
      p.style.cssText = 'color: rgb(119, 119, 119); background: rgb(136, 136, 136)';
      document.body.append(p);
      const result = (${CONTRAST}).find((r) => r.text === 'contrast probe');
      p.remove();
      return result;
    })()`);
    check(`${theme}: the checker catches a grey-on-grey probe`, probe?.ratio < 1.5, `${probe?.ratio}:1`);
    await setTheme(page, theme);
    await audit("main");
    await page.clickButton("Settings");
    await page.waitUntil(DIALOG_OPEN, "the settings");
    await audit("settings");
    await page.press("Escape");
    await page.clickButton("How to play");
    await page.waitUntil(DIALOG_OPEN, "the rules");
    await audit("how to play");
    await page.press("Escape");
    await page.clickButton("Join Game");
    await page.waitUntil(DIALOG_OPEN, "the join form");
    await audit("join");
    await page.press("Escape");
    await sleep(300);
    await page.clickButton("New Game");
    await page.waitUntil(`document.querySelector('input') !== null`, "the setup screen");
    await audit("setup");
    await page.clickButton("Back");
    await page.waitUntil(ON_MAIN, "the main screen");
    // hostLobby reloads the page, which would bring back the default theme.
    await setUp(page, "Play with friends");
    await page.waitUntil(IN_LOBBY, "the waiting room");
    const code = await page.evaluate(ROOM_CODE);
    await audit("lobby");
    await startHosted(page, code);
    await play(page, { label: "contrast", stopAfter: 2 });
    for (;;) {
      await page.waitUntil(`${CAN_ROLL} || ${OPTIONS_OPEN}`, "my turn", 60000);
      if (await page.evaluate(OPTIONS_OPEN)) break;
      await page.press("r");
      await sleep(800);
    }
    await audit("game, choosing a move");
    await page.clickButton("Menu");
    await sleep(300);
    await audit("game menu");
    await page.clickButton("Restart");
    await page.waitUntil(DIALOG_OPEN, "the restart question");
    await audit("restart question");
    await page.press("Escape");
    await sleep(300);
    await page.clickButton("Rules");
    await page.waitUntil(DIALOG_OPEN, "the rules");
    await audit("rules");
    await page.press("Escape");
    const { options } = await page.evaluate(STATE);
    await page.press(pieceNumber(options[0]));
    await page.press("Enter");
    await winNow(page, code);
    await audit("win");
    console.log(`${theme}: ${checked} texts checked, ${unsure.length} on a gradient or faded background, to check by eye:`);
    for (const u of unsure) console.log(`  ${u.screen}: "${u.text}" about ${u.ratio}:1, ${u.fg} on ${u.bg}`);
    const seen = new Set();
    const lowest = closest
      .sort((a, b) => a.margin - b.margin)
      .filter(({ text }) => !seen.has(text) && seen.add(text))
      .slice(0, 3);
    console.log(`${theme}: closest to the target:`);
    for (const c of lowest) console.log(`  ${c.screen}: "${c.text}" ${c.ratio}:1 (needs ${c.need})`);
    for (const f of failures) {
      console.log(`  ${f.screen}: "${f.text}" ${f.ratio}:1 (needs ${f.need}) ${f.fg} on ${f.bg}${f.unknown || f.faded ? " (approximate)" : ""}`);
    }
    check(`${theme} theme: all text meets the contrast target`, failures.length === 0);
    reportErrors(page, `contrast ${theme}`);
    await page.close();
  }
}

// FR-SYS-10, P14: the game screen in every theme the Settings window offers, and the window itself.
async function themes(browser) {
  const page = await browser.page();
  await computerGame(page, FAST_RULES);
  await play(page, { label: "themes", stopAfter: 4 });
  for (;;) {
    await page.waitUntil(`${CAN_ROLL} || ${OPTIONS_OPEN}`, "my turn", 60000);
    if (await page.evaluate(OPTIONS_OPEN)) break;
    await page.press("r");
    await sleep(800);
  }
  await page.clickButton("Settings");
  await page.waitUntil(DIALOG_OPEN, "the settings");
  const names = await page.evaluate(`[...document.querySelectorAll('dialog[open] [role="radiogroup"][aria-label="Theme"] [role="radio"]')].map((b) => b.textContent.trim())`);
  const fits = await page.evaluate(`(() => { const g = document.querySelector('dialog[open] [role="radiogroup"][aria-label="Theme"]'); const d = document.querySelector('dialog[open]'); return g.getBoundingClientRect().right <= d.getBoundingClientRect().right; })()`);
  check(`the Settings window fits all ${names.length} themes`, fits);
  await page.shot("FR-SYS-10-theme-choice.png");
  await page.press("Escape");
  for (const name of names) {
    await setTheme(page, name);
    await page.shot(`FR-SYS-10-theme-${name.toLowerCase()}.png`);
  }
  await setTheme(page, "Dark");
  reportErrors(page, "themes");
  await page.close();
}

// P14: the 3D die. It must load, land on the server's value, and still roll from the keyboard.
async function die3d(browser) {
  const page = await browser.page();
  await computerGame(page, FAST_RULES);
  await page.clickButton("Settings");
  await page.waitUntil(DIALOG_OPEN, "the settings");
  await page.clickButton("3D dice");
  await page.press("Escape");
  await page.waitUntil(`!!${DIE}.querySelector('canvas')`, "the 3D die to load", 20000);
  check("the 3D die loads inside the die button", true);

  const LAST_ROLL_LINE = `([...document.querySelectorAll('section[aria-label="Messages"] p, section[aria-label="Messages"] li')].map((l) => l.textContent).find((t) => /^Rida rolled \\d/.test(t)) ?? '')`;
  const FACE = `(${DIE}.getAttribute('aria-label').match(/shows (\\d)/) ?? [])[1] ?? null`;
  let matched = 0;
  let rolls = 0;
  for (let i = 0; i < 6; i++) {
    await page.waitUntil(CAN_ROLL, "my roll", 60000);
    if (i % 2 === 0) await page.press("r");
    else {
      // NFR-SYS-08: the button around the drawing still takes Enter.
      await page.evaluate(`${DIE}.focus()`);
      await page.press("Enter");
    }
    rolls += 1;
    if (i === 0) {
      await sleep(150);
      await page.shot("NFR-SYS-05-die3d-rolling.png");
    }
    await page.waitUntil(`!${DIE}.hasAttribute('aria-busy')`, "the die to land", 15000);
    // Read the face the moment it lands. With no move to make, the turn passes after a second and
    // the computers, which wait only 30 ms here, roll at once: their roll would then be on the die.
    // Reading it 300 ms later failed about one run in two, on main too.
    const face = await page.evaluate(FACE);
    // The log plays events in order, after any piece still walking, so the roll's line can come a
    // moment after the die has landed. Wait up to 4 s for it rather than reading it at once.
    let line = "";
    for (let wait = 0; wait < 40; wait++) {
      line = await page.evaluate(LAST_ROLL_LINE);
      if (face !== null && line.includes(`rolled ${face}`)) break;
      await sleep(100);
    }
    if (face !== null && line.includes(`rolled ${face}`)) matched += 1;
    else console.log(`face ${face} vs log "${line}"`);
    if (i === 0) await page.shot("NFR-SYS-05-die3d-landed.png");
    const state = await page.evaluate(STATE);
    if (state.open) {
      await page.press(pieceNumber(state.options[0]));
      await page.press("Enter");
      await sleep(600);
    }
  }
  check(`every landed face matches the server's roll (${matched} of ${rolls})`, matched === rolls);

  // How smooth the spin is here. Headless Chrome draws WebGL in software, so a real one is faster.
  await page.waitUntil(CAN_ROLL, "my roll", 60000);
  const fps = await page.evaluate(`new Promise((resolve) => {
    let frames = 0;
    const start = performance.now();
    const tick = (now) => { frames += 1; if (now - start < 500) requestAnimationFrame(tick); else resolve(Math.round(frames * 1000 / (now - start))); };
    requestAnimationFrame(tick);
  })`);
  console.log(`frames per second in this headless browser: ${fps}`);
  reportErrors(page, "die3d");
  await page.close();
}

// FR-SYS-01, D2 FR-06: a host picks a colour, a friend picks from what is still free, and both
// play in the colours they chose.
async function colours(browser) {
  const ROWS = (selector) =>
    `[...document.querySelectorAll('${selector}')].map((row) => row.innerText.replace(/\\s+/g, ' ').trim())`;
  const host = await browser.page();
  await mainScreen(host);
  await host.clickButton("New Game");
  await host.waitUntil(`document.querySelector('input') !== null`, "the setup screen");
  await host.clickButton("Play with friends");
  await host.clickButton("Blue");
  await host.evaluate(`document.querySelector('input').focus()`);
  await host.type("Rida");
  await host.shot("FR-SYS-01-choose-colour.png");
  await host.clickButton("Start");
  await host.waitUntil(IN_LOBBY, "the waiting room");
  const code = await host.evaluate(ROOM_CODE);
  const hostRows = await host.evaluate(ROWS("main ul li"));
  check("the host sits in blue", hostRows.some((row) => row.startsWith("B Rida")), JSON.stringify(hostRows));

  const guest = await browser.page();
  await mainScreen(guest);
  await guest.clickButton("Join Game");
  await guest.waitUntil(DIALOG_OPEN, "the join form");
  await guest.evaluate(`document.querySelector('dialog[open] input').focus()`);
  await guest.type(code);
  await guest.waitUntil(`!!document.querySelector('dialog[open] [role="radiogroup"]')`, "the colour choice");
  const offered = await guest.evaluate(
    `[...document.querySelectorAll('dialog[open] [role="radio"]')].map((b) => b.getAttribute('aria-label'))`,
  );
  check("the join form offers only the free colours", offered.join() === "Red,Green,Yellow", offered.join(", "));
  await guest.clickButton("Yellow", "document.querySelector('dialog[open]')");
  await guest.evaluate(`document.querySelectorAll('dialog[open] input')[1].focus()`);
  await guest.type("Hamza");
  await guest.shot("FR-SYS-01-join-colour.png");
  await guest.clickButton("Join", "document.querySelector('dialog[open]')");
  await host.waitUntil(`document.body.innerText.includes('Hamza')`, "Hamza in the waiting room");
  const joinedRows = await host.evaluate(ROWS("main ul li"));
  check("the friend sits in yellow", joinedRows.some((row) => row.startsWith("Y Hamza")), JSON.stringify(joinedRows));

  await debugPost("rules", { roomCode: code, ...FAST_RULES });
  await host.clickButton("Fill empty seats");
  await host.clickButton("Start game");
  await host.waitUntil(ON_BOARD, "the board");
  await guest.waitUntil(ON_BOARD, "the friend's board");
  await sleep(600);
  const cards = await host.evaluate(ROWS('section[aria-label="Players"] li'));
  check(
    "in the game, Rida plays blue and Hamza yellow",
    cards.some((card) => card.startsWith("B Rida")) && cards.some((card) => card.startsWith("Y Hamza")),
    JSON.stringify(cards),
  );
  await host.shot("FR-SYS-01-playing-blue.png");
  reportErrors(host, "colours, host");
  reportErrors(guest, "colours, friend");
  await guest.close();
  await host.close();
}

// First DOM change after an input, and the frame that draws it (NFR-SYS-01).
const ARM = `(() => {
  const mark = { input: null, change: null, frame: null };
  window.__mark = mark;
  const onInput = (event) => { if (mark.input === null) mark.input = event.timeStamp; };
  addEventListener('pointerdown', onInput, { capture: true, once: true });
  addEventListener('keydown', onInput, { capture: true, once: true });
  const observer = new MutationObserver(() => {
    if (mark.input === null || mark.change !== null) return;
    mark.change = performance.now();
    requestAnimationFrame(() => { mark.frame = performance.now(); });
    observer.disconnect();
  });
  observer.observe(document.body, { attributes: true, childList: true, characterData: true, subtree: true });
  return true;
})()`;
const READ_MARK = `(() => { const m = window.__mark; return m.input === null || m.frame === null ? null : { toChange: m.change - m.input, toFrame: m.frame - m.input }; })()`;
const EVENT_TIMING = `(() => {
  window.__events = [];
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) if (e.interactionId) window.__events.push({ name: e.name, duration: e.duration });
  }).observe({ type: 'event', durationThreshold: 16 });
  return true;
})()`;

async function perf(browser) {
  const page = await browser.page();
  await computerGame(page, { aiDelayMs: 300, turnTimerSeconds: 0 });
  await page.evaluate(EVENT_TIMING);
  await page.call("Tracing.start", {
    traceConfig: {
      includedCategories: [
        "devtools.timeline",
        "disabled-by-default-devtools.timeline",
        "disabled-by-default-devtools.timeline.frame",
        "toplevel",
        "blink.user_timing",
        "latencyInfo",
      ],
    },
    transferMode: "ReportEvents",
  });
  const samples = { "Roll (mouse)": [], "Roll (R key)": [], "Choose (mouse)": [], "Move (Enter)": [], "Move (mouse)": [] };
  const measure = async (name, act) => {
    await page.evaluate(ARM);
    await act();
    await sleep(400);
    const mark = await page.evaluate(READ_MARK);
    if (mark) samples[name].push(mark);
  };
  // The trace stops once it holds one of each kind of press, so it stays small enough to keep.
  let tracing = true;
  const stopTracing = async () => {
    tracing = false;
    const done = new Promise((resolve) => (page.traceDone = resolve));
    await page.call("Tracing.end");
    await Promise.race([done, sleep(20000)]);
  };
  const enough = (least) => Object.values(samples).every((list) => list.length >= least);
  for (let turn = 0; turn < 80 && !enough(5); turn++) {
    if (tracing && enough(1)) await stopTracing();
    await page.waitUntil(CAN_ROLL, "my roll", 60000);
    if (turn % 2 === 0) {
      const die = await page.centreOf(DIE);
      await measure("Roll (mouse)", () => page.click(die.x, die.y, 0));
    } else {
      await measure("Roll (R key)", () => page.press("r", { pause: 0 }));
    }
    await page.waitUntil(`${OPTIONS_OPEN} || ${CAN_ROLL} || !(${DIE})`, "the roll", 15000).catch(() => {});
    await sleep(300);
    if (!(await page.evaluate(OPTIONS_OPEN))) continue;
    const card = await page.centreOf(`${LIST}.querySelector('li button')`);
    await measure("Choose (mouse)", () => page.click(card.x, card.y, 0));
    if (turn % 2 === 0) {
      await measure("Move (Enter)", () => page.press("Enter", { pause: 0 }));
    } else {
      const move = await page.centreOf(`[...${LIST}.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Move')`);
      await measure("Move (mouse)", () => page.click(move.x, move.y, 0));
    }
  }
  if (tracing) await stopTracing();
  // A few megabytes, so it goes to a temporary folder even with --save, never into the repo.
  const traceFile = path.join(mkdtempSync(path.join(os.tmpdir(), "ludo-e2e-trace-")), "NFR-SYS-01-trace.json.gz");
  writeFileSync(traceFile, gzipSync(JSON.stringify({ traceEvents: page.traceEvents })));

  let worst = 0;
  for (const [name, list] of Object.entries(samples)) {
    if (list.length === 0) continue;
    const frames = list.map(({ toFrame }) => toFrame);
    const max = Math.max(...frames);
    worst = Math.max(worst, max);
    const changes = list.map(({ toChange }) => toChange);
    console.log(`${name}: ${list.length} presses, first change after ${Math.round(Math.min(...changes))}–${Math.round(Math.max(...changes))} ms, next frame after ${Math.round(Math.min(...frames))}–${Math.round(max)} ms`);
  }
  // Event Timing measures from the input to the next paint, and only reports events of 16 ms or more.
  const events = await page.evaluate(`window.__events`);
  const byName = new Map();
  for (const { name, duration } of events) {
    const seen = byName.get(name) ?? { count: 0, max: 0 };
    byName.set(name, { count: seen.count + 1, max: Math.max(seen.max, duration) });
  }
  const summary = [...byName].map(([name, { count, max }]) => `${name} ×${count} (max ${max} ms)`).join(", ");
  console.log(`Event Timing, input to next paint, events of 16 ms or more: ${summary || "none"}`);
  console.log(`trace for the Performance panel: ${traceFile}`);
  check("every press showed a change within 1 s", worst > 0 && worst < 1000, `worst ${Math.round(worst)} ms`);
  reportErrors(page, "perf");
  await page.close();
}

// Counts what the page sends to the server, from both socket.io transports.
const SPY = `(() => {
  window.__sent = [];
  const note = (data) => { if (typeof data !== 'string') return; for (const part of data.split('\\x1e')) { const m = part.match(/^42\\d*\\["([^"]+)"/); if (m) window.__sent.push(m[1]); } };
  const ws = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) { note(data); return ws.call(this, data); };
  const xhr = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (body) { note(body); return xhr.call(this, body); };
})()`;

async function invalid(browser) {
  const page = await browser.page();
  await page.preload(SPY);
  // The computer is slow on purpose, so there is time to press keys during its turn.
  await computerGame(page, { aiDelayMs: 700, turnTimerSeconds: 0 });
  const sent = (name) => page.evaluate(`window.__sent.filter((n) => n === '${name}').length`);
  const untilChoosing = async () => {
    for (;;) {
      await page.waitUntil(`${CAN_ROLL} || ${OPTIONS_OPEN}`, "my turn", 60000);
      if (await page.evaluate(OPTIONS_OPEN)) return page.evaluate(STATE);
      await page.press("r");
      await sleep(900);
    }
  };

  await page.waitUntil(CAN_ROLL, "my roll");
  let rolls = await sent("game:roll");
  const die = await page.centreOf(DIE);
  for (let i = 0; i < 10; i++) await page.click(die.x, die.y, 0);
  await sleep(1500);
  check("ten fast clicks on the die send one roll", (await sent("game:roll")) - rolls === 1, `${(await sent("game:roll")) - rolls} sent`);

  // Wait for a choice that leaves out at least one piece, so there is a wrong key to press.
  let state = await untilChoosing();
  while (state.options.length >= 4) {
    await page.press(pieceNumber(state.options[0]));
    await page.press("Enter");
    await sleep(900);
    state = await untilChoosing();
  }
  const before = await page.evaluate(PIECE_POSITIONS);
  const moves = await sent("game:move");
  rolls = await sent("game:roll");
  const offered = state.options.map(pieceNumber);
  const notOffered = ["1", "2", "3", "4"].filter((digit) => !offered.includes(digit));
  for (const digit of notOffered) await page.press(digit);
  await page.press("r");
  const other = await page.centreOf(`document.querySelector('[data-piece]:not([data-piece^="R"])')`);
  await page.click(other.x, other.y);
  await sleep(600);
  const after = await page.evaluate(STATE);
  check(
    `keys ${notOffered.join(", ") || "(none)"} for pieces that can't move, R after rolling and a click on another player's piece send nothing`,
    (await sent("game:move")) === moves && (await sent("game:roll")) === rolls,
  );
  check("the board and the choices are unchanged", (await page.evaluate(PIECE_POSITIONS)) === before && after.open && after.options.join() === state.options.join());

  await page.press(offered[0]);
  for (let i = 0; i < 3; i++) await page.press("Enter", { pause: 0 });
  await sleep(1200);
  check("Enter pressed three times fast sends one move", (await sent("game:move")) - moves === 1, `${(await sent("game:move")) - moves} sent`);

  // A six or a capture gives me another turn first, so play those out.
  const COMPUTERS_TURN = `!${CAN_ROLL} && !${OPTIONS_OPEN} && (document.querySelector('header p')?.innerText ?? '').includes('Computer')`;
  for (let tries = 0; !(await page.evaluate(COMPUTERS_TURN)); tries++) {
    if (tries > 600) throw new Error("the computer never got a turn");
    const now = await page.evaluate(STATE);
    if (now.canRoll) await page.press("r");
    else if (now.open) {
      await page.press(pieceNumber(now.options[0]));
      await page.press("Enter");
    }
    await sleep(50);
  }
  rolls = await sent("game:roll");
  const movesNow = await sent("game:move");
  for (const key of ["r", "1", "2", "Enter"]) await page.press(key, { pause: 30 });
  await sleep(300);
  check("R, 1, 2 and Enter during a computer's turn send nothing", (await sent("game:roll")) === rolls && (await sent("game:move")) === movesNow);

  await page.waitUntil(CAN_ROLL, "my next roll", 60000);
  rolls = await sent("game:roll");
  for (let i = 0; i < 10; i++) await page.press("r", { pause: 0 });
  await sleep(1500);
  check("R pressed ten times fast sends one roll", (await sent("game:roll")) - rolls === 1, `${(await sent("game:roll")) - rolls} sent`);
  check("nothing crashed", !(await page.evaluate(CRASHED)));
  reportErrors(page, "invalid");
  await page.close();
}

async function boundary(browser) {
  if (build) {
    console.log("boundary needs the dev server: the broken fixture isn't in the production build");
    return;
  }
  const page = await browser.page();
  await page.goto(`${APP}/?fixture=broken`, CRASHED);
  const names = await page.evaluate(BUTTON_NAMES);
  check("a board that can't be drawn shows the error screen", true);
  check("the error screen offers Try again", names.includes("Try again"), names.join(", "));
  await page.shot("NFR-SYS-03-error-boundary.png");
  // React reports the error it caught in a dev build, so these are expected here.
  console.log(`console errors from the crash itself: ${page.errors.length}`);
  await page.close();
}

async function smoke(browser) {
  const page = await browser.page();
  const code = await computerGame(page, FAST_RULES);
  check("start: the board appears", await page.evaluate(ON_BOARD));
  const stats = await play(page, { label: "smoke", stopAfter: 2 });
  check("roll and move", stats.moves === 2, JSON.stringify(stats));
  await winNow(page, code);
  const win = await page.evaluate(WIN_PAGE);
  check("win: the win screen appears", win.heading.includes("wins"), win.heading);
  // FR-SYS-06: Play again must be in view without scrolling, whatever else the screen shows.
  for (const [w, h] of [[1280, 720], [1024, 768]]) {
    await page.size(w, h);
    await sleep(500);
    const layout = await page.evaluate(`(() => {
      const button = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Play again');
      const r = button?.getBoundingClientRect();
      const de = document.documentElement;
      return { playAgainInView: !!r && r.top >= 0 && r.bottom <= innerHeight, sideways: de.scrollWidth > de.clientWidth, scrolls: de.scrollHeight > de.clientHeight };
    })()`);
    check(`win screen at ${w}x${h}: Play again in view, no sideways scroll`, layout.playAgainInView && !layout.sideways, `page scrolls down: ${layout.scrolls}`);
  }
  await page.size(1280, 720);
  await sleep(1500);
  await page.shot("FR-SYS-06-win-copy-result.png");
  reportErrors(page, "smoke");
  await page.close();
}

// FR-SYS-10, POST-10-2: the micro-interactions and entrances. They must play with Animations On,
// end with everything visible and in place, glide the choice highlight, and stop completely with
// Animations Off or the device's reduced-motion preference, including the endless loops.
const ENTRANCES = ".screen-enter, .enter-up, .enter-drop, .letter, .pop-in, .swap-in, .slide-in, .count-flip, .podium-rise, .crown-drop, .toast-in";
const MOTION = `(() => {
  const running = document.getAnimations().filter((a) => a.playState === 'running');
  const endless = running.filter((a) => !Number.isFinite(a.effect?.getComputedTiming().endTime));
  const left = [...document.querySelectorAll('${ENTRANCES}')].filter((el) => {
    const s = getComputedStyle(el);
    return s.opacity !== '1' || (s.translate !== 'none' && s.translate !== '0px') || (s.scale !== 'none' && s.scale !== '1');
  });
  return {
    running: running.length,
    names: [...new Set(running.map((a) => a.animationName ?? a.transitionProperty ?? 'script'))],
    endless: [...new Set(endless.map((a) => a.animationName ?? 'script'))],
    finite: running.filter((a) => !endless.includes(a)).map((a) => a.animationName ?? a.transitionProperty ?? 'script'),
    notSettled: left.map((el) => el.className.toString().slice(0, 40)),
  };
})()`;
// Opens a new screen by pressing a button, then reads the motion two frames later.
const OPEN_AND_READ = (name) => `(async () => {
  const button = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.textContent).trim() === ${JSON.stringify(name)});
  button.click();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return ${MOTION};
})()`;
const PARALLAX = `document.documentElement.style.getPropertyValue('--px')`;

async function setAnimations(page, label) {
  await page.clickButton("Settings");
  await page.waitUntil(DIALOG_OPEN, "the settings");
  await page.evaluate(`[...document.querySelectorAll('dialog[open] [role="radiogroup"][aria-label="Animations"] [role="radio"]')].find((b) => b.textContent.trim() === '${label}').click()`);
  await page.press("Escape");
  await sleep(400);
  return page.evaluate(`document.documentElement.dataset.animation ?? ''`);
}

async function motion(browser) {
  const page = await browser.page();

  // On: the front page comes in piece by piece, then settles.
  await page.navigate(APP);
  await page.waitUntil(`document.querySelector('.letter') !== null`, "the title");
  await sleep(250);
  const entering = await page.evaluate(MOTION);
  await page.shot("FR-SYS-10-motion-entrance.png");
  check("On: the front page eases in", entering.running > 5 && entering.names.includes("letter-rise"), entering.names.join(", "));
  await sleep(2500);
  const settled = await page.evaluate(MOTION);
  check("On: every entrance ends visible and in place", settled.notSettled.length === 0, settled.notSettled.join(" | "));
  check("On: only the idle loops keep going", settled.endless.includes("twinkle") && settled.finite.length === 0, `loops: ${settled.endless.join(", ")}; still moving: ${settled.finite.join(", ") || "nothing"}`);

  // The background and die lean away from the pointer.
  await page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: 60, y: 60 });
  await sleep(150);
  const leftLean = Number(await page.evaluate(PARALLAX));
  await page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1220, y: 660 });
  await sleep(150);
  const rightLean = Number(await page.evaluate(PARALLAX));
  check("On: the page leans with the pointer", leftLean < -0.5 && rightLean > 0.5, `${leftLean} then ${rightLean}`);

  // A card lights up where the pointer is.
  const strip = await page.centreOf(`document.querySelector('ul.glow-panel')`);
  await page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: strip.x, y: strip.y });
  await sleep(450);
  const spot = await page.evaluate(`(() => { const el = document.querySelector('ul.glow-panel'); return { spot: getComputedStyle(el).getPropertyValue('--spot').trim(), mx: el.style.getPropertyValue('--mx') }; })()`);
  check("On: a card lights up under the pointer", spot.spot === "1" && spot.mx !== "", JSON.stringify(spot));

  // The choice highlight glides from the old option to the new one.
  await page.clickButton("New Game");
  await page.waitUntil(`document.querySelector('[data-highlight]') !== null`, "the setup screen");
  await sleep(800);
  const glide = await page.evaluate(`(async () => {
    const group = document.querySelector('[role="radiogroup"][aria-label="Players"]');
    const radios = [...group.querySelectorAll('[role="radio"]')];
    const from = group.querySelector('[data-highlight]').getBoundingClientRect().x;
    const target = radios.find((r) => r.getAttribute('aria-checked') !== 'true' && r !== radios[1]) ?? radios[0];
    const to = target.getBoundingClientRect().x;
    target.click();
    const seen = [];
    const until = performance.now() + 700;
    while (performance.now() < until) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const h = group.querySelector('[data-highlight]');
      if (h) seen.push(h.getBoundingClientRect().x);
    }
    const between = seen.filter((x) => Math.abs(x - from) > 2 && Math.abs(x - to) > 2 && (x - from) * (x - to) < 0);
    return { from: Math.round(from), to: Math.round(to), frames: seen.length, between: between.length, end: Math.round(seen.at(-1) ?? NaN) };
  })()`);
  check("On: the choice highlight glides to the new option", glide.between >= 2 && Math.abs(glide.end - glide.to) <= 3, JSON.stringify(glide));

  // A screen easing in must never make the page taller than the settled screen is, or a
  // scrollbar flickers on every screen change. At 1366x768, where the front page fits.
  await page.size(1366, 768);
  await sleep(300);
  const flicker = await page.evaluate(`(async () => {
    const de = document.documentElement;
    [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Back').click();
    let scrolledWhileEasing = 0;
    let frames = 0;
    const start = performance.now();
    while (performance.now() < start + 1050) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      frames++;
      if (de.scrollHeight > de.clientHeight || de.scrollWidth > de.clientWidth) scrolledWhileEasing++;
    }
    // ludo-ui: nothing but the endless loops runs longer than a second.
    const stillMoving = document.getAnimations()
      .filter((a) => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime))
      .map((a) => a.animationName ?? a.transitionProperty);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    return { frames, scrolledWhileEasing, scrollsWhenSettled: de.scrollHeight > de.clientHeight, stillMoving };
  })()`);
  check("On: no scrollbar flickers while a screen eases in", !flicker.scrollsWhenSettled && flicker.scrolledWhileEasing === 0, JSON.stringify(flicker));
  check("On: the front page's entrance is over within a second", flicker.stillMoving.length === 0, flicker.stillMoving.join(", ") || "nothing moving at 1050 ms");
  await page.size(1280, 720);
  await page.waitUntil(ON_MAIN, "the main screen");

  // Off: nothing moves, not even the loops, and nothing is left hidden.
  check("Off: the setting is applied", (await setAnimations(page, "Off")) === "off");
  const offSetup = await page.evaluate(OPEN_AND_READ("New Game"));
  check("Off: a new screen appears at once", offSetup.running === 0 && offSetup.notSettled.length === 0, JSON.stringify(offSetup));
  await page.waitUntil(`document.querySelector('[data-highlight]') !== null`, "the setup screen");
  const offMain = await page.evaluate(OPEN_AND_READ("Back"));
  check("Off: the front page appears at once, with no loops", offMain.running === 0 && offMain.notSettled.length === 0, JSON.stringify(offMain));
  await page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: 60, y: 60 });
  await sleep(150);
  check("Off: the page doesn't lean", (await page.evaluate(PARALLAX)) === "");

  // On, with the device asking for reduced motion: the same as Off.
  check("Reduced motion: Animations back On", (await setAnimations(page, "On")) === "on");
  await page.call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await sleep(200);
  const reducedSetup = await page.evaluate(OPEN_AND_READ("New Game"));
  await page.waitUntil(`document.querySelector('[data-highlight]') !== null`, "the setup screen");
  const reducedMain = await page.evaluate(OPEN_AND_READ("Back"));
  check("Reduced motion: screens appear at once, with no loops", reducedSetup.running === 0 && reducedMain.running === 0 && reducedMain.notSettled.length === 0, JSON.stringify(reducedMain));
  await page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1220, y: 660 });
  await sleep(150);
  check("Reduced motion: the page doesn't lean", (await page.evaluate(PARALLAX)) === "");
  await page.call("Emulation.setEmulatedMedia", { features: [] });

  // The game, On: the turn glows, movable pieces bob, the die flashes, and pieces hop as they walk.
  const code = await computerGame(page, FAST_RULES);
  for (;;) {
    await page.waitUntil(`${CAN_ROLL} || ${OPTIONS_OPEN}`, "my turn", 60000);
    if (await page.evaluate(OPTIONS_OPEN)) break;
    await page.press("r");
    await sleep(800);
  }
  await sleep(600);
  const choosing = await page.evaluate(`(() => ({
    pulse: !!document.querySelector('[aria-current] .turn-pulse, .turn-pulse[aria-current]'),
    bobbing: document.querySelectorAll('[data-piece] button .pawn-bob').length,
    flash: !!document.querySelector('.die-flash'),
    loops: document.getAnimations().filter((a) => a.playState === 'running').map((a) => a.animationName).filter(Boolean),
  }))()`);
  check("Game: the player whose turn it is glows", choosing.pulse && choosing.loops.includes("turn-pulse"));
  check("Game: the pieces that can move bob", choosing.bobbing > 0 && choosing.loops.includes("pawn-bob"), `${choosing.bobbing} bobbing`);
  check("Game: the die flashed as it landed", choosing.flash);
  await page.shot("FR-SYS-10-motion-choosing.png");
  await page.evaluate(`(() => {
    window.__hops = new Set();
    const observer = new MutationObserver(() => {
      for (const el of document.querySelectorAll('[data-bounce]')) for (const c of el.classList) if (c.startsWith('piece-')) window.__hops.add(c);
    });
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });
  })()`);
  const { options } = await page.evaluate(STATE);
  await page.press(pieceNumber(options[0]));
  await page.press("Enter");
  await sleep(2500);
  const hops = await page.evaluate(`[...window.__hops]`);
  check("Game: a walking piece hops on each square", hops.some((c) => c.startsWith("piece-hop")), hops.join(", ") || "no hops seen");

  // The win screen: the crown drops on and the podium rises, then everything settles.
  await page.waitUntil(CAN_ROLL, "my roll", 60000);
  await debugPost("scenario", { roomCode: code, name: "near-win" });
  await sleep(300);
  await page.press("r");
  await page.waitUntil(OPTIONS_OPEN, "the winning move");
  const last = await page.evaluate(STATE);
  await page.press(pieceNumber(last.options[0]));
  await page.press("Enter");
  await page.waitUntil(`document.querySelector('.crown-drop') !== null`, "the win screen", 30000);
  await sleep(1050);
  const winLate = await page.evaluate(`document.getAnimations().filter((a) => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime) && a.animationName).map((a) => a.animationName)`);
  check("Win: the crown and podium are done within a second", !winLate.some((n) => ["crown-drop", "rise", "pop-in"].includes(n)), winLate.join(", ") || "nothing moving at 1050 ms");
  await sleep(1500);
  const win = await page.evaluate(MOTION);
  const winParts = await page.evaluate(`({ crown: !!document.querySelector('.crown-drop'), podium: document.querySelectorAll('.podium-rise').length })`);
  check("Win: the crown and podium animate, then settle", winParts.crown && win.notSettled.length === 0, `${JSON.stringify(winParts)} ${win.notSettled.join(" | ")}`);

  reportErrors(page, "motion");
  await page.close();
}

// A game against the computer on a real server: start, a few turns, then leave, so no room is
// left behind. No debug routes, so it works on the backend's live LGS (D5 tasks I4 and I5).
async function live(browser) {
  const page = await browser.page();
  await mainScreen(page);
  // A generic name, because this game is played on someone else's server.
  await setUp(page, "Play with computer", "Tester");
  await page.waitUntil(ON_BOARD, "the board", 90000);
  check("live: a game against the computer starts", await page.evaluate(ON_BOARD));
  const stats = await play(page, { label: "live", stopAfter: 2 });
  check("live: rolls and moves go through", stats.moves >= 1 && stats.missed === 0, JSON.stringify(stats));
  check("live: no error screen", !(await page.evaluate(CRASHED)));
  await page.shot("live-game.png");

  await page.clickButton("Menu");
  await page.clickButton("Leave game");
  await page.waitUntil(DIALOG_OPEN, "the leave question");
  await page.clickButton("Leave", "document.querySelector('dialog[open]')");
  await page.waitUntil(ON_MAIN, "the main screen after leaving", 30000);
  check("live: leaves the game and its room", await page.evaluate(ON_MAIN));
  reportErrors(page, "live");
  await page.close();
}

// ---------------------------------------------------------------------------------------------
// Main

const MODES = { keyboard, games, sizes, grayscale, contrast, themes, die3d, colours, motion, perf, invalid, boundary, smoke, live };
if (!MODES[mode]) {
  console.error(`Unknown mode "${mode}". Use one of: ${Object.keys(MODES).join(", ")}.`);
  process.exit(2);
}
if (FIREFOX && CHROMIUM_ONLY.has(mode)) {
  console.error(`The ${mode} mode needs Chrome or Edge.`);
  process.exit(2);
}
const browserPath = (BROWSERS[browserName] ?? []).find((candidate) => candidate && existsSync(candidate));
if (!browserPath) {
  console.error(`Couldn't find ${browserName}. Set CHROME_PATH, EDGE_PATH or FIREFOX_PATH to its program file.`);
  process.exit(2);
}

// A fresh Firefox profile would otherwise open welcome and default-browser pages.
const FIREFOX_PREFS = [
  'user_pref("browser.shell.checkDefaultBrowser", false);',
  'user_pref("browser.aboutwelcome.enabled", false);',
  'user_pref("browser.startup.homepage_override.mstone", "ignore");',
  'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
  'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
  'user_pref("app.update.disabledForTesting", true);',
].join("\n");

const profile = mkdtempSync(path.join(os.tmpdir(), "ludo-e2e-profile-"));
let connection = null;
try {
  // The other modes need our mock's debug routes, which a real server doesn't have.
  if ((SERVER || EXTERNAL_APP) && mode !== "live") {
    throw new Error("--server and --app are only for the live mode");
  }
  const useMock = !SERVER && !EXTERNAL_APP;
  if (useMock) await ensureFree(MOCK_PORT, "mock");
  if (!EXTERNAL_APP) await ensureFree(APP_PORT, APP_PORT === 5173 ? "app; stop npm run dev first" : "app");
  await ensureFree(DEBUG_PORT, "browser");
  mkdirSync(OUT, { recursive: true });

  const vite = path.join("node_modules", "vite", "bin", "vite.js");
  if (useMock) {
    startNode([path.join("node_modules", "tsx", "dist", "cli.mjs"), "mock-server/index.ts", "--debug"], {
      PORT: String(MOCK_PORT),
    });
  }
  if (EXTERNAL_APP) {
    // Nothing to start: it brings its own server address.
  } else if (build) {
    const dist = path.join(profile, "dist");
    execFileSync(process.execPath, [vite, "build", "--outDir", dist, "--emptyOutDir", "--logLevel", "warn"], {
      cwd: ROOT,
      stdio: "inherit",
      env: { ...process.env, VITE_SERVER_URL: GAME_SERVER },
    });
    startNode([vite, "preview", "--outDir", dist, "--port", String(APP_PORT), "--strictPort"]);
  } else {
    startNode([vite, "--port", String(APP_PORT), "--strictPort"], { VITE_SERVER_URL: GAME_SERVER });
  }
  if (FIREFOX) writeFileSync(path.join(profile, "user.js"), FIREFOX_PREFS);
  const firefoxArgs = [
    ...(headed ? [] : ["-headless"]),
    "--remote-debugging-port",
    String(DEBUG_PORT),
    "-profile",
    profile,
    "-no-remote",
    "about:blank",
  ];
  const browserProcess = spawn(
    browserPath,
    FIREFOX ? firefoxArgs : [
      ...(headed ? [] : ["--headless=new"]),
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--mute-audio",
      "--window-size=1280,720",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  children.push(browserProcess);

  // A live server on a free host may be asleep; its health route wakes it in about a minute.
  if (!EXTERNAL_APP) await waitFor(`${GAME_SERVER}/api/v1/health`, SERVER ? "the game server" : "the mock server", 480);
  await waitFor(APP, "the app");
  let browser;
  let product;
  if (FIREFOX) {
    const bidi = await connectBidi();
    connection = bidi;
    product = bidi.product;
    browser = { page: (w, h) => openBidiPage(bidi, w, h) };
  } else {
    const cdp = await connect();
    connection = cdp;
    product = (await cdp.send("Browser.getVersion")).product;
    browser = { page: (w, h) => openPage(cdp, w, h) };
  }
  const appKind = EXTERNAL_APP ? `app at ${EXTERNAL_APP}` : build ? "production build" : "dev server";
  const serverKind = SERVER ? `server ${SERVER}` : EXTERNAL_APP ? "its own server" : fast ? "fast computer" : "default rules";
  console.log(`mode ${mode} | ${product} | ${appKind} | ${serverKind} | output ${OUT}`);

  if (!build && !EXTERNAL_APP) {
    // Vite may reload the page once while it prepares dependencies, so get that over with first.
    const warmUp = await browser.page();
    await mainScreen(warmUp);
    await sleep(2500);
    await warmUp.close();
  }
  await MODES[mode](browser);
} catch (error) {
  problem(error instanceof Error ? error.message : String(error));
} finally {
  connection?.close();
  for (const child of children.reverse()) stop(child);
  await sleep(500);
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch {
    // The browser can hold a file a moment longer. It is in the temp folder either way.
  }
  // Without --save the output folder is temporary, so don't leave it behind empty.
  if (!flags.has("save") && existsSync(OUT) && readdirSync(OUT).length === 0) {
    rmSync(OUT, { recursive: true, force: true });
  }
}

if (problems.length > 0) {
  console.log(`\nFAILED (${problems.length}):\n- ${problems.join("\n- ")}`);
  process.exitCode = 1;
} else {
  console.log("\nPASSED");
}
