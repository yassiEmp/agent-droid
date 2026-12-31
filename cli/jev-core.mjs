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
//   { tap: "Like", near: "Every AI agent runs" }   the "Like" under that post
//   { press: "Photo", ms: 700 }   long-press (text or [x,y])
//   { type: "hello", into: "Search" }   focus `into` (optional), then type (any Unicode)
//   { key: "ENTER" }              BACK HOME ENTER DEL RECENTS NOTIFICATIONS …
//   { swipe: "up" }               up | down | left | right (a fast fling)
//   { scroll: "down", amount: 0.45 }  slow drag, moves ~amount of the screen, no fling
//   { scrollTo: "@handle", dir: "up", max: 8 }  scroll until that text is on screen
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

// Text fields: EditText and the subclasses that don't carry the name
// (AutoCompleteTextView, MultiAutoCompleteTextView: Instagram's comment box,
// search boxes with suggestions). Missing these made the field invisible.
export const isEditClass = (c) => /EditText|AutoCompleteTextView/.test(c || "");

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
      edit: isEditClass(a.class),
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
  // Descendants follow their parent in document order: look there first, so an
  // overlay isn't named after what lies under it in an earlier layer.
  const at = all.indexOf(n);
  const c = [...all.slice(at + 1), ...all.slice(0, Math.max(at, 0))].find((x) => x !== n && (x.text || x.desc) && inside(x, n));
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
export function findTarget(nodes, query, near) {
  if (near != null && String(near).trim()) return findNear(nodes, query, near);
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

// `near`: several elements share a name (every post in a feed has a "Like"
// button). Anchor on a text that identifies the item, then take the matching
// element closest BELOW the anchor's top (actions sit under their post).
// Ties go to the smaller element.
export function anchorFor(nodes, near) {
  const a = String(near).toLowerCase().trim();
  const hits = nodes.filter((n) => (n.text + "\n" + n.desc).toLowerCase().includes(a));
  if (!hits.length) return null;
  hits.sort((x, y) => (x.b.x2 - x.b.x1) * (x.b.y2 - x.b.y1) - (y.b.x2 - y.b.x1) * (y.b.y2 - y.b.y1));
  return hits[0];
}

export function findNear(nodes, query, near) {
  const anchor = anchorFor(nodes, near);
  if (!anchor) return null;
  const q = String(query).toLowerCase().trim();
  const acts = interactive(nodes).filter((n) => !n.scrollable || n.clickable);
  // Exact names only, then fall back to "contains": a near-tap on "Post" must
  // never hit "Post options" (which opens Block/Report) when a real "Post" exists.
  const exact = acts.filter((n) => n.name.toLowerCase() === q);
  let pool = exact.length ? exact : acts.filter((n) => n.name.toLowerCase().includes(q));
  if (!pool.length) return null;
  // Only BELOW the anchor's top (up to 2400 px, a post with a quote card can
  // be that tall) is where a post's actions live. The previous post's action
  // row sits just above the next post's author line, so nothing above counts:
  // if this post's button is still off screen, returning null (the agent
  // scrolls) beats tapping the PREVIOUS post's button.
  const dist = (n) => n.cy - anchor.b.y1;
  const ok = (n) => n.cy >= anchor.b.y1 && n.cy - anchor.b.y1 <= 2400;
  const inRange = pool.filter(ok);
  if (!inRange.length) return null;
  pool = inRange;
  pool.sort((x, y) => dist(x) - dist(y) || (x.b.x2 - x.b.x1) * (x.b.y2 - x.b.y1) - (y.b.x2 - y.b.x1) * (y.b.y2 - y.b.y1));
  return pool[0];
}

// Readable screen: every visible text / icon label in reading order, so a model
// can judge content (a post, an article) without a screenshot. System bars and
// floating accessibility buttons are dropped. Each line: "(cx,cy) text", with
// [tap] when the text sits inside something clickable.
export function readScreen(nodes, { maxLen = 600 } = {}) {
  const SKIP_PKG = /^(com\.android\.systemui|com\.samsung\.accessibility)/;
  const SKIP_DESC = /^(Assistant menu)$/;
  const acts = nodes.filter((n) => n.clickable);
  const out = [];
  for (const n of nodes) {
    if (SKIP_PKG.test(n.pkg)) continue;
    const t = n.text || n.desc;
    if (!t || SKIP_DESC.test(t)) continue;
    // A tab is often both a desc ("Top") and a text child ("Top"): print once.
    if (out.some((o) => o.raw === t && Math.abs(o.cy - n.cy) < 80 && Math.abs(o.cx - n.cx) < 200)) continue;
    const tappable = n.clickable || acts.some((p) => inside(n, p) && (p.b.y2 - p.b.y1) < 600);
    const body = t.replace(/\s*\n+\s*/g, " / ");
    out.push({ raw: t, text: body.length > maxLen ? body.slice(0, maxLen - 1) + "…" : body, cx: n.cx, cy: n.cy, tap: tappable, icon: !n.text });
  }
  out.sort((a, b) => a.cy - b.cy || a.cx - b.cx);
  return out.map(({ raw, ...o }) => o);
}

const hasText = (nodes, q) => {
  const s = String(q).toLowerCase();
  return nodes.some((n) => n.text.toLowerCase().includes(s) || n.desc.toLowerCase().includes(s));
};

// Is `q` on screen under the anchor, before the next item starts? Used to
// check "Undo Like" appeared on THIS post, not on another liked post nearby.
// The search stops at the first repeat of the target's own kind of label
// below the anchor (`within` px, default 2400).
function hasTextNear(nodes, q, near, within) {
  const anchor = anchorFor(nodes, near);
  if (!anchor) return false;
  const s = String(q).toLowerCase();
  const max = Number(within) || 2400;
  const below = nodes
    .filter((n) => n.cy >= anchor.b.y1 && n.cy - anchor.b.y1 <= max)
    .sort((a, b) => a.cy - b.cy);
  return below.some((n) => n.text.toLowerCase().includes(s) || n.desc.toLowerCase().includes(s));
}

// Compact screen for the reasoning model: foreground app + interactive refs.
export function compactScreen(nodes, app) {
  const refs = interactive(nodes).map((n, i) => {
    const nm = n.name.length > MAX_NAME ? n.name.slice(0, MAX_NAME - 1) + "…" : n.name;
    const kind = n.edit ? "input" : n.scrollable ? "scroll" : "button";
    return `@e${i + 1} [${kind}]${nm ? ` "${nm}"` : ""}${n.password ? " [password]" : ""} (${n.cx},${n.cy})`;
  });
  return { app: app || (nodes[0] && nodes[0].pkg) || "unknown", refs };
}

const ACTIONS = ["tap", "press", "type", "key", "swipe", "scroll", "scrollTo", "open", "wake", "sleep", "dwell", "repeat", "wait", "gone"];

// Toggles (like, follow, save…) may not show their state in the tree: a
// second tap would undo the first. Never auto-retry these.
const TOGGLE = /^(un)?(like|liked|heart|j.aime|follow|s.abonner|abonn\S*|save|saved|enregistr\S*|bookmark|subscribe|upvote|clap|repost|retweet)\b/i;

/** Machine-readable class of a step error, for agents. */
export function errorCode(msg) {
  const m = String(msg || "");
  if (/SCREEN_LOCKED|empty screen/.test(m)) return "SCREEN_LOCKED";
  if (/did not appear/.test(m)) return "TEXT_IGNORED";
  if (/nothing (on screen )?match|not found after/.test(m)) return "NOT_FOUND";
  if (/expected .* not seen within|did not answer/.test(m)) return "TIMEOUT";
  if (/disconnected|No phone/i.test(m)) return "NO_DEVICE";
  if (/step has no action|must be|usage/i.test(m)) return "USAGE";
  return "ERROR";
}

// A controlled scroll: a slow drag (no fling), so one call moves the content
// by about `amount` of the screen height and stops. A fast swipe flings: on a
// feed it can jump several screens (or back to the top), so the post you just
// read is gone. "down" shows what is below (the finger moves up).
export function scrollGesture(nodes, dir, amount) {
  let w = 0, h = 0;
  for (const n of nodes) { if (n.b.x2 > w) w = n.b.x2; if (n.b.y2 > h) h = n.b.y2; }
  if (!w || !h) { w = 1080; h = 2340; }
  const a = Math.min(Math.max(Number(amount) || 0.45, 0.1), 0.7);
  // Drag down the left edge: media carousels and video players in feeds are
  // indented and can swallow a vertical drag that starts on them.
  const x = Math.round(w * 0.08);
  // Never drag over a text field or anything below it. A comment box sits at
  // the bottom of comment sheets, and the keyboard opens under it: a drag that
  // starts there focuses the box and the "drag" types keys ("1er 1er").
  // So the band ends above the lowest-half text field, and the drag fits in it.
  let floor = Math.round(h * 0.92);
  for (const n of nodes) if (n.edit && n.b.y1 > h * 0.35 && n.b.y1 - 24 < floor) floor = n.b.y1 - 24;
  const ceil = Math.round(h * 0.1);
  const band = Math.max(floor - ceil, 200);
  const span = Math.round(Math.min(a * h, band * 0.85));
  const mid = Math.round(ceil + band / 2);
  const top = Math.max(ceil, mid - Math.round(span / 2)), bottom = Math.min(floor, top + span);
  const ms = Math.round(500 + a * 900);
  switch (dir) {
    case "down": return { x1: x, y1: bottom, x2: x, y2: top, ms };
    case "up": return { x1: x, y1: top, x2: x, y2: bottom, ms };
    default: throw new Error(`scroll dir must be down|up (got "${dir}")`);
  }
}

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


// ── Interruptions ────────────────────────────────────────────────────────
// System and in-app prompts that pop over the screen we meant to act on
// (runtime permissions, "rate this app", notification opt-ins, update nags).
// They are the most common reason a target "isn't on screen" in real runs.
// We only ever answer them with the refusing / postponing choice, and only
// when the target we wanted is missing — never proactively.
const DIALOG_PKG = /^(com\.(google\.)?android\.permissioncontroller|com\.android\.packageinstaller|com\.samsung\.android\.permissioncontroller)/;
const DISMISS = [
  "don't allow", "don’t allow", "deny", "not now", "no thanks", "no, thanks", "later", "maybe later", "skip", "cancel",
  "ne pas autoriser", "refuser", "pas maintenant", "plus tard", "non merci", "non, merci", "ignorer", "annuler",
];
const DIALOG_HINT = /allow|autoriser|permission|notifications?|contacts|location|localisation|rate|noter|update|mise \u00e0 jour|mettre \u00e0 jour/i;

/** The button that dismisses a blocking prompt, or null. Pure: exported for tests. */
export function findInterruption(nodes) {
  const acts = interactive(nodes);
  const byName = (n) => DISMISS.includes(String(n.name || "").toLowerCase().trim());
  const sys = acts.find((n) => DIALOG_PKG.test(n.pkg) && byName(n));
  if (sys) return sys;
  // In-app prompt: a dismiss button next to a prompt-looking text, on a small screen layer.
  const hint = nodes.some((n) => DIALOG_HINT.test(n.text || n.desc));
  if (!hint) return null;
  return acts.find((n) => byName(n) && !n.edit) || null;
}

// Screen fingerprint: what a person would notice changed after a tap
// (texts, descriptions, positions). Same fingerprint = the tap did nothing.
export function screenSig(nodes) {
  let s = "";
  for (const n of nodes) s += `${n.text}|${n.desc}|${n.b.x1},${n.b.y1},${n.b.x2},${n.b.y2};`;
  return s;
}

// A person never hits the exact centre twice. Stay well inside the element
// (at most a quarter of its half-size, capped) so the tap still lands on it.
export function jitterPoint(n, rand = Math.random) {
  if (!n.b) return { x: n.cx + Math.round((rand() - 0.5) * 6), y: n.cy + Math.round((rand() - 0.5) * 6) };
  const rx = Math.min((n.b.x2 - n.b.x1) / 8, 14), ry = Math.min((n.b.y2 - n.b.y1) / 8, 10);
  return { x: Math.round(n.cx + (rand() * 2 - 1) * rx), y: Math.round(n.cy + (rand() * 2 - 1) * ry) };
}

// Pause between steps like a person reading the screen: mostly 0.3-0.9 s,
// sometimes longer. Log-normal, capped.
export function humanPause(rand = Math.random) {
  const u = Math.max(rand(), 1e-6), v = rand();
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  return Math.round(Math.min(Math.max(Math.exp(6.3 + 0.45 * z), 220), 2600));
}

const typedProbe = (t) => {
  // A stable piece of what we typed to look for on screen (fields may
  // truncate, wrap, or render emoji differently).
  const plain = String(t).replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim();
  return plain.slice(0, 16).trim();
};

/**
 * Run a plan. `call(method, params, timeoutMs)` must return the phone's reply
 * ({ok, result} or {ok:false, error}) or throw.
 * Options: human (jittered taps + reading pauses between steps), verifyTaps
 * (default true: a tap that changed nothing is retried once), verifyType
 * (default true: typed text must show up, else the step fails instead of a
 * silent no-op), dismiss (default true: a missing target first clears a
 * blocking permission/rating prompt).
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
  let woke = false;
  const human = !!opts.human;
  const verifyTaps = opts.verifyTaps !== false;
  const verifyType = opts.verifyType !== false;
  const dismiss = opts.dismiss !== false;
  const dismissed = [];
  const dump = async () => {
    for (let i = 0; i < 4; i++) {
      const r = await rpc("dump");
      const xml = typeof r === "string" ? r : (r && r.xml) || "";
      if (xml.includes("<node")) {
        cache = parseNodes(xml);
        return cache;
      }
      await sleep(150);
      if (i === 1 && !woke) { woke = true; try { await rpc("wake"); await sleep(400); } catch { /* best effort */ } }
    }
    throw new Error("empty screen (locked, off, or mid-transition) — SCREEN_LOCKED if it persists after wake: a person must unlock it");
  };
  const fresh = async () => cache || (await dump());
  const pointFor = async (target, near) => {
    if (Array.isArray(target)) return { cx: Number(target[0]), cy: Number(target[1]), name: null };
    const nodes = await fresh();
    let n = findTarget(nodes, target, near);
    if (!n && cache) n = findTarget(await dump(), target, near); // cache was stale
    for (let k = 0; !n && dismiss && k < 2; k++) {
      const d = findInterruption(cache || (await dump()));
      if (!d) break;
      await rpc("tap", { x: d.cx, y: d.cy });
      dismissed.push(d.name);
      await sleep(500);
      n = findTarget(await dump(), target, near);
    }
    if (!n) throw new Error(near ? `nothing matching "${target}" near "${near}"` : `nothing on screen matches "${target}"`);
    return n;
  };
  const check = async (exp) => {
    const deadline = Date.now() + (Number(exp.timeoutMs) || DEFAULT_EXPECT_MS);
    let first = cache;
    for (;;) {
      const nodes = first || (await dump());
      first = null;
      let app = null;
      if (exp.app) app = String((await rpc("current")) || "");
      const okText = exp.text == null || (exp.near ? hasTextNear(nodes, exp.text, exp.near, exp.within) : hasText(nodes, exp.text));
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
    let after = null;
    try {
      kind = stepKind(step);
      let note = "";
      switch (kind) {
        case "tap": {
          const n = await pointFor(step.tap, step.near);
          // Toggles are never retried, so checking them is pure cost.
          const toggle = step.retry !== true && [n.name, Array.isArray(step.tap) ? "" : step.tap].some((x) => x && String(x).length <= 24 && TOGGLE.test(String(x).trim()));
          const last = i === steps.length - 1 || /^(open|key|sleep|dwell|repeat)$/.test(Object.keys(steps[i + 1] || {})[0] || "");
          const before = verifyTaps && step.verify !== false && !step.expect && !toggle && !last && cache ? screenSig(cache) : null;
          const pt = human ? jitterPoint(n) : { x: n.cx, y: n.cy };
          await rpc("tap", pt);
          note = n.name ? `"${n.name}" (${pt.x},${pt.y})` : `(${pt.x},${pt.y})`;
          if (before != null) {
            // Did anything happen? Look twice (animations, slow apps) before retrying once.
            let same = true;
            for (let k = 0; k < 2 && same; k++) { if (k) await sleep(400); after = await dump(); same = screenSig(after) === before; }
            if (same && step.retry !== false) {
              await rpc("tap", human ? jitterPoint(n) : { x: n.cx, y: n.cy }); after = null; note += " (retried: first tap changed nothing)";
            } else if (same) note += " (screen unchanged; toggle not retried)";
          }
          break;
        }
        case "press": {
          const n = await pointFor(step.press, step.near);
          await rpc("press", { x: n.cx, y: n.cy, ms: Number(step.ms) || 700 });
          note = `(${n.cx},${n.cy})`;
          break;
        }
        case "type": {
          if (step.into != null) {
            const n = await pointFor(step.into, step.near);
            await rpc("tap", human ? jitterPoint(n) : { x: n.cx, y: n.cy });
            // A reply box can still hold an old draft: start clean unless told
            // not to. Read it first (this dump also lets focus land): an empty
            // box or a reply's own "@user " prefix is left alone.
            if (step.clear !== false) {
              const box = (await dump()).filter((x) => x.edit).sort((a, b) => Math.hypot(a.cx - n.cx, a.cy - n.cy) - Math.hypot(b.cx - n.cx, b.cy - n.cy))[0];
              const cur = box ? box.text : "";
              if (cur && !/^@\S+\s*$/.test(cur)) { try { await rpc("clear"); } catch { /* older phones: append */ } }
            } else await sleep(200);
          }
          await rpc("type", { text: String(step.type) });
          note = `"${String(step.type).slice(0, 40)}"`;
          const probe = verifyType && !step.expect ? typedProbe(step.type) : "";
          if (probe.length >= 3) {
            // Some fields (React/web editors) show nothing or ignore
            // accessibility text: fail here, not later as a "sent" that never was.
            let seen = false;
            for (let k = 0; k < 3 && !seen; k++) {
              if (k) await sleep(300);
              const nodes = (after = await dump());
              seen = nodes.some((x) => !x.password && x.text && x.text.replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").includes(probe)) || nodes.some((x) => x.password);
            }
            if (!seen) throw new Error(`typed text did not appear in the field ("${probe}…"); this field ignores accessibility input — try tapping it first, or another input path`);
          }
          break;
        }
        case "key":
          await rpc("key", { name: String(step.key).toUpperCase() });
          break;
        case "swipe":
          await rpc("swipe", { dir: String(step.swipe) });
          break;
        case "scroll": {
          const g = scrollGesture(await fresh(), String(step.scroll), step.amount);
          await rpc("swipe", g, g.ms + 4000);
          await sleep(120); // let the list settle before the next read
          note = `${step.scroll} ${Math.abs(g.y2 - g.y1)}px`;
          break;
        }
        case "scrollTo": {
          // Scroll (no fling) until the text is on screen, up to `max` moves.
          const dir = String(step.dir || "down");
          const max = Math.min(Number(step.max) || 8, 30);
          let moves = 0;
          let nodes = await dump();
          while (!hasText(nodes, step.scrollTo)) {
            if (moves >= max) throw new Error(`"${step.scrollTo}" not found after ${max} scroll(s) ${dir}`);
            const g = scrollGesture(nodes, dir, step.amount);
            await rpc("swipe", g, g.ms + 4000);
            await sleep(250);
            moves++;
            nodes = await dump();
          }
          note = `found after ${moves} scroll(s)`;
          break;
        }
        case "open":
          await rpc("open", { target: String(step.open) });
          break;
        case "wake":
          await rpc("wake");
          break;
        case "sleep":
          await sleep(Math.min(Number(step.sleep) || 0, 10000));
          break;
        case "dwell": {
          // Watch like a person: a random time in [min,max] ms (default 5-15 s), capped at 60 s.
          const [lo, hi] = Array.isArray(step.dwell) ? step.dwell.map(Number) : [Number(step.dwell) || 5000, Number(step.dwell) || 15000];
          const ms = Math.min(Math.round(lo + Math.random() * Math.max(hi - lo, 0)), 60000);
          await sleep(ms);
          note = `${ms}ms`;
          break;
        }
        case "repeat": {
          // {repeat: N, steps:[…]}: run the inner plan N times (≤ 50), stop at the first failure.
          const times = Math.min(Math.max(Number(step.repeat) || 1, 1), 50);
          let okN = 0;
          const errs = [];
          const cap = Date.now() + Math.min(Number(step.maxMs) || 600000, 600000);
          for (let k = 0; k < times; k++) {
            if (Date.now() > cap) { errs.push(`stopped after ${k} rounds: 10 min cap`); break; }
            const r = await runPlan(call, step.steps || [], { ...opts, screenOnFail: false });
            if (r.ok) { okN++; continue; }
            errs.push(`#${k + 1}: ${r.error}`);
            if (!step.continueOnFail) throw new Error(`repeat ${k + 1}/${times}: ${r.error}`);
          }
          note = `${okN}x${errs.length ? `, ${errs.length} failed (${errs.slice(0, 3).join("; ")})` : ""}`;
          break;
        }
        default:
          break; // wait / gone are pure checks
      }
      if (kind !== "wait" && kind !== "gone" && kind !== "scrollTo") cache = after; // a verify dump is the fresh screen; otherwise re-read
      if (kind === "wait" || kind === "gone") cache = null; // a check always reads the live screen
      const exp = normExpect(step, kind);
      if (exp) await check(exp);
      if (dismissed.length) note = `${note ? note + " " : ""}(dismissed prompt: ${dismissed.splice(0).join(", ")})`;
      results.push({ i, do: kind, ok: true, ms: Date.now() - s0, ...(note ? { note } : {}) });
      if (human && i < steps.length - 1 && kind !== "sleep") await sleep(humanPause());
    } catch (e) {
      results.push({ i, do: kind, ok: false, ms: Date.now() - s0, error: e.message, code: errorCode(e.message) });
      let screen = null;
      if (opts.screenOnFail !== false) {
        try {
          const nodes = await dump();
          let app = null;
          try { app = await rpc("current"); } catch { /* optional */ }
          screen = compactScreen(nodes, app);
        } catch { /* screen is a bonus */ }
      }
      return { ok: false, ran: i, failedAt: i, error: e.message, code: errorCode(e.message), step, steps: results, screen, totalMs: Date.now() - t0 };
    }
  }
  return { ok: true, ran: steps.length, steps: results, totalMs: Date.now() - t0 };
}
