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
const pc = await device('PC', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36', { seg: 0.1 });
ok(await pc.isVisible('#auth'), '未登录时显示登录页');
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
await pc.fill('#cfKey', 'sk-or-test');
await pc.click('text=保存配置'); await sleep(600);
const tr = triggers();
ok(tr.length === 1 && tr[0].h === 'weeklyJob' && tr[0].day === 'SUNDAY' && tr[0].hour === 21, '保存配置后自动创建周日 21 点的定时任务：' + JSON.stringify(tr));
ok(GAS.PropertiesService.getScriptProperties().getProperty('OPENROUTER_API_KEY') === 'sk-or-test', 'Key 存进了脚本属性');
const cfgResp = await pc.evaluate(() => api('admin.config', { token: A.token }));
ok(!JSON.stringify(cfgResp).includes('sk-or-test') && cfgResp.keyTail === 'test', '读取配置时不会返回完整 Key');
await pc.click('text=测试 Key'); await sleep(300);
ok((await pc.textContent('#toast')).includes('Key 可用'), '测试 Key：' + await pc.textContent('#toast'));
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
ok(OR.stt.every(s => s.model === 'openai/whisper-large-v3-turbo' && s.language === 'zh' && s.format === 'webm'), '转录请求参数：' + JSON.stringify(OR.stt[OR.stt.length - 1]));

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
const ph = await device('iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1', { seg: 10 });
await ph.fill('#aUser', '小明'); await ph.fill('#aPass', 'secret12'); await ph.click('#aBtn');
await ph.waitForSelector('#auth', { state: 'hidden' }); await sleep(1500);
const phE = await entries(ph);
ok(phE.length === nAfterStop, `第二台设备登录后同步到全部 ${phE.length} 段文字`);
ok(phE.find(e => e.id === eid).text.startsWith('改过的文字'), '编辑过的文字也同步过来了');
ok(await ph.evaluate(() => R.state) === 'rec', 'iPhone 打开自动录音');
await sleep(4000);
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
await ph.evaluate(() => startRec()); await sleep(4000);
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

// ---------- 周摘要 ----------
await pc.click('.tabs button[data-p=sum]');
await pc.click('text=现在生成本周摘要'); await sleep(800);
const sums = await pc.evaluate(() => [...SUM.values()]);
ok(sums.length === 1 && sums[0].text.includes('本周概览'), '手动生成本周摘要');
ok(OR.chat[0].prompt.includes('测试转录'), '摘要提示词里带上了这周的文字');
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
