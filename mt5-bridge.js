'use strict';
/*
  SMC MT5 Bridge: server lokal tanpa dependensi (Node.js 16+).
  EA (SMC_Bridge.mq5) --POST /ingest--> bridge <--HTTP + WebSocket-- browser (index.html)
  Data harga + data akun HANYA BACA (v1.1, dari EA SMC_Account.mq5 untuk Capital Plan). Tidak ada endpoint order.
  EA akun --POST /ingest-account--> bridge <--GET /account-- browser (Capital Plan di index.html)

  Variabel lingkungan (opsional):
    PORT=8765  HOST=127.0.0.1  BRIDGE_KEY  READ_KEY  ALLOW_ORIGINS  APP_FILE=index.html
  Kode keluar: 98 = port dipakai program lain, 97 = port/host tidak diizinkan.
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
let PAGE = null;

const PORT = parseInt(process.env.PORT || '8765', 10);
const HOST = process.env.HOST || '127.0.0.1';
const APP_FILE = process.env.APP_FILE || 'index.html';
const ALLOW = (process.env.ALLOW_ORIGINS || 'https://gyoutrain-lab.github.io')
  .split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
const KEYS_FILE = path.join(__dirname, 'mt5-bridge.keys.json');
const VERSION = '1.4';
const FLOW = new Map(), BOOK = new Map(); let PF = { login: 0, hist: [], snapN: 0 };
function ingestFlow(body, off) {
  for (const g of Array.isArray(body.flow) ? body.flow : []) {
    const s = getSym(g.s).s, arr = FLOW.get(s) || [], k = g.k.map(x => [x[0] - off * 1000, ...x.slice(1).map(Number)]);
    for (const x of k) arr.push(x);
    if (arr.length > 20000) arr.splice(0, arr.length - 20000);
    FLOW.set(s, arr); broadcast({ type: 'flow', s, k });
  }
  for (const d of Array.isArray(body.book) ? body.book : []) {
    const s = getSym(d.s).s; BOOK.set(s, { b: d.b, a: d.a }); broadcast({ type: 'book', s, b: d.b, a: d.a });
  }
}

/* ---------- kunci ---------- */
function loadKeys() {
  let k = {};
  try { k = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8')); } catch (e) { k = {}; }
  let changed = false;
  if (!k.bridgeKey) { k.bridgeKey = crypto.randomBytes(12).toString('hex'); changed = true; }
  if (!k.readKey) { k.readKey = crypto.randomBytes(12).toString('hex'); changed = true; }
  if (changed) {
    try { fs.writeFileSync(KEYS_FILE, JSON.stringify(k, null, 2)); }
    catch (e) { console.log('[!] Tidak bisa menyimpan ' + KEYS_FILE + ': kunci akan berubah setiap restart.'); }
  }
  return { bridgeKey: process.env.BRIDGE_KEY || k.bridgeKey, readKey: process.env.READ_KEY || k.readKey };
}
const KEYS = loadKeys();
const eq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const isLoop = a => /^(::1|127\.|::ffff:127\.)/.test(String(a || ''));

/* ---------- data ---------- */
const TFS = ['M1', 'M5', 'M15', 'H1', 'H4', 'D1'];
const TFSEC = { M1: 60, M5: 300, M15: 900, H1: 3600, H4: 14400, D1: 86400 };
const MAXBARS = 3000;
const SYM = new Map(); // NAMA_BESAR -> {s,bid,ask,tickAt,tickT,bars:{TF:[[t,o,h,l,c,v]]}}
const EPOCH = crypto.randomBytes(6).toString('hex');
const START = Date.now();
let ingestAt = 0, clockSkew = null, eaUp = false;

/* ---------- akun (dari SMC_Account.mq5, hanya baca) ---------- */
let ACC = null, accAt = 0, accUp = false;
const num = (v, d) => { v = +v; return Number.isFinite(v) ? v : (d || 0); };
const str = (v, n) => String(v == null ? '' : v).slice(0, n || 80);
function ingestAccount(b) {
  if (!b || !b.account) throw new Error('account kosong');
  const off = Math.round(num(b.off) / 900) * 900, U = t => (num(t) - off) * 1000, a = b.account;
  const A = { bal: num(a.bal), eq: num(a.eq), cur: str(a.cur, 8), mode: str(a.mode, 10), server: str(a.server, 60), ml: num(a.ml) };
  const positions = (Array.isArray(b.positions) ? b.positions : []).slice(0, 100)
    .map(p => ({ s: str(p && p.s, 40), d: num(p && p.d), v: num(p && p.v), pl: num(p && p.pl) }));
  const deals = (Array.isArray(b.deals) ? b.deals : []).slice(0, 500)
    .map(d => ({ t: U(d && d.t), s: str(d && d.s, 40), net: num(d && d.net) }));
  const symbols = (Array.isArray(b.symbols) ? b.symbols : []).slice(0, 200)
    .map(x => x ? ({ s: str(x.s, 40), cm: str(x.cm, 40), ts: num(x.ts), tv: num(x.tv), vmin: num(x.vmin), vstep: num(x.vstep), mg1: num(x.mg1), exp: num(x.exp) > 0 ? num(x.exp) - off : 0 }) : null)
    .filter(x => x && x.s);
  ACC = { account: A, positions, deals, dayStart: U(b.dayStart), symbols };
  accAt = Date.now();
  if (a.login) PF.login = num(a.login);
  if (Array.isArray(b.hist)) PF.hist = b.hist.slice(-8000).map(h => [U(h[0]), ...h.slice(1).map(Number)]);
}
const clients = new Set();

function getSym(name) {
  const k = String(name).toUpperCase();
  let e = SYM.get(k);
  if (!e) { e = { s: String(name), bid: 0, ask: 0, tickAt: 0, tickT: 0, bars: {} }; SYM.set(k, e); }
  return e;
}
function putBar(arr, b) {
  const n = arr.length;
  if (!n || b[0] > arr[n - 1][0]) arr.push(b);
  else if (b[0] === arr[n - 1][0]) arr[n - 1] = b;
  else {
    let lo = 0, hi = n - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1, t = arr[m][0];
      if (t === b[0]) { arr[m] = b; return; }
      if (t < b[0]) lo = m + 1; else hi = m - 1;
    }
    arr.splice(lo, 0, b);
  }
  if (arr.length > MAXBARS) arr.splice(0, arr.length - MAXBARS);
}
function applyTick(e, bid, utc) {
  for (const tf of TFS) {
    const arr = e.bars[tf];
    if (!arr || !arr.length) continue;
    const last = arr[arr.length - 1], p = TFSEC[tf] * 1000;
    if (utc >= last[0] + p) {
      arr.push([last[0] + Math.floor((utc - last[0]) / p) * p, bid, bid, bid, bid, 1]);
      if (arr.length > MAXBARS) arr.shift();
    } else if (utc >= last[0]) {
      if (bid > last[2]) last[2] = bid;
      if (bid < last[3]) last[3] = bid;
      last[4] = bid; last[5] += 1;
    }
  }
}

/* ---------- WebSocket minimal ---------- */
function frame(op, pl) {
  const n = pl.length;
  let h;
  if (n < 126) h = Buffer.from([0x80 | op, n]);
  else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([h, pl]);
}
function broadcast(obj) {
  if (!clients.size) return;
  const f = frame(1, Buffer.from(JSON.stringify(obj)));
  for (const c of clients) { try { c.write(f); } catch (e) { clients.delete(c); } }
}
function wsRead(sock, buf) {
  sock._b = sock._b ? Buffer.concat([sock._b, buf]) : buf;
  while (sock._b.length >= 2) {
    const b = sock._b, op = b[0] & 15, masked = !!(b[1] & 128);
    let len = b[1] & 127, o = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); o = 4; }
    else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); o = 10; }
    if (len > 1e6) { sock.destroy(); return; }
    const need = o + (masked ? 4 : 0) + len;
    if (b.length < need) return;
    let pl = b.slice(o + (masked ? 4 : 0), need);
    if (masked) { const m = b.slice(o, o + 4); pl = Buffer.from(pl); for (let i = 0; i < pl.length; i++) pl[i] ^= m[i & 3]; }
    sock._b = b.slice(need);
    if (op === 8) { try { sock.end(frame(8, Buffer.alloc(0))); } catch (e) { /* abaikan */ } clients.delete(sock); return; }
    if (op === 9) { try { sock.write(frame(10, pl)); } catch (e) { /* abaikan */ } }
  }
}

/* ---------- keamanan ---------- */
function originCheck(req) {
  const o = req.headers.origin;
  if (!o) return { ok: true, o: null };
  const clean = o.replace(/\/+$/, '');
  let same = false;
  try { same = new URL(o).host === req.headers.host; } catch (e) { same = false; }
  if (same || ALLOW.includes(clean)) return { ok: true, o };
  return { ok: false, o };
}
function readAuth(req, u) {
  if (isLoop(req.socket.remoteAddress)) return { ok: true };
  if (eq(u.searchParams.get('k') || '', KEYS.readKey)) return { ok: true };
  if (req.headers['x-read-key'] && eq(req.headers['x-read-key'], KEYS.readKey)) return { ok: true };
  return { ok: false, err: 'read key diperlukan (akses LAN/HP): buka alamat berisi ?k=<ReadKey> yang dicetak konsol bridge' };
}
function setCors(res, o) {
  if (!o) return;
  res.setHeader('Access-Control-Allow-Origin', o);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Key, X-Read-Key');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Max-Age', '600');
}
function json(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': b.length });
  res.end(b);
}

/* ---------- ingest dari EA ---------- */
function ingest(body) {
  const raw = +body.off || 0, off = Math.round(raw / 900) * 900;
  clockSkew = (raw - off) * 1000;
  ingestAt = Date.now();
  ingestFlow(body, off);
  if (Array.isArray(body.bars)) {
    for (const g of body.bars) {
      if (!g || !g.s || !TFSEC[g.tf] || !Array.isArray(g.d)) continue;
      const e = getSym(g.s);
      const arr = e.bars[g.tf] || (e.bars[g.tf] = []);
      for (const d of g.d) {
        if (!Array.isArray(d) || d.length < 6) continue;
        const t = (+d[0] - off) * 1000;
        if (!(t > 0)) continue;
        putBar(arr, [t, +d[1], +d[2], +d[3], +d[4], +d[5]]);
      }
    }
  }
  if (Array.isArray(body.ticks)) {
    for (const t of body.ticks) {
      if (!t || !t.s) continue;
      const bid = +t.b, ask = +t.a, msc = +t.t;
      if (!(bid > 0) || !(msc > 0)) continue;
      const e = getSym(t.s), utc = msc - off * 1000;
      if (utc <= e.tickT) continue;
      e.bid = bid; e.ask = ask > 0 ? ask : bid; e.tickT = utc; e.tickAt = Date.now();
      applyTick(e, bid, utc);
      broadcast({ type: 'tick', s: e.s, b: bid, a: e.ask, t: utc });
    }
  }
}

/* ---------- rute ---------- */
function findSym(name) { return SYM.get(String(name || '').toUpperCase()) || null; }

function route(req, res) {
  const u = new URL(req.url, 'http://x'), p = u.pathname;
  const oc = originCheck(req);

  if (req.method === 'OPTIONS') {
    if (!oc.ok) { res.writeHead(403); return res.end(); }
    setCors(res, oc.o); res.writeHead(204); return res.end();
  }
  if (oc.ok) setCors(res, oc.o);

  if (p === '/' || p === '/index.html' || p === '/' + APP_FILE) {
    const file = path.join(__dirname, APP_FILE);
    return fs.stat(file, (se, st) => {
      if (se) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end(APP_FILE + ' tidak ada di folder bridge: ' + __dirname); }
      const tag = '"' + st.size + '-' + Math.round(st.mtimeMs) + '"';
      if (req.headers['if-none-match'] === tag) { res.writeHead(304, { ETag: tag }); return res.end(); }
      if (!PAGE || PAGE.tag !== tag) { const raw = fs.readFileSync(file); PAGE = { tag, raw, gz: zlib.gzipSync(raw) }; }
      const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
      const h = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: tag, Vary: 'Accept-Encoding' };
      if (gz) h['Content-Encoding'] = 'gzip';
      res.writeHead(200, h);
      res.end(gz ? PAGE.gz : PAGE.raw);
    });
  }
  const IKON = { '/favicon.ico': 'image/x-icon', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png', '/icon-512-maskable.png': 'image/png', '/manifest.json': 'application/manifest+json' };
  if (IKON[p]) return fs.readFile(path.join(__dirname, p.slice(1)), (e, buf) => { if (e) { res.writeHead(204); return res.end(); } res.writeHead(200, { 'Content-Type': IKON[p] }); res.end(buf); });

  if (!oc.ok) return json(res, 401, { ok: false, err: 'origin ditolak (' + oc.o + '): tambahkan ke ALLOW_ORIGINS di bridge, atau buka aplikasi dari alamat bridge' });

  if (p === '/ingest' || p === '/ingest-account') {
    if (req.method !== 'POST') return json(res, 405, { ok: false, err: 'gunakan POST' });
    if (!eq(req.headers['x-key'] || '', KEYS.bridgeKey)) return json(res, 401, { ok: false, err: 'BridgeKey salah' });
    const chunks = []; let size = 0, dead = false;
    req.on('data', c => { size += c.length; if (size > 20e6) { dead = true; json(res, 413, { ok: false, err: 'terlalu besar' }); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (dead) return;
      try { const body = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (p === '/ingest-account') ingestAccount(body); else ingest(body); }
      catch (e) { return json(res, 400, { ok: false, err: 'JSON tidak valid' }); }
      json(res, 200, { ok: true, epoch: EPOCH });
    });
    return undefined;
  }

  const au = readAuth(req, u);
  if (!au.ok) return json(res, 401, { ok: false, err: au.err });

  if (p === '/health') {
    return json(res, 200, {
      ok: true, version: VERSION, epoch: EPOCH, time: Date.now(), uptimeS: Math.round((Date.now() - START) / 1000),
      symbols: SYM.size, clients: clients.size,
      ingestAgeMs: ingestAt ? Date.now() - ingestAt : null, clockSkewMs: clockSkew,
      accountAgeMs: accAt ? Date.now() - accAt : null
    });
  }
  if (p === '/account') {
    if (!ACC) return json(res, 200, { ok: true, account: null, err: 'EA SMC_Account belum mengirim data' });
    return json(res, 200, Object.assign({ ok: true, ageMs: Date.now() - accAt }, ACC));
  }
  if (p === '/symbols') {
    const list = [];
    for (const e of SYM.values()) {
      const tfs = TFS.filter(t => e.bars[t] && e.bars[t].length);
      if (!tfs.length) continue;
      list.push({ s: e.s, tfs, cap: { trade: FLOW.has(e.s), dom: BOOK.has(e.s) }, bid: e.bid, ask: e.ask, ageMs: e.tickAt ? Date.now() - e.tickAt : null });
    }
    return json(res, 200, { ok: true, symbols: list });
  }
  if (p === '/flow') {
    const s = getSym(u.searchParams.get('symbol') || '').s, since = +u.searchParams.get('since') || 0;
    return json(res, 200, { ok: true, cap: { trade: FLOW.has(s), dom: BOOK.has(s) }, k: (FLOW.get(s) || []).filter(x => x[0] >= since), book: BOOK.get(s) || null });
  }
  if (p === '/portfolio') {
    const a = ACC ? ACC.account : {};
    return json(res, 200, { ok: !!PF.login, login: PF.login, server: a.server, mode: a.mode, cur: a.cur, hist: PF.hist, snapN: PF.snapN });
  }
  if (p === '/candles') {
    const tf = String(u.searchParams.get('tf') || '').toUpperCase();
    if (!TFSEC[tf]) return json(res, 400, { ok: false, err: 'tf tidak dikenal (M1,M5,M15,H1,H4,D1)' });
    const e = findSym(u.searchParams.get('symbol'));
    if (!e) return json(res, 404, { ok: false, err: 'simbol tidak ada di MT5: ' + u.searchParams.get('symbol') });
    const n = Math.max(1, Math.min(MAXBARS, parseInt(u.searchParams.get('n') || '500', 10) || 500));
    const arr = e.bars[tf] || [];
    return json(res, 200, {
      ok: true, symbol: e.s, tf, bars: arr.slice(-n), bid: e.bid, ask: e.ask,
      ageMs: e.tickAt ? Date.now() - e.tickAt : null
    });
  }
  if (p === '/tick') {
    const e = findSym(u.searchParams.get('symbol'));
    if (!e || !(e.bid > 0)) return json(res, 404, { ok: false, err: 'belum ada tick untuk ' + u.searchParams.get('symbol') });
    return json(res, 200, { ok: true, s: e.s, b: e.bid, a: e.ask, t: e.tickT, ageMs: Date.now() - e.tickAt });
  }
  return json(res, 404, { ok: false, err: 'tidak ditemukan' });
}

const server = http.createServer((req, res) => {
  try { route(req, res); }
  catch (e) { try { json(res, 500, { ok: false, err: String(e && e.message || e) }); } catch (x) { /* abaikan */ } }
});

server.on('upgrade', (req, sock) => {
  try {
    const u = new URL(req.url, 'http://x');
    if (u.pathname !== '/ws') { sock.destroy(); return; }
    const oc = originCheck(req), au = readAuth(req, u);
    if (!oc.ok || !au.ok) { sock.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); sock.destroy(); return; }
    const key = req.headers['sec-websocket-key'];
    if (!key) { sock.destroy(); return; }
    const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
    sock.setNoDelay(true);
    clients.add(sock);
    sock.on('data', b => wsRead(sock, b));
    sock.on('close', () => clients.delete(sock));
    sock.on('error', () => { clients.delete(sock); try { sock.destroy(); } catch (e) { /* abaikan */ } });
  } catch (e) { try { sock.destroy(); } catch (x) { /* abaikan */ } }
});

server.on('error', e => {
  if (e.code === 'EADDRINUSE') {
    console.log('[GAGAL] Port ' + PORT + ' sudah dipakai program lain (mungkin bridge lama masih jalan).');
    process.exit(98);
  }
  if (e.code === 'EACCES' || e.code === 'EADDRNOTAVAIL' || e.code === 'EINVAL') {
    console.log('[GAGAL] Port/host tidak diizinkan: ' + HOST + ':' + PORT + ' (' + e.code + ')');
    process.exit(97);
  }
  console.log('[GAGAL] ' + (e && e.stack || e));
  process.exit(1);
});
process.on('uncaughtException', e => { console.log('[ERROR] ' + (e && e.stack || e)); process.exit(1); });

setInterval(() => { for (const c of clients) { try { c.write(frame(9, Buffer.alloc(0))); } catch (e) { clients.delete(c); } } }, 25000);
setInterval(() => {
  const age = ingestAt ? Date.now() - ingestAt : null;
  if (!eaUp && age != null && age < 10000) { eaUp = true; console.log('[OK] EA terhubung: ' + SYM.size + ' simbol.'); }
  else if (eaUp && (age == null || age > 30000)) { eaUp = false; console.log('[!] EA berhenti mengirim data (' + Math.round(age / 1000) + ' dtk). Cek MT5 dan EA.'); }
  const aa = accAt ? Date.now() - accAt : null;
  if (!accUp && aa != null && aa < 10000) { accUp = true; console.log('[OK] EA akun (SMC_Account) terhubung. Capital Plan bisa membaca akun.'); }
  else if (accUp && (aa == null || aa > 30000)) { accUp = false; console.log('[!] EA akun berhenti mengirim data (' + Math.round(aa / 1000) + ' dtk). Cek EA SMC_Account di MT5.'); }
}, 5000);

server.listen(PORT, HOST, () => {
  const line = '='.repeat(64);
  console.log(line);
  console.log(' SMC MT5 Bridge v' + VERSION + '  (Node ' + process.version + ')');
  console.log(' Alamat PC ini      : http://127.0.0.1:' + PORT + '/');
  console.log(' Kunci EA (BridgeKey): ' + KEYS.bridgeKey + '   <- salin ke input BridgeKey di EA');
  if (!isLoop(HOST) || HOST === '0.0.0.0') {
    console.log(' Read key (HP/LAN)  : ' + KEYS.readKey);
    const ips = [];
    for (const l of Object.values(os.networkInterfaces())) for (const a of l || []) if (a.family === 'IPv4' && !a.internal) ips.push(a.address);
    for (const ip of ips) console.log(' Dari HP (satu Wi-Fi): http://' + ip + ':' + PORT + '/?k=' + KEYS.readKey);
  } else {
    console.log(' Mode               : hanya PC ini (HOST=127.0.0.1). Untuk HP: start-bridge.bat hp');
  }
  console.log(' Data akun (baca)   : EA SMC_Account -> /ingest-account (BridgeKey sama), dibaca Capital Plan lewat /account');
  console.log(' Aplikasi disajikan : ' + path.join(__dirname, APP_FILE));
  console.log(' Jangan tutup jendela ini selama aplikasi dipakai.');
  console.log(line);
});
