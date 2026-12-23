import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.AGENT_DROID_DATA = mkdtempSync(join(tmpdir(), "droid-data-"));
const { logDecision, logOutcome, readDataset } = await import("../cli/watch.mjs");

test("dataset: a decision folds in its latest outcome", () => {
  const id = logDecision({ app: "instagram", relevance: { verdict: "relevant" }, comment: "nice" });
  logDecision({ app: "instagram", relevance: { verdict: "skip" } });
  logOutcome(id, { likes: 1, replies: 0 });
  logOutcome(id, { likes: 4, replies: 1 });
  const rows = readDataset();
  assert.equal(rows.length, 2);
  const r = rows.find((x) => x.id === id);
  assert.equal(r.outcome.likes, 4);
  assert.equal(r.outcome.replies, 1);
});
