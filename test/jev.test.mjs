// Jev loop + fast mode: the plan executor, text targeting, and the e2e
// regression where a text tap hit a scroll list's centre.
// Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseNodes, findTarget, runPlan, compactScreen } from "../cli/jev-core.mjs";
import { m0Sort, shotParams } from "../cli/lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const LOGIN = readFileSync(join(here, "fixtures/login.xml"), "utf8");

// The Settings home from the failing master run: a scroll list that inherits
// its first row's name, sitting over the real "Network & internet" row.
const node = (a) =>
  `<node text="${a.text || ""}" class="${a.cls || "android.widget.TextView"}" package="com.android.settings" content-desc="${a.desc || ""}" clickable="${!!a.click}" scrollable="${!!a.scroll}" long-clickable="false" password="false" bounds="${a.b}"${a.kids ? `>${a.kids}</node>` : " />"}`;
const SETTINGS =
  `<hierarchy rotation="0">` +
  node({
    cls: "androidx.recyclerview.widget.RecyclerView",
    scroll: true,
    b: "[0,260][320,650]",
    kids:
      node({ cls: "android.widget.LinearLayout", click: true, b: "[0,270][320,348]", kids: node({ text: "Network &amp; internet", b: "[60,290][250,320]" }) }) +
      node({ cls: "android.widget.LinearLayout", click: true, b: "[0,428][320,506]", kids: node({ text: "Apps", b: "[60,450][250,480]" }) }),
  }) +
  `</hierarchy>`;

test("findTarget: never aims a text tap at a scroll container", () => {
  const t = findTarget(parseNodes(SETTINGS), "Network");
  assert.equal(t.cy, 309); // the row, not the list centre (455, which is "Apps")
});

test("m0Sort (CLI text taps): button rows beat a scroll list with an inherited name", () => {
  const m = [
    { type: "scroll", name: "Network & internet", sig: { text: "", desc: "" }, cy: 455 },
    { type: "button", name: "Network & internet", sig: { text: "", desc: "" }, cy: 309 },
  ];
  assert.equal(m0Sort(m, "network")[0].cy, 309);
});

test("findTarget: exact name wins, plain text taps its clickable parent", () => {
  const nodes = parseNodes(LOGIN);
  assert.equal(findTarget(nodes, "Sign In").cy, 2612);
  assert.equal(findTarget(nodes, "google").cy, 2812);
  assert.equal(findTarget(nodes, "nothing here"), null);
});

test("shotParams: .jpg is a small fast JPEG, .png stays full", () => {
  assert.deepEqual(shotParams("a.jpg"), { format: "jpeg", maxWidth: 720, quality: 70 });
  assert.deepEqual(shotParams("a.png"), { format: "png" });
  assert.deepEqual(shotParams("a.jpeg", { width: 480 }), { format: "jpeg", maxWidth: 480, quality: 70 });
});

function fakePhone(screens) {
  let screen = 0;
  const calls = [];
  const call = async (method, params) => {
    calls.push({ method, params });
    if (method === "dump") return { ok: true, result: screens[screen] };
    if (method === "current") return { ok: true, result: "com.example/.Main" };
    if (method === "tap") screen = Math.min(screen + 1, screens.length - 1);
    return { ok: true, result: true };
  };
  return { call, calls };
}

test("runPlan: runs every step with checks, reusing the check's dump for the next tap", async () => {
  const after = LOGIN.replace("Sign In with Google", "Welcome back");
  const { call, calls } = fakePhone([LOGIN, after]);
  const r = await runPlan(call, [{ wait: "Sign In" }, { tap: "Sign In", expect: "Welcome" }, { key: "BACK" }]);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.ran, 3);
  // wait dumped once; the tap reused that dump (no extra round trip).
  assert.deepEqual(calls.slice(0, 2).map((c) => c.method), ["dump", "tap"]);
  assert.deepEqual(calls[1].params, { x: 720, y: 2612 });
});

test("runPlan: stops at the first surprise and returns the screen for re-planning", async () => {
  const { call } = fakePhone([LOGIN]);
  const r = await runPlan(call, [{ tap: "Sign In", expect: { text: "Inbox", timeoutMs: 300 } }, { key: "BACK" }]);
  assert.equal(r.ok, false);
  assert.equal(r.failedAt, 0);
  assert.match(r.error, /"Inbox" on screen/);
  assert.equal(r.screen.app, "com.example/.Main");
  assert.ok(r.screen.refs.some((l) => l.includes('"Sign In"')));
});

test("runPlan: unknown targets and bad steps fail cleanly", async () => {
  const { call } = fakePhone([LOGIN]);
  let r = await runPlan(call, [{ tap: "Nope" }], { screenOnFail: false });
  assert.match(r.error, /nothing on screen matches "Nope"/);
  r = await runPlan(call, [{ fly: true }], { screenOnFail: false });
  assert.match(r.error, /no action/);
});

test("compactScreen lists refs like snapshot", () => {
  const s = compactScreen(parseNodes(LOGIN), "com.example/.Main");
  assert.equal(s.refs[0], '@e1 [input] "Email" (720,2180)');
});
