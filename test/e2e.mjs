// 端到端测试：模拟服务器 + 真浏览器（假麦克风）。node test/e2e.mjs
import { start, GAS, LOG, OR, triggers } from './gas-mock.mjs';
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const out = path.join(root, 'test', 'out'); fs.mkdirSync(out, { recursive: true });
const API = 'http://127.0.0.1:8787/exec';
start(8787);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.gs': 'text/plain; charset=utf-8' };
http.createServer((q, r) => {
  let p = decodeURIComponent(q.url.split('?')[0]); if (p.endsWith('/')) p += 'index.html';
  const f = path.join(root, p);
  if (!f.startsWith(root) || !fs.existsSync(f)) { r.writeHead(404); return r.end(); }
  r.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(r);
}).listen(8000);

const sleep = ms => new Promise(r => setTimeout(r, ms));
let fails = 0;
const ok = (c, m) => { console.log((c ? '✅ ' : '❌ ') + m); if (!c) fails++; };
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });

async function device(name, ua, opt) {
  const c = await browser.newContext({ userAgent: ua, viewport: { width: 400, height: 860 }, permissions: ['microphone'] });
  await c.addInitScript(([api, opt]) => {
    if (!localStorage.getItem('cike-server')) localStorage.setItem('cike-server', api);
    if (opt && !localStorage.getItem('cike-opt')) localStorage.setItem('cike-opt', JSON.stringify(opt));
    window.confirm = () => true;
  }, [API, opt]);
  const p = await c.newPage();
  p.on('pageerror', e => { console.log(`[${name}] PAGE ERROR`, e.message); fails++; });
  p.on('console', m => { if (m.type() === 'error') console.log(`[${name}] console.error`, m.text()); });
  await p.goto('http://127.0.0.1:8000/');
  return p;
}
const entries = p => p.evaluate(() => [...E.values()].map(e => ({ id: e.id, status: e.status, text: e.text, dur: e.dur, err: e.err, audio: !!(e.audio && e.audio.fileId) })));
const recs = p => p.evaluate(() => [...RECS.values()].map(r => ({ id: r.id, status: r.status, size: r.size, t: r.t, driveId: r.driveId })));

// ---------- 电脑：注册管理员 ----------
const pc = await device('PC', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36', { seg: 0.1, delay: 0 });
ok(await pc.waitForSelector('#auth.show', { timeout: 4000 }).then(() => true, () => false), '未登录时显示登录页');
await pc.click('#tabReg');
await pc.fill('#aUser', '小明'); await pc.fill('#aPass', 'secret12'); await pc.fill('#aInv', 'WRONG');
await pc.click('#aBtn'); await sleep(300);
ok((await pc.textContent('#aErr')).includes('邀请码不对'), '错误的初始邀请码被拒绝：' + await pc.textContent('#aErr'));
await pc.fill('#aInv', 'ADMIN-TEST'); await pc.click('#aBtn');
await pc.waitForSelector('#auth', { state: 'hidden' });
ok(true, '用 SETUP_CODE 注册管理员成功');
await sleep(1500);
ok(await pc.evaluate(() => R.state) === 'rec', '登录后自动开始录音');
ok(await pc.evaluate(() => R.cur.mime), 'MIME: ' + await pc.evaluate(() => R.cur.mime));
await pc.screenshot({ path: path.join(out, '1-recording.png') });
// 分段 6 秒，等两段自动上传（还没配 Key → 转录失败但录音已备份）
await sleep(14000);
let es = await entries(pc);
ok(es.length >= 2, `自动分段上传：${es.length} 段`);
ok(es.every(e => e.status === 'error' && e.audio), '没配 Key 时：状态为转录失败，但录音已备份到 Drive');
ok(await pc.evaluate(() => !!document.querySelector('#notice .card')), '显示“服务器还不能转录”提醒');
ok(!LOG.includes('PREFLIGHT'), '请求没有触发 CORS 预检（Apps Script 不支持预检）');

// ---------- 管理员配置 ----------
await pc.click('.tabs button[data-p=me]');
await pc.click('#adminBox button'); await sleep(500);
ok(await pc.inputValue('#cfProv') === 'gemini', '默认用 Gemini 官方 API');
await pc.fill('#cfGKey', 'g-test');
await pc.click('text=保存配置'); await sleep(600);
const tr = triggers();
ok(tr.length === 1 && tr[0].h === 'weeklyJob' && tr[0].day === 'SUNDAY' && tr[0].hour === 21, '保存配置后自动创建周日 21 点的定时任务：' + JSON.stringify(tr));
ok(GAS.PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY') === 'g-test', 'Gemini Key 存进了脚本属性');
const cfgResp = await pc.evaluate(() => api('admin.config', { token: A.token }));
ok(!JSON.stringify(cfgResp).includes('g-test') && cfgResp.gKeyTail === 'test', '读取配置时不会返回完整 Key');
await pc.click('text=测试 Key'); await sleep(300);
ok((await pc.textContent('#toast')).includes('Gemini Key 可用'), '测试 Key：' + await pc.textContent('#toast'));
await pc.screenshot({ path: path.join(out, '2-admin.png'), fullPage: true });

// 重新转录失败的
const first = es[0].id;
await pc.evaluate(id => retryEnt(id), first); await sleep(500);
es = await entries(pc);
ok(es.find(e => e.id === first).status === 'ok', '重新转录成功：' + es.find(e => e.id === first).text);
// 之后的新分段直接转录成功
await sleep(8000);
es = await entries(pc);
ok(es.filter(e => e.status === 'ok').length >= 2, `配置 Key 后新分段直接转录：${es.filter(e => e.status === 'ok').length} 段成功`);
ok(OR.stt.length === 0 && OR.gem.length >= 3, '转录走的是 Gemini 官方 API，没有调用 OpenRouter');
const g0 = OR.gem[OR.gem.length - 1];
ok(g0.model === 'gemini-3.5-flash-lite' && g0.mime === 'audio/webm' && g0.thinking && g0.thinking.thinkingLevel === 'minimal' && g0.prompt.includes('简体中文'), '转录请求参数：' + JSON.stringify({ ...g0, prompt: undefined }));
// Gemini 不认 webm 时自动换 audio/ogg 再试
OR.rejectWebm = true;
const rr = await pc.evaluate(async () => (await api('retry', { token: A.token, id: [...E.values()].find(e => e.status === 'ok').id })).entry);
OR.rejectWebm = false;
ok(rr.status === 'ok' && OR.gem[OR.gem.length - 1].mime === 'audio/ogg', '格式不被接受时自动换一种格式重试');
// 切到 OpenRouter 也还能用
await pc.evaluate(() => api('admin.config', { token: A.token, set: { provider: 'openrouter', key: 'sk-or-test' } }));
const ro = await pc.evaluate(async () => (await api('retry', { token: A.token, id: [...E.values()].find(e => e.status === 'ok').id })).entry);
ok(ro.status === 'ok' && ro.model === 'openai/whisper-large-v3-turbo' && OR.stt.length === 1, '切到 OpenRouter 后用 Whisper 转录');
await pc.evaluate(() => api('admin.config', { token: A.token, set: { provider: 'gemini' } }));

// 停止
await pc.click('.tabs button[data-p=now]');
await pc.click('#orb'); await sleep(1500);
ok(await pc.evaluate(() => R.state) === 'idle', '点按钮停止录音');
ok(await pc.evaluate(() => !R.stream), '停止后释放麦克风');
await sleep(3000);
const nAfterStop = (await entries(pc)).length;
const rs = await recs(pc);
ok(rs.every(r => r.status === 'uploaded' && r.driveId), `本机 ${rs.length} 段录音全部已备份`);
await pc.screenshot({ path: path.join(out, '3-today.png'), fullPage: true });

// 编辑文字
const eid = (await entries(pc)).find(e => e.status === 'ok').id;
await pc.evaluate(id => openEnt(id), eid); await sleep(200);
await pc.fill('#entText', '改过的文字：周五下午三点开会');
await pc.click('text=保存修改'); await sleep(600);
ok(await pc.evaluate(id => E.get(id).text, eid) === '改过的文字：周五下午三点开会', '编辑文字已保存');

// 邀请码
await pc.click('.tabs button[data-p=me]'); await sleep(300);
const inv = await pc.evaluate(async () => (await api('invite.create', { token: A.token, note: '手机' })).invite.code);
ok(/^[A-Z2-9]{8}$/.test(inv), '生成邀请码 ' + inv);

// ---------- iPhone：用邀请码注册另一个账号？不，先用同一账号登录测同步 ----------
const ph = await device('iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1', { seg: 10, delay: 0 });
await ph.fill('#aUser', '小明'); await ph.fill('#aPass', 'secret12'); await ph.click('#aBtn');
await ph.waitForSelector('#auth', { state: 'hidden' }); await sleep(1500);
const phE = await entries(ph);
ok(phE.length === nAfterStop, `第二台设备登录后同步到全部 ${phE.length} 段文字`);
ok(phE.find(e => e.id === eid).text.startsWith('改过的文字'), '编辑过的文字也同步过来了');
ok(await ph.evaluate(() => R.state) === 'rec', 'iPhone 打开自动录音');
await sleep(6500);
// 模拟切到后台
await ph.evaluate(() => { Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
await sleep(1500);
ok(await ph.evaluate(() => R.state) === 'idle', '手机切到后台：停止并保存这一段');
await sleep(2000);
const phUp = (await entries(ph)).length;
ok(phUp === nAfterStop + 1, '后台前录的那段已上传转录：' + phUp);
await ph.evaluate(() => { Object.defineProperty(document, 'hidden', { get: () => false, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
await sleep(1500);
ok(await ph.evaluate(() => R.state) === 'rec', '切回前台：自动继续录音');
await ph.click('#orb'); await sleep(2500);

// 电脑端删一条，手机端同步删除
await pc.evaluate(id => delEnt(id), eid); await sleep(500);
await ph.evaluate(() => pull()); await sleep(800);
ok(!(await entries(ph)).find(e => e.id === eid), '一端删除，另一端同步删除');
// 手机端新录的出现在电脑端
await pc.evaluate(() => pull()); await sleep(800);
ok((await entries(pc)).length === (await entries(ph)).length, '三端文字数量一致：' + (await entries(pc)).length);

// ---------- 离线：录音先存本机，联网后补传 ----------
const ctxPh = ph.context();
await ctxPh.setOffline(true);
await ph.evaluate(() => startRec()); await sleep(6500);
await ph.evaluate(() => stopRec('test')); await sleep(1500);
let pend = (await recs(ph)).filter(r => r.status === 'pending').length;
ok(pend === 1, '离线时录音留在本机等待上传');
await ctxPh.setOffline(false);
await ph.evaluate(() => window.dispatchEvent(new Event('online'))); await sleep(2500);
pend = (await recs(ph)).filter(r => r.status === 'pending').length;
ok(pend === 0, '联网后自动补传');

// ---------- 崩溃恢复：录到一半刷新页面 ----------
await ph.evaluate(() => startRec()); await sleep(7000);
const beforeReload = (await entries(ph)).length;
await ph.reload(); await sleep(4000);
ok((await entries(ph)).length === beforeReload + 1, '录音中途 App 被关掉，重新打开后把已录部分补传：' + ((await entries(ph)).length - beforeReload));
await ph.evaluate(() => stopRec('test')); await sleep(2000);

// ---------- 短于 5 秒的不保存 ----------
const nShort = (await recs(ph)).length, upShort = OR.gem.length;
await ph.evaluate(() => startRec()); await sleep(3000);
await ph.evaluate(() => stopRec('test')); await sleep(2000);
ok((await recs(ph)).length === nShort && OR.gem.length === upShort, '短于 5 秒的录音：不保存、不上传、不转录');

// ---------- 删除：文字 + 本机录音 + Drive 备份一起删 ----------
const st = async () => (await (await fetch('http://127.0.0.1:8787/__state')).json());
const filesBefore = (await st()).files.length;
const delId = (await entries(ph)).find(e => e.audio).id;
ph.once('dialog', d => d.accept());
await ph.click(`#todayList .ent:has(button.del[onclick*="${delId}"]) button.del`); await sleep(1200);
ok(!(await entries(ph)).find(e => e.id === delId) && !(await recs(ph)).find(r => r.id === delId), '首页「删除」：文字和本机录音都删了');
ok((await st()).files.length === filesBefore - 1, 'Google Drive 里对应的录音备份也删了（移到回收站）');
await pc.evaluate(() => pull()); await sleep(600);
ok(!(await entries(pc)).find(e => e.id === delId), '其他设备上也删了');
// 转录途中被删：服务器丢掉这段并删掉刚存的录音
const orig = GAS.transcribeInto_;
GAS.transcribeInto_ = function (e, b64, mime) { GAS.API['entry.delete']({ token: GAS.__tok, id: e.id }); return orig(e, b64, mime); };
GAS.__tok = await pc.evaluate(() => A.token);
const f0 = (await st()).files.length;
const race = await pc.evaluate(async () => api('upload', { token: A.token, id: 'race12345', t: Date.now(), dur: 6, mime: 'audio/webm', data: btoa('x'.repeat(5000)) }));
GAS.transcribeInto_ = orig;
ok(race.deleted && (await st()).files.length === f0, '上传转录途中被删：服务器不保存文字，刚存的录音也删掉');

// ---------- 录完 2 分钟后才上传（测试里设成 4 秒） ----------
const dl = await device('Delay', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140 Safari/537.36', { seg: 10, delay: 4, auto: false });
await dl.fill('#aUser', '小明'); await dl.fill('#aPass', 'secret12'); await dl.click('#aBtn');
await dl.waitForSelector('#auth', { state: 'hidden' }); await sleep(800);
let sttN = OR.gem.length;
await dl.evaluate(() => startRec()); await sleep(6500); await dl.evaluate(() => stopRec('test')); await sleep(1200);
ok((await recs(dl)).filter(r => r.status === 'pending').length === 1 && OR.gem.length === sttN, '刚录完：先存在本机，没有马上上传');
ok((await dl.textContent('#todayList')).includes('秒后上传'), '列表显示「X 秒后上传」：' + (await dl.textContent('#todayList .tag')));
await sleep(4500);
ok((await recs(dl)).filter(r => r.status === 'uploaded').length === 1 && OR.gem.length === sttN + 1, '等待时间到了自动上传转录');
// 等待期间删除：完全不上传
sttN = OR.gem.length; const f1 = (await st()).files.length;
await dl.evaluate(() => startRec()); await sleep(6500); await dl.evaluate(() => stopRec('test')); await sleep(1200);
const pid = (await recs(dl)).find(r => r.status === 'pending').id;
await dl.evaluate(id => delEnt(id), pid); await sleep(5000);
ok(OR.gem.length === sttN && (await st()).files.length === f1 && !(await recs(dl)).find(r => r.id === pid), '等待上传时删掉：不上传、不转录、Drive 里也没有');
await dl.screenshot({ path: path.join(out, '8-delay.png') });

// ---------- 安卓 App：原生后台录音（这里用假的原生插件模拟） ----------
const anCtx = await browser.newContext({ viewport: { width: 400, height: 860 } });
await anCtx.addInitScript(([api]) => {
  localStorage.setItem('cike-server', api); localStorage.setItem('cike-opt', JSON.stringify({ seg: 10, delay: 0 }));
  window.confirm = () => true;
  const bg = window.__bg = { rec: false, ss: 0, seg: 0, files: [], calls: [] };
  window.Capacitor = { isNativePlatform: () => true, registerPlugin: () => ({
    start: async o => { bg.calls.push('start'); bg.rec = true; bg.ss = bg.seg = Date.now(); return { recording: true, sessionStart: bg.ss }; },
    stop: async () => { bg.calls.push('stop'); if (bg.rec) bg.files.push({ name: bg.seg + '_' + Date.now() + '.aac', start: bg.seg, end: Date.now(), size: 9000 }); bg.rec = false; return { recording: false }; },
    status: async () => ({ recording: bg.rec, sessionStart: bg.ss, level: 0.3 }),
    list: async () => ({ files: bg.files.slice() }),
    read: async () => ({ data: btoa('x'.repeat(9000)) }),
    remove: async ({ name }) => { bg.files = bg.files.filter(f => f.name !== name); }
  }) };
}, [API]);
const an = await anCtx.newPage();
an.on('pageerror', e => { console.log('[Android] PAGE ERROR', e.message); fails++; });
await an.goto('http://127.0.0.1:8000/');
await an.fill('#aUser', '小明'); await an.fill('#aPass', 'secret12'); await an.click('#aBtn');
await an.waitForSelector('#auth', { state: 'hidden' }); await sleep(1200);
ok(await an.evaluate(() => R.state === 'rec' && R.native && __bg.rec), '安卓 App 打开后用原生后台录音自动开始');
ok((await an.textContent('#rstat')).includes('切到后台、锁屏也会继续录'), '首页提示：' + (await an.textContent('#rstat')));
await an.evaluate(() => { Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
await sleep(800);
ok(await an.evaluate(() => R.state === 'rec' && __bg.rec && !__bg.calls.includes('stop')), '切到后台：录音继续，没有停止');
// 后台期间自动分好的两段：一段 8 秒、一段 3 秒
const gN = OR.gem.length;
await an.evaluate(() => { const t = Date.now(); __bg.files.push({ name: (t - 20000) + '_' + (t - 12000) + '.aac', start: t - 20000, end: t - 12000, size: 9000 }, { name: (t - 11000) + '_' + (t - 8000) + '.aac', start: t - 11000, end: t - 8000, size: 4000 }); });
await an.evaluate(() => { Object.defineProperty(document, 'hidden', { get: () => false, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
await sleep(2500);
ok(await an.evaluate(() => __bg.files.length === 0 && R.state === 'rec'), '回到前台：后台录好的分段已导入，录音还在继续');
const anE = await an.evaluate(() => [...E.values()].filter(e => e.device === '安卓 App'));
ok(anE.length === 1 && anE[0].status === 'ok' && Math.round(anE[0].dur) === 8, '8 秒那段上传转录了，3 秒那段被丢掉：' + anE.length + ' 段');
ok(OR.gem.length === gN + 1 && OR.gem[OR.gem.length - 1].mime === 'audio/aac', '安卓录音以 audio/aac 发给 Gemini');
const drv = (await (await fetch('http://127.0.0.1:8787/__state')).json()).files.filter(f => f.name.endsWith('.aac'));
ok(drv.length === 1, 'Drive 备份文件扩展名是 .aac');
await sleep(5200);
await an.click('#orb'); await sleep(1500);
ok(await an.evaluate(() => R.state === 'idle' && !R.native && __bg.calls.includes('stop')), '点停止：原生录音停止');
await sleep(1500);
ok((await an.evaluate(() => [...E.values()].filter(e => e.device === '安卓 App').length)) === 2, '停止后最后一段也导入并上传了');
await an.screenshot({ path: path.join(out, '9-android.png') });

// ---------- 周摘要 ----------
await pc.click('.tabs button[data-p=sum]');
await pc.click('text=现在生成本周摘要'); await sleep(800);
const sums = await pc.evaluate(() => [...SUM.values()]);
ok(sums.length === 1 && sums[0].text.includes('本周概览'), '手动生成本周摘要');
ok(OR.chat[0].prompt.includes('Gemini转录') && OR.chat[0].model === 'gemini-3.8-flash', '摘要用 Gemini（gemini-3.8-flash），提示词里带上了这周的文字');
await pc.screenshot({ path: path.join(out, '4-summary.png'), fullPage: true });
GAS.weeklyJob();
ok(OR.chat.length === 2, '定时任务 weeklyJob 运行，为有记录的账号生成摘要');
await ph.evaluate(() => pull()); await sleep(600);
ok((await ph.evaluate(() => SUM.size)) === 1, '摘要同步到手机');
const mdFiles = [...GAS.DriveApp.getFoldersByName('此刻云端').next().folders[0].folders].map(f => f.name);
ok(mdFiles.includes('周摘要') && mdFiles.includes('录音'), 'Drive 里有 录音/ 和 周摘要/ 文件夹：' + mdFiles);

// ---------- 每周清理 ----------
const n0 = (await recs(pc)).length;
await pc.evaluate(async () => { const r = [...RECS.values()][0]; r.t = weekStart() - 86400000; await DB.put('recs', r); });
const cl = await pc.evaluate(() => cleanupAudio(false));
ok(cl.n === 1 && (await recs(pc)).length === n0 - 1, '上周的、已备份的录音被自动删除，本周的保留');
await pc.evaluate(async () => { const r = [...RECS.values()][0]; r.t = weekStart() - 86400000; r.status = 'pending'; r.driveId = null; await DB.put('recs', r); });
const cl2 = await pc.evaluate(() => cleanupAudio(false));
ok(cl2.n === 0, '没备份成功的录音不会被删');

// ---------- 邀请码注册新账号，数据隔离 ----------
const fr = await device('Friend', 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36', { seg: 10, auto: false });
await fr.click('#tabReg'); await fr.fill('#aUser', 'friend'); await fr.fill('#aPass', 'abcdef'); await fr.fill('#aInv', inv.toLowerCase());
await fr.click('#aBtn'); await fr.waitForSelector('#auth', { state: 'hidden' }); await sleep(1000);
ok((await entries(fr)).length === 0, '邀请码注册成功，新账号看不到别人的记录');
ok(await fr.evaluate(() => R.state) === 'idle', '关掉自动录音后打开不录');
const reuse = await fr.evaluate(async c => { try { await api('register', { username: 'x2', password: 'abcdef', invite: c }); return 'ok'; } catch (e) { return e.message; } }, inv);
ok(reuse.includes('用过'), '邀请码只能用一次：' + reuse);
const notAdmin = await fr.evaluate(async () => { try { await api('invite.create', { token: A.token }); return 'ok'; } catch (e) { return e.message; } });
ok(notAdmin.includes('管理员'), '普通用户不能生成邀请码');
await fr.screenshot({ path: path.join(out, '5-friend.png') });
await pc.click('.tabs button[data-p=list]'); await sleep(300);
await pc.screenshot({ path: path.join(out, '6-list.png'), fullPage: true });
await ph.click('.tabs button[data-p=now]'); await sleep(300);
await ph.screenshot({ path: path.join(out, '7-iphone.png') });

console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
await browser.close();
process.exit(fails ? 1 : 0);
