// 检查拼接出来的录音文件能正常解码（含分段切换和崩溃恢复）
import { start } from './gas-mock.mjs';
import { chromium } from 'playwright';
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
start(8788);
http.createServer((q, r) => { let p = q.url.split('?')[0]; if (p.endsWith('/')) p += 'index.html'; const f = path.join(root, decodeURIComponent(p)); if (!fs.existsSync(f)) { r.writeHead(404); return r.end(); } r.writeHead(200, {'Content-Type': f.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream'}); fs.createReadStream(f).pipe(r); }).listen(8001);
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
const c = await b.newContext({ permissions: ['microphone'] });
await c.addInitScript(() => { localStorage.setItem('cike-server', 'http://127.0.0.1:8788/exec'); localStorage.setItem('cike-opt', JSON.stringify({seg: 0.1})); });
const p = await c.newPage(); await p.goto('http://127.0.0.1:8001/');
await p.click('#tabReg'); await p.fill('#aUser', 'tt'); await p.fill('#aPass', '123456'); await p.fill('#aInv', 'ADMIN-TEST'); await p.click('#aBtn');
await new Promise(r => setTimeout(r, 15000));
await p.reload(); await new Promise(r => setTimeout(r, 3000));
await p.evaluate(() => stopRec('x')); await new Promise(r => setTimeout(r, 2000));
const res = await p.evaluate(async () => {
  const out = [];
  for (const r of await DB.all('recs')) {
    if (!r.blob) continue;
    try { const ab = await r.blob.arrayBuffer(); const buf = await new AudioContext().decodeAudioData(ab); out.push(`${r.size}B 记录${Math.round(r.dur)}s 解码${buf.duration.toFixed(1)}s`); }
    catch (e) { out.push('解码失败 ' + e.message); }
  }
  return out;
});
console.log(res.join('\n'));
await b.close(); process.exit(0);
