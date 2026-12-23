// mcp.mjs — `agent-droid mcp`: agent-droid as an MCP server over stdio.
//
// One warm process keeps the relay connection alive between calls, so this is
// the fastest way for an agent to drive the phone. Tools mirror the CLI:
//   devices, snapshot, act (one action + its check), jev (a whole plan),
//   screenshot (small JPEG by default, returned as an image).
// The reasoning model plans; `jev` runs the plan near the phone and only comes
// back with the screen when a step's check fails.

import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pickDevice, snapshot, screenshot, devicesList, runJev, readText } from "./lib.mjs";
import { compactScreen } from "./jev-core.mjs";

const STEP_HELP =
  'Step objects, one action each: {"tap":"text"} or {"tap":[x,y]}, {"press":"text","ms":700}, ' +
  '{"type":"value","into":"field text"}, {"key":"BACK|HOME|ENTER|DEL|RECENTS"}, {"swipe":"up|down|left|right"} (fast fling), ' +
  '{"scroll":"down|up","amount":0.45} (slow drag, no fling: use it to read feeds), {"scrollTo":"text","dir":"down","max":8}, ' +
  '{"open":"package or url"}, {"wait":"text","timeoutMs":6000}, {"gone":"text"}, {"sleep":ms}, {"wake":true}. ' +
  'Any step may add "expect":"text" or "expect":{"text","gone","app","timeoutMs","near"} (checked right after the action). ' +
  'tap/press/into take "near":"anchor text" to pick one of several same-named buttons (each post\'s "Like"): the closest one below the anchor.';

const TOOLS = [
  { name: "devices", description: "List connected Android phones.", inputSchema: { type: "object", properties: {} } },
  {
    name: "snapshot",
    description: "Read the current screen: foreground app plus interactive elements as @eN refs with names and centre coordinates.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Only elements whose name contains this" } } },
  },
  {
    name: "watch",
    description: "Watch the live screen for a few seconds: frames (about 1 per second, Android's cap) as images plus the screen text at each frame. On a reel: watch 2-3 s, judge if it's on topic, scroll away if not; keep watching if it is. With audio:true it also transcribes what the reel says.",
    inputSchema: { type: "object", properties: { seconds: { type: "number" }, everyMs: { type: "number" }, width: { type: "number" }, audio: { type: "boolean", description: "Also record and transcribe what the phone plays (app audio, any volume)" } } },
  },
  {
    name: "comments",
    description: "Open the post's comment sheet (if needed) and page through it: one image per page. Read the top comments and why they work (length, tone, specificity, likes) BEFORE drafting your own.",
    inputSchema: { type: "object", properties: { pages: { type: "number" } } },
  },
  {
    name: "log",
    description: "Append a decision to the commenting dataset: {app, topic, post, frames, relevance:{verdict,why}, comments_read, analysis, comment, posted, liked}. Or {outcome:{id, likes, replies}} later.",
    inputSchema: { type: "object", properties: { record: { type: "object" }, outcome: { type: "object" } } },
  },
  {
    name: "read",
    description: "Read the screen as text: every visible text and icon label in reading order with coordinates ([tap] = inside something tappable). Use it to read posts, articles and chats; snapshot only lists tappable elements.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "act",
    description: "Do ONE action and check its result in a single round trip. " + STEP_HELP,
    inputSchema: { type: "object", properties: { step: { type: "object" } }, required: ["step"] },
  },
  {
    name: "jev",
    description:
      "Run a short plan fast: Jev executes the steps next to the phone, checking each one, and stops at the first surprise, " +
      "returning the failing step and the current screen so you can re-plan. Plan several steps at once; add expect checks " +
      "on steps that change screens. " + STEP_HELP,
    inputSchema: { type: "object", properties: { steps: { type: "array", items: { type: "object" } } }, required: ["steps"] },
  },
  {
    name: "screenshot",
    description: "Screenshot of the phone. Small JPEG by default (fast); full=true for a full-size PNG.",
    inputSchema: { type: "object", properties: { full: { type: "boolean" }, width: { type: "number" } } },
  },
];

const text = (t) => ({ content: [{ type: "text", text: typeof t === "string" ? t : JSON.stringify(t) }] });

export async function serveMcp({ explicit } = {}) {
  let serial = null;
  const dev = async () => serial || (serial = await pickDevice(explicit));

  async function callTool(name, args = {}) {
    switch (name) {
      case "devices":
        return text(await devicesList());
      case "snapshot": {
        const refs = await snapshot(await dev());
        const q = (args.query || "").toLowerCase();
        const lines = refs
          .filter((r) => !q || (r.name || "").toLowerCase().includes(q))
          .map((r) => `@${r.ref} [${r.type}]${r.name ? ` "${r.name.slice(0, 60)}"` : ""}${r.sig.password ? " [password]" : ""} (${r.cx},${r.cy})`);
        return text(lines.join("\n") || "(no interactive elements)");
      }
      case "watch": {
        const { watch } = await import("./watch.mjs");
        const r = await watch(await dev(), { seconds: args.seconds || 3, everyMs: args.everyMs, width: args.width || 400, audio: !!args.audio });
        const content = [{ type: "text", text: `${r.frames.length} frame(s) over ${r.ms}ms, saved in ${r.dir}` }];
        if (r.audio) content.push({ type: "text", text: r.audio.error ? `audio: ${r.audio.error}` : r.audio.silent ? "audio: silent" : `heard: ${r.audio.transcript?.text ?? "(no transcript)"}` });
        for (const f of r.frames) {
          content.push({ type: "text", text: `+${f.atMs}ms: ${f.text.join(" / ").slice(0, 400)}` });
          if (f.file) content.push({ type: "image", data: readFileSync(f.file).toString("base64"), mimeType: "image/jpeg" });
        }
        return { content };
      }
      case "comments": {
        const { comments } = await import("./watch.mjs");
        const r = await comments(await dev(), { pages: args.pages || 3, width: 540 });
        const content = [{ type: "text", text: `${r.pages.length} page(s)${r.count ? `, ${r.count} comments on the post` : ""}, saved in ${r.dir}` }];
        for (const p of r.pages) content.push({ type: "image", data: readFileSync(p.file).toString("base64"), mimeType: "image/jpeg" });
        return { content };
      }
      case "log": {
        const { logDecision, logOutcome } = await import("./watch.mjs");
        if (args.outcome) return text(logOutcome(args.outcome.id, args.outcome));
        return text({ id: logDecision(args.record || {}) });
      }
      case "read": {
        const lines = await readText(await dev());
        return text(lines.map((l) => `(${l.cx},${l.cy})${l.tap ? " [tap]" : ""}${l.icon ? " [icon]" : ""} ${l.text}`).join("\n") || "(no text on screen)");
      }
      case "act":
        return text(await runJev(await dev(), [args.step]));
      case "jev":
        return text(await runJev(await dev(), args.steps || []));
      case "screenshot": {
        const file = join(tmpdir(), `droid-mcp-${process.pid}.${args.full ? "png" : "jpg"}`);
        await screenshot(await dev(), file, { width: args.width });
        const data = readFileSync(file).toString("base64");
        try { unlinkSync(file); } catch { /* temp */ }
        return { content: [{ type: "image", data, mimeType: args.full ? "image/png" : "image/jpeg" }] };
      }
      default:
        throw new Error(`unknown tool ${name}`);
    }
  }

  const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const { id, method, params } = msg;
    if (id === undefined) return; // notifications (initialized, cancelled…)
    try {
      let result;
      if (method === "initialize") {
        result = {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "agent-droid", version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version },
        };
      } else if (method === "tools/list") result = { tools: TOOLS };
      else if (method === "tools/call") {
        try {
          result = await callTool(params.name, params.arguments || {});
        } catch (e) {
          result = { ...text(`error: ${e.message}`), isError: true };
        }
      } else if (method === "ping") result = {};
      else return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
      send({ jsonrpc: "2.0", id, result });
    } catch (e) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: e.message } });
    }
  });
  return new Promise((resolve) => rl.on("close", resolve));
}

export { compactScreen };
