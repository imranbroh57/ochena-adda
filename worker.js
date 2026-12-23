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
    this.friends = null;       // { cid: [friendCid, ...] }, loaded lazily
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
        lastPartnerCid: att.lastPartnerCid || null, rematchWant: false,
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
      lastPartnerCid: null, rematchWant: false, buffer: [], msgTimes: [],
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

  // Rematch: both sides of a just-ended chat tap "Chat again" to reconnect.
  clearRematch(s, notifyWanter) {
    if (s.rematchWant) s.rematchWant = false;
    for (const o of this.sessions.values()) {
      if (o !== s && o.rematchWant && o.lastPartnerCid === s.cid) {
        o.rematchWant = false;
        if (notifyWanter) this.send(o.ws, { t: "rematch_gone" });
      }
    }
  }

  async handleRematch(ws) {
    await this.loadLists();
    const s = this.sessions.get(ws);
    if (!s || s.state === "chatting" || !s.lastPartnerCid) {
      this.send(ws, { t: "rematch_gone" }); return;
    }
    if (this.blocks && this.blocks.has(pairKey(s.cid, s.lastPartnerCid))) {
      this.send(ws, { t: "rematch_gone" }); return;
    }
    let p = null;
    for (const o of this.sessions.values()) if (o.cid === s.lastPartnerCid) p = o;
    if (!p || p.state === "chatting" || p.state === "waiting" || p.lastPartnerCid !== s.cid) {
      this.send(ws, { t: "rematch_gone" }); return;
    }
    if (p.rematchWant) {
      // both want it: reconnect
      this.pairUp(s, p);
      this.send(ws, { t: "matched", rematch: true });
      this.send(p.ws, { t: "matched", rematch: true });
      return;
    }
    s.rematchWant = true;
    this.send(ws, { t: "rematch_waiting" });
    this.send(p.ws, { t: "rematch_want" });
  }

  async loadFriends() {
    if (this.friends) return;
    this.friends = (await this.state.storage.get("friends")) || {};
  }
  async saveFriends() {
    await this.state.storage.put("friends", this.friends);
  }
  areFriends(a, b) {
    return !!(this.friends && (this.friends[a] || []).includes(b));
  }
  cleanNick(n) {
    let nick = maskBadWords(String(n || "").slice(0, 24).trim());
    if (!nick || containsPrivateInfo(nick)) nick = "Stranger";
    return nick;
  }
  sessionByCid(cid) {
    for (const o of this.sessions.values()) if (o.cid === cid) return o;
    return null;
  }
  pairUp(s, p, extra) {
    const buffer = [];
    for (const x of [s, p]) {
      x.rematchWant = false; x.lastPartnerCid = null;
      x.pendingFriendFrom = null; x.pendingInviteFrom = null;
      x.state = "chatting"; x.buffer = buffer;
      this.removeFromQueue(x.ws);
    }
    s.partner = p.ws; s.partnerCid = p.cid;
    p.partner = s.ws; p.partnerCid = s.cid;
    this.saveAttachment(s); this.saveAttachment(p);
  }

  async handleFriendReq(ws, data) {
    await this.loadLists(); await this.loadFriends();
    const s = this.sessions.get(ws);
    const targetCid = s && (s.partnerCid || s.lastPartnerCid);
    if (!s || !targetCid) { this.send(ws, { t: "friend_gone" }); return; }
    if (this.areFriends(s.cid, targetCid)) { this.send(ws, { t: "friend_already" }); return; }
    if (this.blocks && this.blocks.has(pairKey(s.cid, targetCid))) {
      this.send(ws, { t: "friend_gone" }); return;
    }
    const p = this.sessionByCid(targetCid);
    if (!p) { this.send(ws, { t: "friend_gone" }); return; }
    const nick = this.cleanNick(data.nick);
    p.pendingFriendFrom = { cid: s.cid, nick };
    this.send(p.ws, { t: "friend_req_in", nick });
    this.send(ws, { t: "friend_req_sent" });
  }

  async handleFriendAccept(ws, data) {
    await this.loadFriends();
    const s = this.sessions.get(ws);
    if (!s || !s.pendingFriendFrom) return;
    const from = s.pendingFriendFrom;
    s.pendingFriendFrom = null;
    const myNick = this.cleanNick(data.nick);
    for (const [a, b] of [[s.cid, from.cid], [from.cid, s.cid]]) {
      if (!this.friends[a]) this.friends[a] = [];
      if (!this.friends[a].includes(b)) this.friends[a].push(b);
      this.friends[a] = this.friends[a].slice(-200);
    }
    await this.saveFriends();
    this.send(ws, { t: "friend_added", cid: from.cid, nick: from.nick });
    const p = this.sessionByCid(from.cid);
    if (p) this.send(p.ws, { t: "friend_added", cid: s.cid, nick: myNick });
  }

  async handleFriendChat(ws, data) {
    await this.loadLists(); await this.loadFriends();
    const s = this.sessions.get(ws);
    const targetCid = String(data.cid || "").slice(0, 64);
    if (!s || !this.areFriends(s.cid, targetCid)) {
      this.send(ws, { t: "friend_busy" }); return;
    }
    if (this.blocks && this.blocks.has(pairKey(s.cid, targetCid))) {
      this.send(ws, { t: "friend_busy" }); return;
    }
    const p = this.sessionByCid(targetCid);
    if (!p || p.state === "chatting" || p.state === "waiting") {
      this.send(ws, { t: "friend_busy" }); return;
    }
    p.pendingInviteFrom = { cid: s.cid, nick: this.cleanNick(data.nick) };
    this.send(p.ws, { t: "friend_invite", nick: p.pendingInviteFrom.nick });
    this.send(ws, { t: "friend_invite_sent" });
  }

  async handleFriendInviteAccept(ws, data) {
    await this.loadFriends();
    const s = this.sessions.get(ws);
    if (!s || !s.pendingInviteFrom) return;
    const from = s.pendingInviteFrom;
    s.pendingInviteFrom = null;
    const p = this.sessionByCid(from.cid);
    if (!p || p.state === "chatting" || !this.areFriends(s.cid, from.cid)) {
      this.send(ws, { t: "friend_busy" }); return;
    }
    const myNick = this.cleanNick(data.nick);
    this.pairUp(s, p);
    this.send(ws, { t: "matched", friend: true, nick: from.nick });
    this.send(p.ws, { t: "matched", friend: true, nick: myNick });
  }

  async handleFind(ws, data) {
    await this.loadLists();
    const s = this.sessions.get(ws);
    if (!s) return;
    if (this.bans.has(s.cid)) { this.send(ws, { t: "banned" }); return; }
    // Optional Cloudflare Turnstile captcha (active only if keys are set)
    if (this.env.TURNSTILE_SECRET && !s.verified) {
      let ok = false;
      try {
        const form = new FormData();
        form.append("secret", this.env.TURNSTILE_SECRET);
        form.append("response", String(data.captcha || ""));
        const res = await fetch(
          "https://challenges.cloudflare.com/turnstile/v0/siteverify",
          { method: "POST", body: form }
        );
        const out = await res.json();
        ok = !!out.success;
      } catch (e) { ok = false; }
      if (!ok) { this.send(ws, { t: "captcha_fail" }); return; }
      s.verified = true;
    }
    s.gender = data.gender === "female" ? "female" : "male";
    s.interest = ["male", "female", "both"].includes(data.interest) ? data.interest : "both";
    s.scope = data.scope === "bd" ? "bd" : "world";
    this.clearRematch(s, true);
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
    const id = String(data.id || "").slice(0, 40);
    s.buffer.push({ id, from: s.cid, text, ts: now });
    if (s.buffer.length > BUFFER_CAP) s.buffer.shift();
    this.send(s.partner, { t: "msg", id, text });
    this.send(ws, { t: "sent", id });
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
    await this.loadLists(); await this.loadFriends();
    const bs = this.sessions.get(ws);
    if (bs && bs.partnerCid && this.areFriends(bs.cid, bs.partnerCid)) {
      this.friends[bs.cid] = (this.friends[bs.cid] || []).filter((c) => c !== bs.partnerCid);
      this.friends[bs.partnerCid] = (this.friends[bs.partnerCid] || []).filter((c) => c !== bs.cid);
      await this.saveFriends();
      const bp = this.sessionByCid(bs.partnerCid);
      if (bp) this.send(bp.ws, { t: "friend_removed", cid: bs.cid });
    }
    const s = this.sessions.get(ws);
    if (!s || !s.partnerCid) return;
    this.clearRematch(s, true);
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
      case "react": {
        const allowed = ["❤️", "😂", "😮", "😢", "😡", "👍"];
        const emoji = allowed.includes(data.emoji) ? data.emoji : null;
        const id = String(data.id || "").slice(0, 40);
        if (s.partner && id) this.send(s.partner, { t: "react", id, emoji });
        break;
      }
      case "next":
        this.unpair(s, true);
        await this.handleFind(ws, {
          gender: s.gender, interest: s.interest, scope: s.scope,
        });
        break;
      case "rematch": await this.handleRematch(ws); break;
      case "friend_req": await this.handleFriendReq(ws, data); break;
      case "friend_accept": await this.handleFriendAccept(ws, data); break;
      case "friend_decline": {
        const from = s.pendingFriendFrom; s.pendingFriendFrom = null;
        const rp = from && this.sessionByCid(from.cid);
        if (rp) this.send(rp.ws, { t: "friend_declined" });
        break;
      }
      case "friend_chat": await this.handleFriendChat(ws, data); break;
      case "friend_invite_accept": await this.handleFriendInviteAccept(ws, data); break;
      case "friend_invite_decline": {
        const from = s.pendingInviteFrom; s.pendingInviteFrom = null;
        const rp = from && this.sessionByCid(from.cid);
        if (rp) this.send(rp.ws, { t: "friend_invite_declined" });
        break;
      }
      case "friends_status": {
        await this.loadFriends();
        const cids = Array.isArray(data.cids) ? data.cids.slice(0, 100) : [];
        const online = cids.filter((c) =>
          this.areFriends(s.cid, c) && !!this.sessionByCid(c));
        this.send(ws, { t: "friends_status", online });
        break;
      }
      case "friend_remove": {
        await this.loadFriends();
        const targetCid = String(data.cid || "").slice(0, 64);
        if (this.areFriends(s.cid, targetCid)) {
          this.friends[s.cid] = (this.friends[s.cid] || []).filter((c) => c !== targetCid);
          this.friends[targetCid] = (this.friends[targetCid] || []).filter((c) => c !== s.cid);
          await this.saveFriends();
          const rp = this.sessionByCid(targetCid);
          if (rp) this.send(rp.ws, { t: "friend_removed", cid: s.cid });
        }
        break;
      }
      case "end":
        this.clearRematch(s, true);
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
      this.clearRematch(s, true);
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


    if (url.pathname === "/robots.txt") {
      return new Response("User-agent: *\nAllow: /\nSitemap: https://ochena.addabd.workers.dev/sitemap.xml\n",
        { headers: { "content-type": "text/plain" } });
    }
    if (url.pathname === "/sitemap.xml") {
      return new Response('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://ochena.addabd.workers.dev/</loc></url></urlset>',
        { headers: { "content-type": "application/xml" } });
    }
    if (url.pathname === "/manifest.json") {
      return new Response(JSON.stringify({
        name: "অচেনা আড্ডা — Ochena Adda",
        short_name: "অচেনা আড্ডা",
        start_url: "/",
        display: "standalone",
        background_color: "#0a0a0a",
        theme_color: "#0a0a0a",
        icons: [
          { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "/icon-512.png", sizes: "512x512", type: "image/png" }
        ]
      }), { headers: { "content-type": "application/manifest+json" } });
    }
    if (url.pathname === "/icon-192.png" || url.pathname === "/icon-512.png" || url.pathname === "/favicon.ico") {
      const b64 = url.pathname.includes("192") ? ICON_192 : ICON_512;
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Response(bytes, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      const page = HTML.replace(
        "__TURNSTILE_SITE_KEY__",
        env.TURNSTILE_SITE_KEY || ""
      );
      return new Response(page, {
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
<meta name="google-site-verification" content="dwqwI7mMpyo8kMSsWjKTXgTT7gscC8p8i7QUlLAbhZI">
<link rel="manifest" href="/manifest.json">
<meta name="theme-color" content="#0a0a0a">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
<link rel="icon" type="image/png" sizes="512x512" href="/icon-512.png">
<link rel="shortcut icon" href="/favicon.ico">
<meta property="og:site_name" content="অচেনা আড্ডা">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"অচেনা আড্ডা","alternateName":"Ochena Adda","url":"https://ochena.addabd.workers.dev/"}</script>
<meta name="description" content="অচেনা আড্ডা (Ochena Adda) — বাংলাদেশের anonymous random chat. পরিচয় গোপন রেখে অচেনা মানুষের সাথে আড্ডা দিন। No signup, zero history, text only.">
<meta name="keywords" content="অচেনা আড্ডা, ochena adda, ochena addabd, anonymous chat bangladesh, random chat bd, stranger chat, বাংলা চ্যাট, অচেনা মানুষের সাথে চ্যাট">
<meta property="og:title" content="অচেনা আড্ডা — Ochena Adda">
<meta property="og:description" content="পরিচয় গোপন রেখে একজন অচেনা মানুষের সাথে কথা বলুন। No signup, zero history.">
<meta property="og:type" content="website">
<meta property="og:url" content="https://ochena.addabd.workers.dev/">
<meta property="og:image" content="https://ochena.addabd.workers.dev/icon-512.png">
<link rel="canonical" href="https://ochena.addabd.workers.dev/">
<style>
:root{
  --bg:#0a0a0a; --card:#141414; --card2:#1e1e1e; --text:#f5f5f5; --muted:#a3a3a3;
  --purple:#f5c518; --purple2:#ffd83d; --yellow:#f5c518; --green:#22c55e;
  --bubble-me:#171204; --bubble-them:#1c1c1c; --border:#2b2b2b; --danger:#f43f5e;
}
body.light{
  --bg:#faf7ef; --card:#ffffff; --card2:#f3ecd9; --text:#1c1a14; --muted:#6f6a5c;
  --bubble-me:#fdf3d7; --bubble-them:#f0ead8; --border:#e3d9bd;
}
*{box-sizing:border-box; margin:0; padding:0; -webkit-tap-highlight-color:transparent}
body{background:radial-gradient(600px 400px at 110% -10%, rgba(245,197,24,.13), transparent 60%),radial-gradient(500px 380px at -20% 110%, rgba(245,197,24,.09), transparent 60%),var(--bg); color:var(--text); font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; min-height:100dvh}
.wrap{max-width:560px; margin:0 auto; padding:14px 16px 24px; height:100dvh; display:flex; flex-direction:column; overflow:hidden; position:fixed; top:0; left:0; right:0}
#screen-home,#screen-setup,#screen-saved,#screen-page,#screen-friends{overflow-y:auto;flex:1;min-height:0}
#screen-chat{min-height:0}
.chathead,.inputbar{flex-shrink:0}
.topbar{display:flex; justify-content:flex-end; gap:10px; padding:4px 0 10px}
.iconbtn{width:42px;height:42px;border-radius:50%;border:1px solid var(--border);background:var(--card);color:var(--text);font-size:19px;cursor:pointer}
.card{background:var(--card);border:1px solid var(--border);border-radius:26px;padding:26px 22px}
.logo{display:flex;align-items:center;gap:0;margin-bottom:12px}
.logo .c1,.logo .c2{width:44px;height:44px;border-radius:50%}
.logo .c1{background:#3a3a3a}
.logo .c2{background:var(--yellow);margin-left:-16px;opacity:.95}
.brand{color:var(--muted);font-weight:700;font-size:17px;margin-bottom:14px}
h1{font-size:38px;line-height:1.15;margin-bottom:12px}
.sub{color:var(--muted);font-size:17px;margin-bottom:16px}
.online{display:flex;align-items:center;gap:8px;font-size:16px;margin-bottom:20px}
.dot{width:11px;height:11px;border-radius:50%;background:var(--green);box-shadow:0 0 8px var(--green)}
.online b{font-size:19px}
.startbtn{width:100%;padding:18px;border:none;border-radius:999px;background:var(--yellow);color:#141000;font-size:19px;font-weight:800;cursor:pointer}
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
.chathead{display:flex;align-items:center;gap:12px;background:var(--card);border:1px solid var(--border);border-radius:20px;padding:13px 16px;margin-bottom:6px}
.chathead .st{flex:1;min-width:0}
.chathead .st b{font-size:15.5px;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.chathead .st span{color:var(--muted);font-size:13.5px;display:flex;align-items:center;gap:6px}
.chathead .st .dot{width:9px;height:9px}
.bwrap{position:relative;max-width:78%}
.bwrap.me{align-self:flex-end}
.bwrap.them{align-self:flex-start}
.bwrap .bubble{max-width:100%}
.reactbadge{position:absolute;bottom:-11px;background:var(--card2);border:1px solid var(--border);border-radius:999px;padding:1px 7px;font-size:14px;line-height:1.5}
.bwrap.me .reactbadge{left:-8px}
.bwrap.them .reactbadge{right:-8px}
.reactpicker{position:absolute;bottom:calc(100% + 8px);background:var(--card);border:1px solid var(--border);border-radius:999px;padding:5px 8px;display:flex;gap:2px;box-shadow:0 10px 28px rgba(0,0,0,.45);z-index:15}
.bwrap.me .reactpicker{right:0}
.bwrap.them .reactpicker{left:0}
.reactpicker button{background:none;border:none;font-size:23px;cursor:pointer;padding:3px 5px;border-radius:50%}
.sys.red{color:var(--danger);font-weight:700;font-size:15px}
.overcard{background:var(--card);border:1px solid var(--border);border-radius:22px;padding:20px 18px;text-align:center;margin-top:10px}
.overcard h3{font-size:18px;margin-bottom:15px}
.overcard .row{display:flex;gap:10px;margin-bottom:10px}
.overcard .row button{flex:1;padding:15px;border-radius:16px;border:1px solid var(--border);background:var(--card2);color:var(--text);font-size:16px;font-weight:800;cursor:pointer}
.overcard .row button.primary{background:var(--yellow);color:#141000;border:none}
.overcard .rematchbtn{width:100%;padding:16px;border-radius:999px;border:none;background:var(--yellow);color:#141000;font-size:16px;font-weight:800;cursor:pointer;margin-bottom:10px;font-family:inherit}
.overcard .rematchbtn:disabled{opacity:.65;cursor:default}
.overcard .friendbtn{width:100%;padding:15px;border-radius:999px;border:2px solid var(--yellow);background:transparent;color:var(--yellow);font-size:16px;font-weight:800;cursor:pointer;margin-bottom:10px;font-family:inherit}
.friendsbtn{width:100%;padding:15px;border-radius:999px;border:2px solid var(--yellow);background:transparent;color:var(--yellow);font-size:17px;font-weight:800;cursor:pointer;margin-top:12px;font-family:inherit}
.friendrow{display:flex;align-items:center;gap:12px;background:var(--card);border:1px solid var(--border);border-radius:18px;padding:14px 16px;margin-bottom:10px}
.friendrow .ava{width:46px;height:46px;border-radius:50%;background:var(--card2);border:2px solid var(--yellow);color:var(--yellow);display:flex;align-items:center;justify-content:center;font-size:20px;font-weight:800;flex:0 0 auto}
.friendrow .fn{flex:1;min-width:0}
.friendrow .fn b{display:block;font-size:16.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.friendrow .fn span{font-size:13.5px;color:var(--muted)}
.friendrow .fn span.on{color:#3ecf6e}
.friendrow .fchat{padding:10px 20px;border-radius:999px;border:none;background:var(--yellow);color:#141000;font-weight:800;font-size:15px;cursor:pointer;font-family:inherit}
.friendrow .fchat:disabled{opacity:.45;cursor:default}
.friendrow .frm{background:none;border:none;color:var(--muted);font-size:18px;cursor:pointer;padding:6px}
.popwrap{position:fixed;inset:0;background:rgba(0,0,0,.65);display:flex;align-items:center;justify-content:center;z-index:50;padding:22px}
.popcard{background:var(--card);border:1px solid var(--border);border-radius:26px;padding:28px 24px;text-align:center;max-width:360px;width:100%}
.popcard .ava{width:76px;height:76px;border-radius:50%;background:var(--card2);border:3px solid var(--yellow);color:var(--yellow);display:flex;align-items:center;justify-content:center;font-size:34px;font-weight:800;margin:0 auto 16px}
.popcard h3{font-size:20px;margin-bottom:22px;line-height:1.4}
.popcard .paccept{width:100%;padding:16px;border-radius:999px;border:none;background:var(--yellow);color:#141000;font-size:17px;font-weight:800;cursor:pointer;margin-bottom:10px;font-family:inherit}
.popcard .pdecline{width:100%;padding:15px;border-radius:999px;border:1px solid var(--border);background:transparent;color:var(--text);font-size:16px;font-weight:700;cursor:pointer;font-family:inherit}
.overcard .savebtn{width:100%;padding:15px;border-radius:16px;border:1px solid var(--border);background:var(--card2);color:var(--text);font-size:15.5px;font-weight:700;cursor:pointer}
#captcha-box{margin:0 0 16px;display:flex;justify-content:center}
.menuwrap{position:relative}
.menu{position:absolute;right:0;top:48px;background:var(--card);border:1px solid var(--border);border-radius:16px;min-width:240px;box-shadow:0 12px 32px rgba(0,0,0,.45);z-index:20;overflow:hidden}
.menu button{display:block;width:100%;text-align:left;background:none;border:none;color:var(--text);padding:14px 18px;font-size:15.5px;cursor:pointer;border-bottom:1px solid var(--border)}
.menu button:last-child{border-bottom:none}
.menu button.danger{color:var(--danger)}
.msgs{flex:1;overflow-y:auto;padding:16px 2px;display:flex;flex-direction:column;gap:8px;min-height:0}
.bubble{max-width:78%;padding:11px 15px;border-radius:20px;font-size:16px;line-height:1.45;word-wrap:break-word;white-space:pre-wrap}
.bubble.me{align-self:flex-end;background:var(--bubble-me);color:var(--text);border:1.5px solid var(--yellow);border-bottom-right-radius:6px}
.bubble.them{align-self:flex-start;background:var(--bubble-them);border:1px solid var(--border);border-bottom-left-radius:6px}
.sys{align-self:center;color:var(--muted);font-size:13.5px;text-align:center;padding:6px 10px}
.btime{display:block;text-align:right;font-size:11.5px;color:var(--muted);margin-top:3px}
.btime .tick{color:var(--yellow);font-weight:800}
.emojibtn{flex:0 0 auto;width:38px;height:38px;border-radius:50%;border:1px solid var(--border);background:var(--card);font-size:20px;cursor:pointer}
.emojirow{display:flex;gap:2px;flex-wrap:wrap;padding:8px 2px 0}
.emojirow button{background:none;border:none;font-size:24px;cursor:pointer;padding:4px}
.seen{align-self:flex-end;color:var(--muted);font-size:12px;margin-top:-4px}
.typing{color:var(--muted);font-size:13.5px;padding:2px 4px;min-height:20px}
.inputrow{display:flex;gap:9px;padding-top:10px;border-top:1px solid var(--border);align-items:center}
.nextbtn{padding:12px 14px;flex:0 0 auto;border-radius:999px;border:2px solid var(--yellow);background:transparent;color:var(--yellow);font-weight:800;font-size:15px;cursor:pointer}
.nextbtn.confirm{background:var(--yellow);color:#141000}
.inputrow input{flex:1;padding:14px 16px;border-radius:999px;border:1px solid var(--border);background:var(--card);color:var(--text);font-size:16px;outline:none;min-width:0}
.sendbtn{width:46px;height:46px;flex:0 0 auto;border-radius:50%;border:none;background:var(--yellow);color:#141000;font-size:20px;cursor:pointer}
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
      <div class="logo"><svg width="76" height="60" viewBox="0 0 120 96" fill="none" aria-hidden="true"><rect x="4" y="6" width="66" height="48" rx="15" fill="#262626" stroke="#f5c518" stroke-width="4"/><path d="M20 52 L20 72 L42 52 Z" fill="#262626"/><rect x="48" y="30" width="68" height="48" rx="15" fill="#f5c518"/><path d="M98 76 L98 96 L76 76 Z" fill="#f5c518"/><circle cx="68" cy="54" r="5" fill="#171204"/><circle cx="82" cy="54" r="5" fill="#171204"/><circle cx="96" cy="54" r="5" fill="#171204"/></svg></div>
      <div class="brand">অচেনা আড্ডা · Ochena Adda</div>
      <h1>একজন অচেনা মানুষের সাথে কথা বলুন।</h1>
      <div class="sub">Text only. No signup.</div>
      <div class="online"><span class="dot"></span><b id="online-n">–</b><span>strangers online now</span></div>
      <button class="startbtn" id="btn-start">Start chatting</button>
      <button class="friendsbtn" id="btn-friends">👥 My Friends</button>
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
    <div id="captcha-box"></div>
    <button class="startbtn" id="btn-go" disabled>Start chatting</button>
  </div>

  <!-- CHAT -->
  <div id="screen-chat" class="hidden" style="display:flex;flex-direction:column;flex:1">
    <div class="chathead">
      <div class="logo" style="margin:0"><svg width="52" height="41" viewBox="0 0 120 96" fill="none" aria-hidden="true"><rect x="4" y="6" width="66" height="48" rx="15" fill="#262626" stroke="#f5c518" stroke-width="4"/><path d="M20 52 L20 72 L42 52 Z" fill="#262626"/><rect x="48" y="30" width="68" height="48" rx="15" fill="#f5c518"/><path d="M98 76 L98 96 L76 76 Z" fill="#f5c518"/><circle cx="68" cy="54" r="5" fill="#171204"/><circle cx="82" cy="54" r="5" fill="#171204"/><circle cx="96" cy="54" r="5" fill="#171204"/></svg></div>
      <div class="st"><b id="chat-title">অচেনা আড্ডা</b><span><span class="dot"></span><b id="chat-online" style="display:inline;font-size:13.5px">–</b>&nbsp;online · <span id="chat-status" style="display:inline">Connecting…</span></span></div>
      <div class="menuwrap">
        <button class="iconbtn" id="btn-menu">⋮</button>
        <div class="menu hidden" id="menu">
          <button id="m-friend">➕ Add friend</button>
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
      <button class="nextbtn" id="btn-next">Next ▶</button>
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

  <!-- FRIENDS -->
  <div id="screen-friends" class="hidden">
    <div class="backrow"><button id="friends-back">←</button><h2>My Friends</h2></div>
    <p class="fine" style="text-align:left;margin-bottom:14px">Friends you added from chats. Only nicknames — no real identity. Your friend list stays on this phone.</p>
    <div id="friends-list"></div>
  </div>

  <!-- FRIEND POPUP -->
  <div id="friend-pop" class="popwrap hidden">
    <div class="popcard">
      <div class="ava" id="pop-ava">?</div>
      <h3 id="pop-text"></h3>
      <button class="paccept" id="pop-accept">Accept</button>
      <button class="pdecline" id="pop-decline">Decline</button>
    </div>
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
  var nextArmed = false, nextTimer = null, rematchBtn = null;
  var typingTimer = null, lastTypingSent = 0;
  var TURNSTILE_SITE_KEY = "__TURNSTILE_SITE_KEY__";
  var captchaToken = "";

  function show(id){
    ["screen-home","screen-setup","screen-chat","screen-saved","screen-page","screen-friends"].forEach(function(s){
      $(s).classList.toggle("hidden", s !== id);
    });
    if(id === "screen-chat") $("screen-chat").style.display = "flex";
  }

  function audioCtx(){
    if(!audioCtx.ctx) audioCtx.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if(audioCtx.ctx.state === "suspended") audioCtx.ctx.resume();
    return audioCtx.ctx;
  }
  function tone(ctx, freq, start, dur, vol, type){
    var o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type || "sine"; o.frequency.value = freq;
    g.gain.setValueAtTime(vol, start);
    g.gain.exponentialRampToValueAtTime(0.001, start + dur);
    o.connect(g); g.connect(ctx.destination);
    o.start(start); o.stop(start + dur + 0.05);
  }
  // Original two-note message sound (Discord-style feel, own composition)
  function playMsgSound(){
    if(!sound) return;
    try{
      var ctx = audioCtx(), t = ctx.currentTime;
      tone(ctx, 740, t, 0.16, 0.22);
      tone(ctx, 1480, t, 0.08, 0.07);
      tone(ctx, 1108, t + 0.19, 0.35, 0.22);
      tone(ctx, 2217, t + 0.19, 0.12, 0.06);
    }catch(e){}
  }
  // Sad violin when the stranger leaves (original, user-picked)
  function playLeftSound(){
    if(!sound) return;
    try{
      var ctx = audioCtx(), t = ctx.currentTime, dur = 1.1;
      var g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.3, t + 0.08);
      g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      g.connect(ctx.destination);
      [[1, 1], [2, 0.4], [3, 0.15]].forEach(function(h){
        var o = ctx.createOscillator(), og = ctx.createGain();
        o.type = "sine";
        o.frequency.setValueAtTime(587 * h[0], t);
        o.frequency.exponentialRampToValueAtTime(440 * h[0], t + dur);
        var lfo = ctx.createOscillator(), lg = ctx.createGain();
        lfo.frequency.value = 5.5; lg.gain.value = 4 * h[0];
        lfo.connect(lg); lg.connect(o.frequency);
        og.gain.value = h[1];
        o.connect(og); og.connect(g);
        o.start(t); o.stop(t + dur + 0.05);
        lfo.start(t); lfo.stop(t + dur + 0.05);
      });
    }catch(e){}
  }
  function notify(title, body){
    try{
      if(document.hidden && "Notification" in window && Notification.permission === "granted"){
        var n = new Notification(title, { body: body, tag: "ochena-adda" });
        n.onclick = function(){ window.focus(); n.close(); };
      }
    }catch(e){}
  }

  function connect(){
    var proto = location.protocol === "https:" ? "wss://" : "ws://";
    ws = new WebSocket(proto + location.host + "/ws?cid=" + encodeURIComponent(cid));
    ws.onopen = function(){ wsReady = true; };
    ws.onmessage = function(ev){
      var d; try{ d = JSON.parse(ev.data); }catch(e){ return; }
      if(d.t === "online"){
        $("online-n").textContent = d.n.toLocaleString("en-IN");
        $("chat-online").textContent = d.n.toLocaleString("en-IN");
      }
      else if(d.t === "waiting"){ setWaiting(); }
      else if(d.t === "matched"){ setMatched(d.rematch, d.friend ? d.nick : null); }
      else if(d.t === "msg"){
        addBubble("them", d.text, d.id);
        playMsgSound();
        notify("অচেনা আড্ডা", "Stranger: " + d.text.slice(0, 80));
        send({t:"seen"});
      }
      else if(d.t === "react"){ applyReaction(d.id, d.emoji); }
      else if(d.t === "captcha_fail"){
        state = "home";
        show("screen-setup");
        captchaToken = "";
        if(window.turnstile) try{ turnstile.reset(); }catch(e){}
        validateSetup();
        alert("Captcha যাচাই হয়নি — আবার চেষ্টা করুন।");
      }
      else if(d.t === "typing"){ $("typing").textContent = d.on ? "Stranger is typing…" : ""; }
      else if(d.t === "seen"){ showSeen(); }
      else if(d.t === "partner_left"){ partnerLeft(); }
      else if(d.t === "rematch_want"){ rematchWant(); }
      else if(d.t === "rematch_waiting"){ if(rematchBtn){ rematchBtn.textContent = "Waiting for stranger…"; rematchBtn.disabled = true; } }
      else if(d.t === "rematch_gone"){ if(rematchBtn){ rematchBtn.textContent = "Stranger is gone"; rematchBtn.disabled = true; } }
      else if(d.t === "friend_req_in"){ showPop("req", d.nick); }
      else if(d.t === "friend_invite"){ showPop("invite", d.nick); }
      else if(d.t === "friend_added"){
        var fl = loadFriends().filter(function(x){ return x.cid !== d.cid; });
        fl.unshift({cid:d.cid, nick:d.nick}); saveFriends(fl);
        addSys("🎉 " + d.nick + " is now your friend!");
        playMsgSound();
        notify("অচেনা আড্ডা", d.nick + " is now your friend!");
      }
      else if(d.t === "friend_declined"){ addSys("Friend request declined."); }
      else if(d.t === "friend_already"){ addSys("You are already friends."); }
      else if(d.t === "friend_gone"){ addSys("Stranger is gone. Request not sent."); }
      else if(d.t === "friend_busy"){ alert("Friend is busy or offline right now."); renderFriends(null);
        send({t:"friends_status", cids:loadFriends().map(function(x){ return x.cid; })}); }
      else if(d.t === "friend_invite_declined"){ alert("Friend declined the chat invite."); }
      else if(d.t === "friend_removed"){
        saveFriends(loadFriends().filter(function(x){ return x.cid !== d.cid; }));
      }
      else if(d.t === "friends_status"){ renderFriends(d.online || []); }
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
  function setTitle(s){ $("chat-title").textContent = s; }
  function addSys(text, red){
    var div = document.createElement("div");
    div.className = "sys" + (red ? " red" : ""); div.textContent = text;
    $("msgs").appendChild(div); scrollMsgs();
  }
  var REACTIONS = ["❤️","😂","😮","😢","😡","👍"];
  function applyReaction(id, emoji){
    if(!id) return;
    var wrap = document.querySelector('[data-mid="' + id + '"]');
    if(!wrap) return;
    var badge = wrap.querySelector(".reactbadge");
    if(!emoji){ if(badge) badge.remove(); wrap.removeAttribute("data-react"); return; }
    wrap.setAttribute("data-react", emoji);
    if(!badge){
      badge = document.createElement("span"); badge.className = "reactbadge";
      wrap.appendChild(badge);
    }
    badge.textContent = emoji;
  }
  function openReactPicker(wrap, id){
    closeReactPicker();
    var picker = document.createElement("div"); picker.className = "reactpicker";
    REACTIONS.forEach(function(emoji){
      var b = document.createElement("button"); b.textContent = emoji;
      b.onclick = function(e){
        e.stopPropagation();
        var current = wrap.getAttribute("data-react");
        var next = current === emoji ? null : emoji;
        applyReaction(id, next);
        send({t:"react", id:id, emoji:next});
        closeReactPicker();
      };
      picker.appendChild(b);
    });
    wrap.appendChild(picker);
  }
  function closeReactPicker(){
    var p = document.querySelector(".reactpicker"); if(p) p.remove();
  }
  document.addEventListener("click", closeReactPicker);
  function addBubble(who, text, id){
    chatLog.push({who:who, text:text});
    var wrap = document.createElement("div");
    wrap.className = "bwrap " + who;
    if(id) wrap.setAttribute("data-mid", id);
    var div = document.createElement("div");
    div.className = "bubble " + who;
    var span = document.createElement("span"); span.textContent = text;
    var time = document.createElement("span"); time.className = "btime";
    time.textContent = new Date().toLocaleTimeString("en-US", {hour:"numeric", minute:"2-digit"});
    div.appendChild(span); div.appendChild(time);
    wrap.appendChild(div);
    if(id){
      var pressTimer = null;
      wrap.addEventListener("touchstart", function(){
        pressTimer = setTimeout(function(){ openReactPicker(wrap, id); }, 450);
      }, {passive:true});
      wrap.addEventListener("touchend", function(){ clearTimeout(pressTimer); });
      wrap.addEventListener("touchmove", function(){ clearTimeout(pressTimer); });
      wrap.addEventListener("dblclick", function(){ openReactPicker(wrap, id); });
      wrap.addEventListener("contextmenu", function(e){
        e.preventDefault(); openReactPicker(wrap, id);
      });
    }
    $("msgs").appendChild(wrap); scrollMsgs();
  }
  function showSeen(){
    var mine = document.querySelectorAll(".bwrap.me .btime");
    if(!mine.length) return;
    var last = mine[mine.length - 1];
    if(!last.querySelector(".tick")){
      var tick = document.createElement("span");
      tick.className = "tick"; tick.textContent = " ✓✓";
      last.appendChild(tick);
    }
  }
  function scrollMsgs(){ var m = $("msgs"); m.scrollTop = m.scrollHeight; }

  function setWaiting(){
    state = "waiting";
    setTitle("Looking for a stranger…");
    setStatus("waiting");
    $("msgs").innerHTML = '<div class="spinner"></div><div class="sys">একজন অচেনা মানুষ খুঁজছি…<br>Looking for someone who matches your choice.</div>';
    $("typing").textContent = "";
  }
  function setMatched(isRematch, friendNick){
    state = "chatting"; chatLog = []; rematchBtn = null;
    show("screen-chat");
    setTitle("Chatting with a stranger");
    setStatus("connected");
    $("msgs").innerHTML = "";
    addSys(friendNick ? "You are now chatting with your friend " + friendNick + ". Say hi! 👋" : isRematch ? "You are chatting with the same stranger again. Say hi! 👋" : "You are now chatting with a random stranger. Say hi! 👋");
    addSys("🛡️ কখনো নিজের phone number, ঠিকানা বা personal তথ্য দেবেন না।");
    playMsgSound();
    notify("অচেনা আড্ডা", "Stranger connected! Say hi 👋");
    $("input").focus();
  }
  function saveChat(){
    if(!chatLog.length){ addSys("Nothing to save yet."); return false; }
    var saved = [];
    try{ saved = JSON.parse(store("oa_saved") || "[]"); }catch(e){}
    var text = chatLog.map(function(m){ return (m.who === "me" ? "Me: " : "Stranger: ") + m.text; }).join("\\n");
    saved.unshift({ts: Date.now(), text: text});
    store("oa_saved", JSON.stringify(saved.slice(0, 50)));
    return true;
  }
  function showOverCard(heading){
    var card = document.createElement("div"); card.className = "overcard";
    var h = document.createElement("h3");
    h.textContent = heading;
    rematchBtn = document.createElement("button");
    rematchBtn.className = "rematchbtn";
    rematchBtn.textContent = "Chat again with same stranger";
    rematchBtn.onclick = function(){
      rematchBtn.textContent = "Waiting for stranger…";
      rematchBtn.disabled = true;
      send({t:"rematch"});
    };
    var row = document.createElement("div"); row.className = "row";
    var homeBtn = document.createElement("button"); homeBtn.textContent = "Home";
    homeBtn.onclick = function(){ send({t:"end"}); rematchBtn = null; state = "home"; show("screen-home"); };
    var newBtn = document.createElement("button");
    newBtn.className = "primary"; newBtn.textContent = "New chat";
    newBtn.onclick = function(){
      rematchBtn = null;
      chatLog = []; setWaiting();
      send({t:"find", gender:prefs.gender, interest:prefs.interest, scope:prefs.scope, captcha:captchaToken});
    };
    row.appendChild(homeBtn); row.appendChild(newBtn);
    var saveBtn = document.createElement("button");
    saveBtn.className = "savebtn";
    saveBtn.textContent = "🔖 Save chat on this phone";
    saveBtn.onclick = function(){
      if(saveChat()) saveBtn.textContent = "✓ Saved on this phone";
    };
    var friendBtn = document.createElement("button");
    friendBtn.className = "friendbtn";
    friendBtn.textContent = "➕ Add friend";
    friendBtn.onclick = function(){ askAddFriend(friendBtn); };
    card.appendChild(h); card.appendChild(rematchBtn);
    card.appendChild(friendBtn);
    card.appendChild(row); card.appendChild(saveBtn);
    $("msgs").appendChild(card); scrollMsgs();
  }
  function rematchWant(){
    if(state !== "left" || !rematchBtn) return;
    rematchBtn.textContent = "Stranger wants to chat again! Tap to join";
    rematchBtn.disabled = false;
    playMsgSound();
    notify("অচেনা আড্ডা", "Stranger wants to chat again! Tap to join");
    scrollMsgs();
  }
  function partnerLeft(){
    if(state !== "chatting") return;
    state = "left";
    setTitle("Stranger left");
    setStatus("disconnected");
    $("typing").textContent = "";
    playLeftSound();
    addSys("Stranger left the chat.", true);
    showOverCard("Chat over. Talk to the same stranger again?");
  }
  function endChat(){
    if(state !== "chatting"){ send({t:"end"}); state = "home"; show("screen-home"); return; }
    send({t:"end"});
    state = "left";
    setTitle("Chat ended");
    setStatus("disconnected");
    $("typing").textContent = "";
    addSys("You ended the chat.", true);
    showOverCard("Chat over. Talk to the same stranger again?");
  }

  // ---- friends ----
  function myNick(){
    var n = store("oa_nick");
    if(!n){
      n = prompt("Choose a nickname for friends (not your real name):", "");
      if(n === null) return null;
      n = n.trim().slice(0, 24) || "Stranger";
      store("oa_nick", n);
    }
    return n;
  }
  function loadFriends(){
    try{ return JSON.parse(store("oa_friends") || "[]"); }catch(e){ return []; }
  }
  function saveFriends(list){ store("oa_friends", JSON.stringify(list.slice(0, 200))); }
  function askAddFriend(btn){
    var nick = myNick();
    if(!nick) return;
    if(btn){ btn.textContent = "Request sent ✓"; btn.disabled = true; }
    send({t:"friend_req", nick:nick});
    if(state === "chatting") addSys("Friend request sent.");
  }
  var popKind = null;
  function showPop(kind, nick){
    popKind = kind;
    $("pop-ava").textContent = (nick || "?").charAt(0).toUpperCase();
    $("pop-text").textContent = kind === "req"
      ? nick + " wants to be your friend"
      : nick + " wants to chat with you";
    $("friend-pop").classList.remove("hidden");
    playMsgSound();
    notify("অচেনা আড্ডা", $("pop-text").textContent);
  }
  $("pop-accept").onclick = function(){
    $("friend-pop").classList.add("hidden");
    var nick = myNick() || "Stranger";
    if(popKind === "req") send({t:"friend_accept", nick:nick});
    else if(popKind === "invite"){
      chatLog = []; show("screen-chat"); setWaiting();
      send({t:"friend_invite_accept", nick:nick});
    }
    popKind = null;
  };
  $("pop-decline").onclick = function(){
    $("friend-pop").classList.add("hidden");
    if(popKind === "req") send({t:"friend_decline"});
    else if(popKind === "invite") send({t:"friend_invite_decline"});
    popKind = null;
  };
  function renderFriends(online){
    var list = loadFriends();
    var box = $("friends-list");
    box.innerHTML = "";
    if(!list.length){
      box.innerHTML = '<p class="fine" style="text-align:left">No friends yet. Chat with a stranger and tap "Add friend".</p>';
      return;
    }
    list.forEach(function(fr){
      var isOn = online && online.indexOf(fr.cid) >= 0;
      var row = document.createElement("div"); row.className = "friendrow";
      var ava = document.createElement("div"); ava.className = "ava";
      ava.textContent = (fr.nick || "?").charAt(0).toUpperCase();
      var fn = document.createElement("div"); fn.className = "fn";
      var b = document.createElement("b"); b.textContent = fr.nick;
      var st = document.createElement("span");
      st.textContent = online ? (isOn ? "● Online" : "○ Offline") : "Checking…";
      if(isOn) st.className = "on";
      fn.appendChild(b); fn.appendChild(st);
      var chatBtn = document.createElement("button"); chatBtn.className = "fchat";
      chatBtn.textContent = "Chat"; chatBtn.disabled = !isOn;
      chatBtn.onclick = function(){
        var nick = myNick(); if(!nick) return;
        chatBtn.textContent = "Waiting…"; chatBtn.disabled = true;
        send({t:"friend_chat", cid:fr.cid, nick:nick});
      };
      var rm = document.createElement("button"); rm.className = "frm"; rm.textContent = "✕";
      rm.onclick = function(){
        if(confirm("Remove " + fr.nick + " from friends?")){
          saveFriends(loadFriends().filter(function(x){ return x.cid !== fr.cid; }));
          send({t:"friend_remove", cid:fr.cid});
          renderFriends(online);
        }
      };
      row.appendChild(ava); row.appendChild(fn);
      row.appendChild(chatBtn); row.appendChild(rm);
      box.appendChild(row);
    });
  }
  $("btn-friends").onclick = function(){
    show("screen-friends");
    renderFriends(null);
    send({t:"friends_status", cids:loadFriends().map(function(x){ return x.cid; })});
  };
  $("friends-back").onclick = function(){ show("screen-home"); };
  $("m-friend").onclick = function(){
    if(state !== "chatting"){ addSys("Chat with a stranger first."); return; }
    askAddFriend(null);
  };

  function startFind(){
    show("screen-chat");
    chatLog = [];
    setWaiting();
    send({t:"find", gender:prefs.gender, interest:prefs.interest, scope:prefs.scope, captcha:captchaToken});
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
    var captchaOk = !TURNSTILE_SITE_KEY || !!captchaToken;
    $("btn-go").disabled = !($("agree").checked && prefs.gender && captchaOk);
  }
  if(TURNSTILE_SITE_KEY){
    var ts = document.createElement("script");
    ts.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    ts.async = true;
    ts.onload = function(){
      try{
        turnstile.render("#captcha-box", {
          sitekey: TURNSTILE_SITE_KEY,
          theme: theme === "light" ? "light" : "dark",
          callback: function(token){ captchaToken = token; validateSetup(); },
          "expired-callback": function(){ captchaToken = ""; validateSetup(); }
        });
      }catch(e){}
    };
    document.head.appendChild(ts);
  }
  wireOpts("opts-gender","gender");
  wireOpts("opts-interest","interest");
  wireOpts("opts-scope","scope");
  $("agree").onchange = validateSetup;
  validateSetup();

  $("btn-go").onclick = function(){
    if(!wsReady){ alert("Connecting… একটু অপেক্ষা করুন, তারপর আবার চাপুন।"); return; }
    try{
      if("Notification" in window && Notification.permission === "default"){
        Notification.requestPermission();
      }
    }catch(e){}
    startFind();
  };

  // ---- chat wiring ----
  function doSend(){
    var v = $("input").value.trim();
    if(!v) return;
    if(state !== "chatting"){ addSys("Wait for a stranger to connect first."); return; }
    var id = "m" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    send({t:"msg", id:id, text:v});
    addBubble("me", v, id);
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
    $("btn-next").textContent = "Next ▶";
    $("btn-next").classList.remove("confirm");
  }

  $("btn-menu").onclick = function(e){
    e.stopPropagation();
    $("menu").classList.toggle("hidden");
  };
  document.addEventListener("click", function(){ $("menu").classList.add("hidden"); });

  $("m-end").onclick = function(){ endChat(); };
  $("m-report").onclick = function(){
    if(state !== "chatting"){ addSys("No stranger to report right now."); return; }
    if(confirm("Report this stranger? The chat will be saved for safety review.")) send({t:"report"});
  };
  $("m-block").onclick = function(){
    if(state !== "chatting"){ addSys("No stranger to block right now."); return; }
    if(confirm("Block this stranger? You will never be matched with them again.")){
      send({t:"block"});
      state = "left";
      setTitle("Stranger blocked");
      setStatus("blocked");
      addSys("Press Next to meet someone new.");
    }
  };
  $("m-save").onclick = function(){
    if(saveChat()) addSys("🔖 Chat saved on this phone.");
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
      "<p><b>v1.3</b> — Friend requests: add a stranger as a friend with a nickname, see who is online, and chat again anytime. No real identity needed.</p>" +
      "<p><b>v1.2</b> — Chat again with the same stranger: when a chat ends, both sides can tap one button to reconnect.</p>" +
      "<p><b>v1.1</b> — Message reactions, background notifications with sound, chat-over card, new chat header, captcha bot protection, and a funny sound when a stranger leaves.</p>" +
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
  function fitHeight(){
    var h = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    document.querySelector(".wrap").style.height = h + "px";
  }
  if(window.visualViewport){
    window.visualViewport.addEventListener("resize", fitHeight);
    window.visualViewport.addEventListener("scroll", fitHeight);
  }
  window.addEventListener("resize", fitHeight);
  $("input").addEventListener("focus", function(){
    setTimeout(fitHeight, 150); setTimeout(fitHeight, 400); setTimeout(fitHeight, 800);
  });
  $("input").addEventListener("blur", function(){
    setTimeout(fitHeight, 150); setTimeout(fitHeight, 400);
  });
  fitHeight();
  connect();
  setInterval(function(){ send({t:"ping"}); }, 25000);
})();
</script>
</body>
</html>`;

const ICON_192 = "iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAIAAADdvvtQAAAE6UlEQVR4nO3dPXLTUBSGYYehSkFFulTsgEWkZBGsjEWkZBHsgModVF4BhWY8jm0pxt89556f96mYAYElvTlXFv55eHx83AH3+jD7ASA3AoKEgCAhIEgICBICgoSAICEgSAgIEgKChIAgISBICAgSAoKEgCAhIEgICBICgoSAICEgSAgIEgKChIAgISBICAgSAoKEgCAhIEgICBICgoSAICEgSAgIEgKChIAgISBICAgSAoKEgCAhIEg+zn4Auz8/P81+CPd4ejnMfgghPEz5pPqk0VzVvCTvgCqlc6ZnSa7XQIXr2VXfuzVOE6jVwW01ijwC2q7n6/eUbf36sVVJn4bMA1qrJ2k3l9ZKatKQbUBX6ymTzlHnhgwDalLP0dWMyjfk+iyscD276nu3xiqgy/HT4fhe7mP5p58mAfWsZ9GtIY8lrE89i1b7Oz6g2j9w9yl8TMwnUKsfx6M+e83rgSAhIEgGB3S22PeZ5JfO9r3qZRATCBICgoSAICEgSAgIEgKChIAgISBICAgSAoKEgCAhIEgICBICgmT+5wPFtP3O5fs4vKLD/21oBPSGRTeeThv1iYmAdrv83Vy1xGSdEddANes5sl43W0+g2ukcmY6ivhOoST1HRqOoaUDd6llYNNQxoJ71LIY31C6gzvUsxjbULiCM1Ssgxs9i4BBqFBD1nBrVUKOAYKFLQIyfS0OGUJeAYISAICEgSFoExAXQGv0yqEVAsENAkBAQJAQECQFBMjigs9dN8vSnPCYQJAQEiXlArGK1jQ+o/Jc84pTHEsYQKszkjYVPL4ez/2T59eNQ43szvnz7e/z179fPnpufbnvfv27B9VubZzU0ZASenb+jG0+kxeZDGhIvOVyfheVdy9ZO//ZvWW9+y7bWDAO6mnbGht49T9t/wHTz6Q3ZTqC1hjJmNIU43hyYL2FrS+ySUfySbjw94iozfZDczePjXS6flJ2K3xA2OF1EP70cuMFYkuuzMBqqx/sTypaGNlY0i3tFyir5+/XzLRcoa7dkxM3jm/MRd6ejqOrXGQ9xS39z4zO8E32f5+fn4X+nfp2+fRbfPYV2m+v1ZLoTndfGebrlFBptHmHhYwL9n3r/mSpOoPoB7fd7LrM2sIRt2e/3sx9CcZUDoh4HZQOiHh81A6IeNwUDoh5P1QKiHmelAqIef3UCop4pigREPbOk/8I50pkr9wSinukSB3R7PbwSco1+ZLIGxOwJImVA1BNHvoCoJ5RkAd1dD5dBl4Yck0wBMXsCShOQXg9D6NSoo5EjoFGzh4YWA49D9DvRLFvBhZ5AFvUwhMYegbgB2c2ezg0N3/egAVmvXD0bstjriAH5XPd0a8hof8O9sdBf+bcdmv6oRJxAzmqPIuu9YwK9UWka+fxgENB1SUvyn6YEZMi0wiArL9dAhoKcY1MEZKt8QwRkrvZHHBOQk6oNEZCfkg0RkKt6DRGQt2INEdAElRoioDnKNERA09RoiIBmKtAQAU2WvSECmi/1rWoCiiJpQwQUSMaGCCiWdA0RUDi5GiKgiBI1REBBZWmIgOJK0RABhRa/IQKKLnhDBJRA5FvVBJRGzIYIKJOADRFQMtEaIqB8QjXEe+MhYQJBQkCQEBAkBAQJAUFCQJAQECQEBAkBQUJAkBAQJAQECQFBQkCQEBAkBAQJAUFCQJD8Awfro2L8i98SAAAAAElFTkSuQmCC";
const ICON_512 = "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";
