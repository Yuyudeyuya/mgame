#!/usr/bin/env node
'use strict';
/**
 * MC 自建服务器：联机信令（本地房间）+ 云存档
 *
 * 客户端会打这些地址（见游戏内 js/netconfig.js、js/p2p.js、js/cloudsave.js）：
 *   wss://<域名>/p2p                              房主/客人的 WebRTC 信令长连接
 *   GET  https://<域名>/api/p2p/has?code=XXXX     客人输入邀请码时先问有没有这个房间
 *   GET  https://<域名>/api/health                运行状态
 *   POST https://<域名>/api/cloud                 （JSON）云端存档列表
 *   POST https://<域名>/api/cloud/push            （二进制）上传改动过的区块
 *   POST https://<域名>/api/cloud/<wid>           （JSON {since}）下载某个世界
 *   POST https://<域名>/api/cloud/<wid>/delete    （JSON）删掉云端的一份
 *   POST https://<域名>/api/cloud/<wid>/touch     （JSON）记一下“最近打开过”
 *
 * 联机：服务器只做房间号分配和信令转发，世界内容走 WebRTC 点对点，不经过这里。
 * 云存档：每个玩家名一个目录（离线账户用玩家名当身份），单个玩家最多 100 MB，7 天没打开就清掉。
 *
 * 依赖：node >= 18，只有一个 npm 包 ws
 * 运行：node server.js
 */

const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const zlib = require('node:zlib');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');

// ============================ 配置 ============================
const servePreview = process.argv.includes('--dev');
const publicGameApi = process.env.MC_PUBLIC_API === '1';
const publicGameRoutes = new Set(['/api/health', '/api/skin', '/api/public', '/api/p2p/has', '/api/capacity']);
const CONFIG = {
  // 监听端口（云flare 隧道 / 反向代理把域名指到这个端口）
  port: Number(process.env.PORT || (servePreview ? 8000 : 8780)),
  // 只监听本机时用 127.0.0.1（推荐：前面挂隧道或反向代理）；直接暴露时改成 0.0.0.0
  host: process.env.HOST || '127.0.0.1',

  // 每个房间最多几个人（游戏内本地房间是 4）
  roomMax: Number(process.env.ROOM_MAX || 4),
  // 同时最多开几个房间（2 核 2G 够用：只有信令，没有流量）
  roomLimit: Number(process.env.ROOM_LIMIT || 50),
  // 房主断开后，房间保留多久让客人重新连（毫秒）
  roomGrace: Number(process.env.ROOM_GRACE || 30000),
  // 心跳：多久 ping 一次、多久没回应就断
  pingMs: 15000,
  pongTimeoutMs: 45000,

  // 允许的页面来源（CORS）。* 表示都允许
  allowOrigin: process.env.ALLOW_ORIGIN || '*',

  // ★ 重要：WebRTC 的 ICE 配置。房主和客人靠它 NAT 打洞。
  //   只留 STUN：同一个局域网（连同一个 WiFi）通常能连上；跨网络（手机 4G ↔ 家宽）大多也能连上；
  //   对称 NAT 下要自己的 TURN（把 turn 那条换成自建 coturn）。
  iceServers: (process.env.ICE_SERVERS ? JSON.parse(process.env.ICE_SERVERS) : [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.miwifi.com:3478' }
  ]),
  // true：强制所有连接走 TURN（双方都打不洞时用，流量全走你的服务器，注意带宽）
  relayOnly: process.env.RELAY_ONLY === '1',

  // ---- 云存档 ----
  cloudDir: process.env.CLOUD_DIR || path.join(__dirname, 'clouddata'),
  // 单个玩家的空间上限（字节）：100 MB
  cloudQuota: Number(process.env.CLOUD_QUOTA || 100 * 1024 * 1024),
  // 多少天没打开就从云端清掉
  cloudExpireDays: Number(process.env.CLOUD_EXPIRE_DAYS || 7),
  // 一次请求的体积极限（客户端一批最多 6 MB，留余量）
  cloudMaxBody: 32 * 1024 * 1024
};
// ==============================================================

// ---- 房间表：code -> { code, host, guests: Map(id -> ws), ice, createdAt, graceTimer } ----
const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉了容易看错的 I O 0 1

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}

function newCode(len = 6) {
  for (let tries = 0; tries < 50; tries++) {
    let s = '';
    for (let i = 0; i < len; i++) s += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(s)) return s;
  }
  return crypto.randomBytes(8).toString('hex').slice(0, 8).toUpperCase();
}

function send(ws, obj) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch (e) {
    return false;
  }
}

function cleanCode(v) {
  return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

function roomStats() {
  let guests = 0;
  for (const r of rooms.values()) guests += r.guests.size;
  return { rooms: rooms.size, guests };
}

function dropRoom(room, why) {
  if (!rooms.has(room.code)) return;
  clearTimeout(room.graceTimer);
  rooms.delete(room.code);
  log(`房间 ${room.code} 关闭（${why}），当前 ${roomStats().rooms} 间`);
}

function armGrace(room) {
  clearTimeout(room.graceTimer);
  room.graceTimer = setTimeout(() => {
    // 房主断开且这段时间没人重新成为房主：通知所有客人，房间关闭
    for (const g of room.guests.values()) send(g.ws, { t: 'closed' });
    for (const g of room.guests.values()) {
      try {
        g.ws.close();
      } catch (e) {}
    }
    dropRoom(room, '房主离开超时');
  }, CONFIG.roomGrace);
  room.graceTimer.unref?.();
}

// ---- WebRTC 信令：房主 <-> 客人 ----
function onHost(ws, msg) {
  const code = cleanCode(msg.code) || newCode();
  if (ws.role === 'host' && ws.room) {
    // 房主重连同一房间号：沿用原房间，取消宽限计时
    const cur = rooms.get(ws.room);
    if (cur && (cur.host === null || cur.host === ws)) {
      cur.host = ws;
      clearTimeout(cur.graceTimer);
      ws.role = 'host';
      send(ws, { t: 'hosted', ice: cur.ice });
      log(`房间 ${cur.code} 房主重新连上`);
      return;
    }
  }
  if (rooms.has(code)) {
    const cur = rooms.get(code);
    if (cur.host && cur.host !== ws) {
      send(ws, { t: 'error', reason: '这个邀请码已经被别的房间占用了，请重新开一个房间' });
      return;
    }
  } else {
    if (rooms.size >= CONFIG.roomLimit) {
      send(ws, { t: 'error', reason: '服务器上的房间已满，请稍后再试' });
      return;
    }
    rooms.set(code, {
      code,
      host: null,
      guests: new Map(),
      ice: { iceServers: CONFIG.iceServers, relayOnly: CONFIG.relayOnly },
      createdAt: Date.now(),
      graceTimer: null
    });
  }
  const room = rooms.get(code);
  room.host = ws;
  clearTimeout(room.graceTimer);
  ws.role = 'host';
  ws.room = code;
  ws.peerName = String(msg.name || 'Host').slice(0, 24);
  // 同一时间只保留一个房主连接
  for (const [id, g] of room.guests) {
    if (g.ws === ws) room.guests.delete(id);
  }
  send(ws, { t: 'hosted', ice: room.ice });
  log(`房间 ${room.code} 开好（房主 ${ws.peerName}），当前 ${roomStats().rooms} 间`);
}

function onJoin(ws, msg) {
  const code = cleanCode(msg.code);
  const room = rooms.get(code);
  if (!room) {
    send(ws, { t: 'error', reason: '没有这个房间：邀请码不对，或者房主已经关掉了' });
    return;
  }
  if (!room.host || room.host.readyState !== 1) {
    send(ws, { t: 'error', reason: '房主暂时不在线，等房主重新开房间再进' });
    return;
  }
  if (room.guests.size + 1 >= CONFIG.roomMax) {
    send(ws, { t: 'error', reason: `房间满了（最多 ${CONFIG.roomMax} 人）` });
    return;
  }
  const id = 'p' + crypto.randomBytes(6).toString('hex');
  const name = String(msg.name || 'Player').slice(0, 24);
  room.guests.set(id, { id, ws, name });
  ws.role = 'guest';
  ws.room = code;
  ws.peerId = id;
  ws.name = name;
  send(ws, { t: 'joined', host: room.host.peerName || 'Host', ice: room.ice });
  // 告诉房主：来客人了（房主据此发起 offer）
  send(room.host, { t: 'peer', id, name });
  log(`房间 ${code} 来客人 ${name}（${room.guests.size}/${CONFIG.roomMax - 1}）`);
}

// 房主 -> 某个客人：{t:'signal', to:id, data}
// 客人 -> 房主：{t:'signal', data}
function onSignal(ws, msg) {
  const room = rooms.get(ws.room);
  if (!room) return;
  if (ws.role === 'host') {
    const g = room.guests.get(String(msg.to));
    if (g) send(g.ws, { t: 'signal', data: msg.data });
  } else if (ws.role === 'guest') {
    send(room.host, { t: 'signal', from: ws.peerId, data: msg.data });
  }
}

// 直连打洞失败时的服务器中转：客人发 relay_req 请房主切换，之后双方用 {t:'rly', d: base64} 通过这里转发
// （只转发单条消息，不解析内容；主路径仍然是 WebRTC 直连）
function onRelayReq(ws, msg) {
  if (ws.role !== 'guest') return;
  const room = rooms.get(ws.room);
  if (!room || !room.host || room.host.readyState !== 1) return;
  send(room.host, { t: 'relay_req', from: ws.peerId, name: ws.name || '' });
  log(`房间 ${room.code} 客人 ${ws.peerId} 请求服务器中转`);
}
function onRly(ws, msg) {
  if (!ws.room || !msg || typeof msg.d !== 'string' || msg.d.length > 900000) return;
  const room = rooms.get(ws.room);
  if (!room) return;
  const payload = { t: 'rly', d: msg.d, k: msg.k === 'b' ? 'b' : 's' };
  if (ws.role === 'host') {
    const g = room.guests.get(String(msg.to));
    if (g) send(g.ws, { ...payload, from: ws.peerId || 'host' });
  } else if (ws.role === 'guest') {
    if (room.host && room.host.readyState === 1) send(room.host, { ...payload, from: ws.peerId });
  }
}

// 房主说某个客人走了，或者客人自己说 leave
function onLeave(ws, msg) {
  const room = rooms.get(ws.room);
  if (!room) return;
  if (ws.role === 'host') {
    const id = String(msg.id);
    const g = room.guests.get(id);
    room.guests.delete(id);
    if (g) {
      send(g.ws, { t: 'gone' });
      try {
        g.ws.close();
      } catch (e) {}
      // 房主已经知道，不需要再通知
    }
  } else if (ws.role === 'guest') {
    room.guests.delete(ws.peerId);
    send(room.host, { t: 'gone', id: ws.peerId });
  }
}

// ---- 一个信令连接断开 ----
function onClose(ws) {
  if (!ws.room) return;
  const room = rooms.get(ws.room);
  if (!room) return;
  if (ws.role === 'host' && room.host === ws) {
    room.host = null;
    log(`房间 ${room.code} 房主断开，宽限 ${Math.round(CONFIG.roomGrace / 1000)} 秒`);
    // 房里还有人：等房主重连；没人了：直接关
    if (!room.guests.size) dropRoom(room, '房里没人了');
    else armGrace(room);
  } else if (ws.role === 'guest') {
    const g = room.guests.get(ws.peerId);
    if (g && g.ws === ws) {
      room.guests.delete(ws.peerId);
      send(room.host, { t: 'gone', id: ws.peerId });
    }
  }
}

// ============================ 云存档存储 ============================
// 目录：clouddata/<身份哈希>/<世界号>/world.json + chunks/<维度>_<x>_<z>.bin
// 每个区块文件的前 4 字节是它所属的修订号（rev），下载时按 since 过滤，只发新的那部分。
const CLOUD = { ready: false };
function cloudInit() {
  try {
    fs.mkdirSync(CONFIG.cloudDir, { recursive: true });
    CLOUD.ready = true;
  } catch (e) {
    log('云存档目录建不起来：', e.message);
  }
}
if (!publicGameApi) cloudInit();

// 身份：客户端把 token 放在 JSON 的 _t 里，或者二进制体的开头 "OPMCT" + token
// 离线账户的 token 是 "off:<玩家名>"，所以同一个名字在任何设备上都是同一份云存档
function identityOf(token) {
  const t = String(token || '').trim();
  if (!t) return null;
  let name = '';
  const m = /^off:([A-Za-z0-9_]{3,16})$/.exec(t);
  if (m) name = m[1];
  if (!name) return null;
  return {
    // 保留旧的账号目录标识，现有云存档仍可读取。
    id: crypto.createHash('sha1').update('tiny' + 'mc:' + name.toLowerCase()).digest('hex').slice(0, 20),
    name
  };
}

function safeWid(w) {
  return String(w || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
}

function userDir(id) {
  const p = path.join(CONFIG.cloudDir, id);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function worldDir(id, wid) {
  const p = path.join(userDir(id), wid);
  fs.mkdirSync(path.join(p, 'chunks'), { recursive: true });
  return p;
}

function readJson(file, dflt) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return dflt;
  }
}

function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj));
}

function stateOf(id, wid) {
  const dir = worldDir(id, wid);
  const st = readJson(path.join(dir, 'world.json'), null);
  return st || {
    wid,
    rev: 0,
    meta: null,
    device: '',
    updated: 0,
    name: '未命名世界',
    chunks: {}
  };
}

function sizeOf(st) {
  let n = 0;
  for (const k in st.chunks) n += (st.chunks[k] && st.chunks[k].size) || 0;
  return n;
}

function usedOf(id) {
  const dir = userDir(id);
  let n = 0;
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return 0;
  }
  for (const w of names) {
    try {
      n += sizeOf(stateOf(id, w));
    } catch (e) {}
  }
  return n;
}

// 过期的云端存档：7 天没打开的删掉
function expireCloud(id) {
  const dir = userDir(id);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return;
  }
  const cut = Date.now() - CONFIG.cloudExpireDays * 86400e3;
  for (const w of names) {
    const st = readJson(path.join(dir, w, 'world.json'), null);
    if (st && st.updated && st.updated < cut) {
      try {
        fs.rmSync(path.join(dir, w), { recursive: true, force: true });
        log(`云存档过期清理：${id}/${w}`);
      } catch (e) {}
    }
  }
}

function listCloud(id) {
  const dir = userDir(id);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return [];
  }
  const out = [];
  for (const w of names) {
    const st = readJson(path.join(dir, w, 'world.json'), null);
    if (!st || !st.rev) continue;
    const size = sizeOf(st);
    out.push({
      wid: st.wid || w,
      name: st.name || '未命名世界',
      rev: st.rev,
      size,
      updated: st.updated || 0,
      expires: (st.updated || 0) + CONFIG.cloudExpireDays * 86400e3,
      device: st.device || '',
      played: (st.meta && st.meta.lastPlayed) || 0
    });
  }
  out.sort((a, b) => (b.updated || 0) - (a.updated || 0));
  return out;
}

// ---- 二进制格式（和客户端 cloudsave.js 的 pack / unpack 一致）----
function parseOmcc(buf) {
  if (buf.length < 12 || buf.toString('utf8', 0, 4) !== 'OMCC') throw new Error('bad omcc');
  const hl = buf.readUInt32BE(4);
  const head = JSON.parse(buf.toString('utf8', 8, 8 + hl));
  let o = 8 + hl;
  const n = buf.readUInt32BE(o);
  o += 4;
  const chunks = [];
  for (let i = 0; i < n; i++) {
    const kl = buf.readUInt16BE(o);
    const k = buf.toString('utf8', o + 2, o + 2 + kl);
    o += 2 + kl;
    const dl = buf.readUInt32BE(o);
    chunks.push([k, buf.subarray(o + 4, o + 4 + dl)]);
    o += 4 + dl;
  }
  return { head, chunks };
}

function buildOmcc(head, chunks) {
  const h = Buffer.from(JSON.stringify(head), 'utf8');
  let n = 12 + h.length;
  const keys = [];
  for (const [k, d] of chunks) {
    const kb = Buffer.from(k, 'utf8');
    keys.push([kb, d]);
    n += 2 + kb.length + 4 + d.length;
  }
  const out = Buffer.alloc(n);
  out.write('OMCC', 0, 'utf8');
  out.writeUInt32BE(h.length, 4);
  h.copy(out, 8);
  out.writeUInt32BE(chunks.length, 8 + h.length);
  let o = 12 + h.length;
  for (const [kb, d] of keys) {
    out.writeUInt16BE(kb.length, o);
    kb.copy(out, o + 2);
    o += 2 + kb.length;
    out.writeUInt32BE(d.length, o);
    d.copy(out, o + 4);
    o += 4 + d.length;
  }
  return out;
}

function chunkFile(dir, key) {
  return path.join(dir, 'chunks', key.replace(/[^A-Za-z0-9_:-]/g, '_') + '.bin');
}

// 上传一批：head + 区块
function cloudPush(id, body) {
  const { head, chunks } = parseOmcc(body);
  const wid = safeWid(head && head.wid);
  if (!wid) throw Object.assign(new Error('世界号不对'), { code: 400 });
  const dir = worldDir(id, wid);
  const st = stateOf(id, wid);
  const base = Number(head.base || 0);
  // 别的设备在这之后也上传过：让客户端自己选保留哪一份
  if (!head.force && st.rev && base !== st.rev && base < st.rev) {
    return {
      conflict: true,
      rev: st.rev,
      name: st.name,
      size: sizeOf(st),
      updated: st.updated,
      device: st.device
    };
  }
  const rev = (st.rev || 0) + 1;
  // 先把这一批的大小算出来，超配额就不落盘（不破坏已有存档）
  let added = 0;
  for (const [, data] of chunks) added += 4 + data.length + 0;
  const usedNow = usedOf(id);
  if (head.replace && usedNow) added += 0;
  if (!head.replace && usedNow + added > CONFIG.cloudQuota) {
    return { full: true, used: usedNow, quota: CONFIG.cloudQuota };
  }
  if (head.replace) {
    try {
      for (const f of fs.readdirSync(path.join(dir, 'chunks'))) fs.unlinkSync(path.join(dir, 'chunks', f));
    } catch (e) {}
    st.chunks = {};
  }
  for (const [key, data] of chunks) {
    const f = chunkFile(dir, key);
    const buf = Buffer.alloc(4 + data.length);
    buf.writeUInt32BE(rev, 0);
    data.copy(buf, 4);
    fs.writeFileSync(f, buf);
    st.chunks[key] = { size: buf.length };
  }
  // 替换整份时可能还是比较满：再核一次
  const total = usedOf(id);
  if (total > CONFIG.cloudQuota) {
    return { full: true, used: total, quota: CONFIG.cloudQuota };
  }
  st.rev = rev;
  st.meta = head.meta || st.meta;
  st.name = (head.meta && head.meta.name) || st.name;
  st.device = String(head.device || st.device || '').slice(0, 40);
  st.updated = Date.now();
  writeJson(path.join(dir, 'world.json'), st);
  const size = sizeOf(st);
  return {
    ok: true,
    rev,
    added,
    size,
    used: usedOf(id),
    quota: CONFIG.cloudQuota,
    expires: st.updated + CONFIG.cloudExpireDays * 86400e3
  };
}

// 下载：since 之后的新区块（0 = 整个世界）
function cloudPull(id, wid, since) {
  const dir = worldDir(id, wid);
  const st = stateOf(id, wid);
  if (!st.rev) throw Object.assign(new Error('云端没有这个世界'), { code: 404 });
  const chunks = [];
  const cd = path.join(dir, 'chunks');
  let names = [];
  try {
    names = fs.readdirSync(cd);
  } catch (e) {}
  for (const f of names) {
    if (!f.endsWith('.bin')) continue;
    const buf = fs.readFileSync(path.join(cd, f));
    if (buf.length < 4) continue;
    const rev = buf.readUInt32BE(0);
    if (since && rev <= since) continue;
    const key = f.slice(0, -4); // 文件名就是区块键（world.json 里一致）
    chunks.push([key, buf.subarray(4)]);
  }
  return buildOmcc({
    wid,
    rev: st.rev,
    meta: st.meta,
    updated: st.updated,
    since
  }, chunks);
}

// ============================ HTTP ============================
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', CONFIG.allowOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function json(res, code, obj) {
  cors(res);
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}


// ---- 本地网页预览与 /mc/ 静态站点 ----
const MC_WEB_DIR = process.env.MC_WEB_DIR || path.join(__dirname, 'pages-dist');
const LEGACY_TUNNEL_PREFIX = '/tiny' + 'mc';
const _mcGzCache = new Map();
function mcWebMime(ext) {
  return ({
    '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.svg': 'image/svg+xml', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.wasm': 'application/wasm',
    '.bin': 'application/octet-stream', '.txt': 'text/plain; charset=utf-8'
  })[ext] || 'application/octet-stream';
}
function serveMcStatic(req, res, filename) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { 'Content-Type': 'text/plain' }); res.end('method not allowed'); return; }
  let sub;
  try {
    sub = decodeURIComponent(filename) || 'index.html';
  } catch (e) {
    res.writeHead(400).end('bad path');
    return;
  }
  if (!sub || sub.includes('..') || sub.includes('\0')) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('bad path'); return; }
  const fp = path.resolve(MC_WEB_DIR, sub), root = path.resolve(MC_WEB_DIR) + path.sep;
  if (!fp.startsWith(root)) { res.writeHead(403, { 'Content-Type': 'text/plain' }); res.end('forbidden'); return; }
  fs.stat(fp, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('not found'); return; }
    const ext = path.extname(fp).toLowerCase(), isBin = ext === '.bin';
    const headers = { 'Content-Type': mcWebMime(ext), 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
    const ae = String(req.headers['accept-encoding'] || '');
    if (!isBin && /\bgzip\b/.test(ae) && ['.js', '.html', '.json', '.css', '.svg', '.txt'].includes(ext)) {
      const key = fp + ':' + st.mtimeMs;
      let gz = _mcGzCache.get(key);
      if (!gz) {
        try { gz = zlib.gzipSync(fs.readFileSync(fp), { level: 6 }); } catch (e) { gz = null; }
        if (gz && _mcGzCache.size < 40) _mcGzCache.set(key, gz);
      }
      if (gz) { headers['Content-Encoding'] = 'gzip'; headers['Vary'] = 'Accept-Encoding'; headers['Content-Length'] = gz.length; res.writeHead(200, headers); res.end(req.method === 'HEAD' ? undefined : gz); return; }
    }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(fp).on('error', () => { try { res.destroy(); } catch (e) {} }).pipe(res);
  });
}

function binary(res, code, buf) {
  cors(res);
  res.writeHead(code, {
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'no-store',
    'Content-Length': buf.length
  });
  res.end(buf);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let n = 0;
    req.on('data', c => {
      n += c.length;
      if (n > limit) {
        reject(Object.assign(new Error('内容太大'), { code: 413 }));
        req.destroy();
        return;
      }
      parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

// JSON 体（客户端都用 text/plain 发，避免预检）
function jsonBody(buf) {
  if (!buf || !buf.length) return {};
  try {
    const j = JSON.parse(buf.toString('utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch (e) {
    return {};
  }
}

// 二进制体：开头 "OPMCT" + token + "\n"，后面是数据（token 是 off:<玩家名>）
function omctBody(buf) {
  if (buf.length <= 6 || buf.toString('utf8', 0, 5) !== 'OPMCT') return { token: '', data: buf };
  const nl = buf.indexOf(0x0a, 5);
  if (nl < 0 || nl > 64) return { token: '', data: buf };
  return { token: buf.toString('utf8', 5, nl), data: buf.subarray(nl + 1) };
}

// ============================ 公开房间与皮肤 ============================
// 这些以前都在官方房间服务上；官方那个用不了了，全部搬到这台服务器来。
// 公开房间列表 = 现在开着的「本地房间」（/p2p 信令那边的 rooms 表）
function publicRooms() {
  const out = [];
  for (const r of rooms.values()) {
    if (!r.host || r.host.readyState !== 1) continue;
    const owner = r.host.peerName || 'Host';
    out.push({
      code: r.code,
      name: owner + ' 的世界',
      owner,
      players: r.guests.size + 1,
      max: CONFIG.roomMax,
      gamemode: 'survival',
      started: r.createdAt,
      state: 'running'
    });
  }
  return out.sort((a, b) => b.started - a.started);
}

// 公开 Java 玩家资料不需要登录。
const skinCache = new Map();
const skinUuid = /^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i;
function skinError(status, message) {
  return Object.assign(new Error(message), { status });
}
async function skinResponse(url, signal) {
  const response = await fetch(url, { signal, redirect: 'error' });
  if (response.status === 404 || response.status === 204) return null;
  if (response.status === 429) throw skinError(503, '皮肤查询暂时受限，请稍后再试');
  if (!response.ok) throw skinError(502, 'Minecraft 皮肤服务暂时不可用');
  return response;
}
async function mojangSkin(input) {
  input = input.trim();
  const isUuid = skinUuid.test(input);
  if (!isUuid && !/^[a-z\d_]{1,16}$/i.test(input)) {
    throw skinError(400, '请输入 Java 版玩家名或 UUID');
  }
  const key = input.toLowerCase().replace(/-/g, '');
  const hit = skinCache.get(key);
  if (hit && Date.now() - hit.at < 600000) return hit.data;
  const signal = AbortSignal.timeout(12000);
  let uuid = key;
  if (!isUuid) {
    const profile = await skinResponse('https://api.minecraftservices.com/minecraft/profile/lookup/name/' + encodeURIComponent(input), signal);
    if (!profile) throw skinError(404, '找不到这个 Java 版玩家');
    const data = await profile.json();
    if (!/^[a-f\d]{32}$/i.test(data.id || '')) throw skinError(502, 'Minecraft 返回了无效的玩家资料');
    uuid = data.id;
  }
  const session = await skinResponse('https://sessionserver.mojang.com/session/minecraft/profile/' + uuid, signal);
  if (!session) throw skinError(404, '找不到这个 Java 版玩家');
  const profile = await session.json();
  const encoded = profile.properties?.find(property => property.name === 'textures')?.value;
  const skin = encoded && JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')).textures?.SKIN;
  if (!skin?.url) throw skinError(404, '这位玩家没有公开的自定义皮肤');

  const texture = new URL(skin.url);
  if (!['https:', 'http:'].includes(texture.protocol) || texture.host !== 'textures.minecraft.net' ||
      !/^\/texture\/[a-f\d]+$/i.test(texture.pathname) || texture.username || texture.password) {
    throw skinError(502, 'Minecraft 返回了无效的皮肤地址');
  }
  texture.protocol = 'https:';
  const image = await skinResponse(texture, signal);
  if (!image) throw skinError(404, '这位玩家的皮肤图片已下架');
  const png = Buffer.from(await image.arrayBuffer());
  if (png.length < 24 || png.readBigUInt64BE(0) !== 0x89504e470d0a1a0an ||
      png.readUInt32BE(16) !== 64 || ![32, 64].includes(png.readUInt32BE(20))) {
    throw skinError(502, 'Minecraft 返回了无效的皮肤图片');
  }
  const data = { name: profile.name, png: png.toString('base64'), slim: skin.metadata?.model === 'slim' };
  if (skinCache.size >= 256) skinCache.delete(skinCache.keys().next().value);
  skinCache.set(key, { at: Date.now(), data });
  return data;
}

// ---- 模组商店：玩家上传的模组（dataJs / codeJs / textures）存在 clouddata/mods/<id>.json ----

function modsStoreList() {
  const dir = path.join(CONFIG.cloudDir, 'mods');
  const out = [];
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const m = readJson(path.join(dir, f), null);
      if (m && m.id) out.push({
        id: m.id,
        name: m.name || m.id,
        author: m.author || '',
        desc: m.desc || '',
        version: m.version || '',
        downloads: m.downloads | 0,
        size: m.size || 0,
        at: m.at || 0
      });
    }
  } catch (e) {}
  out.sort((a, b) => (b.downloads - a.downloads) || (b.at - a.at));
  return out;
}

let mcBridge = null;
if (!publicGameApi) {
  try { mcBridge = require('./mcbridge.js'); } catch (e) { console.warn('[mcbridge] 未启用：' + (e && e.message || e)); }
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  } catch (e) {
    res.writeHead(400);
    res.end();
    return;
  }
  // 旧版隧道地址保留兼容入口。
  if (url.pathname === LEGACY_TUNNEL_PREFIX) url.pathname = '/';
  else if (url.pathname.startsWith(LEGACY_TUNNEL_PREFIX + '/')) url.pathname = url.pathname.slice(LEGACY_TUNNEL_PREFIX.length);
  const p = url.pathname.replace(/\/+$/, '');
  if (publicGameApi && (!publicGameRoutes.has(p) || !['GET', 'HEAD', 'OPTIONS'].includes(req.method))) {
    return json(res, 404, { error: 'not found' });
  }
  if (url.pathname === '/mc') {
    res.writeHead(308, { Location: '/mc/' + url.search }).end();
    return;
  }
  if (url.pathname.startsWith('/mc/')) {
    serveMcStatic(req, res, url.pathname.slice(4));
    return;
  }
  if (req.method === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    res.end();
    return;
  }
  // ---- 原版 Minecraft Java 服务器网关（mineflayer 代理：状态查询 / 进服） ----
  // ---- 原版 Java 服务器网关：HTTP 长轮询会话（主用，走和 /api 一样的 HTTPS，绕开某些网络下 WebSocket 握手卡住的问题） ----
  if (p === '/api/mc/session' && req.method === 'POST') {
    if (!mcBridge) return json(res, 503, { ok: false, error: '网关未启用（缺少 mineflayer 依赖）' });
    let b; try { b = jsonBody(await readBody(req, 4096)); } catch (e) { return json(res, 400, { ok: false, error: 'bad json' }); }
    const q = mcBridge.parseAddr(b.host);
    if (!q.host) return json(res, 400, { ok: false, error: '缺少服务器地址' });
    const sid = mcBridge.httpSession(q.host + ':' + q.port, b.name);
    return json(res, 200, { ok: true, sid });
  }
  if (p === '/api/mc/poll') {
    if (!mcBridge) return json(res, 503, { ok: false, error: '网关未启用' });
    const sid = String(url.searchParams.get('sid') || '');
    const since = Number(url.searchParams.get('since') || 0) || 0;
    const wait = Math.max(0, Math.min(25000, Number(url.searchParams.get('wait') || 15000) || 15000));
    return mcBridge.httpPoll(sid, since, wait, (msgs, gone) => {
      json(res, 200, { ok: !gone, gone: !!gone, msgs, next: since + msgs.length });
    });
  }
  if (p === '/api/mc/cmd' && req.method === 'POST') {
    if (!mcBridge) return json(res, 503, { ok: false, error: '网关未启用' });
    let b; try { b = jsonBody(await readBody(req, 4096)); } catch (e) { return json(res, 400, { ok: false, error: 'bad json' }); }
    const ok = mcBridge.httpCmd(String(b.sid || ''), { t: String(b.t || 'chat'), text: b.text, x: b.x, y: b.y, z: b.z, face: b.face });
    return json(res, 200, { ok });
  }
  if (p === '/api/mc/status') {
    if (!mcBridge) return json(res, 503, { ok: false, error: '网关未启用（缺少 mineflayer 依赖）' });
    const q = mcBridge.parseAddr((url.searchParams.get('host') || '') + ':' + (url.searchParams.get('port') || 25565));
    if (!q.host) return json(res, 400, { ok: false, error: '缺少 host' });
    return mcBridge.ping(q.host, q.port, (err, info) => {
      if (err) return json(res, 200, { ok: false, error: '查询失败：' + (err.code || err.message || err) });
      json(res, 200, info);
    });
  }

  // ---- 联机 ----
  if (p === '/api/p2p/has') {
    const code = cleanCode(url.searchParams.get('code'));
    const room = rooms.get(code);
    return json(res, 200, {
      has: !!room && !!room.host && room.host.readyState === 1,
      players: room ? room.guests.size + 1 : 0,
      max: CONFIG.roomMax
    });
  }
  if (p === '/api/health' || p === '/health') {
    return json(res, 200, {
      ok: true,
      ...roomStats(),
      uptime: Math.round(process.uptime()),
      memMB: Math.round(process.memoryUsage().rss / 1048576),
      cloud: CLOUD.ready
    });
  }

  // ---- 云存档 ----
  if (p.startsWith('/api/cloud')) {
    if (!CLOUD.ready) return json(res, 503, { error: '云存档目录不可用' });
    try {
      const raw = await readBody(req, CONFIG.cloudMaxBody);
      // push：二进制（OPMCT + token）
      if (p === '/api/cloud/push') {
        const { token, data } = omctBody(raw);
        const who = identityOf(token) || identityOf(jsonBody(raw)._t);
        if (!who) return json(res, 401, { error: '没有身份（先在游戏里填玩家名）' });
        expireCloud(who.id);
        const r = cloudPush(who.id, data);
        if (r.full) return json(res, 200, r);
        if (r.conflict) return json(res, 200, r);
        return json(res, 200, r);
      }
      const body = jsonBody(raw);
      const who = identityOf(body._t) || identityOf(url.searchParams.get('t'));
      if (!who) return json(res, 401, { error: '没有身份（先在游戏里填玩家名）' });

      // 列表
      if (p === '/api/cloud') {
        expireCloud(who.id);
        return json(res, 200, {
          worlds: listCloud(who.id),
          used: usedOf(who.id),
          quota: CONFIG.cloudQuota,
          expireDays: CONFIG.cloudExpireDays,
          name: who.name
        });
      }
      // /api/cloud/<wid> 或 /api/cloud/<wid>/delete|touch
      const rest = p.slice('/api/cloud/'.length);
      const seg = rest.split('/');
      const wid = safeWid(decodeURIComponent(seg[0] || ''));
      if (!wid) return json(res, 400, { error: '世界号不对' });
      const action = seg[1] || '';
      if (action === 'delete') {
        try {
          fs.rmSync(worldDir(who.id, wid), { recursive: true, force: true });
        } catch (e) {}
        return json(res, 200, { ok: true, used: usedOf(who.id), quota: CONFIG.cloudQuota });
      }
      if (action === 'touch') {
        const st = stateOf(who.id, wid);
        if (!st.rev) return json(res, 404, { error: '云端没有这个世界' });
        st.updated = Date.now();
        writeJson(path.join(worldDir(who.id, wid), 'world.json'), st);
        return json(res, 200, { ok: true, expires: st.updated + CONFIG.cloudExpireDays * 86400e3 });
      }
      if (action) return json(res, 404, { error: 'not found' });
      // 下载
      const since = Math.max(0, Number(body.since) || 0);
      return binary(res, 200, cloudPull(who.id, wid, since));
    } catch (e) {
      const code = e && e.code && typeof e.code === 'number' ? e.code : 500;
      log('云存档出错：', e && e.message);
      return json(res, code, { error: e && e.message || '云存档服务出错' });
    }
  }

  // ================= 其它社区功能（全部在自建服务器上）=================
  if (p === '/api/public') {
    return json(res, 200, { rooms: publicRooms(), capacity: null });
  }
  if (p === '/api/skin' && req.method === 'GET') {
    try {
      return json(res, 200, await mojangSkin(url.searchParams.get('name') || ''));
    } catch (e) {
      const message = e.name === 'TimeoutError' ? 'Minecraft 皮肤查询超时，请稍后再试' : '暂时连不上 Minecraft 皮肤服务';
      return json(res, e.status || 502, { error: e.status ? e.message : message });
    }
  }
  if (p === '/api/mods' && req.method === 'GET') {
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    let list = modsStoreList();
    if (q) list = list.filter(m => (m.name + ' ' + m.desc + ' ' + m.author + ' ' + m.id).toLowerCase().includes(q));
    return json(res, 200, { mods: list });
  }
  if (p === '/api/mods' && req.method === 'POST') {
    try {
      const raw = await readBody(req, 8 * 1024 * 1024);
      const body = jsonBody(raw);
      const who = identityOf(body._t);
      if (!who) return json(res, 401, { error: '没有身份（先在「皮肤和装饰」里填玩家名）' });
      const dataJs = typeof body.dataJs === 'string' ? body.dataJs : '';
      const codeJs = typeof body.codeJs === 'string' ? body.codeJs : '';
      if (!dataJs && !codeJs) return json(res, 400, { error: '模组里没有 data.js 或 code.js' });
      const name = String(body.name || '').trim().slice(0, 30);
      if (!name) return json(res, 400, { error: '模组要有名字' });
      const id = String(body.id || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32);
      if (!/^[a-z][a-z0-9_]{1,31}$/.test(id)) return json(res, 400, { error: '模组 ID 要小写字母开头，只能有 a-z 0-9 _（2-32 位）' });
      if (id === 'maomao') return json(res, 400, { error: '这个 ID 不能用' });
      fs.mkdirSync(path.join(CONFIG.cloudDir, 'mods'), { recursive: true });
      const file = path.join(CONFIG.cloudDir, 'mods', id + '.json');
      const old = readJson(file, null);
      if (old && String(old.by || '').toLowerCase() !== who.name.toLowerCase()) return json(res, 409, { error: '这个模组 ID 已经被别人用了，换一个 ID' });
      const textures = {};
      let tlen = 0;
      if (body.textures && typeof body.textures === 'object') {
        for (const k of Object.keys(body.textures).slice(0, 64)) {
          const v = body.textures[k];
          if (typeof v !== 'string') continue;
          tlen += v.length;
          if (tlen > 6 * 1024 * 1024) break;
          textures[String(k).slice(0, 64)] = v.slice(0, 4 * 1024 * 1024);
        }
      }
      const rec = {
        id,
        name,
        desc: String(body.desc || '').slice(0, 300),
        version: String(body.version || '1.0').slice(0, 20),
        author: String(body.author || who.name).slice(0, 20),
        dataJs: dataJs.slice(0, 2 * 1024 * 1024),
        codeJs: codeJs.slice(0, 2 * 1024 * 1024),
        textures,
        by: who.name,
        at: Date.now(),
        downloads: old ? old.downloads | 0 : 0
      };
      rec.size = Buffer.byteLength(JSON.stringify(rec));
      writeJson(file, rec);
      return json(res, 200, { ok: true, id, size: rec.size });
    } catch (e) {
      return json(res, 500, { error: (e && e.message) || '上传失败' });
    }
  }
  if (p.startsWith('/api/mods/')) {
    const seg = p.slice('/api/mods/'.length).split('/');
    const id = seg[0] || '', action = seg[1] || '';
    if (!/^[a-z][a-z0-9_]{1,31}$/.test(id)) return json(res, 400, { error: '模组 ID 不对' });
    const file = path.join(CONFIG.cloudDir, 'mods', id + '.json');
    if (action === 'download') {
      const m = readJson(file, null);
      if (!m) return json(res, 404, { error: '商店里没有这个模组' });
      m.downloads = (m.downloads | 0) + 1;
      try { writeJson(file, m); } catch (e) {}
      return json(res, 200, { mod: {
        id: m.id, name: m.name, author: m.author || '', desc: m.desc || '', version: m.version || '',
        dataJs: m.dataJs || '', codeJs: m.codeJs || '', textures: m.textures || {}
      } });
    }
    if (action === 'delete') {
      let raw = Buffer.alloc(0);
      try { raw = await readBody(req, 65536); } catch (e) {}
      const who = identityOf(jsonBody(raw)._t);
      const m = readJson(file, null);
      if (!m) return json(res, 404, { error: '商店里没有这个模组' });
      if (!who || who.name.toLowerCase() !== String(m.by || '').toLowerCase()) return json(res, 403, { error: '只有上传的人能删除' });
      try { fs.rmSync(file, { force: true }); } catch (e) {}
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'not found' });
  }

  // 旧「服务器托管房间」的接口：这一版联机走本地房间（/p2p），这里给出明确提示
  if (p === '/api/capacity') {
    return json(res, 200, { max: 0, sizes: {}, reason: '这一版联机用「本地房间」：进单人世界后按 Esc →「开房间」' });
  }
  if (p.startsWith('/api/rooms')) {
    if (p === '/api/rooms' && req.method === 'GET') return json(res, 200, { rooms: [] });
    try { await readBody(req, 1024); } catch (e) {}
    return json(res, 200, { error: '这一版联机用「本地房间」：进单人游戏打开世界后按 Esc →「开房间」' });
  }

  if (servePreview && (req.method === 'GET' || req.method === 'HEAD') && !url.pathname.startsWith('/api/')) {
    serveMcStatic(req, res, url.pathname.slice(1));
    return;
  }
  if (p === '/') {
    return json(res, 200, {
      name: 'MC 自建服务器（联机信令 + 云存档）',
      endpoints: [
        'ws /p2p',
        'GET /api/p2p/has?code=XXXX',
        'GET /api/health',
        'POST /api/cloud', 'POST /api/cloud/push', 'POST /api/cloud/<wid>', 'POST /api/cloud/<wid>/delete', 'POST /api/cloud/<wid>/touch'
      ],
      ...roomStats()
    });
  }
  return json(res, 404, { error: 'not found' });
});

// ============================ WebSocket（/p2p） ============================
const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
const mcWss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
server.on('upgrade', (req, socket, head) => {
  let upath = '', uobj = null;
  try { uobj = new URL(req.url, 'http://x'); upath = uobj.pathname; } catch (e) { try { socket.destroy(); } catch (e2) {} return; }
  if (upath.startsWith(LEGACY_TUNNEL_PREFIX + '/')) { upath = upath.slice(LEGACY_TUNNEL_PREFIX.length); try { uobj.pathname = upath; req.url = upath + (uobj.search || ''); } catch (e) {} }
  if (upath === '/mcws' && mcBridge) return mcWss.handleUpgrade(req, socket, head, ws => mcWss.emit('connection', ws, req));
  if (upath === '/p2p') return wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  try { socket.destroy(); } catch (e) {}
});
if (mcBridge) { try { mcBridge.attach(server, { wss: mcWss }); console.log('[mcbridge] 原版 Java 服务器网关已挂载：/mcws'); } catch (e) { console.warn('[mcbridge] attach 失败：' + e.message); } }

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.role = null;
  ws.room = null;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  ws.on('message', (buf, isBinary) => {
    if (isBinary) return; // 本地房间只用 JSON 信令，数据走 WebRTC
    let msg;
    try {
      msg = JSON.parse(buf.toString('utf8'));
    } catch (e) {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    try {
      switch (msg.t) {
        case 'host':
          onHost(ws, msg);
          break;
        case 'join':
          onJoin(ws, msg);
          break;
        case 'signal':
          onSignal(ws, msg);
          break;
        case 'relay_req':
          onRelayReq(ws, msg);
          break;
        case 'rly':
          onRly(ws, msg);
          break;
        case 'leave':
          onLeave(ws, msg);
          break;
        case 'ping':
          send(ws, { t: 'pong' });
          break;
        default:
          break;
      }
    } catch (e) {
      log('处理消息出错：', e && e.message);
    }
  });
  ws.on('close', () => onClose(ws));
  ws.on('error', () => onClose(ws));
});

// 心跳：没回 pong 的连接断掉（手机切后台常见）
const hb = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      try {
        ws.terminate();
      } catch (e) {}
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch (e) {}
  }
}, CONFIG.pingMs);
hb.unref?.();

// 定期清理：房主早就没了、房里也没人的空壳房间
const gc = setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (!room.host && !room.guests.size && now - room.createdAt > CONFIG.roomGrace) {
      dropRoom(room, '空房间清理');
    }
  }
}, 60000);
gc.unref?.();

// ============================ 启动 ============================
server.listen(CONFIG.port, CONFIG.host, () => {
  const addrs = [];
  if (CONFIG.host === '0.0.0.0') {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const it of list || []) if (it.family === 'IPv4' && !it.internal) addrs.push(it.address);
    }
  }
  log(`MC 自建服务器已启动：http://${CONFIG.host}:${CONFIG.port}`);
  if (addrs.length) log('本机地址：', addrs.map(a => `http://${a}:${CONFIG.port}`).join('  '));
  log(`房间上限 ${CONFIG.roomLimit}，每间最多 ${CONFIG.roomMax} 人，ICE ${CONFIG.iceServers.length} 个${CONFIG.relayOnly ? '（强制 TURN）' : ''}`);
  if (!publicGameApi) log(`云存档目录 ${CONFIG.cloudDir}，每人 ${(CONFIG.cloudQuota / 1048576).toFixed(0)} MB，${CONFIG.cloudExpireDays} 天没打开自动清除`);
});

function shutdown(sig) {
  log(`${sig}：正在关闭…`);
  for (const room of rooms.values()) {
    for (const g of room.guests.values()) send(g.ws, { t: 'closed' });
    send(room.host, { t: 'closed' });
  }
  clearInterval(hb);
  clearInterval(gc);
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', e => log('未捕获异常：', e && e.stack || e));
process.on('unhandledRejection', e => log('未处理的 Promise 拒绝：', e && e.message || e));
