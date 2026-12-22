// jev-core.mjs — the Jev loop executor: "the LLM reasons, Jev acts quick".
//
// The reasoning model writes a short plan (a list of steps, each with an
// optional `expect`). Jev runs the whole plan in one go, checking the screen
// after each step, and only hands control back when something unexpected
// happens: then it returns the failing step and a compact view of the screen,
// so the model can re-plan from the real state instead of guessing.
//
// Pure ES module with no Node or Workers APIs, so the same code runs:
//   • on the Cloudflare relay (POST /batch), next to the phone's WebSocket,
//     so every step costs one relay↔phone hop instead of agent↔relay↔phone;
//   • in the CLI for local / adb transports (`agent-droid jev plan.json`).
//
// Step shapes (one action key per step; all accept `expect` and `note`):
//   { tap: "Sign in" }            tap the element whose name matches (text/desc)
//   { tap: [540, 1200] }          tap coordinates
//   { press: "Photo", ms: 700 }   long-press (text or [x,y])
//   { type: "hello", into: "Search" }   focus `into` (optional), then type (any Unicode)
//   { key: "ENTER" }              BACK HOME ENTER DEL RECENTS NOTIFICATIONS …
//   { swipe: "up" }               up | down | left | right
//   { open: "com.android.chrome" } package name, URL or deep link
//   { wake: true }
//   { sleep: 500 }
//   { wait: "Inbox", timeoutMs: 6000 }   wait for text (or { gone: "Loading" })
// `expect`: "text" | { text?, gone?, app?, timeoutMs? } checked after the action.

const DEFAULT_EXPECT_MS = 4000;
const POLL_MS = 120;
const MAX_NAME = 60;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function unescapeXml(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
    e[0] === "#"
      ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
      : ENTITIES[e.toLowerCase()] ?? m,
  );
}

export function parseNodes(xml) {
  const out = [];
  for (const tag of String(xml).match(/<node\b[^>]*>/g) || []) {
    const a = {};
    for (const [, k, v] of tag.matchAll(/([\w-]+)="([^"]*)"/g)) a[k] = unescapeXml(v);
    const m = (a.bounds || "").match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
    if (!m) continue;
    const [x1, y1, x2, y2] = m.slice(1).map(Number);
    if (x2 <= x1 || y2 <= y1) continue;
    out.push({
      text: (a.text || "").trim(),
      desc: (a["content-desc"] || "").trim(),
      pkg: a.package || "",
      cls: a.class || "",
      clickable: a.clickable === "true" || a["long-clickable"] === "true",
      scrollable: a.scrollable === "true",
      edit: (a.class || "").includes("EditText"),
      password: a.password === "true",
      b: { x1, y1, x2, y2 },
      cx: Math.round((x1 + x2) / 2),
      cy: Math.round((y1 + y2) / 2),
    });
  }
  return out;
}

const inside = (c, n) => c.b.x1 >= n.b.x1 && c.b.x2 <= n.b.x2 && c.b.y1 >= n.b.y1 && c.b.y2 <= n.b.y2;

function nameOf(n, all) {
  if (n.desc || n.text) return n.desc || n.text;
  const c = all.find((x) => x !== n && (x.text || x.desc) && inside(x, n));
  return c ? c.text || c.desc : "";
}

export function interactive(nodes) {
  return nodes
    .filter((n) => n.clickable || n.scrollable || n.edit)
    .map((n) => ({ ...n, name: nameOf(n, nodes) }));
}

// Find the best element for a text query: exact name match first, then the
// shortest name containing it; interactive elements win over plain text (a
// plain text match taps the smallest clickable ancestor, else its centre).
export function findTarget(nodes, query) {
  const q = String(query).toLowerCase().trim();
  // Scroll containers often inherit a child's name; never aim a text tap at one.
  const acts = interactive(nodes).filter((n) => !n.scrollable || n.clickable);
  const owns = (n) => !!(n.text || n.desc);
  const score = (name) => {
    const s = name.toLowerCase();
    if (s === q) return 0;
    if (s.includes(q)) return 1 + s.length / 1000;
    return Infinity;
  };
  let best = null;
  for (const n of acts) {
    const sc = score(n.name) + (owns(n) ? 0 : 0.5);
    if (sc < Infinity && (!best || sc < best.sc)) best = { n, sc };
  }
  if (best) return best.n;
  const plain = nodes.filter((n) => score(n.text || n.desc) < Infinity);
  plain.sort((a, b) => score(a.text || a.desc) - score(b.text || b.desc));
  const t = plain[0];
  if (!t) return null;
  const parents = acts.filter((p) => p.clickable && inside(t, p));
  parents.sort((a, b) => (a.b.x2 - a.b.x1) * (a.b.y2 - a.b.y1) - (b.b.x2 - b.b.x1) * (b.b.y2 - b.b.y1));
  return parents[0] ? { ...parents[0], name: t.text || t.desc } : { ...t, name: t.text || t.desc };
}

const hasText = (nodes, q) => {
  const s = String(q).toLowerCase();
  return nodes.some((n) => n.text.toLowerCase().includes(s) || n.desc.toLowerCase().includes(s));
};

// Compact screen for the reasoning model: foreground app + interactive refs.
export function compactScreen(nodes, app) {
  const refs = interactive(nodes).map((n, i) => {
    const nm = n.name.length > MAX_NAME ? n.name.slice(0, MAX_NAME - 1) + "…" : n.name;
    const kind = n.edit ? "input" : n.scrollable ? "scroll" : "button";
    return `@e${i + 1} [${kind}]${nm ? ` "${nm}"` : ""}${n.password ? " [password]" : ""} (${n.cx},${n.cy})`;
  });
  return { app: app || (nodes[0] && nodes[0].pkg) || "unknown", refs };
}

const ACTIONS = ["tap", "press", "type", "key", "swipe", "open", "wake", "sleep", "wait", "gone"];

export function stepKind(step) {
  const k = ACTIONS.find((a) => step && Object.prototype.hasOwnProperty.call(step, a));
  if (!k) throw new Error(`step has no action (use one of: ${ACTIONS.join(", ")})`);
  return k;
}

function normExpect(step, kind) {
  if (kind === "wait") return { text: step.wait, timeoutMs: step.timeoutMs };
  if (kind === "gone") return { gone: step.gone, timeoutMs: step.timeoutMs };
  const e = step.expect;
  if (e == null) return null;
  return typeof e === "string" ? { text: e } : e;
}

/**
 * Run a plan. `call(method, params, timeoutMs)` must return the phone's reply
 * ({ok, result} or {ok:false, error}) or throw.
 * Returns { ok, ran, totalMs, steps:[…], failedAt?, error?, screen? }.
 */
export async function runPlan(call, steps, opts = {}) {
  const t0 = Date.now();
  const rpc = async (m, p = {}, t) => {
    const r = await call(m, p, t);
    if (r && r.ok === false) throw new Error(r.error || `phone failed "${m}"`);
    return r && Object.prototype.hasOwnProperty.call(r, "result") ? r.result : r;
  };
  let cache = null; // last dump, reused for a tap right after a check
  const dump = async () => {
    for (let i = 0; i < 4; i++) {
      const r = await rpc("dump");
      const xml = typeof r === "string" ? r : (r && r.xml) || "";
      if (xml.includes("<node")) {
        cache = parseNodes(xml);
        return cache;
      }
      await sleep(150);
    }
    throw new Error("empty screen (locked, off, or mid-transition)");
  };
  const fresh = async () => cache || (await dump());
  const pointFor = async (target) => {
    if (Array.isArray(target)) return { cx: Number(target[0]), cy: Number(target[1]), name: null };
    const nodes = await fresh();
    let n = findTarget(nodes, target);
    if (!n && cache) n = findTarget(await dump(), target); // cache was stale
    if (!n) throw new Error(`nothing on screen matches "${target}"`);
    return n;
  };
  const check = async (exp) => {
    const deadline = Date.now() + (Number(exp.timeoutMs) || DEFAULT_EXPECT_MS);
    for (;;) {
      const nodes = await dump();
      let app = null;
      if (exp.app) app = String((await rpc("current")) || "");
      const okText = exp.text == null || hasText(nodes, exp.text);
      const okGone = exp.gone == null || !hasText(nodes, exp.gone);
      const okApp = exp.app == null || app.startsWith(exp.app);
      if (okText && okGone && okApp) return true;
      if (Date.now() >= deadline) {
        const want = [exp.text != null && `"${exp.text}" on screen`, exp.gone != null && `"${exp.gone}" gone`, exp.app && `app ${exp.app}`]
          .filter(Boolean)
          .join(", ");
        throw new Error(`expected ${want}, not seen within ${Number(exp.timeoutMs) || DEFAULT_EXPECT_MS}ms`);
      }
      await sleep(POLL_MS);
    }
  };

  const results = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const s0 = Date.now();
    let kind = "?";
    try {
      kind = stepKind(step);
      let note = "";
      switch (kind) {
        case "tap": {
          const n = await pointFor(step.tap);
          await rpc("tap", { x: n.cx, y: n.cy });
          note = n.name ? `"${n.name}" (${n.cx},${n.cy})` : `(${n.cx},${n.cy})`;
          break;
        }
        case "press": {
          const n = await pointFor(step.press);
          await rpc("press", { x: n.cx, y: n.cy, ms: Number(step.ms) || 700 });
          note = `(${n.cx},${n.cy})`;
          break;
        }
        case "type": {
          if (step.into != null) {
            const n = await pointFor(step.into);
            await rpc("tap", { x: n.cx, y: n.cy });
            await sleep(250);
          }
          await rpc("type", { text: String(step.type) });
          note = `"${String(step.type).slice(0, 40)}"`;
          break;
        }
        case "key":
          await rpc("key", { name: String(step.key).toUpperCase() });
          break;
        case "swipe":
          await rpc("swipe", { dir: String(step.swipe) });
          break;
        case "open":
          await rpc("open", { target: String(step.open) });
          break;
        case "wake":
          await rpc("wake");
          break;
        case "sleep":
          await sleep(Math.min(Number(step.sleep) || 0, 10000));
          break;
        default:
          break; // wait / gone are pure checks
      }
      if (kind !== "wait" && kind !== "gone") cache = null; // the screen may have changed
      const exp = normExpect(step, kind);
      if (exp) await check(exp);
      results.push({ i, do: kind, ok: true, ms: Date.now() - s0, ...(note ? { note } : {}) });
    } catch (e) {
      results.push({ i, do: kind, ok: false, ms: Date.now() - s0, error: e.message });
      let screen = null;
      if (opts.screenOnFail !== false) {
        try {
          const nodes = await dump();
          let app = null;
          try { app = await rpc("current"); } catch { /* optional */ }
          screen = compactScreen(nodes, app);
        } catch { /* screen is a bonus */ }
      }
      return { ok: false, ran: i, failedAt: i, error: e.message, step, steps: results, screen, totalMs: Date.now() - t0 };
    }
  }
  return { ok: true, ran: steps.length, steps: results, totalMs: Date.now() - t0 };
}
