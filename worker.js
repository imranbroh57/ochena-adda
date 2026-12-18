// অচেনা আড্ডা (Ochena Adda) — anonymous random text chat
// Cloudflare Worker + Durable Object (single global lobby)
// Zero history: chats live only in memory; only reported chats are stored.

const MAX_MSG_LEN = 1000;
const FLOOD_LIMIT = 6;          // messages
const FLOOD_WINDOW_MS = 3000;   // per window
const REPORT_CAP = 200;
const BUFFER_CAP = 40;          // messages kept in memory per pair (for reports)

// Small profanity filter (masked, not blocked)
const BAD_WORDS = [
  "fuck", "fucking", "bitch", "whore", "slut", "dick", "pussy", "asshole",
  "bastard", "motherfucker", "sex chat", "nude", "porn",
  "খানকি", "মাগী", "চুদ", "বাল", "শালা", "হারামি", "কুত্তা",
  "khanki", "magi", "chud", "baler", "harami",
];

function maskBadWords(text) {
  let out = text;
  for (const w of BAD_WORDS) {
    const re = new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    out = out.replace(re, "***");
  }
  return out;
}

// PRIVATE rule: no phone numbers / links / social handles
function containsPrivateInfo(text) {
  const digits = text.replace(/[\s\-().]/g, "");
  if (/(?:\+?880|0)?1[3-9]\d{8}/.test(digits)) return true;      // BD mobile
  if (/\d{7,}/.test(digits)) return true;                          // long digit runs
  if (/(https?:\/\/|www\.|\.com|\.net|\.org|\.bd|t\.me|wa\.me)/i.test(text)) return true;
  if (/@[a-z0-9_.]{3,}/i.test(text)) return true;                  // @handle
  return false;
}

function pairKey(a, b) {
  return a < b ? a + "|" + b : b + "|" + a;
}

export class Lobby {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map(); // ws -> session
    this.queue = [];           // ws waiting for a match
    this.blocks = null;        // Set of pairKey, loaded lazily
    this.bans = null;          // Set of cid, loaded lazily
    this.lastBroadcast = 0;
  }

  async loadLists() {
    if (this.blocks === null) {
      const b = (await this.state.storage.get("blocks")) || [];
      this.blocks = new Set(b);
    }
    if (this.bans === null) {
      const b = (await this.state.storage.get("bans")) || [];
      this.bans = new Set(b);
    }
  }

  // Rebuild sessions after hibernation wake-up
  ensureSessions() {
    if (this.sessions.size > 0) return;
    let sockets = [];
    try { sockets = this.state.getWebSockets(); } catch (e) { sockets = []; }
    const byCid = new Map();
    for (const ws of sockets) {
      let att = null;
      try { att = ws.deserializeAttachment(); } catch (e) { att = null; }
      if (!att || !att.cid) continue;
      const s = {
        ws, cid: att.cid, country: att.country || "XX",
        gender: att.gender || null, interest: att.interest || "both",
        scope: att.scope || "world", state: att.state || "idle",
        partner: null, partnerCid: att.partnerCid || null,
        lastPartnerCid: att.lastPartnerCid || null,
        buffer: [], msgTimes: [],
      };
      this.sessions.set(ws, s);
      byCid.set(s.cid, s);
      if (s.state === "waiting") this.queue.push(ws);
    }
    for (const s of this.sessions.values()) {
      if (s.partnerCid && byCid.has(s.partnerCid)) {
        s.partner = byCid.get(s.partnerCid).ws;
      } else if (s.state === "chatting") {
        s.state = "idle"; s.partnerCid = null;
      }
    }
  }

  saveAttachment(s) {
    try {
      s.ws.serializeAttachment({
        cid: s.cid, country: s.country, gender: s.gender,
        interest: s.interest, scope: s.scope, state: s.state,
        partnerCid: s.partnerCid, lastPartnerCid: s.lastPartnerCid,
      });
    } catch (e) { /* test mocks may not support it */ }
  }

  send(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch (e) { /* gone */ }
  }

  broadcastOnline() {
    const now = Date.now();
    if (now - this.lastBroadcast < 1000) return;
    this.lastBroadcast = now;
    const n = this.sessions.size;
    for (const ws of this.sessions.keys()) this.send(ws, { t: "online", n });
  }

  connect(ws, cid, country) {
    this.ensureSessions();
    const s = {
      ws, cid, country: country || "XX",
      gender: null, interest: "both", scope: "world",
      state: "idle", partner: null, partnerCid: null,
      lastPartnerCid: null, buffer: [], msgTimes: [],
    };
    this.sessions.set(ws, s);
    this.saveAttachment(s);
    this.send(ws, { t: "online", n: this.sessions.size });
    this.broadcastOnline();
    return s;
  }

  compatible(a, b) {
    if (a.cid === b.cid) return false;
    if (a.lastPartnerCid === b.cid || b.lastPartnerCid === a.cid) return false;
    if (this.blocks && this.blocks.has(pairKey(a.cid, b.cid))) return false;
    // gender / interest, both directions
    if (a.interest !== "both" && a.interest !== b.gender) return false;
    if (b.interest !== "both" && b.interest !== a.gender) return false;
    // country scope, both directions
    if (a.scope === "bd" && b.country !== "BD") return false;
    if (b.scope === "bd" && a.country !== "BD") return false;
    return true;
  }

  tryMatch(ws) {
    const s = this.sessions.get(ws);
    if (!s || s.state !== "waiting") return false;
    for (let i = 0; i < this.queue.length; i++) {
      const otherWs = this.queue[i];
      if (otherWs === ws) continue;
      const o = this.sessions.get(otherWs);
      if (!o || o.state !== "waiting") continue;
      if (!this.compatible(s, o)) continue;
      // match!
      this.queue = this.queue.filter((q) => q !== ws && q !== otherWs);
      const buffer = [];
      s.state = "chatting"; s.partner = otherWs; s.partnerCid = o.cid; s.buffer = buffer;
      o.state = "chatting"; o.partner = ws; o.partnerCid = s.cid; o.buffer = buffer;
      this.saveAttachment(s); this.saveAttachment(o);
      this.send(ws, { t: "matched" });
      this.send(otherWs, { t: "matched" });
      return true;
    }
    return false;
  }

  unpair(s, notifyPartner) {
    if (s.partner) {
      const p = this.sessions.get(s.partner);
      if (p) {
        p.lastPartnerCid = s.cid;
        p.partner = null; p.partnerCid = null; p.buffer = [];
        if (p.state === "chatting") p.state = "idle";
        this.saveAttachment(p);
        if (notifyPartner) this.send(p.ws, { t: "partner_left" });
      }
      s.lastPartnerCid = s.partnerCid;
    }
    s.partner = null; s.partnerCid = null; s.buffer = [];
    if (s.state === "chatting") s.state = "idle";
    this.saveAttachment(s);
  }

  removeFromQueue(ws) {
    this.queue = this.queue.filter((q) => q !== ws);
  }

  async handleFind(ws, data) {
    await this.loadLists();
    const s = this.sessions.get(ws);
    if (!s) return;
    if (this.bans.has(s.cid)) { this.send(ws, { t: "banned" }); return; }
    s.gender = data.gender === "female" ? "female" : "male";
    s.interest = ["male", "female", "both"].includes(data.interest) ? data.interest : "both";
    s.scope = data.scope === "bd" ? "bd" : "world";
    if (s.state === "chatting") this.unpair(s, true);
    s.state = "waiting";
    this.saveAttachment(s);
    if (!this.queue.includes(ws)) this.queue.push(ws);
    if (!this.tryMatch(ws)) this.send(ws, { t: "waiting" });
  }

  handleMsg(ws, data) {
    const s = this.sessions.get(ws);
    if (!s || s.state !== "chatting" || !s.partner) return;
    let text = String(data.text || "").slice(0, MAX_MSG_LEN).trim();
    if (!text) return;
    const now = Date.now();
    s.msgTimes = s.msgTimes.filter((t) => now - t < FLOOD_WINDOW_MS);
    if (s.msgTimes.length >= FLOOD_LIMIT) {
      this.send(ws, { t: "warn", reason: "flood" });
      return;
    }
    if (containsPrivateInfo(text)) {
      this.send(ws, { t: "warn", reason: "private" });
      return;
    }
    s.msgTimes.push(now);
    text = maskBadWords(text);
    s.buffer.push({ from: s.cid, text, ts: now });
    if (s.buffer.length > BUFFER_CAP) s.buffer.shift();
    this.send(s.partner, { t: "msg", text });
    this.send(ws, { t: "sent" });
  }

  async handleReport(ws) {
    const s = this.sessions.get(ws);
    if (!s || !s.partnerCid) return;
    const reports = (await this.state.storage.get("reports")) || [];
    reports.push({
      ts: Date.now(),
      reporter: s.cid,
      reported: s.partnerCid,
      messages: s.buffer.map((m) => ({
        who: m.from === s.cid ? "reporter" : "reported",
        text: m.text,
      })),
    });
    while (reports.length > REPORT_CAP) reports.shift();
    await this.state.storage.put("reports", reports);
    this.send(ws, { t: "reported" });
  }

  async handleBlock(ws) {
    await this.loadLists();
    const s = this.sessions.get(ws);
    if (!s || !s.partnerCid) return;
    this.blocks.add(pairKey(s.cid, s.partnerCid));
    await this.state.storage.put("blocks", [...this.blocks].slice(-5000));
    this.unpair(s, true);
    this.send(ws, { t: "blocked" });
  }

  async webSocketMessage(ws, raw) {
    this.ensureSessions();
    let data;
    try { data = JSON.parse(raw); } catch (e) { return; }
    const s = this.sessions.get(ws);
    if (!s) return;
    switch (data.t) {
      case "find": await this.handleFind(ws, data); break;
      case "msg": this.handleMsg(ws, data); break;
      case "typing":
        if (s.partner) this.send(s.partner, { t: "typing", on: !!data.on });
        break;
      case "seen":
        if (s.partner) this.send(s.partner, { t: "seen" });
        break;
      case "next":
        this.unpair(s, true);
        await this.handleFind(ws, {
          gender: s.gender, interest: s.interest, scope: s.scope,
        });
        break;
      case "end":
        this.unpair(s, true);
        this.removeFromQueue(ws);
        s.state = "idle"; this.saveAttachment(s);
        break;
      case "report": await this.handleReport(ws); break;
      case "block": await this.handleBlock(ws); break;
      case "ping": this.send(ws, { t: "online", n: this.sessions.size }); break;
    }
  }

  webSocketClose(ws) {
    this.ensureSessions();
    const s = this.sessions.get(ws);
    if (s) {
      this.unpair(s, true);
      this.removeFromQueue(ws);
      this.sessions.delete(ws);
    }
    this.broadcastOnline();
  }

  webSocketError(ws) { this.webSocketClose(ws); }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      const cid = (url.searchParams.get("cid") || "").slice(0, 64) ||
        crypto.randomUUID();
      const country = url.searchParams.get("country") || "XX";
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server);
      this.connect(server, cid, country);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/feedback" && request.method === "POST") {
      const text = (await request.text()).slice(0, 2000).trim();
      if (text) {
        const list = (await this.state.storage.get("feedback")) || [];
        list.push({ ts: Date.now(), text });
        while (list.length > 200) list.shift();
        await this.state.storage.put("feedback", list);
      }
      return Response.json({ ok: true });
    }
    if (url.pathname === "/admin/feedback") {
      const list = (await this.state.storage.get("feedback")) || [];
      return Response.json(list);
    }
    if (url.pathname === "/admin/reports") {
      const reports = (await this.state.storage.get("reports")) || [];
      return Response.json(reports);
    }
    if (url.pathname === "/admin/ban") {
      await this.loadLists();
      const cid = url.searchParams.get("cid") || "";
      if (cid) {
        this.bans.add(cid);
        await this.state.storage.put("bans", [...this.bans].slice(-5000));
        // kick if online
        this.ensureSessions();
        for (const [ws, s] of this.sessions) {
          if (s.cid === cid) {
            this.unpair(s, true);
            this.removeFromQueue(ws);
            s.state = "idle"; this.saveAttachment(s);
            this.send(ws, { t: "banned" });
          }
        }
      }
      return Response.json({ ok: true, bans: this.bans.size });
    }
    return new Response("Not found", { status: 404 });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      const cid = url.searchParams.get("cid") || "";
      const country = (request.cf && request.cf.country) || "XX";
      const id = env.LOBBY.idFromName("global");
      const stub = env.LOBBY.get(id);
      const inner = new URL("https://lobby/ws");
      inner.searchParams.set("cid", cid);
      inner.searchParams.set("country", country);
      return stub.fetch(new Request(inner.toString(), request));
    }
    if (url.pathname === "/feedback" && request.method === "POST") {
      const id = env.LOBBY.idFromName("global");
      return env.LOBBY.get(id).fetch(request);
    }
    if (url.pathname.startsWith("/admin/")) {
      const key = url.searchParams.get("key") || "";
      if (!env.ADMIN_KEY || key !== env.ADMIN_KEY) {
        return new Response("Unauthorized", { status: 401 });
      }
      const id = env.LOBBY.idFromName("global");
      const stub = env.LOBBY.get(id);
      return stub.fetch(request);
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(HTML, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
};

const HTML = `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<title>অচেনা আড্ডা — Talk to one random stranger</title>
<meta name="description" content="Anonymous random text chat. No signup, zero history. একজন অচেনা মানুষের সাথে কথা বলুন।">
<style>
:root{
  --bg:#16121f; --card:#221b33; --card2:#2a2140; --text:#f4f1ff; --muted:#a79fc0;
  --purple:#7c3aed; --purple2:#9d5cff; --yellow:#facc15; --green:#22c55e;
  --bubble-me:#7c3aed; --bubble-them:#2e2750; --border:#372d55; --danger:#f43f5e;
}
body.light{
  --bg:#f3f0ff; --card:#ffffff; --card2:#efe9ff; --text:#1d1730; --muted:#6b6390;
  --bubble-them:#e9e2ff; --border:#ddd2ff;
}
*{box-sizing:border-box; margin:0; padding:0; -webkit-tap-highlight-color:transparent}
body{background:var(--bg); color:var(--text); font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; min-height:100dvh}
.wrap{max-width:560px; margin:0 auto; padding:14px 16px 24px; min-height:100dvh; display:flex; flex-direction:column}
.topbar{display:flex; justify-content:flex-end; gap:10px; padding:4px 0 10px}
.iconbtn{width:42px;height:42px;border-radius:50%;border:1px solid var(--border);background:var(--card);color:var(--text);font-size:19px;cursor:pointer}
.card{background:var(--card);border:1px solid var(--border);border-radius:26px;padding:26px 22px}
.logo{display:flex;align-items:center;gap:0;margin-bottom:12px}
.logo .c1,.logo .c2{width:44px;height:44px;border-radius:50%}
.logo .c1{background:var(--purple)}
.logo .c2{background:var(--yellow);margin-left:-16px;opacity:.95}
.brand{color:var(--muted);font-weight:700;font-size:17px;margin-bottom:14px}
h1{font-size:38px;line-height:1.15;margin-bottom:12px}
.sub{color:var(--muted);font-size:17px;margin-bottom:16px}
.online{display:flex;align-items:center;gap:8px;font-size:16px;margin-bottom:20px}
.dot{width:11px;height:11px;border-radius:50%;background:var(--green);box-shadow:0 0 8px var(--green)}
.online b{font-size:19px}
.startbtn{width:100%;padding:18px;border:none;border-radius:999px;background:linear-gradient(90deg,var(--purple),var(--purple2));color:#fff;font-size:19px;font-weight:800;cursor:pointer}
.startbtn:disabled{opacity:.4;cursor:not-allowed}
.badge{display:inline-flex;align-items:center;gap:7px;background:var(--card2);color:var(--yellow);border:1px solid var(--border);padding:8px 16px;border-radius:999px;font-weight:700;margin:18px auto 14px}
.center{text-align:center}
.checks{list-style:none;text-align:left;max-width:320px;margin:0 auto 16px;font-size:16px;line-height:2}
.checks li::before{content:"✓ ";color:var(--green);font-weight:800}
.fine{color:var(--muted);font-size:14.5px;line-height:1.55;text-align:center}
.footer{margin-top:auto;padding-top:22px;text-align:center;color:var(--muted);font-size:14px}
.footer a{color:var(--muted);margin:0 6px;cursor:pointer;text-decoration:underline}
.hidden{display:none!important}
.backrow{display:flex;align-items:center;gap:10px;margin-bottom:14px}
.backrow button{background:none;border:none;color:var(--text);font-size:24px;cursor:pointer}
.backrow h2{font-size:24px}
.rule{display:flex;gap:14px;padding:11px 0;border-bottom:1px solid var(--border);font-size:15.5px;line-height:1.45}
.rule:last-child{border-bottom:none}
.tag{flex:0 0 auto;background:var(--card2);color:var(--yellow);font-weight:800;font-size:12px;padding:4px 9px;border-radius:8px;height:fit-content;letter-spacing:.4px}
.q{font-weight:700;font-size:16px;margin:18px 0 10px}
.opts{display:flex;gap:10px}
.opt{flex:1;padding:14px 6px;border-radius:16px;border:2px solid var(--border);background:var(--card);color:var(--text);font-size:16px;font-weight:700;cursor:pointer;text-align:center}
.opt.sel{border-color:var(--purple2);background:var(--card2)}
.agree{display:flex;gap:12px;align-items:flex-start;background:var(--card);border:1px solid var(--border);border-radius:18px;padding:16px;margin:18px 0;font-size:15.5px;line-height:1.5;cursor:pointer}
.agree input{width:24px;height:24px;margin-top:2px;accent-color:var(--purple)}
.chathead{display:flex;align-items:center;gap:10px;padding:6px 0 12px;border-bottom:1px solid var(--border)}
.chathead .st{flex:1}
.chathead .st b{font-size:17px;display:block}
.chathead .st span{color:var(--muted);font-size:13.5px}
.menuwrap{position:relative}
.menu{position:absolute;right:0;top:48px;background:var(--card);border:1px solid var(--border);border-radius:16px;min-width:240px;box-shadow:0 12px 32px rgba(0,0,0,.45);z-index:20;overflow:hidden}
.menu button{display:block;width:100%;text-align:left;background:none;border:none;color:var(--text);padding:14px 18px;font-size:15.5px;cursor:pointer;border-bottom:1px solid var(--border)}
.menu button:last-child{border-bottom:none}
.menu button.danger{color:var(--danger)}
.msgs{flex:1;overflow-y:auto;padding:16px 2px;display:flex;flex-direction:column;gap:8px;min-height:200px}
.bubble{max-width:78%;padding:11px 15px;border-radius:20px;font-size:16px;line-height:1.45;word-wrap:break-word;white-space:pre-wrap}
.bubble.me{align-self:flex-end;background:var(--bubble-me);color:#fff;border-bottom-right-radius:6px}
.bubble.them{align-self:flex-start;background:var(--bubble-them);border-bottom-left-radius:6px}
.sys{align-self:center;color:var(--muted);font-size:13.5px;text-align:center;padding:6px 10px}
.seen{align-self:flex-end;color:var(--muted);font-size:12px;margin-top:-4px}
.typing{color:var(--muted);font-size:13.5px;padding:2px 4px;min-height:20px}
.inputrow{display:flex;gap:9px;padding-top:10px;border-top:1px solid var(--border);align-items:center}
.nextbtn{padding:13px 18px;border-radius:999px;border:2px solid var(--yellow);background:transparent;color:var(--yellow);font-weight:800;font-size:15px;cursor:pointer}
.nextbtn.confirm{background:var(--yellow);color:#1d1730}
.inputrow input{flex:1;padding:14px 16px;border-radius:999px;border:1px solid var(--border);background:var(--card);color:var(--text);font-size:16px;outline:none;min-width:0}
.sendbtn{width:50px;height:50px;flex:0 0 auto;border-radius:50%;border:none;background:var(--purple);color:#fff;font-size:20px;cursor:pointer}
.spinner{width:46px;height:46px;border:5px solid var(--border);border-top-color:var(--yellow);border-radius:50%;margin:60px auto 18px;animation:spin 0.9s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.saveditem{background:var(--card);border:1px solid var(--border);border-radius:16px;padding:14px 16px;margin-bottom:10px}
.saveditem .when{color:var(--muted);font-size:13px;margin-bottom:6px}
.saveditem pre{white-space:pre-wrap;font-family:inherit;font-size:14.5px;max-height:120px;overflow:hidden}
.saveditem .acts{margin-top:10px;display:flex;gap:14px}
.saveditem .acts a{color:var(--purple2);cursor:pointer;font-size:14px;font-weight:700}
.page h2{margin-bottom:14px}
.page p{line-height:1.65;margin-bottom:12px;color:var(--text);font-size:15.5px}
.page textarea{width:100%;min-height:110px;border-radius:14px;border:1px solid var(--border);background:var(--card);color:var(--text);padding:13px;font-size:15px;font-family:inherit}
</style>
</head>
<body>
<div class="wrap">

  <!-- HOME -->
  <div id="screen-home">
    <div class="topbar">
      <button class="iconbtn" id="btn-saved" title="Saved chats">🔖</button>
      <button class="iconbtn" id="btn-theme" title="Dark / Light">☀️</button>
    </div>
    <div class="card">
      <div class="logo"><div class="c1"></div><div class="c2"></div></div>
      <div class="brand">অচেনা আড্ডা · Ochena Adda</div>
      <h1>একজন অচেনা মানুষের সাথে কথা বলুন।</h1>
      <div class="sub">Text only. No signup.</div>
      <div class="online"><span class="dot"></span><b id="online-n">–</b><span>strangers online now</span></div>
      <button class="startbtn" id="btn-start">Start chatting</button>
      <div class="center"><span class="badge">🔒 Zero history</span></div>
      <ul class="checks">
        <li>No signup, no profile</li>
        <li>Chats are temporary</li>
        <li>Deleted when you leave</li>
      </ul>
      <p class="fine">We keep no chat history: a chat is deleted as soon as you both leave it. Only a reported chat is kept, for safety review. You must be 18 or older to use this site.</p>
    </div>
    <div class="footer">
      <a data-page="help">Help</a>·<a data-page="feedback">Feedback</a>·<a data-page="updates">Updates</a>·<a data-page="terms">Terms</a>·<a data-page="privacy">Privacy</a>
    </div>
  </div>

  <!-- SETUP -->
  <div id="screen-setup" class="hidden">
    <div class="backrow"><button id="setup-back">←</button><h2>Before you start</h2></div>
    <div class="card" style="padding:8px 20px">
      <div class="rule"><span class="tag">AGE 18</span><div>You must be 18 or older. If you are younger, please leave.</div></div>
      <div class="rule"><span class="tag">RESPECT</span><div>No harassment, threats, bullying or hate.</div></div>
      <div class="rule"><span class="tag">CLEAN</span><div>No sexual content. Do not send or ask for it.</div></div>
      <div class="rule"><span class="tag">PRIVATE</span><div>No phone numbers, links or social media.</div></div>
      <div class="rule"><span class="tag">NO SPAM</span><div>No ads, scams or selling. Nothing illegal.</div></div>
      <div class="rule"><span class="tag">HUMANS ONLY</span><div>No bots or AI agents chatting for you.</div></div>
      <div class="rule"><span class="tag">REPORT</span><div>Report rule breakers. We review and ban them.</div></div>
    </div>
    <p class="fine" style="text-align:left;margin-top:12px">Chats are deleted when they end. Reported chats are saved so we can review them.</p>

    <div class="q">আমি (I am)</div>
    <div class="opts" id="opts-gender">
      <button class="opt" data-v="male">👦 ছেলে</button>
      <button class="opt" data-v="female">👧 মেয়ে</button>
    </div>

    <div class="q">Interest — কার সাথে কথা বলতে চাই</div>
    <div class="opts" id="opts-interest">
      <button class="opt" data-v="male">ছেলে</button>
      <button class="opt" data-v="female">মেয়ে</button>
      <button class="opt" data-v="both">দুটোই</button>
    </div>

    <div class="q">Who do you want to meet?</div>
    <div class="opts" id="opts-scope">
      <button class="opt" data-v="world">🌍 Worldwide</button>
      <button class="opt" data-v="bd">🇧🇩 Only Bangladesh</button>
    </div>

    <label class="agree"><input type="checkbox" id="agree"><span>I am <b>18 or older</b> and agree to the rules, Terms and Privacy Policy.</span></label>
    <button class="startbtn" id="btn-go" disabled>Start chatting</button>
  </div>

  <!-- CHAT -->
  <div id="screen-chat" class="hidden" style="display:flex;flex-direction:column;flex:1">
    <div class="chathead">
      <div class="logo" style="margin:0"><div class="c1" style="width:30px;height:30px"></div><div class="c2" style="width:30px;height:30px;margin-left:-11px"></div></div>
      <div class="st"><b id="chat-title">অচেনা আড্ডা</b><span id="chat-status">Connecting…</span></div>
      <div class="menuwrap">
        <button class="iconbtn" id="btn-menu">⋮</button>
        <div class="menu hidden" id="menu">
          <button id="m-end">End chat</button>
          <button id="m-report">🚩 Report stranger</button>
          <button id="m-block" class="danger">🚫 Block stranger</button>
          <button id="m-save">🔖 Save chat on this phone</button>
          <button id="m-sound">🔊 Sound: on</button>
          <button id="m-theme">🌙 Dark mode</button>
        </div>
      </div>
    </div>
    <div class="msgs" id="msgs"></div>
    <div class="typing" id="typing"></div>
    <div class="inputrow">
      <button class="nextbtn" id="btn-next">Next</button>
      <input id="input" type="text" placeholder="Type a message…" maxlength="1000" autocomplete="off">
      <button class="sendbtn" id="btn-send">➤</button>
    </div>
  </div>

  <!-- SAVED -->
  <div id="screen-saved" class="hidden">
    <div class="backrow"><button id="saved-back">←</button><h2>Saved chats</h2></div>
    <p class="fine" style="text-align:left;margin-bottom:14px">Saved only on this phone. The server never sees them.</p>
    <div id="saved-list"></div>
  </div>

  <!-- INFO PAGES -->
  <div id="screen-page" class="hidden page">
    <div class="backrow"><button id="page-back">←</button><h2 id="page-title"></h2></div>
    <div id="page-body"></div>
  </div>

</div>
<script>
(function(){
  var $ = function(id){ return document.getElementById(id); };
  function store(k,v){ try{ if(v===undefined) return localStorage.getItem(k); localStorage.setItem(k,v); }catch(e){ return null; } }

  var cid = store("oa_cid");
  if(!cid){ cid = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : "c"+Date.now()+Math.random().toString(36).slice(2); store("oa_cid", cid); }

  var theme = store("oa_theme") || "dark";
  var sound = store("oa_sound") !== "off";
  function applyTheme(){
    document.body.classList.toggle("light", theme === "light");
    $("btn-theme").textContent = theme === "light" ? "🌙" : "☀️";
    $("m-theme").textContent = theme === "light" ? "☀️ Light mode" : "🌙 Dark mode";
    store("oa_theme", theme);
  }
  function applySound(){
    $("m-sound").textContent = sound ? "🔊 Sound: on" : "🔇 Sound: off";
    store("oa_sound", sound ? "on" : "off");
  }

  var prefs = { gender:null, interest:"both", scope:"bd" };
  try{ var p = JSON.parse(store("oa_prefs") || "null"); if(p) prefs = p; }catch(e){}

  var ws = null, wsReady = false, reconnectTimer = null;
  var state = "home"; // home | waiting | chatting | left
  var chatLog = [];   // {who:"me"|"them", text}
  var nextArmed = false, nextTimer = null;
  var typingTimer = null, lastTypingSent = 0;

  function show(id){
    ["screen-home","screen-setup","screen-chat","screen-saved","screen-page"].forEach(function(s){
      $(s).classList.toggle("hidden", s !== id);
    });
    if(id === "screen-chat") $("screen-chat").style.display = "flex";
  }

  function beep(){
    if(!sound) return;
    try{
      var ctx = beep.ctx || (beep.ctx = new (window.AudioContext || window.webkitAudioContext)());
      var o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880; o.type = "sine";
      g.gain.setValueAtTime(0.12, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
      o.connect(g); g.connect(ctx.destination);
      o.start(); o.stop(ctx.currentTime + 0.2);
    }catch(e){}
  }

  function connect(){
    var proto = location.protocol === "https:" ? "wss://" : "ws://";
    ws = new WebSocket(proto + location.host + "/ws?cid=" + encodeURIComponent(cid));
    ws.onopen = function(){ wsReady = true; };
    ws.onmessage = function(ev){
      var d; try{ d = JSON.parse(ev.data); }catch(e){ return; }
      if(d.t === "online"){ $("online-n").textContent = d.n.toLocaleString("en-IN"); }
      else if(d.t === "waiting"){ setWaiting(); }
      else if(d.t === "matched"){ setMatched(); }
      else if(d.t === "msg"){ addBubble("them", d.text); beep(); send({t:"seen"}); }
      else if(d.t === "typing"){ $("typing").textContent = d.on ? "Stranger is typing…" : ""; }
      else if(d.t === "seen"){ showSeen(); }
      else if(d.t === "partner_left"){ partnerLeft(); }
      else if(d.t === "reported"){ addSys("Report sent. Thank you — we will review it."); }
      else if(d.t === "blocked"){ addSys("Stranger blocked. You will not meet them again."); }
      else if(d.t === "banned"){ addSys("You have been banned for breaking the rules."); state = "left"; setStatus("Banned"); }
      else if(d.t === "warn"){
        if(d.reason === "private") addSys("⚠️ Phone numbers, links and social handles are not allowed. Message not sent.");
        else if(d.reason === "flood") addSys("⚠️ Slow down a little — too many messages at once.");
      }
    };
    ws.onclose = function(){
      wsReady = false;
      if(state === "chatting" || state === "waiting") addSys("Connection lost. Reconnecting…");
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, 2000);
    };
  }
  function send(obj){ if(ws && wsReady) ws.send(JSON.stringify(obj)); }

  function setStatus(s){ $("chat-status").textContent = s; }
  function addSys(text){
    var div = document.createElement("div"); div.className = "sys"; div.textContent = text;
    $("msgs").appendChild(div); scrollMsgs();
  }
  function addBubble(who, text){
    chatLog.push({who:who, text:text});
    var div = document.createElement("div");
    div.className = "bubble " + who; div.textContent = text;
    $("msgs").appendChild(div); scrollMsgs();
  }
  function showSeen(){
    var old = document.querySelector(".seen"); if(old) old.remove();
    var div = document.createElement("div"); div.className = "seen"; div.textContent = "Seen";
    $("msgs").appendChild(div); scrollMsgs();
  }
  function scrollMsgs(){ var m = $("msgs"); m.scrollTop = m.scrollHeight; }

  function setWaiting(){
    state = "waiting";
    setStatus("Looking for a stranger…");
    $("msgs").innerHTML = '<div class="spinner"></div><div class="sys">একজন অচেনা মানুষ খুঁজছি…<br>Looking for someone who matches your choice.</div>';
    $("typing").textContent = "";
  }
  function setMatched(){
    state = "chatting"; chatLog = [];
    setStatus("Stranger connected");
    $("msgs").innerHTML = "";
    addSys("You are now chatting with a random stranger. Say hi! 👋");
    addSys("কখনো নিজের phone number, ঠিকানা বা personal তথ্য দেবেন না।");
    $("input").focus();
  }
  function partnerLeft(){
    if(state !== "chatting") return;
    state = "left";
    setStatus("Stranger disconnected");
    $("typing").textContent = "";
    addSys("Stranger disconnected. Press Next to meet someone new.");
  }

  function startFind(){
    show("screen-chat");
    chatLog = [];
    setWaiting();
    send({t:"find", gender:prefs.gender, interest:prefs.interest, scope:prefs.scope});
  }

  // ---- home / setup wiring ----
  $("btn-start").onclick = function(){ show("screen-setup"); };
  $("setup-back").onclick = function(){ show("screen-home"); };
  $("btn-theme").onclick = function(){ theme = theme === "light" ? "dark" : "light"; applyTheme(); };

  function wireOpts(id, key){
    var box = $(id);
    Array.prototype.forEach.call(box.children, function(btn){
      if(btn.getAttribute("data-v") === prefs[key]) btn.classList.add("sel");
      btn.onclick = function(){
        Array.prototype.forEach.call(box.children, function(b){ b.classList.remove("sel"); });
        btn.classList.add("sel");
        prefs[key] = btn.getAttribute("data-v");
        store("oa_prefs", JSON.stringify(prefs));
        validateSetup();
      };
    });
  }
  function validateSetup(){
    $("btn-go").disabled = !($("agree").checked && prefs.gender);
  }
  wireOpts("opts-gender","gender");
  wireOpts("opts-interest","interest");
  wireOpts("opts-scope","scope");
  $("agree").onchange = validateSetup;
  validateSetup();

  $("btn-go").onclick = function(){
    if(!wsReady){ alert("Connecting… একটু অপেক্ষা করুন, তারপর আবার চাপুন।"); return; }
    startFind();
  };

  // ---- chat wiring ----
  function doSend(){
    var v = $("input").value.trim();
    if(!v) return;
    if(state !== "chatting"){ addSys("Wait for a stranger to connect first."); return; }
    send({t:"msg", text:v});
    addBubble("me", v);
    $("input").value = "";
    send({t:"typing", on:false});
  }
  $("btn-send").onclick = doSend;
  $("input").addEventListener("keydown", function(e){ if(e.key === "Enter") doSend(); });
  $("input").addEventListener("input", function(){
    var now = Date.now();
    if(now - lastTypingSent > 1200){ send({t:"typing", on:true}); lastTypingSent = now; }
    clearTimeout(typingTimer);
    typingTimer = setTimeout(function(){ send({t:"typing", on:false}); }, 1800);
  });

  $("btn-next").onclick = function(){
    if(state === "chatting" && !nextArmed){
      nextArmed = true;
      $("btn-next").textContent = "Sure?";
      $("btn-next").classList.add("confirm");
      clearTimeout(nextTimer);
      nextTimer = setTimeout(resetNext, 3000);
      return;
    }
    resetNext();
    chatLog = [];
    setWaiting();
    send({t:"next"});
  };
  function resetNext(){
    nextArmed = false;
    $("btn-next").textContent = "Next";
    $("btn-next").classList.remove("confirm");
  }

  $("btn-menu").onclick = function(e){
    e.stopPropagation();
    $("menu").classList.toggle("hidden");
  };
  document.addEventListener("click", function(){ $("menu").classList.add("hidden"); });

  $("m-end").onclick = function(){
    send({t:"end"});
    state = "home";
    show("screen-home");
  };
  $("m-report").onclick = function(){
    if(state !== "chatting"){ addSys("No stranger to report right now."); return; }
    if(confirm("Report this stranger? The chat will be saved for safety review.")) send({t:"report"});
  };
  $("m-block").onclick = function(){
    if(state !== "chatting"){ addSys("No stranger to block right now."); return; }
    if(confirm("Block this stranger? You will never be matched with them again.")){
      send({t:"block"});
      state = "left";
      setStatus("Stranger blocked");
      addSys("Press Next to meet someone new.");
    }
  };
  $("m-save").onclick = function(){
    if(!chatLog.length){ addSys("Nothing to save yet."); return; }
    var saved = [];
    try{ saved = JSON.parse(store("oa_saved") || "[]"); }catch(e){}
    var text = chatLog.map(function(m){ return (m.who === "me" ? "Me: " : "Stranger: ") + m.text; }).join("\\n");
    saved.unshift({ts: Date.now(), text: text});
    store("oa_saved", JSON.stringify(saved.slice(0, 50)));
    addSys("🔖 Chat saved on this phone.");
  };
  $("m-sound").onclick = function(){ sound = !sound; applySound(); };
  $("m-theme").onclick = function(){ theme = theme === "light" ? "dark" : "light"; applyTheme(); };

  // ---- saved chats ----
  $("btn-saved").onclick = function(){
    var saved = [];
    try{ saved = JSON.parse(store("oa_saved") || "[]"); }catch(e){}
    var list = $("saved-list");
    list.innerHTML = saved.length ? "" : '<p class="fine">No saved chats yet.</p>';
    saved.forEach(function(item, i){
      var div = document.createElement("div"); div.className = "saveditem";
      var when = document.createElement("div"); when.className = "when";
      when.textContent = new Date(item.ts).toLocaleString();
      var pre = document.createElement("pre"); pre.textContent = item.text;
      var acts = document.createElement("div"); acts.className = "acts";
      var dl = document.createElement("a"); dl.textContent = "Download .txt";
      dl.onclick = function(){
        var blob = new Blob([item.text], {type:"text/plain"});
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob); a.download = "ochena-adda-chat.txt"; a.click();
      };
      var del = document.createElement("a"); del.textContent = "Delete";
      del.onclick = function(){
        saved.splice(i,1); store("oa_saved", JSON.stringify(saved));
        $("btn-saved").onclick();
      };
      acts.appendChild(dl); acts.appendChild(del);
      div.appendChild(when); div.appendChild(pre); div.appendChild(acts);
      list.appendChild(div);
    });
    show("screen-saved");
  };
  $("saved-back").onclick = function(){ show("screen-home"); };

  // ---- info pages ----
  var PAGES = {
    help: ["Help",
      "<p><b>How it works:</b> Press Start chatting, choose who you want to meet, and we connect you with one random stranger. Press <b>Next</b> anytime to meet someone new.</p>" +
      "<p><b>Is it really anonymous?</b> Yes. No signup, no profile, no name. Chats are deleted when they end — only a reported chat is kept for safety review.</p>" +
      "<p><b>Someone is behaving badly?</b> Use the ⋮ menu to Report or Block them. Blocked strangers are never matched with you again.</p>" +
      "<p><b>Stay safe:</b> never share your phone number, address, school/workplace, or social media. The site blocks phone numbers and links automatically.</p>"],
    feedback: ["Feedback",
      "<p>তোমার মতামত আমাদের কাছে গুরুত্বপূর্ণ। নিচে লিখে পাঠাও — কী ভালো লাগল, কী বদলাতে চাও?</p>" +
      '<textarea id="fb-text" placeholder="Your feedback…"></textarea>' +
      '<button class="startbtn" style="margin-top:14px" id="fb-send">Send feedback</button>' +
      '<p id="fb-done" class="fine" style="margin-top:12px"></p>'],
    updates: ["Updates",
      "<p><b>v1.0</b> — অচেনা আড্ডা launched: random text chat, gender + interest matching, Worldwide / Only Bangladesh, report &amp; block, save chat on your phone, dark/light mode.</p>"],
    terms: ["Terms",
      "<p>You must be 18 or older to use অচেনা আড্ডা.</p>" +
      "<p>Do not harass, threaten, or bully anyone. No sexual content. No spam, ads, scams, or anything illegal. No bots.</p>" +
      "<p>We may ban anyone who breaks these rules, based on reported chats.</p>" +
      "<p>The service is provided as-is. You chat with strangers at your own risk — never share personal information.</p>"],
    privacy: ["Privacy Policy",
      "<p>We do not ask for your name, email, or phone number. There are no accounts.</p>" +
      "<p>Chats exist only in memory while you talk and are deleted when the chat ends. The only exception: if a chat is reported, that chat is saved so we can review it and ban rule breakers.</p>" +
      "<p>Your browser stores small settings on your own phone (theme, sound, matching choices, saved chats, blocked strangers). Saved chats never leave your phone.</p>" +
      "<p>Your country is detected only to power the Only Bangladesh option. We do not store your IP address in chat records.</p>"]
  };
  Array.prototype.forEach.call(document.querySelectorAll("[data-page]"), function(a){
    a.onclick = function(){
      var p = PAGES[a.getAttribute("data-page")];
      $("page-title").textContent = p[0];
      $("page-body").innerHTML = p[1];
      show("screen-page");
      var fb = $("fb-send");
      if(fb) fb.onclick = function(){
        var v = $("fb-text").value.trim();
        if(!v) return;
        fetch("/feedback", {method:"POST", body:v}).catch(function(){});
        $("fb-done").textContent = "ধন্যবাদ! Feedback পাঠানো হয়েছে।";
        $("fb-text").value = "";
      };
    };
  });
  $("page-back").onclick = function(){ show("screen-home"); };

  applyTheme();
  applySound();
  connect();
  setInterval(function(){ send({t:"ping"}); }, 25000);
})();
</script>
</body>
</html>`;
