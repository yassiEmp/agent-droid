// lib.mjs — functions powering the `agent-droid` CLI (agent-friendly Android driver).
//
// Design mirrors agent-browser: snapshot the accessibility tree into ref-tagged
// interactive elements, then act on refs. The reliability win over raw adb is
// IDENTITY-BASED re-resolution: a ref remembers a node's text/desc/class, and
// every act() re-dumps the tree and re-finds that node's CURRENT bounds — so a
// soft-keyboard layout shift or a hot-reload reflow can't make a tap miss.
//
// Two transports share this one engine:
//   - adb (default, also used for remote adb over Tailscale: the device is just
//     an `ip:port` serial), and
//   - link (remote mode): the agent-droid Link companion app on the phone keeps
//     an outbound WebSocket to `agent-droid relay`; every primitive below is
//     forwarded to it. The phone emits the SAME hierarchy XML schema as
//     uiautomator, so the ref model / parser never changes per transport.
// Every exported function is async so both transports share one call surface.

import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { isEditClass } from "./jev-core.mjs";

const VENDOR = join(dirname(fileURLToPath(import.meta.url)), "vendor");
const DUMPER_APP = join(VENDOR, "droid-dumper-app.apk");
const DUMPER_TEST = join(VENDOR, "droid-dumper-test.apk");
// Instrumentation that calls UiDevice.dumpWindowHierarchy with waitForIdle=0,
// returning the hierarchy XML in a status Bundle. Animation-proof, unlike the
// legacy `uiautomator dump` (which fails "could not get idle state" on screens
// that never idle). Built from the `dumper/` project, vendored here.
const DUMPER_PACKAGE = "dev.agentdroid.dumper";
const DUMPER_INSTRUMENTATION = `${DUMPER_PACKAGE}.test/androidx.test.runner.AndroidJUnitRunner`;
const DUMPER_CLASS = `${DUMPER_PACKAGE}.DumpTest#dump`;
const DUMP_BEGIN = "<<<DROID_DUMP_BEGIN>>>";
const DUMP_END = "<<<DROID_DUMP_END>>>";

// Default logcat tag for the `logs` command. React Native apps log under
// `ReactNativeJS`; override per-call with `logs --tag <TAG>` (or `*` for all).
const DEFAULT_LOG_TAG = "ReactNativeJS";

// Remote "link" transport (set by the CLI with useLink). null = plain adb.
let LINK = null;
export function useLink(link) {
  LINK = link;
}
export const isLink = () => LINK !== null;

const KEYS = {
  BACK: 4,
  HOME: 3,
  ENTER: 66,
  TAB: 61,
  DEL: 67,
  MOVE_END: 123,
  ESCAPE: 111,
  SEARCH: 84,
};

function adbRaw(serial, args) {
  const base = serial ? ["-s", serial] : [];
  return execFileSync("adb", [...base, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    // Ignore child stderr: uiautomator prints "could not get idle state" there on
    // animated screens; we handle that via empty-hierarchy detection, not noise.
    stdio: ["ignore", "pipe", "ignore"],
  });
}

export async function pickDevice(explicit) {
  if (LINK) return LINK.pickDevice(explicit);
  const out = execFileSync("adb", ["devices"], { encoding: "utf8" });
  const devices = out
    .split("\n")
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l.endsWith("\tdevice"))
    .map((l) => l.split("\t")[0]);
  if (explicit) {
    // Validate the explicit serial so a typo gives a clean message instead of a
    // raw `adb -s NOPE …` failure later.
    if (!devices.includes(explicit)) {
      throw new Error(`Unknown serial "${explicit}" (not in \`adb devices\`: ${devices.join(", ") || "none"}).`);
    }
    return explicit;
  }
  if (devices.length === 0) throw new Error("No adb device connected (`adb devices` is empty).");
  return devices[0];
}

const cachePath = (serial) =>
  join(tmpdir(), `droid-refs-${String(serial || "default").replace(/[^\w.-]/g, "_")}.json`);

export function parseBounds(b) {
  const m = b.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
  if (!m) return null;
  const [, x1, y1, x2, y2] = m.map(Number);
  return { x1, y1, x2, y2, cx: Math.round((x1 + x2) / 2), cy: Math.round((y1 + y2) / 2) };
}

function dumpOnce(serial) {
  // `/dev/tty` streams XML to stdout; strip the trailing status line.
  const raw = adbRaw(serial, ["exec-out", "uiautomator", "dump", "/dev/tty"]);
  return raw.replace(/UI hierch?ary dumped to:.*$/m, "");
}

function dumpViaFile(serial) {
  // More robust than /dev/tty when the window isn't idle: write to a file, cat it.
  adbRaw(serial, ["shell", "uiautomator", "dump", "/sdcard/droid-dump.xml"]);
  return adbRaw(serial, ["shell", "cat", "/sdcard/droid-dump.xml"]);
}

export async function hasDumper(serial) {
  if (LINK) return true; // the Link app reads the tree itself; no dumper needed
  try {
    const out = adbRaw(serial, ["shell", "pm", "list", "instrumentation"]);
    return out.includes(`${DUMPER_PACKAGE}.test/`);
  } catch {
    return false;
  }
}

export async function installDumper(serial) {
  if (LINK) return true;
  if (!existsSync(DUMPER_TEST) || !existsSync(DUMPER_APP)) {
    throw new Error(
      `Dumper APKs not vendored at ${VENDOR}. Rebuild from skills/droid/dumper ` +
        `(./gradlew :app:assembleDebug :app:assembleDebugAndroidTest) and copy the APKs.`,
    );
  }
  // App must exist before its instrumentation can target it.
  execFileSync("adb", ["-s", serial, "install", "-r", DUMPER_APP], { stdio: "ignore" });
  execFileSync("adb", ["-s", serial, "install", "-r", DUMPER_TEST], { stdio: "ignore" });
  return hasDumperSync(serial);
}

function hasDumperSync(serial) {
  try {
    const out = adbRaw(serial, ["shell", "pm", "list", "instrumentation"]);
    return out.includes(`${DUMPER_PACKAGE}.test/`);
  } catch {
    return false;
  }
}

function dumpViaInstrumentation(serial) {
  // Primary transport: animation-proof. Returns "" if the dumper isn't
  // installed so dumpXml can fall through to the legacy transports.
  if (!hasDumperSync(serial)) return "";
  const out = adbRaw(serial, [
    "shell",
    "am",
    "instrument",
    "-w",
    "-r",
    "-e",
    "class",
    DUMPER_CLASS,
    DUMPER_INSTRUMENTATION,
  ]);
  const start = out.indexOf(DUMP_BEGIN);
  const end = out.indexOf(DUMP_END);
  if (start === -1 || end === -1) return "";
  return out.slice(start + DUMP_BEGIN.length, end);
}

export async function dumpXml(serial) {
  if (LINK) return LINK.dumpXml(serial);
  // Instrumentation dumper first (works mid-animation); then the legacy
  // uiautomator transports, which silently return empty when the UI isn't idle
  // (Fast Refresh, transitions). Retry across all three before giving up.
  for (let i = 0; i < 4; i++) {
    for (const fn of [dumpViaInstrumentation, dumpOnce, dumpViaFile]) {
      try {
        const xml = fn(serial);
        if (xml.includes("<node")) return xml;
      } catch {
        /* try next transport */
      }
    }
    execFileSync("adb", ["-s", serial, "shell", "sleep", "0.5"]);
  }
  const err = new Error(
    "No hierarchy after retries (UI may be mid-animation). Install the dumper " +
      "with `droid setup` for animation-proof snapshots, or use screenshot + coordinate taps.",
  );
  err.code = "UI_ANIMATED";
  throw err;
}

// Both uiautomator and the Link app XML-escape attribute values; decode them so
// names read "Network & internet" (and text targeting matches what's on screen).
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function unescapeXml(v) {
  return v.indexOf("&") === -1
    ? v
    : v.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) =>
        e[0] === "#"
          ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
          : ENTITIES[e.toLowerCase()],
      );
}

export function allNodes(xml) {
  const nodes = [];
  for (const tag of xml.match(/<node\b[^>]*>/g) || []) {
    const attrs = {};
    for (const [, k, v] of tag.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[k] = unescapeXml(v);
    const bounds = parseBounds(attrs.bounds || "");
    if (!bounds) continue;
    nodes.push({ ...attrs, bounds });
  }
  return nodes;
}

function isInteractive(n) {
  return (
    n.clickable === "true" ||
    n["long-clickable"] === "true" ||
    n.scrollable === "true" ||
    isEditClass(n.class)
  );
}

function label(n) {
  if (isEditClass(n.class)) return "input";
  if (n.scrollable === "true") return "scroll";
  if (n.checkable === "true") return "toggle";
  return "button";
}

// Best human-readable name: own text/desc, else the first descendant's text or
// desc. Jetpack Compose apps (X, Gmail, Play Store) put an icon button's label
// on a child's content-desc, not on the clickable node: "Like", "Reply",
// "Explore". Reading only descendant text named those buttons after their
// counters ("122") or left them blank. Same rule as jev-core's nameOf.
export function nameFor(n, all) {
  const own = (n.content_desc || n["content-desc"] || n.text || "").trim();
  if (own) return own;
  // Real descendants come right after their parent in document order; search
  // there first so an overlay (a floating "Post" button) isn't named after
  // whatever lies geometrically under it in an earlier layer ("Bookmark").
  const at = all.indexOf(n);
  const inside = [...all.slice(at + 1), ...all.slice(0, Math.max(at, 0))].find(
    (c) =>
      c !== n &&
      ((c.text || "").trim() || (c["content-desc"] || "").trim()) &&
      c.bounds.x1 >= n.bounds.x1 &&
      c.bounds.x2 <= n.bounds.x2 &&
      c.bounds.y1 >= n.bounds.y1 &&
      c.bounds.y2 <= n.bounds.y2,
  );
  return inside ? ((inside.text || "").trim() || (inside["content-desc"] || "").trim()) : "";
}

export async function snapshot(serial) {
  // Self-heal: if the only reason the dump failed is a never-idle animation and
  // the animation-proof dumper isn't installed yet, install it and retry once.
  let xml;
  try {
    xml = await dumpXml(serial);
  } catch (e) {
    if (e.code === "UI_ANIMATED" && !(await hasDumper(serial))) {
      await installDumper(serial);
      xml = await dumpXml(serial);
    } else throw e;
  }
  // Right after an app opens, its window can already show text while the
  // rows aren't marked clickable yet (the accessibility tree is still being
  // filled in). A dump taken in that gap has text but zero interactive
  // elements. Give the screen a moment to settle and read again.
  let refs = refsFromXml(serial, xml);
  for (let i = 0; i < 4 && refs.length === 0 && /\stext="[^"]+"/.test(xml); i++) {
    await new Promise((r) => setTimeout(r, 250));
    xml = await dumpXml(serial);
    refs = refsFromXml(serial, xml);
  }
  if (refs.length === 0 && process.env.AGENT_DROID_DEBUG_XML) writeFileSync(process.env.AGENT_DROID_DEBUG_XML, xml);
  return refs;
}

// Pure: hierarchy XML → ref list (+ writes the per-device ref cache).
export function refsFromXml(serial, xml) {
  const all = allNodes(xml);
  const refs = [];
  for (const n of all) {
    if (!isInteractive(n)) continue;
    const name = nameFor(n, all);
    refs.push({
      ref: `e${refs.length + 1}`,
      type: label(n),
      name,
      sig: {
        desc: (n["content-desc"] || "").trim(),
        text: (n.text || "").trim(),
        class: n.class || "",
        password: n.password === "true",
      },
      cx: n.bounds.cx,
      cy: n.bounds.cy,
      bounds: n.bounds,
    });
  }
  writeFileSync(cachePath(serial), JSON.stringify({ refs }, null, 0));
  return refs;
}

async function loadRef(serial, ref) {
  // Self-heal: auto-snapshot if there's no cache yet, so `tap @e3` works even
  // when the agent skipped an explicit `snapshot`.
  if (!existsSync(cachePath(serial))) await snapshot(serial);
  const { refs } = JSON.parse(readFileSync(cachePath(serial), "utf8"));
  const found = refs.find((r) => r.ref === ref || r.ref === ref.replace(/^@/, ""));
  if (!found) throw new Error(`Unknown ref ${ref} — re-run \`droid snapshot\`.`);
  return found;
}

// Resolve a target by its visible text instead of a @ref: take a fresh
// snapshot and pick the interactive element whose name contains the query
// (case-insensitive). Lets an agent act in one call without the
// snapshot→read→pick-ref→act round-trip. Prefers the most specific (shortest)
// matching name when several match.
export async function resolveByText(serial, query, near) {
  if (near) {
    const { parseNodes, findNear } = await import("./jev-core.mjs");
    const nodes = parseNodes(await dumpXml(serial));
    const n = findNear(nodes, query, near);
    if (!n) throw new Error(`No element matching "${query}" near "${near}". Run \`droid read\` to see the screen.`);
    return { cx: n.cx, cy: n.cy, stale: false, name: n.name };
  }
  const refs = await snapshot(serial);
  const q = query.toLowerCase();
  const matches = refs.filter((r) => (r.name || "").toLowerCase().includes(q));
  if (matches.length === 0) {
    // Plain text (a post body, a caption) isn't in the ref list: tap it the way
    // Jev does, on its smallest clickable ancestor, else on the text itself.
    const { parseNodes, findTarget } = await import("./jev-core.mjs");
    const n = findTarget(parseNodes(await dumpXml(serial)), query);
    if (n) return { cx: n.cx, cy: n.cy, stale: false, name: n.name };
    throw new Error(`No element matching "${query}". Run \`droid read\` or \`droid snapshot\` to see what's on screen.`);
  }
  m0Sort(matches, q);
  const m = matches[0];
  return { cx: m.cx, cy: m.cy, stale: false, ref: m.ref, name: m.name };
}

// Rank text matches so a tap lands on the element itself, not on a container
// that only inherited the name from its first child. A scroll list named after
// its first row ("Network & internet") would otherwise tie with the real row,
// and tapping the list's centre hits whatever row sits in the middle (that was
// the flaky e2e failure on master). Order: real buttons/inputs before scroll
// containers; exact before partial; own text/desc before inherited names;
// then the shortest name.
export function m0Sort(matches, query) {
  const own = (r) => !!(r.sig && (r.sig.text || r.sig.desc));
  const q = String(query || "").toLowerCase();
  const exact = (r) => (r.name || "").toLowerCase() === q;
  matches.sort(
    (a, b) =>
      (a.type === "scroll") - (b.type === "scroll") ||
      exact(b) - exact(a) ||
      own(b) - own(a) ||
      (a.name || "").length - (b.name || "").length,
  );
  return matches;
}

// Re-dump and re-find the ref's node by identity; return its CURRENT center.
async function resolveLive(serial, refObj) {
  return matchLive(allNodes(await dumpXml(serial)), refObj);
}

// Pure: find a ref's node in a fresh node list by identity.
export function matchLive(all, refObj) {
  const sig = refObj.sig;
  const candidates = all.filter(
    (n) =>
      (n.class || "") === sig.class &&
      (n["content-desc"] || "").trim() === sig.desc &&
      // EditText text mutates as you type — match those on desc+class only.
      (isEditClass(sig.class) || (n.text || "").trim() === sig.text),
  );
  if (candidates.length === 0) return { cx: refObj.cx, cy: refObj.cy, stale: true };
  // If several match, pick the one closest to where it was.
  candidates.sort(
    (a, b) =>
      Math.hypot(a.bounds.cx - refObj.cx, a.bounds.cy - refObj.cy) -
      Math.hypot(b.bounds.cx - refObj.cx, b.bounds.cy - refObj.cy),
  );
  const c = candidates[0].bounds;
  return { cx: c.cx, cy: c.cy, stale: false };
}

export async function readText(serial) {
  const { parseNodes, readScreen } = await import("./jev-core.mjs");
  return readScreen(parseNodes(await dumpXml(serial)));
}

export async function targetFor(serial, refOrXY, near) {
  // `tap X Y` — two integer args → raw coordinates.
  if (refOrXY.length === 2 && refOrXY.every((v) => /^\d+$/.test(v))) {
    return { cx: Number(refOrXY[0]), cy: Number(refOrXY[1]), stale: false };
  }
  const a = refOrXY[0];
  // `tap @e3` / `tap e3` — a ref → re-resolve its live bounds by identity.
  if (/^@?e\d+$/.test(a)) {
    const refObj = await loadRef(serial, a);
    return { ...(await resolveLive(serial, refObj)), ref: refObj.ref, name: refObj.name };
  }
  // `tap "Sign In"` — anything else is a visible-text query.
  return resolveByText(serial, refOrXY.join(" "), near);
}

export async function tap(serial, target) {
  if (LINK) return LINK.call(serial, "tap", { x: target.cx, y: target.cy });
  adbRaw(serial, ["shell", "input", "tap", String(target.cx), String(target.cy)]);
}

export async function clearFocused(serial, approxLen = 60) {
  if (LINK) return LINK.call(serial, "clear");
  // Move to end, then a single batched keyevent of N deletes (one adb round-trip).
  const dels = Array(approxLen).fill(KEYS.DEL);
  adbRaw(serial, ["shell", "input", "keyevent", String(KEYS.MOVE_END), ...dels.map(String)]);
}

// Social apps get human typing: key by key, ~10-15 s per comment, uneven
// rhythm with micro-pauses. Everywhere else text is pasted at once.
export const SOCIAL_APPS = [
  "com.instagram.android", "com.instagram.barcelona", // Threads
  "com.twitter.android", "com.zhiliaoapp.musically", "com.ss.android.ugc.trill", // X, TikTok
  "com.facebook.katana", "com.facebook.lite", "com.linkedin.android", "com.reddit.frontpage",
  "com.snapchat.android", "com.pinterest", "com.google.android.youtube", "tv.twitch.android.app",
  "org.telegram.messenger", "com.discord", "com.bsky.app",
];
export function isSocialApp(focus) {
  const pkg = String(focus || "").split("/")[0];
  return SOCIAL_APPS.some((p) => pkg === p || pkg.startsWith(p + "."));
}

/** When each character lands, in ms from the start. Total 10-15 s for a
 *  typical comment (scaled down for short text, never under ~70 ms a char);
 *  longer gaps after spaces and punctuation, and a few "thinking" pauses. */
export function typingPlan(text, rand = Math.random) {
  const chars = [...text];
  const w = chars.map((c, i) => {
    let x = 0.6 + rand() * 0.8;
    if (c === " ") x *= 1.4;
    if (/[.,!?;:]/.test(chars[i - 1] || "")) x *= 2.5;
    if (rand() < 0.04) x += 4 + rand() * 6; // micro-pause: 0.4-1.2 s
    return x;
  });
  const sum = w.reduce((a, b) => a + b, 0);
  const total = Math.max(chars.length * 70, Math.min(10000 + rand() * 5000, chars.length * 220));
  let t = 0;
  return chars.map((c, i) => ({ c, at: Math.round((t += (w[i] / sum) * total)) }));
}

async function humanType(serial, text) {
  const plan = typingPlan(text);
  const t0 = Date.now();
  // Each call to the phone takes ~100-200 ms over the relay: when the round
  // trip falls behind the plan, the keys that are due go together (a fast
  // burst), so the whole comment still lands in 10-15 s.
  for (let i = 0; i < plan.length; ) {
    const wait = t0 + plan[i].at - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    let j = i + 1;
    while (j < plan.length && t0 + plan[j].at <= Date.now() && j - i < 4) j++;
    await LINK.call(serial, "type", { text: plan.slice(i, j).map((x) => x.c).join("") });
    i = j;
  }
  return { human: true, ms: Date.now() - t0 };
}

export async function typeText(serial, text) {
  // Link sets the text through accessibility, so any Unicode (accents, emoji) works.
  if (LINK) {
    const env = process.env.AGENT_DROID_HUMAN_TYPING;
    const human = env === "1" || (env !== "0" && text.length > 1 && isSocialApp(await currentFocus(serial)));
    return human ? humanType(serial, text) : LINK.call(serial, "type", { text });
  }
  // adb `input text` treats spaces specially → encode as %s. Args are passed
  // argv-style (no shell), so no further quoting needed for ASCII payloads.
  adbRaw(serial, ["shell", "input", "text", text.replace(/ /g, "%s")]);
}

export async function key(serial, name) {
  if (LINK) return LINK.call(serial, "key", { name: String(name).toUpperCase() });
  const code = KEYS[name.toUpperCase()] ?? Number(name);
  if (!Number.isFinite(code)) throw new Error(`Unknown key: ${name}`);
  adbRaw(serial, ["shell", "input", "keyevent", String(code)]);
}

export async function swipe(serial, dir) {
  // Link computes the gesture from the phone's real screen size.
  if (LINK) {
    if (!["up", "down", "left", "right"].includes(dir)) throw new Error(`swipe dir must be up|down|left|right`);
    return LINK.call(serial, "swipe", { dir });
  }
  const moves = {
    up: [700, 1800, 700, 600],
    down: [700, 600, 700, 1800],
    left: [1100, 1200, 200, 1200],
    right: [200, 1200, 1100, 1200],
  };
  const m = moves[dir];
  if (!m) throw new Error(`swipe dir must be up|down|left|right`);
  adbRaw(serial, ["shell", "input", "swipe", ...m.map(String), "300"]);
}

// Controlled scroll (no fling), see jev-core scrollGesture.
export async function scroll(serial, dir, amount) {
  const { parseNodes, scrollGesture } = await import("./jev-core.mjs");
  const g = scrollGesture(parseNodes(await dumpXml(serial)), dir, amount);
  if (LINK) return LINK.call(serial, "swipe", g);
  adbRaw(serial, ["shell", "input", "swipe", String(g.x1), String(g.y1), String(g.x2), String(g.y2), String(g.ms)]);
}

export async function currentFocus(serial) {
  if (LINK) return (await LINK.call(serial, "current")) || "unknown";
  const out = adbRaw(serial, ["shell", "dumpsys", "window"]);
  const m = out.match(/mCurrentFocus=Window\{[^}]*\s+([^\s}]+)\}/);
  return m ? m[1] : "unknown";
}

// Fast screenshots: a .jpg/.jpeg file name asks the phone for a small JPEG
// (720 px wide, ~120 KB) instead of a full-size PNG (~1 MB): about 5x faster
// over the relay and plenty for a model to read. .png keeps full quality.
export function shotParams(file, { width, quality } = {}) {
  const jpeg = /\.jpe?g$/i.test(String(file));
  if (!jpeg) return { format: "png", ...(width ? { maxWidth: width } : {}) };
  return { format: "jpeg", maxWidth: width || 720, quality: quality || 70 };
}

export async function screenshot(serial, file, opts = {}) {
  if (LINK) {
    const r = await LINK.call(serial, "screenshot", shotParams(file, opts));
    writeFileSync(file, Buffer.from(r.data, "base64"));
    return file;
  }
  const png = execFileSync("adb", ["-s", serial, "exec-out", "screencap", "-p"], {
    maxBuffer: 64 * 1024 * 1024,
  });
  writeFileSync(file, png);
  return file;
}

/** What the phone is playing (app audio, not the mic), as a WAV file. Works
 *  at any volume, muted included; the volume is never touched. Link mode only. */
export async function listen(serial, file, ms = 3000) {
  if (!LINK) throw new Error("audio capture needs the Link app (remote link mode)");
  const r = await LINK.call(serial, "audio", { ms }, ms + 25000);
  writeFileSync(file, Buffer.from(r.wav, "base64"));
  return { file, ms: r.ms, peak: r.peak, silent: r.peak < 200 };
}

export async function waitFor(serial, needle, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  const want = needle.toLowerCase();
  while (Date.now() < deadline) {
    const xml = await dumpXml(serial);
    if (xml.toLowerCase().includes(want)) return true;
    await new Promise((r) => setTimeout(r, 600));
  }
  return false;
}

export async function devicesList() {
  if (LINK) return LINK.devicesList();
  return execFileSync("adb", ["devices"], { encoding: "utf8" }).trim();
}

// App logcat — animation-proof, unlike uiautomator. `tag` selects the logcat
// tag (default ReactNativeJS for RN apps; pass "*" for all tags). Optional
// regex `filter` and `tail` count.
export async function readLogs(serial, { tag = DEFAULT_LOG_TAG, filter, tail = 40 } = {}) {
  if (LINK) {
    throw new Error(
      "`logs` needs adb (Android only lets the shell read logcat). Use remote adb: --remote adb://<phone-ip>:5555",
    );
  }
  const out = adbRaw(serial, ["logcat", "-d", "-s", `${tag}:*`]);
  let lines = out.split("\n").filter(Boolean);
  if (filter) {
    const re = new RegExp(filter, "i");
    lines = lines.filter((l) => re.test(l));
  }
  return lines.slice(-tail).join("\n");
}

// Open an app by package name, or any URL / deep link. Works on both transports.
export async function openTarget(serial, target) {
  if (LINK) return LINK.call(serial, "open", { target });
  if (/^[a-z][\w+.-]*:/i.test(target)) {
    adbRaw(serial, ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", target]);
  } else {
    adbRaw(serial, ["shell", "monkey", "-p", target, "-c", "android.intent.category.LAUNCHER", "1"]);
  }
}

// Turn the screen on (it can't unlock a PIN/pattern — that's the human's job).
export async function wake(serial) {
  if (LINK) return LINK.call(serial, "wake");
  adbRaw(serial, ["shell", "input", "keyevent", "224"]); // KEYCODE_WAKEUP
}

// Device facts (model, Android version, screen size, battery) for `doctor`.
// Jev: run a plan (see jev-core.mjs). Link mode runs it on the relay, next to
// the phone; adb modes run it here with the same engine.
export async function runJev(serial, steps, opts = {}) {
  if (LINK) return LINK.batch(serial, steps, opts);
  const { runPlan } = await import("./jev-core.mjs");
  const call = async (m, p = {}) => {
    switch (m) {
      case "dump": return { ok: true, result: await dumpXml(serial) };
      case "tap": await tap(serial, { cx: p.x, cy: p.y }); break;
      case "press": adbRaw(serial, ["shell", "input", "swipe", String(p.x), String(p.y), String(p.x), String(p.y), String(p.ms || 700)]); break;
      case "type": await typeText(serial, p.text); break;
      case "key": await key(serial, p.name); break;
      case "swipe": p.x1 != null ? adbRaw(serial, ["shell", "input", "swipe", String(p.x1), String(p.y1), String(p.x2), String(p.y2), String(p.ms || 300)]) : await swipe(serial, p.dir); break;
      case "open": await openTarget(serial, p.target); break;
      case "wake": await wake(serial); break;
      case "clear": await clearFocused(serial); break;
      case "current": return { ok: true, result: await currentFocus(serial) };
      default: throw new Error(`unknown step method ${m}`);
    }
    return { ok: true, result: null };
  };
  return runPlan(call, steps, opts);
}

export async function deviceInfo(serial) {
  if (LINK) return LINK.call(serial, "info");
  const prop = (k) => adbRaw(serial, ["shell", "getprop", k]).trim();
  return { model: prop("ro.product.model"), android: prop("ro.build.version.release"), sdk: Number(prop("ro.build.version.sdk")) };
}
