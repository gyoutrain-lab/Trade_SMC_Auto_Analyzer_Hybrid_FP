'use strict';
// Peluncur satu klik SMC: bridge + MT5 + aplikasi (otomatis tersambung ke MT5).
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http');
const { spawn, execSync } = require('child_process');
const DIR = __dirname, PORT = +process.env.PORT || 8765, WIN = process.platform === 'win32';
const HP = process.argv.includes('hp');
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Membaca kunci dari mt5-bridge.keys.json (bridge v1.x: bridgeKey/readKey) atau bridge-keys.json (bridge lama: ingest/read)
const keys = () => {
  for (const [f, a, b] of [['mt5-bridge.keys.json', 'bridgeKey', 'readKey'], ['bridge-keys.json', 'ingest', 'read']]) {
    try { const j = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); if (j[a]) return { ingest: j[a], read: j[b] }; } catch (e) {}
  }
  return {};
};

function health(host) {
  return new Promise(res => {
    const rq = http.get({ host: host || '127.0.0.1', port: PORT, path: '/health?k=' + (keys().read || ''), timeout: 1500 }, r => {
      let b = ''; r.on('data', d => b += d);
      r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { res({ ok: false }); } });
    });
    rq.on('timeout', () => rq.destroy());
    rq.on('error', () => res(null));
  });
}
const lanIps = () => Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);

function startBridge() {
  const env = Object.assign({}, process.env, { PORT: String(PORT) });
  if (HP) env.HOST = '0.0.0.0';
  const pk = Object.keys(env).find(x => x.toUpperCase() === 'PATH') || 'PATH';
  env[pk] = path.dirname(process.execPath) + path.delimiter + (env[pk] || '');
  if (WIN) spawn('cmd.exe', ['/c', 'start', '"SMC MT5 Bridge"', '/min', 'cmd', '/k', 'node.exe', 'mt5-bridge.js'], { cwd: DIR, env, windowsVerbatimArguments: true, stdio: 'ignore' });
  else spawn(process.execPath, ['mt5-bridge.js'], { cwd: DIR, env, detached: true, stdio: 'ignore' }).unref();
}

function startMT5() {
  if (!WIN) return;
  try { if (/terminal64\.exe/i.test(execSync('tasklist /FI "IMAGENAME eq terminal64.exe"').toString())) return console.log('[OK] MT5 sudah terbuka.'); } catch (e) {}
  let found = [];
  try { const p = fs.readFileSync(path.join(DIR, 'mt5-path.txt'), 'utf8').replace(/^﻿/, '').replace(/"/g, '').trim(); if (fs.existsSync(p)) found = [p]; } catch (e) {}
  if (!found.length) for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
    try { for (const d of fs.readdirSync(root)) { const p = path.join(root, d, 'terminal64.exe'); if (fs.existsSync(p)) found.push(p); } } catch (e) {}
  }
  if (found.length === 1) { spawn(found[0], [], { detached: true, stdio: 'ignore' }).unref(); console.log('[OK] Membuka MT5: ' + found[0]); }
  else console.log('[INFO] Buka MT5 secara manual. Agar otomatis, tulis lokasi lengkap terminal64.exe broker Anda di file mt5-path.txt.' + (found.length ? '\n       Ditemukan:\n       ' + found.join('\n       ') : ''));
}

const open = url => { if (WIN) spawn('cmd.exe', ['/c', 'start', '""', url], { windowsVerbatimArguments: true, stdio: 'ignore' }); else console.log('[BUKA] ' + url); };

(async () => {
  for (const f of ['mt5-bridge.js', 'index.html']) if (!fs.existsSync(path.join(DIR, f))) { console.log('[GAGAL] ' + f + ' tidak ada di folder ini: ' + DIR); process.exit(1); }
  let h = await health();
  if (h && !h.ok) { console.log('[GAGAL] Port ' + PORT + ' dipakai program lain atau bridge folder lain. Tutup dulu, lalu ulangi.'); process.exit(1); }
  if (!h) { startBridge(); for (let i = 0; i < 20 && !(h && h.ok); i++) { await sleep(500); h = await health(); } }
  if (!h || !h.ok) { console.log('[GAGAL] Bridge tidak menyala. Lihat jendela "SMC MT5 Bridge".'); process.exit(1); }
  console.log('[OK] Bridge aktif.');
  startMT5();
  const k = keys();
  open('http://127.0.0.1:' + PORT + '/' + (k.read ? '?k=' + k.read : ''));
  if (HP) {
    const ips = lanIps(); let any = false;
    for (const ip of ips) { const r = await health(ip); if (r && r.ok) { any = true; console.log('[HP] Buka di HP: http://' + ip + ':' + PORT + '/?k=' + k.read); } }
    if (!any) console.log('[HP] Bridge yang jalan masih mode PC. Tutup jendela "SMC MT5 Bridge", lalu jalankan file HP lagi.');
  }
  console.log('Menunggu data dari MT5 (maks 45 detik)...');
  for (let i = 0; i < 45; i++) {
    h = await health();
    if (h && h.ingestAgeMs != null && h.ingestAgeMs < 15000 && h.symbols > 0) {
      console.log('[OK] MT5 terhubung, ' + h.symbols + ' simbol. Selesai.');
      if (h.accountAgeMs == null) console.log('[INFO] EA SMC_Account belum mengirim data akun (opsional: untuk Capital Plan bagian 7).');
      return void setTimeout(() => process.exit(0), HP ? 600000 : 4000);
    }
    await sleep(1000);
  }
  if (WIN) try { execSync('clip', { input: k.ingest }); } catch (e) {}
  console.log('\n[BELUM ADA DATA MT5] Pemasangan EA (cukup sekali):');
  console.log('  1. Salin SMC_Bridge.mq5 ke MQL5\\Experts, buka di MetaEditor, tekan F7.');
  console.log('  2. MT5 > Tools > Options > Expert Advisors > izinkan WebRequest: http://127.0.0.1:' + PORT);
  console.log('  3. Seret SMC_Bridge ke chart. BridgeKey: ' + k.ingest + (WIN ? '  (sudah disalin, tinggal Ctrl+V)' : ''));
  console.log('  4. SymbolList = nama simbol persis di Market Watch. Aktifkan Algo Trading.');
  process.exitCode = 2;
})();
