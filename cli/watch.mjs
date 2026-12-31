// watch.mjs — see a video the way a person scrolling does, and keep a record.
//
// `watch`    frames over time from the live screen + the screen text at each
//            frame. The reasoning model looks at the first 2–3 s to decide if
//            a reel is on topic, and only keeps watching when it is.
// `comments` opens the comment sheet and pages through it, a frame + text per
//            page. Instagram draws comment bodies itself (they're not in the
//            accessibility tree), so the frames are what the model reads.
// `log`      appends one decision to a JSONL dataset (for a future commenting
//            model): what was seen, the verdict, comments read, the comment
//            written. `log --outcome` records the likes/replies it got later.
//
// Frames come from the accessibility screenshot API (Android 11+): no reel is
// downloaded, nothing is recorded to the phone. Android allows about one
// capture per second, so "a few frames in 2–3 s" means 2–3 frames.
// No audio: the accessibility API has none. Burned-in subtitles and Instagram's
// auto-captions (when on) show up in the frames.

import { mkdirSync, writeFileSync, appendFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { screenshot, readText, scroll as scrollBy, tap as tapAt, dumpXml, listen } from "./lib.mjs";
import { parseNodes, findTarget } from "./jev-core.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DATA_DIR = process.env.AGENT_DROID_DATA || join(homedir(), ".agent-droid");
export const DATASET = join(DATA_DIR, "dataset", "decisions.jsonl");

const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

// Text worth keeping from a frame: drop the app chrome every reel repeats.
const CHROME = /^(Back|Like|Comment|Share|Save|Repost|More|Tune|Create a reel|Home|Reels|Search and explore|Profile|Seekbar|Add comment…|View likes|Translate with AI|Assistant menu)$/;
const keepText = (lines) => lines.filter((l) => !CHROME.test(l.text)).map((l) => l.text);

/** Speech to text. ElevenLabs Scribe (ELEVENLABS_API_KEY) or OpenAI
 *  (OPENAI_API_KEY, whisper-1). Returns null when no key is set. */
export async function transcribe(file) {
  const audio = new Blob([readFileSync(file)], { type: "audio/wav" });
  if (process.env.ELEVENLABS_API_KEY) {
    const f = new FormData();
    f.append("model_id", "scribe_v1");
    f.append("file", audio, "audio.wav");
    f.append("tag_audio_events", "true");
    const r = await fetch("https://api.elevenlabs.io/v1/speech-to-text", { method: "POST", headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY }, body: f });
    if (!r.ok) throw new Error(`transcription failed: ${r.status} ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    return { text: (j.text || "").trim(), language: j.language_code, provider: "elevenlabs" };
  }
  if (process.env.OPENAI_API_KEY) {
    const f = new FormData();
    f.append("model", "whisper-1");
    f.append("file", audio, "audio.wav");
    const r = await fetch("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: f });
    if (!r.ok) throw new Error(`transcription failed: ${r.status} ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    return { text: (j.text || "").trim(), provider: "openai" };
  }
  // No key: local faster-whisper (pip install faster-whisper), if present.
  const { spawnSync } = await import("node:child_process");
  const py = spawnSync("python3", [new URL("./transcribe.py", import.meta.url).pathname, file, process.env.AGENT_DROID_WHISPER || "small"], { encoding: "utf8", timeout: 180000 });
  if (py.status === 0) {
    const j = JSON.parse(py.stdout.trim().split("\n").pop());
    return { text: j.text, language: j.language, speech: j.speech, provider: "faster-whisper" };
  }
  if (/No module named/.test(py.stderr || "")) return null;
  throw new Error(`local transcription failed: ${(py.stderr || "").trim().split("\n").pop()}`);
}

/** Frames over `seconds`, one every `everyMs` (Android caps it near 1/s).
 *  audio: also record what the phone plays over the same seconds and
 *  transcribe it (the volume is never changed; muted works). */
export async function watch(serial, { seconds = 3, everyMs = 1000, dir, width = 540, audio = false } = {}) {
  dir = dir || join(DATA_DIR, "watch", stamp());
  mkdirSync(dir, { recursive: true });
  const heard = audio
    ? listen(serial, join(dir, "audio.wav"), Math.round(seconds * 1000))
        .then(async (a) => ({ ...a, transcript: a.silent ? null : await transcribe(a.file).catch((e) => ({ error: e.message })) }))
        .catch((e) => ({ error: e.message }))
    : null;
  const t0 = Date.now();
  const frames = [];
  for (let i = 0; Date.now() - t0 < seconds * 1000 || i === 0; i++) {
    const at = Date.now() - t0;
    const file = join(dir, `frame-${String(i).padStart(2, "0")}.jpg`);
    const [shot, text] = await Promise.allSettled([screenshot(serial, file, { width }), readText(serial)]);
    frames.push({
      i, atMs: at, file: shot.status === "fulfilled" ? file : null,
      error: shot.status === "rejected" ? String(shot.reason?.message || shot.reason) : undefined,
      text: text.status === "fulfilled" ? keepText(text.value) : [],
    });
    const next = t0 + (i + 1) * everyMs;
    if (next > Date.now()) await sleep(next - Date.now());
  }
  const out = { dir, ms: Date.now() - t0, frames };
  if (heard) { out.audio = await heard; out.ms = Date.now() - t0; }
  writeFileSync(join(dir, "watch.json"), JSON.stringify(out, null, 2));
  return out;
}

/** Open the comment sheet (if not open) and page through it. */
export async function comments(serial, { pages = 3, dir, width = 720 } = {}) {
  dir = dir || join(DATA_DIR, "comments", stamp());
  mkdirSync(dir, { recursive: true });
  const t0 = Date.now();
  const nodes = parseNodes(await dumpXml(serial));
  const open = nodes.some((n) => /like comment|^Reply$|^View \d+ more repl/i.test(n.name || "")) || nodes.some((n) => n.edit && n.b.y1 < 2400);
  let count = null;
  if (!open) {
    const btn = findTarget(nodes, "View comments") || findTarget(nodes, "Comment");
    if (!btn) throw new Error('no "View comments" button on screen: open a post or reel first');
    const m = /Comment number is ([\d,.]*\d[KM]?)/.exec(btn.name || "");
    if (m) count = m[1];
    await tapAt(serial, { cx: btn.cx, cy: btn.cy });
    for (let k = 0; k < 12 && !parseNodes(await dumpXml(serial)).some((n) => n.edit || /Reply|Répondre/.test(n.text + n.desc)); k++) await sleep(150);
  }
  const composer = async () => (parseNodes(await dumpXml(serial)).find((n) => n.edit)?.text ?? null);
  const before = await composer();
  const shots = [];
  for (let p = 0; p < pages; p++) {
    const file = join(dir, `page-${p}.jpg`);
    await screenshot(serial, file, { width });
    const text = keepText(await readText(serial));
    const authors = text.map((t) => /^Go to (.+)'s profile$|^View (.+)'s story$/.exec(t)).filter(Boolean).map((m) => m[1] || m[2]);
    // The end of the list: the same people as the last page, nothing new.
    const prev = shots[shots.length - 1];
    if (prev && authors.length && authors.join() === prev.authors.join()) break;
    shots.push({ page: p, file, authors });
    if (p < pages - 1) { await scrollBy(serial, "down", 0.4); await sleep(250); }
  }
  // Reading must never write: if the comment box changed, say so loudly.
  const after = await composer();
  if (after !== before) throw new Error(`the comment box changed while reading ("${before}" → "${after}"): clear it before doing anything else`);
  const out = { dir, ms: Date.now() - t0, count, pages: shots };
  writeFileSync(join(dir, "comments.json"), JSON.stringify(out, null, 2));
  return out;
}

/** Append one decision to the dataset. Returns its id. */
export function logDecision(rec) {
  mkdirSync(join(DATA_DIR, "dataset"), { recursive: true });
  const row = { id: rec.id || randomUUID(), at: new Date().toISOString(), kind: "decision", ...rec };
  appendFileSync(DATASET, JSON.stringify(row) + "\n");
  return row.id;
}

/** Record what a written comment earned, later. */
export function logOutcome(id, { likes, replies, note } = {}) {
  mkdirSync(join(DATA_DIR, "dataset"), { recursive: true });
  const row = { id, at: new Date().toISOString(), kind: "outcome", likes: likes ?? null, replies: replies ?? null, note };
  appendFileSync(DATASET, JSON.stringify(row) + "\n");
  return row;
}

/** The dataset folded: one row per decision with its latest outcome. */
export function readDataset() {
  if (!existsSync(DATASET) || !statSync(DATASET).size) return [];
  const rows = readFileSync(DATASET, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const byId = new Map();
  for (const r of rows) {
    if (r.kind === "outcome") { const d = byId.get(r.id); if (d) d.outcome = r; }
    else byId.set(r.id, r);
  }
  return [...byId.values()];
}
