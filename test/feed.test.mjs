// Social feeds (X's Jetpack Compose app, recorded on a Galaxy S10+): icon
// buttons named by a child's content-desc, many same-named "Like" buttons,
// a floating "Post" button over the feed, and reading post text.
// Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseNodes, findTarget, findNear, readScreen, scrollGesture, runPlan } from "../cli/jev-core.mjs";
import { refsFromXml } from "../cli/lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FEED = readFileSync(join(here, "fixtures/x-feed.xml"), "utf8");
const nodes = parseNodes(FEED);

test("snapshot names Compose icon buttons from a child's content-desc", () => {
  const names = refsFromXml("test-feed", FEED).map((r) => r.name);
  for (const n of ["Reply", "Repost", "Like", "Bookmark", "Share"]) assert.ok(names.includes(n), `missing ${n}`);
  assert.ok(!names.includes("122"), "Like must not be named after its counter");
});

test("an overlay is named after its own child, not what lies under it", () => {
  const fab = refsFromXml("test-feed", FEED).find((r) => r.cx === 1264 && r.cy === 2804);
  assert.equal(fab.name, "Post");
});

test("near: taps the Like under the anchored post", () => {
  const like = findNear(nodes, "Like", "Every AI agent runs on 3 layers");
  assert.ok(like);
  assert.ok(like.cy > 2600 && like.cy < 2900, `Like at y=${like.cy}`);
  assert.equal(findTarget(nodes, "Like", "Every AI agent runs on 3 layers").cy, like.cy);
});

test("near: an exact name wins over a longer one ('Post' never hits 'Post options')", () => {
  const n = findNear(nodes, "Post", "@akarixbt");
  assert.ok(n);
  assert.equal(n.name, "Post");
});

test("near: if the post's own button is off screen, return null (scroll), never the previous post's", () => {
  // "free astra 6.2" is the last post; its action row is below the screen edge.
  assert.equal(findNear(nodes, "Like", "free astra 6.2"), null);
});

test("near: unknown anchor returns null instead of a random match", () => {
  assert.equal(findNear(nodes, "Like", "no such post anywhere"), null);
});

test("read: post bodies in reading order, labels once, no status bar", () => {
  const lines = readScreen(nodes);
  const texts = lines.map((l) => l.text);
  assert.ok(texts.some((t) => t.startsWith("Every AI agent runs on 3 layers")));
  assert.ok(!texts.some((t) => /Battery|Wifi/.test(t)), "status bar leaked");
  assert.ok(!texts.includes("Assistant menu"));
  const ys = lines.map((l) => l.cy);
  assert.deepEqual(ys, [...ys].sort((a, b) => a - b));
});

test("scroll: a slow left-edge drag inside the screen, both directions", () => {
  const d = scrollGesture(nodes, "down", 0.45);
  assert.ok(d.y1 > d.y2 && d.x1 < 200 && d.ms >= 800);
  const u = scrollGesture(nodes, "up");
  assert.ok(u.y1 < u.y2);
  assert.throws(() => scrollGesture(nodes, "sideways"));
});

test("jev: expect near checks the anchored post, not another one", async () => {
  // Screen where some OTHER post already shows "Undo Like".
  const xml = FEED.replace('content-desc="Like"', 'content-desc="Undo Like"');
  const calls = [];
  const call = async (m, p) => {
    calls.push(m);
    if (m === "dump") return { ok: true, result: xml };
    return { ok: true, result: null };
  };
  // Anchor on the quoted post's author line: its own Like is not liked yet.
  const r = await runPlan(call, [{ wait: "Undo Like", near: "@akarixbt", timeoutMs: 300 }], { screenOnFail: false });
  assert.equal(r.ok, true, "plain wait sees it");
  const r2 = await runPlan(call, [{ tap: "Bookmark", near: "free astra 6.2", expect: { text: "Undo Like", near: "free astra 6.2", timeoutMs: 300 } }], { screenOnFail: false });
  assert.equal(r2.ok, false, "must not accept the other post's Undo Like");
});

test("Instagram's comment box (AutoCompleteTextView) counts as a text field", async () => {
  const { isEditClass } = await import("../cli/jev-core.mjs");
  assert.equal(isEditClass("android.widget.AutoCompleteTextView"), true);
  assert.equal(isEditClass("android.widget.MultiAutoCompleteTextView"), true);
  assert.equal(isEditClass("android.widget.EditText"), true);
  assert.equal(isEditClass("android.widget.TextView"), false);
});

test("scroll never drags over a text field near the bottom (comment box + keyboard)", async () => {
  const { scrollGesture } = await import("../cli/jev-core.mjs");
  const nodes = [
    { b: { x1: 0, y1: 0, x2: 1440, y2: 3040 }, edit: false },
    { b: { x1: 224, y1: 1512, x2: 1064, y2: 1656 }, edit: true }, // composer above the keyboard
  ];
  for (const dir of ["down", "up"]) {
    const g = scrollGesture(nodes, dir, 0.45);
    assert.ok(Math.max(g.y1, g.y2) < 1512, `${dir}: drag ends above the field (${g.y1}->${g.y2})`);
    assert.ok(Math.abs(g.y1 - g.y2) > 300, "still moves the list");
  }
});
