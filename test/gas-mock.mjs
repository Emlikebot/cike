// 在 Node 里模拟 Google Apps Script 运行 Code.gs，用来做端到端测试：node test/gas-mock.mjs [端口]
// OpenRouter 也是模拟的：转录返回固定文字，摘要返回固定 Markdown。
import fs from 'node:fs';
import http from 'node:http';
import vm from 'node:vm';
import crypto from 'node:crypto';
import path from 'node:path';

const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const PORT = Number(process.argv[2] || 8787);
export const LOG = [];

function makeBlob(bytes, mime, name) {
  const buf = Buffer.isBuffer(bytes) ? bytes : typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes);
  return { _b: buf, getBytes: () => buf, getDataAsString: () => buf.toString('utf8'), getContentType: () => mime || 'application/octet-stream', getName: () => name };
}
let fid = 0;
const FILES = new Map();
function makeFile(name, blob, parent) {
  const f = { id: 'f' + (++fid), name, blob, trashed: false, parent,
    getId() { return this.id; }, getName() { return this.name; }, getBlob() { return this.blob; },
    setContent(c) { this.blob = makeBlob(c, this.blob.getContentType()); return this; }, setTrashed(t) { this.trashed = t; } };
  FILES.set(f.id, f); return f;
}
function iter(arr) { let i = 0; return { hasNext: () => i < arr.length, next: () => arr[i++] }; }
function makeFolder(name) {
  return { name, folders: [], files: [],
    getName() { return this.name; },
    getFoldersByName(n) { return iter(this.folders.filter(f => f.name === n)); },
    createFolder(n) { const f = makeFolder(n); this.folders.push(f); return f; },
    getFilesByName(n) { return iter(this.files.filter(f => f.name === n && !f.trashed)); },
    getFiles() { return iter(this.files.filter(f => !f.trashed)); },
    createFile(a, content, mime) {
      const f = typeof a === 'string' ? makeFile(a, makeBlob(content, mime), this) : makeFile(a.getName(), a, this);
      this.files.push(f); return f;
    } };
}
export const DRIVE = makeFolder('My Drive');
const PROPS = {};
let TRIGGERS = [];

function fmtDate(d, tz, fmt) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' })
    .formatToParts(d).map(p => [p.type, p.value]));
  const asUTC = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const off = Math.round((asUTC - Math.floor(d.getTime() / 1000) * 1000) / 60000);
  const Z = (off >= 0 ? '+' : '-') + String(Math.floor(Math.abs(off) / 60)).padStart(2, '0') + String(Math.abs(off) % 60).padStart(2, '0');
  const u = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[parts.weekday];
  return fmt.replace(/yyyy|MM|dd|HH|mm|ss|M|d|u|Z/g, t => ({ yyyy: parts.year, MM: parts.month, dd: parts.day, HH: parts.hour, mm: parts.minute, ss: parts.second, M: String(+parts.month), d: String(+parts.day), u: String(u), Z }[t]));
}

export const OR = { stt: [], chat: [], gem: [], failStt: false, rejectWebm: false };
const ctx = {
  console,
  PropertiesService: { getScriptProperties: () => ({
    getProperty: k => (k in PROPS ? PROPS[k] : null), setProperty: (k, v) => { PROPS[k] = String(v); }, deleteProperty: k => { delete PROPS[k]; }, getProperties: () => ({ ...PROPS }) }) },
  DriveApp: { getFoldersByName: n => DRIVE.getFoldersByName(n), createFolder: n => DRIVE.createFolder(n), getFileById: id => { const f = FILES.get(id); if (!f) throw new Error('no file ' + id); return f; } },
  Utilities: {
    base64Decode: s => Buffer.from(s, 'base64'), base64Encode: b => Buffer.from(b).toString('base64'),
    base64EncodeWebSafe: b => Buffer.from(b).toString('base64url') + '=', base64DecodeWebSafe: s => Buffer.from(s, 'base64url'),
    newBlob: (b, mime, name) => makeBlob(b, mime, name),
    computeHmacSha256Signature: (v, k) => crypto.createHmac('sha256', Buffer.from(k)).update(Buffer.from(v)).digest(),
    getUuid: () => crypto.randomUUID(),
    formatDate: fmtDate
  },
  Session: { getScriptTimeZone: () => 'Asia/Shanghai' },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  UrlFetchApp: { fetch(url, o) {
    o = o || {};
    if (url.startsWith('https://generativelanguage.googleapis.com/')) {
      const gk = (o.headers || {})['x-goog-api-key'];
      if (gk !== 'g-test') return resp(400, { error: { message: 'API key not valid' } });
      if (!/:generateContent$/.test(url)) return resp(200, { name: 'models/x' });
      const model = decodeURIComponent(url.split('/models/')[1].split(':')[0]);
      const p = JSON.parse(o.payload), parts = p.contents[0].parts;
      const audio = parts.find(x => x.inline_data);
      if (audio) {
        const bytes = Buffer.from(audio.inline_data.data, 'base64').length;
        OR.gem.push({ model, mime: audio.inline_data.mime_type, bytes, thinking: p.generationConfig.thinkingConfig, prompt: parts.find(x => x.text).text });
        if (OR.failStt) return resp(500, { error: { message: 'backend error' } });
        if (audio.inline_data.mime_type === 'audio/webm' && OR.rejectWebm) return resp(400, { error: { message: 'Unsupported MIME type: audio/webm' } });
        return resp(200, { candidates: [{ content: { parts: [{ text: bytes < 3000 ? '[无语音]' : `Gemini转录：${audio.inline_data.mime_type}，${bytes} 字节。今天要记得买牛奶。` }] }, finishReason: 'STOP' }] });
      }
      const text = parts[0].text;
      if (text.length < 40) return resp(200, { candidates: [{ content: { parts: [{ text: '可用' }] } }] });
      OR.chat.push({ model, len: text.length, prompt: text });
      return resp(200, { candidates: [{ content: { parts: [{ text: '## 本周概览\n这周测试了录音。\n\n## 要做的事\n- [ ] 买牛奶' }] } }] });
    }
    const key = (o.headers || {}).Authorization;
    if (url.endsWith('/key')) return resp(key === 'Bearer sk-or-test' ? 200 : 401, { data: { label: 'test', usage: 1.5, limit: 10, limit_remaining: 8.5 } });
    if (key !== 'Bearer sk-or-test') return resp(401, { error: { message: 'bad key' } });
    const p = JSON.parse(o.payload);
    if (url.endsWith('/audio/transcriptions')) {
      const bytes = Buffer.from(p.input_audio.data, 'base64').length;
      OR.stt.push({ model: p.model, format: p.input_audio.format, language: p.language, bytes });
      if (OR.failStt) return resp(500, { error: { message: 'provider down' } });
      return resp(200, { text: `测试转录：${p.input_audio.format} 格式，${bytes} 字节。今天要记得买牛奶。`, usage: { cost: 0.0001, seconds: 6 } });
    }
    if (url.endsWith('/chat/completions')) {
      OR.chat.push({ model: p.model, len: p.messages[0].content.length, prompt: p.messages[0].content });
      return resp(200, { choices: [{ message: { content: '## 本周概览\n这周测试了录音。\n\n## 要做的事\n- [ ] 买牛奶\n\n## 每天\n- **周三**：测试' } }] });
    }
    return resp(404, { error: 'unknown' });
  } },
  ScriptApp: {
    WeekDay: { SUNDAY: 'SUNDAY' },
    getProjectTriggers: () => TRIGGERS,
    deleteTrigger: t => { TRIGGERS = TRIGGERS.filter(x => x !== t); },
    newTrigger: h => { const t = { h, getHandlerFunction: () => h, spec: {} }; const b = { timeBased: () => b, onWeekDay: d => (t.spec.day = d, b), atHour: x => (t.spec.hour = x, b), inTimezone: z => (t.spec.tz = z, b), create: () => (TRIGGERS.push(t), t) }; return b; }
  },
  ContentService: { MimeType: { JSON: 'json' }, createTextOutput: s => ({ s, setMimeType() { return this; } }) }
};
function resp(code, obj) { const t = JSON.stringify(obj); return { getResponseCode: () => code, getContentText: () => t }; }

let code = fs.readFileSync(path.join(root, 'google-drive/Code.gs'), 'utf8').replace("const SETUP_CODE = '改成你的管理员初始邀请码'", "const SETUP_CODE = 'ADMIN-TEST'");
// 把 const/let 顶层声明改成 var，方便测试脚本访问
code = code.replace(/^const /gm, 'var ');
vm.createContext(ctx);
vm.runInContext(code, ctx, { filename: 'Code.gs' });
export const GAS = ctx;
export function triggers() { return TRIGGERS.map(t => ({ h: t.h, ...t.spec })); }

export function start(port = PORT) {
  const srv = http.createServer((req, res) => {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
    if (req.method === 'OPTIONS') { LOG.push('PREFLIGHT'); res.writeHead(204, cors); return res.end(); }
    if (req.url === '/__state') { res.writeHead(200, { ...cors, 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ props: PROPS, triggers: triggers(), or: { stt: OR.stt, gem: OR.gem.length, chat: OR.chat.map(c => ({ model: c.model, len: c.len })) }, files: [...FILES.values()].filter(f => !f.trashed).map(f => ({ id: f.id, name: f.name, size: f.blob.getBytes().length, folder: f.parent.name })) })); }
    if (req.url === '/__weekly') { ctx.weeklyJob(); res.writeHead(200, cors); return res.end('ok'); }
    if (req.url === '/__failstt') { OR.failStt = !OR.failStt; res.writeHead(200, cors); return res.end(String(OR.failStt)); }
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      if (req.method === 'GET') { const o = ctx.doGet(); res.writeHead(200, { ...cors, 'Content-Type': 'application/json' }); return res.end(o.s); }
      let a = '?'; try { a = JSON.parse(body).action; } catch (e) {}
      LOG.push(a + ' ' + body.length + ' ' + (req.headers['content-type'] || ''));
      const o = ctx.doPost({ postData: { contents: body } });
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(o.s);
    });
  });
  srv.listen(port);
  return srv;
}
if (process.argv[1] && process.argv[1].endsWith('gas-mock.mjs')) { start(); console.log('mock GAS on', PORT); }
