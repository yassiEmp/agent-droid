// Real-run failures that generalize: blocking prompts, taps that don't land,
// text that never reaches a web/React field, bot-exact taps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseNodes, runPlan, findInterruption, jitterPoint, humanPause } from "../cli/jev-core.mjs";

const n = (a) =>
  `<node text="${a.text || ""}" class="${a.cls || "android.widget.Button"}" package="${a.pkg || "com.zhiliaoapp.musically"}" content-desc="${a.desc || ""}" clickable="${a.click !== false}" scrollable="false" long-clickable="false" password="false" bounds="${a.b}" />`;
const H = (...k) => `<hierarchy rotation="0">${k.join("")}</hierarchy>`;
const FEED = H(n({ text: "Search", b: "[900,100][1040,200]" }), n({ text: "For You", b: "[400,100][700,200]", click: false }));
const PERM = H(
  n({ text: "Allow TikTok to access your contacts?", pkg: "com.google.android.permissioncontroller", click: false, b: "[100,900][980,1000]" }),
  n({ text: "Allow", pkg: "com.google.android.permissioncontroller", b: "[100,1100][980,1200]" }),
  n({ text: "Don't allow", pkg: "com.google.android.permissioncontroller", b: "[100,1220][980,1320]" }),
);

function fakePhone(screens) {
  let i = 0;
  const taps = [];
  const call = async (m, p) => {
    if (m === "dump") return { ok: true, result: screens[Math.min(i, screens.length - 1)] };
    if (m === "tap") { taps.push(p); i++; }
    if (m === "type") i++;
    return { ok: true, result: null };
  };
  return { call, taps };
}

test("a permission prompt over the target is refused, then the target is tapped", async () => {
  const { call, taps } = fakePhone([PERM, FEED, FEED]);
  const r = await runPlan(call, [{ tap: "Search" }], { screenOnFail: false, verifyTaps: false });
  assert.equal(r.ok, true, r.error);
  assert.equal(taps.length, 2);
  assert.equal(taps[0].y, 1270); // "Don't allow", never "Allow"
  assert.match(r.steps[0].note, /dismissed prompt: Don't allow/);
});

test("no prompt: an unknown target still fails cleanly", async () => {
  const { call } = fakePhone([FEED]);
  const r = await runPlan(call, [{ tap: "Nope" }], { screenOnFail: false });
  assert.equal(r.ok, false);
});

test("findInterruption ignores a normal screen with a Cancel button and no prompt text", () => {
  assert.equal(findInterruption(parseNodes(H(n({ text: "Cancel", b: "[0,0][100,100]" }), n({ text: "Post", b: "[200,0][300,100]" })))), null);
});

test("a tap that changed nothing is retried once", async () => {
  const { call, taps } = fakePhone([FEED]); // screen never changes
  const call2 = async (m, p) => (m === "tap" ? (taps.push(p), { ok: true }) : call(m, p));
  const r = await runPlan(call2, [{ tap: "Search" }, { swipe: "up" }], { screenOnFail: false });
  assert.equal(r.ok, true);
  assert.equal(taps.length, 2);
  assert.match(r.steps[0].note, /retried/);
});

test("a tap that changed the screen is not repeated", async () => {
  const OTHER = H(n({ text: "Search results", b: "[0,100][1040,200]" }));
  const { call, taps } = fakePhone([FEED, OTHER]);
  const r = await runPlan(call, [{ tap: "Search" }, { swipe: "up" }], { screenOnFail: false });
  assert.equal(r.ok, true);
  assert.equal(taps.length, 1);
});

test("typed text that never shows up fails the step instead of passing silently", async () => {
  const BOX = H(n({ cls: "android.widget.EditText", text: "", b: "[0,2000][1000,2100]" }));
  const { call } = fakePhone([BOX]);
  const r = await runPlan(call, [{ type: "Le vrai souci c'est les places d'examen" }], { screenOnFail: false });
  assert.equal(r.ok, false);
  assert.match(r.error, /did not appear/);
});

test("typed text that shows up passes", async () => {
  const BOX = H(n({ cls: "android.widget.EditText", text: "", b: "[0,2000][1000,2100]" }));
  const DONE = H(n({ cls: "android.widget.EditText", text: "Le vrai souci c'est les places", b: "[0,2000][1000,2100]" }));
  const { call } = fakePhone([BOX, DONE]);
  const r = await runPlan(call, [{ type: "Le vrai souci c'est les places d'examen" }], { screenOnFail: false });
  assert.equal(r.ok, true, r.error);
});

test("human taps stay inside the element and vary; pauses are person-like", () => {
  const el = { cx: 500, cy: 1000, b: { x1: 400, y1: 960, x2: 600, y2: 1040 } };
  const pts = Array.from({ length: 200 }, () => jitterPoint(el));
  for (const p of pts) assert.ok(p.x > 400 && p.x < 600 && p.y > 960 && p.y < 1040);
  assert.ok(new Set(pts.map((p) => `${p.x},${p.y}`)).size > 20);
  const ps = Array.from({ length: 500 }, () => humanPause());
  assert.ok(Math.min(...ps) >= 220 && Math.max(...ps) <= 2600);
  const med = ps.sort((a, b) => a - b)[250];
  assert.ok(med > 350 && med < 900, `median ${med}`);
});

test("a Like that shows no change is never tapped twice (no accidental unlike)", async () => {
  const LIKE = H(n({ desc: "Like", b: "[900,1500][1040,1640]" }));
  const taps = [];
  const call = async (m, p) => (m === "tap" ? (taps.push(p), { ok: true }) : m === "dump" ? { ok: true, result: LIKE } : { ok: true });
  const r = await runPlan(call, [{ wait: "Like" }, { tap: "Like" }], { screenOnFail: false });
  assert.equal(r.ok, true);
  assert.equal(taps.length, 1);
  assert.ok(!/retried:/.test(r.steps[1].note || ""));
});

test("repeat runs an inner plan N times in one call; dwell waits a bounded random time", async () => {
  const { call, taps } = fakePhone([FEED]);
  const r = await runPlan(call, [{ repeat: 3, steps: [{ dwell: [10, 20] }, { tap: "Search", verify: false }] }], { screenOnFail: false });
  assert.equal(r.ok, true, r.error);
  assert.equal(taps.length, 3);
  assert.equal(r.steps[0].note, "3x");
});

test("failed steps carry a machine-readable code", async () => {
  const { call } = fakePhone([FEED]);
  const r = await runPlan(call, [{ tap: "Nope" }], { screenOnFail: false });
  assert.equal(r.code, "NOT_FOUND");
});

test("--help works (it is not an unknown flag)", async () => {
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, [new URL("../cli/droid.mjs", import.meta.url).pathname, "--help"], { encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /agent-droid/);
});

test("a caption that merely contains 'like' is still verified (only toggle buttons are exempt)", async () => {
  const S = H(n({ text: "I'd like a permis", b: "[0,500][1000,600]" }));
  const taps = [];
  const call = async (m, p) => (m === "tap" ? (taps.push(p), { ok: true }) : m === "dump" ? { ok: true, result: S } : { ok: true });
  const r = await runPlan(call, [{ wait: "I'd like" }, { tap: "I'd like a permis" }, { swipe: "up" }], { screenOnFail: false });
  assert.equal(taps.length, 2);
});

for (const [start, clears] of [["@sasaa ", false], ["", false], ["old draft text", true]]) {
  test(`type-into ${clears ? "clears" : "keeps"} a box holding "${start}"`, async () => {
    const box = (t) => H(n({ cls: "android.widget.EditText", text: t, b: "[0,2000][1000,2100]" }));
    const calls = [];
    let text = start;
    const call = async (m, p) => {
      calls.push(m);
      if (m === "dump") return { ok: true, result: box(text) };
      if (m === "clear") text = "";
      if (m === "type") text += p.text;
      return { ok: true };
    };
    const r = await runPlan(call, [{ type: "Grave, ça débloque", into: [500, 2050] }], { screenOnFail: false });
    assert.equal(r.ok, true, r.error);
    assert.equal(calls.includes("clear"), clears);
  });
}
