import { test } from "node:test";
import assert from "node:assert/strict";
import { typingPlan, isSocialApp } from "../cli/lib.mjs";

const comment = "negative clicks + negative impressions as the rewrite signal is clean. and if only clicks drop while impressions hold, you'd fix the title first ?";

test("typing plan: key by key, 10-15 s for a comment, rising, uneven", () => {
  for (let k = 0; k < 20; k++) {
    const p = typingPlan(comment);
    assert.equal(p.map((x) => x.c).join(""), comment);
    const total = p[p.length - 1].at;
    assert.ok(total >= 9900 && total <= 15100, `total ${total}`);
    for (let i = 1; i < p.length; i++) assert.ok(p[i].at >= p[i - 1].at);
    const gaps = p.slice(1).map((x, i) => x.at - p[i].at);
    assert.ok(Math.max(...gaps) > 2 * Math.min(...gaps), "rhythm is not constant");
  }
});

test("typing plan: emoji stay whole, short text stays quick", () => {
  const p = typingPlan("ok 🙌🏽");
  assert.equal(p.map((x) => x.c).join(""), "ok 🙌🏽");
  assert.ok(p[p.length - 1].at < 2000);
});

test("social apps get human typing, others don't", () => {
  for (const f of ["com.instagram.android/com.instagram.mainactivity.InstagramMainActivity", "com.twitter.android/x", "com.zhiliaoapp.musically", "com.facebook.katana/.LoginActivity", "com.linkedin.android", "com.instagram.barcelona"]) assert.ok(isSocialApp(f), f);
  for (const f of ["com.android.settings/.Settings", "com.android.chrome/x", "unknown", ""]) assert.ok(!isSocialApp(f), f);
});
