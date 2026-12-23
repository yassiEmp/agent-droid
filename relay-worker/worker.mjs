// agent-droid relay on Cloudflare Workers + a Durable Object.
// Same protocol as cli/relay.mjs: phone dials WS /link, CLI POSTs /rpc.
import { DurableObject } from "cloudflare:workers";
import { runPlan } from "../cli/jev-core.mjs";

const json = (code, body) => new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function sameToken(a, b) {
  a = String(a || ""); b = String(b || "");
  if (!b || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function bearer(req, url) {
  const h = req.headers.get("authorization") || "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : url.searchParams.get("token") || "";
}
function setupPage(uri, apk) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>agent-droid Link</title><style>body{font:17px/1.45 system-ui,sans-serif;margin:0;padding:28px 22px;color:#111;background:#fafafa}h1{font-size:22px;margin:0 0 6px}p{color:#555;margin:0 0 18px}a.btn{display:block;text-align:center;background:#111;color:#fff;text-decoration:none;padding:16px;border-radius:14px;font-weight:600;margin-bottom:12px}a.alt{background:#fff;color:#111;border:1px solid #ccc}code{display:block;word-break:break-all;font-size:12px;color:#777;margin-top:22px}</style></head><body>
<h1>Connect this phone</h1><p>1. Install agent-droid Link. 2. Turn on its accessibility service. 3. Tap Connect.</p>
<a class="btn alt" href="${esc(apk)}">Download agent-droid Link (APK)</a>
<a class="btn" href="${esc(uri)}">Connect in agent-droid Link</a><code>${esc(uri)}</code></body></html>`;
}

// One relay object, pinned near the phones (Western Europe by default; set
// RELAY_REGION, e.g. "enam", to move it). Every hop relay↔phone is then short,
// which is what makes Jev's per-step checks fast.
function relayStub(env) {
  const region = env.RELAY_REGION || "weur";
  return env.RELAY.get(env.RELAY.idFromName(`relay-${region}`), { locationHint: region });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/health" && req.method === "GET") {
      const r = await relayStub(env).fetch("https://do/devices");
      const d = await r.json();
      return json(200, { ok: true, devices: d.devices.length });
    }
    const authed = sameToken(bearer(req, url), env.TOKEN);
    if (url.pathname === "/setup" && req.method === "GET") {
      if (!authed) return json(401, { error: "bad token" });
      const q = new URLSearchParams({ url: `wss://${url.host}/link`, token: env.TOKEN });
      if (url.searchParams.get("name")) q.set("name", url.searchParams.get("name"));
      return new Response(setupPage(`agentdroid://link?${q}`, env.APK_URL), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" } });
    }
    if (!authed) return json(401, { error: "missing or bad token" });
    if (url.pathname === "/admin/kick-legacy" && req.method === "POST") {
      // One-time move from the first relay object ("main") to the regional one.
      return env.RELAY.get(env.RELAY.idFromName(url.searchParams.get("name") || "main")).fetch("https://do/kick");
    }
    if (["/link", "/devices", "/rpc", "/batch"].includes(url.pathname)) {
      return relayStub(env).fetch(req);
    }
    return json(404, { error: "not found" });
  },
};

export class Relay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.pending = new Map();
    this.seq = 0;
    this.locks = new Map(); // device -> tail of its run queue
  }
  // Run lock: one driver at a time per phone. Two agents interleaving taps on
  // the same screen (one plan scrolling while another types) is how a tap lands
  // in the wrong app. Plans and single actions queue per phone and run in
  // order; reads (dump, screenshot, current…) never wait. A caller that waits
  // longer than `waitMs` gets HTTP 409 "phone busy" instead of a stale action.
  async withLock(device, waitMs, fn) {
    const key = device || (this.devices().keys().next().value ?? "default");
    const prev = this.locks.get(key) || Promise.resolve();
    let release;
    const mine = new Promise((r) => (release = r));
    const tail = prev.then(() => mine);
    this.locks.set(key, tail);
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error(`phone busy: another run has been driving "${key}" for over ${Math.round(waitMs / 1000)}s; try again when it ends`), { status: 409 })), waitMs); });
    try {
      await Promise.race([prev, timeout]);
    } catch (e) {
      // Give up our slot without blocking the queue behind us.
      prev.then(release, release);
      if (this.locks.get(key) === tail) tail.then(() => { if (this.locks.get(key) === tail) this.locks.delete(key); });
      throw e;
    } finally { clearTimeout(timer); }
    try { return await fn(); }
    finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }
  devices() {
    const out = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && a.name) out.set(a.name, { ws, info: a });
    }
    return out;
  }
  // Reads are safe to repeat: if the phone re-opens its socket mid-read, wait
  // for it to come back and retry once. Actions are never retried.
  async callSafe(device, method, params, timeoutMs) {
    try { return await this.call(device, method, params, timeoutMs); }
    catch (e) {
      if (![503, 404].includes(e.status) || !["ping", "info", "dump", "current", "screenshot"].includes(method)) throw e;
      for (const until = Date.now() + 8000; Date.now() < until; ) {
        await new Promise((r) => setTimeout(r, 250));
        try { return await this.call(device, method, params, timeoutMs); } catch (e2) { if (![503, 404].includes(e2.status)) throw e2; }
      }
      throw e;
    }
  }
  call(device, method, params = {}, timeoutMs) {
    const devs = this.devices();
    const dev = device ? devs.get(device) : devs.values().next().value;
    if (!dev) {
      const known = [...devs.keys()];
      return Promise.reject(Object.assign(new Error(device ? `phone "${device}" is not connected (connected: ${known.join(", ") || "none"})` : "no phone connected to the relay"), { status: 404 }));
    }
    const t = Math.min(Number(timeoutMs) || 30000, 120000);
    const id = ++this.seq + Date.now() * 1000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(Object.assign(new Error(`phone did not answer "${method}" within ${t}ms`), { status: 504 })); }, t);
      this.pending.set(id, { resolve, reject, timer, ws: dev.ws });
      try { dev.ws.send(JSON.stringify({ id, method, params })); }
      catch { clearTimeout(timer); this.pending.delete(id); reject(Object.assign(new Error("phone disconnected"), { status: 503 })); }
    });
  }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/link") {
      if (req.headers.get("upgrade") !== "websocket") return json(426, { error: "websocket required" });
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment({ qname: (url.searchParams.get("name") || "phone").slice(0, 64) });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (url.pathname === "/kick") {
      // Ask connected phones to reconnect (used after moving the relay region).
      let n = 0;
      for (const ws of this.ctx.getWebSockets()) { try { ws.close(1012, "relay moved, reconnect"); n++; } catch {} }
      return json(200, { kicked: n });
    }
    if (url.pathname === "/devices") {
      return json(200, { devices: [...this.devices().entries()].map(([name, d]) => ({ name, model: d.info.model, android: d.info.android, sdk: d.info.sdk, app: d.info.app, connectedAt: d.info.connectedAt })) });
    }
    if (url.pathname === "/rpc" && req.method === "POST") {
      let body;
      try { body = JSON.parse((await req.text()) || "{}"); } catch { return json(400, { error: "bad json" }); }
      if (!body.method) return json(400, { error: "method required" });
      const t0 = Date.now();
      // audio records for seconds while frames are taken: never behind the lock.
      const READS = ["ping", "info", "dump", "current", "screenshot", "audio", "audioStatus"];
      try {
        const run = () => this.callSafe(body.device, body.method, body.params || {}, body.timeoutMs);
        const reply = READS.includes(body.method) ? await run() : await this.withLock(body.device, Number(body.lockWaitMs) || 30000, run);
        return json(200, { ...reply, ms: Date.now() - t0 });
      } catch (e) { return json(e.status || 500, { error: e.message }); }
    }
    if (url.pathname === "/batch" && req.method === "POST") {
      let body;
      try { body = JSON.parse((await req.text()) || "{}"); } catch { return json(400, { error: "bad json" }); }
      if (!Array.isArray(body.steps) || !body.steps.length) return json(400, { error: "steps[] required" });
      if (body.steps.length > 50) return json(400, { error: "max 50 steps per batch" });
      try { return json(200, await this.withLock(body.device, Number(body.lockWaitMs) || 30000, () => runPlan((m, p, t) => this.callSafe(body.device, m, p, t), body.steps, body))); }
      catch (e) { return json(e.status || 500, { error: e.message }); }
    }
    return json(404, { error: "not found" });
  }
  webSocketMessage(ws, text) {
    if (typeof text !== "string") return;
    let msg; try { msg = JSON.parse(text); } catch { return; }
    if (msg.type === "hello") {
      const a = ws.deserializeAttachment() || {};
      const name = String(msg.name || a.qname || "phone").slice(0, 64);
      for (const other of this.ctx.getWebSockets()) {
        if (other === ws) continue;
        const o = other.deserializeAttachment();
        if (o && o.name === name) { try { other.close(4000, "replaced"); } catch {} }
      }
      ws.serializeAttachment({ ...a, name, model: msg.model, android: msg.android, sdk: msg.sdk, app: msg.app, connectedAt: new Date().toISOString() });
      return;
    }
    if (msg.id && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id); clearTimeout(p.timer);
      p.resolve(msg.ok === false ? { ok: false, error: msg.error || "phone error" } : { ok: true, result: msg.result ?? null });
    }
  }
  webSocketClose(ws, code) {
    for (const [id, p] of this.pending) if (p.ws === ws) { clearTimeout(p.timer); this.pending.delete(id); p.reject(Object.assign(new Error("phone disconnected mid-command"), { status: 503 })); }
    try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch {}
  }
  webSocketError(ws) { this.webSocketClose(ws, 1011); }
}
