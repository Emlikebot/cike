/**
 * 即刻 · 服务器（Google Apps Script）
 * 负责：账号与邀请码、接收录音 → 备份到 Google Drive → 调 Gemini 官方 API（或 OpenRouter）转录成文字、三端文字同步、每周日自动生成一周摘要。
 *
 * 只需管理员部署一次：
 * 1. 打开 https://script.google.com → 新建项目 → 把这整段代码粘贴进去（替换原内容）
 * 2. 把下面 SETUP_CODE 改成你自己的一串“管理员初始邀请码”，Ctrl+S 保存
 * 3. 右上角「部署」→「新建部署」→ 齿轮选「网页应用」
 *    执行身份：我　｜　谁可以访问：任何人　→ 部署 → 按提示授权
 *    （出现“Google 尚未验证此应用”时点「高级」→「转至…（不安全）」，这是你自己的脚本）
 * 4. 复制「网页应用」网址（…/exec 结尾），在 App 登录页「服务器设置」里填入
 * 5. 在 App 里用 SETUP_CODE 注册第一个账号，它就是管理员
 * 6. 管理员在 App「我的 → 服务器配置」里填 Gemini API Key（aistudio.google.com 创建；也可以切到 OpenRouter）。
 *    Key 只存在本脚本的脚本属性里，不会出现在 App 代码中；
 *    保存时会自动创建「每周日生成摘要」的定时任务；之后在「我的」里给朋友生成一次性邀请码
 *
 * 以后改了代码：「部署」→「管理部署」→ 铅笔 → 版本选「新版本」→ 部署（网址不变）
 *
 * 数据位置：你 Google Drive 的「此刻云端」文件夹，每个账号一个子文件夹：
 *   entries.json   全部转录文字
 *   summaries.json 每周摘要
 *   录音/YYYY-MM/  录音文件备份（App 本机的录音每周清理，这里一直保留；在 App 里删除某一段时，这里的录音也会一起删到回收站）
 * 账号、密码（加盐哈希）、邀请码、Gemini / OpenRouter Key 存在本脚本的「脚本属性」里。
 */
const SETUP_CODE = '改成你的管理员初始邀请码';
const ROOT_FOLDER = '此刻云端';
const TOKEN_DAYS = 365;
const HASH_ROUNDS = 400;
const OR_BASE = 'https://openrouter.ai/api/v1';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_CFG = {
  provider: 'gemini',                           // gemini = Gemini 官方 API；openrouter = 走 OpenRouter
  gSttModel: 'gemini-3.5-flash-lite',           // Gemini 官方：转录（最少思考，便宜又快）
  gSummaryModel: 'gemini-3.8-flash',            // Gemini 官方：周摘要（一周只跑一次，用好一点的）
  sttModel: 'openai/whisper-large-v3-turbo',    // OpenRouter：转录模型
  sttLanguage: 'zh',                            // 留空 = 自动识别语言
  summaryModel: '~google/gemini-flash-latest',  // OpenRouter：摘要模型
  tz: 'Asia/Shanghai',                          // 周摘要用的时区（管理员保存配置时会自动填成手机的时区）
  summaryHour: 21                               // 每周日几点生成（0–23）
};

/* ---------------- 入口 ---------------- */
function doGet() {
  return json_({ ok: true, app: 'cike', msg: '即刻服务器运行中' });
}

function doPost(e) {
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: '请求格式不对' }); }
  try {
    const fn = API[body.action];
    if (!fn) return json_({ ok: false, error: '未知操作' });
    return json_(Object.assign({ ok: true }, fn(body)));
  } catch (err) {
    if (err && err.userError) return json_({ ok: false, error: err.message, code: err.code || '' });
    return json_({ ok: false, error: '服务器出错：' + String(err && err.message || err) });
  }
}

const API = {
  ping: function () { return { app: 'cike', setup: !anyAdmin_() }; },

  register: function (b) {
    const name = cleanName_(b.username), pw = String(b.password || ''), code = String(b.invite || '').trim();
    if (pw.length < 6) fail_('密码至少 6 位');
    return withLock_(function () {
      if (getUser_(name)) fail_('这个用户名已经被注册了');
      let admin = false, inv = null;
      if (!anyAdmin_()) {
        if (SETUP_CODE === '改成你的管理员初始邀请码') fail_('管理员还没在脚本里设置 SETUP_CODE');
        if (code !== SETUP_CODE) fail_('邀请码不对（第一个账号请使用脚本里的 SETUP_CODE）');
        admin = true;
      } else {
        inv = getInvite_(code.toUpperCase());
        if (!inv) fail_('邀请码不存在');
        if (inv.usedBy) fail_('这个邀请码已经被用过了');
      }
      const salt = rand_(16);
      const u = { name: name, salt: salt, hash: hash_(pw, salt), admin: admin, created: Date.now(), pv: 1, invite: admin ? 'SETUP' : code.toUpperCase(), fails: 0, lockUntil: 0 };
      putUser_(u);
      if (inv) { inv.usedBy = name; inv.usedAt = Date.now(); putInvite_(inv); }
      return { token: token_(u), user: pub_(u) };
    });
  },

  login: function (b) {
    const name = String(b.username || '').trim(), pw = String(b.password || '');
    const u = getUser_(name);
    if (!u) fail_('用户名或密码不对');
    if (u.lockUntil > Date.now()) fail_('密码错误次数太多，请 ' + Math.ceil((u.lockUntil - Date.now()) / 60000) + ' 分钟后再试');
    if (hash_(pw, u.salt) !== u.hash) {
      withLock_(function () {
        const x = getUser_(name); x.fails = (x.fails || 0) + 1;
        if (x.fails >= 5) { x.lockUntil = Date.now() + 10 * 60000; x.fails = 0; }
        putUser_(x);
      });
      fail_('用户名或密码不对');
    }
    if (u.fails) withLock_(function () { const x = getUser_(name); x.fails = 0; putUser_(x); });
    return { token: token_(u), user: pub_(u) };
  },

  me: function (b) { return { user: pub_(auth_(b.token)), ready: !!aiKey_() }; },

  password: function (b) {
    const u = auth_(b.token);
    if (hash_(String(b.old || ''), u.salt) !== u.hash) fail_('原密码不对');
    if (String(b.password || '').length < 6) fail_('新密码至少 6 位');
    return withLock_(function () {
      const x = getUser_(u.name);
      x.salt = rand_(16); x.hash = hash_(String(b.password), x.salt); x.pv = (x.pv || 1) + 1;
      putUser_(x);
      return { token: token_(x) };
    });
  },

  /* 上传一段录音：先备份到 Drive，再转录，最后写入文字记录。同一个 id 重复上传不会重复保存 */
  upload: function (b) {
    const u = auth_(b.token);
    const id = cleanId_(b.id), t = Number(b.t) || Date.now(), dur = Math.max(0, Number(b.dur) || 0);
    const mime = String(b.mime || 'audio/webm').slice(0, 60);
    if (!b.data) fail_('没有录音数据');
    const ex = findEntry_(u.name, id);
    if (ex && ex.deleted) return { entry: null, deleted: true };
    if (ex && ex.entry && (ex.entry.status === 'ok' || ex.entry.status === 'empty')) return { entry: ex.entry };
    const b64 = String(b.data);
    let audio = ex && ex.entry && ex.entry.audio;
    if (!audio || !audio.fileId) {
      const bytes = Utilities.base64Decode(b64);
      const name = Utilities.formatDate(new Date(t), cfg_().tz, 'yyyy-MM-dd HH.mm.ss') + ' ' + id.slice(-4) + '.' + extOf_(mime);
      const folder = sub_(sub_(userFolder_(u.name), '录音'), Utilities.formatDate(new Date(t), cfg_().tz, 'yyyy-MM'));
      const f = folder.createFile(Utilities.newBlob(bytes, mime.split(';')[0], name));
      audio = { fileId: f.getId(), name: name, size: bytes.length, mime: mime };
    }
    const entry = { id: id, t: t, dur: dur, device: String(b.device || '').slice(0, 30), audio: audio, text: '', status: 'pending', err: '' };
    transcribeInto_(entry, b64, mime);
    const saved = saveEntry_(u.name, entry);
    if (!saved) { trashAudio_(audio); return { entry: null, deleted: true }; }   // 转录途中用户删掉了这一段
    return { entry: saved };
  },

  /* 转录失败后重试：从 Drive 里的备份重新转录 */
  retry: function (b) {
    const u = auth_(b.token);
    const ex = findEntry_(u.name, cleanId_(b.id));
    if (!ex || !ex.entry) fail_('找不到这条记录');
    const e = ex.entry;
    if (!e.audio || !e.audio.fileId) fail_('这条记录没有录音备份');
    const blob = DriveApp.getFileById(e.audio.fileId).getBlob();
    transcribeInto_(e, Utilities.base64Encode(blob.getBytes()), e.audio.mime || blob.getContentType());
    const saved = saveEntry_(u.name, e);
    if (!saved) fail_('这条记录已被删除');
    return { entry: saved };
  },

  /* 增量拉取：since 之后有变化的文字、摘要和删除记录 */
  pull: function (b) {
    const u = auth_(b.token), since = Number(b.since) || 0, now = Date.now();
    const E = readJ_(u.name, 'entries.json', { entries: [], deleted: {} });
    const S = readJ_(u.name, 'summaries.json', { summaries: [], deleted: {} });
    const pick = function (o) { return Object.keys(o || {}).filter(function (k) { return o[k] > since; }); };
    props_().setProperty('sync:' + u.name.toLowerCase(), String(now));
    return {
      now: now,
      full: !since,
      entries: E.entries.filter(function (x) { return (x.u || 0) > since; }),
      deleted: pick(E.deleted),
      summaries: S.summaries.filter(function (x) { return (x.u || 0) > since; }),
      deletedSummaries: pick(S.deleted),
      ready: !!aiKey_()
    };
  },

  'entry.update': function (b) {
    const u = auth_(b.token), id = cleanId_(b.id);
    return withLock_(function () {
      const E = readJ_(u.name, 'entries.json', { entries: [], deleted: {} });
      const e = E.entries.filter(function (x) { return x.id === id; })[0];
      if (!e) { if (E.deleted[id]) return { entry: null }; fail_('找不到这条记录'); }
      if (b.text != null) { e.text = String(b.text).slice(0, 200000); e.edited = true; if (e.status !== 'ok') { e.status = 'ok'; e.err = ''; } }
      if (b.title != null) e.title = String(b.title).slice(0, 80);
      if (b.star != null) e.star = !!b.star;
      e.u = Date.now();
      writeJ_(u.name, 'entries.json', E);
      return { entry: e };
    });
  },

  'entry.delete': function (b) {
    const u = auth_(b.token), id = cleanId_(b.id);
    return withLock_(function () {
      const E = readJ_(u.name, 'entries.json', { entries: [], deleted: {} });
      E.entries.filter(function (x) { return x.id === id; }).forEach(function (x) { trashAudio_(x.audio); });   // 文字和 Drive 里的录音一起删
      E.entries = E.entries.filter(function (x) { return x.id !== id; });
      E.deleted[id] = Date.now();   // 还没上传完的，之后上传到这里也会被丢掉
      writeJ_(u.name, 'entries.json', E);
      return {};
    });
  },

  /* 手动生成某一周的摘要（默认本周） */
  'summary.run': function (b) {
    const u = auth_(b.token);
    if (!aiKey_()) fail_('管理员还没在「服务器配置」里填 ' + providerName_() + ' API Key');
    const w = weekRange_(b.weekStart ? new Date(Number(b.weekStart) + 3600000) : new Date());
    const s = summarizeWeek_(u.name, w, true);
    if (!s) fail_('这一周还没有转录好的文字');
    return { summary: s };
  },

  'summary.delete': function (b) {
    const u = auth_(b.token), id = String(b.id || '');
    return withLock_(function () {
      const S = readJ_(u.name, 'summaries.json', { summaries: [], deleted: {} });
      S.summaries = S.summaries.filter(function (x) { return x.id !== id; });
      S.deleted[id] = Date.now();
      writeJ_(u.name, 'summaries.json', S);
      return {};
    });
  },

  /* ---- 管理员 ---- */
  'invite.create': function (b) {
    adminOnly_(b.token);
    return withLock_(function () {
      let code;
      do { code = randCode_(8); } while (getInvite_(code));
      const inv = { code: code, created: Date.now(), by: auth_(b.token).name, note: String(b.note || '').slice(0, 30), usedBy: '', usedAt: 0 };
      putInvite_(inv);
      return { invite: inv };
    });
  },
  'invite.list': function (b) {
    adminOnly_(b.token);
    return { invites: listByPrefix_('inv:').sort(function (a, c) { return c.created - a.created; }) };
  },
  'invite.delete': function (b) {
    adminOnly_(b.token);
    const inv = getInvite_(String(b.code || ''));
    if (!inv) fail_('邀请码不存在');
    if (inv.usedBy) fail_('已使用的邀请码不能删除');
    props_().deleteProperty('inv:' + inv.code);
    return {};
  },
  'admin.users': function (b) {
    adminOnly_(b.token);
    const users = listByPrefix_('user:').map(function (u) {
      return { name: u.name, admin: !!u.admin, created: u.created, invite: u.invite, lastSync: Number(props_().getProperty('sync:' + u.name.toLowerCase()) || 0) };
    }).sort(function (a, c) { return a.created - c.created; });
    return { users: users };
  },
  'admin.reset': function (b) {
    const me = adminOnly_(b.token);
    const name = String(b.target || '');
    if (name.toLowerCase() === me.name.toLowerCase()) fail_('不能重置自己的密码，请用「修改密码」');
    return withLock_(function () {
      const x = getUser_(name); if (!x) fail_('用户不存在');
      const tmp = randCode_(8).toLowerCase();
      x.salt = rand_(16); x.hash = hash_(tmp, x.salt); x.pv = (x.pv || 1) + 1; x.fails = 0; x.lockUntil = 0;
      putUser_(x);
      return { password: tmp };
    });
  },
  /* 读取 / 保存服务器配置。Key 只写不读，返回时只给末 4 位 */
  'admin.config': function (b) {
    adminOnly_(b.token);
    if (b.set) {
      const c = cfg_(), s = b.set;
      if (s.provider === 'gemini' || s.provider === 'openrouter') c.provider = s.provider;
      if (s.gSttModel != null) c.gSttModel = String(s.gSttModel).trim().replace(/^models\//, '') || DEFAULT_CFG.gSttModel;
      if (s.gSummaryModel != null) c.gSummaryModel = String(s.gSummaryModel).trim().replace(/^models\//, '') || DEFAULT_CFG.gSummaryModel;
      if (s.sttModel != null) c.sttModel = String(s.sttModel).trim() || DEFAULT_CFG.sttModel;
      if (s.sttLanguage != null) c.sttLanguage = String(s.sttLanguage).trim().slice(0, 5);
      if (s.summaryModel != null) c.summaryModel = String(s.summaryModel).trim() || DEFAULT_CFG.summaryModel;
      if (s.tz) { try { Utilities.formatDate(new Date(), String(s.tz), 'Z'); c.tz = String(s.tz); } catch (e) { fail_('时区不对：' + s.tz); } }
      if (s.summaryHour != null) c.summaryHour = Math.min(23, Math.max(0, Math.round(Number(s.summaryHour) || 0)));
      setJSON_('config', c);
      if (s.key) props_().setProperty('OPENROUTER_API_KEY', String(s.key).trim());
      if (s.gKey) props_().setProperty('GEMINI_API_KEY', String(s.gKey).trim());
      ensureTrigger_(true);
    }
    const k = orKey_(), g = gKey_();
    return { config: cfg_(), keySet: !!k, keyTail: k ? k.slice(-4) : '', gKeySet: !!g, gKeyTail: g ? g.slice(-4) : '', trigger: triggerInfo_() };
  },
  /* 测试当前用的 API Key 是否可用 */
  'admin.test': function (b) {
    adminOnly_(b.token);
    if (provider_() === 'gemini') {
      const g = gKey_(); if (!g) fail_('还没填 Gemini API Key');
      const model = cfg_().gSttModel;
      const m = UrlFetchApp.fetch(GEMINI_BASE + '/models/' + encodeURIComponent(model), { headers: { 'x-goog-api-key': g }, muteHttpExceptions: true });
      if (m.getResponseCode() !== 200) fail_('Key 或模型不可用（' + m.getResponseCode() + '）：' + m.getContentText().slice(0, 200));
      // 真正发一个很短的请求，确认结算 / 额度可用（只有密钥对、但没开结算时这里会报错）
      const t = gemini_(model, [{ text: '只回复两个字：可用' }], true);
      if (t.err) fail_('Key 能用，但调用模型失败：' + t.err);
      return { provider: 'gemini', model: model };
    }
    const k = orKey_(); if (!k) fail_('还没填 OpenRouter API Key');
    const r = UrlFetchApp.fetch(OR_BASE + '/key', { headers: { Authorization: 'Bearer ' + k }, muteHttpExceptions: true });
    if (r.getResponseCode() !== 200) fail_('Key 不可用（' + r.getResponseCode() + '）：' + r.getContentText().slice(0, 200));
    const d = (JSON.parse(r.getContentText()) || {}).data || {};
    return { provider: 'openrouter', label: d.label || '', usage: d.usage, limit: d.limit, limitRemaining: d.limit_remaining };
  }
};

/* ---------------- 转录 ---------------- */
function transcribeInto_(entry, b64, mime) {
  if (provider_() === 'gemini') return geminiTranscribe_(entry, b64, mime);
  const c = cfg_(), k = orKey_();
  entry.model = c.sttModel;
  if (!k) { entry.status = 'error'; entry.err = '管理员还没配置 OpenRouter API Key'; return entry; }
  const payload = { model: c.sttModel, input_audio: { data: b64, format: extOf_(mime) } };
  if (c.sttLanguage) payload.language = c.sttLanguage;
  try {
    const r = UrlFetchApp.fetch(OR_BASE + '/audio/transcriptions', {
      method: 'post', contentType: 'application/json', payload: JSON.stringify(payload), muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + k, 'HTTP-Referer': 'https://github.com/Emlikebot/cike', 'X-Title': 'CiKe' }
    });
    const code = r.getResponseCode(), txt = r.getContentText();
    let j = null; try { j = JSON.parse(txt); } catch (e) {}
    if (code !== 200 || !j || typeof j.text !== 'string') {
      entry.status = 'error';
      entry.err = '转录失败（' + code + '）：' + String((j && j.error && (j.error.message || j.error)) || txt).slice(0, 300);
      return entry;
    }
    entry.text = j.text.trim();
    entry.status = entry.text ? 'ok' : 'empty';
    entry.err = '';
    if (j.usage) entry.cost = j.usage.cost;
  } catch (e) {
    entry.status = 'error'; entry.err = '转录失败：' + String(e && e.message || e).slice(0, 300);
  }
  return entry;
}

/* Gemini 官方 API 转录：把录音直接发给 Gemini，让它逐字写出来 */
function geminiTranscribe_(entry, b64, mime) {
  const c = cfg_();
  entry.model = c.gSttModel;
  if (!gKey_()) { entry.status = 'error'; entry.err = '管理员还没配置 Gemini API Key'; return entry; }
  const zh = c.sttLanguage === 'zh';
  const prompt = '这是一段手机录音。请把录音里说的话逐字转写成文字。\n' +
    '要求：说的是什么语言就用什么语言写' + (zh ? '，中文一律用简体中文' : '') + '；保留原话，不要总结、不要翻译、不要润色、不要补充录音里没有的内容；' +
    '加上合适的标点，必要时分段；不要加时间戳、说话人标签或任何说明。只输出转写出来的文字本身。\n' +
    '如果录音里没有人说话（只有安静、噪音或音乐），只输出：[无语音]';
  const mimes = geminiMimes_(mime);
  let r;
  for (let i = 0; i < mimes.length; i++) {
    r = gemini_(c.gSttModel, [{ inline_data: { mime_type: mimes[i], data: b64 } }, { text: prompt }], true);
    if (!(r.err && r.code === 400 && /mime|format|unsupported|audio/i.test(r.err))) break;   // 格式不认就换个写法再试
  }
  if (r.err) { entry.status = 'error'; entry.err = '转录失败' + r.err; return entry; }
  let t = String(r.text || '').replace(/^```[a-z]*\s*|\s*```$/g, '').trim();
  if (/^\[?\s*无语音\s*\]?[。.]?$/.test(t) || !t) { entry.text = ''; entry.status = 'empty'; entry.err = ''; return entry; }
  entry.text = t.replace(/\s*\[无语音\]\s*$/, '');
  entry.status = 'ok'; entry.err = '';
  return entry;
}
/* 手机录出来的格式 → Gemini 认的 MIME（第一个不认就试第二个） */
function geminiMimes_(mime) {
  const e = extOf_(mime);
  if (e === 'webm') return ['audio/webm', 'audio/ogg'];
  if (e === 'm4a') return ['audio/mp4', 'audio/aac'];
  if (e === 'aac') return ['audio/aac'];
  if (e === 'ogg') return ['audio/ogg'];
  if (e === 'mp3') return ['audio/mp3'];
  if (e === 'wav') return ['audio/wav'];
  return [String(mime).split(';')[0]];
}

/* ---------------- Gemini 官方 API ---------------- */
const SAFETY = ['HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_DANGEROUS_CONTENT'];
/* minThinking = true 时尽量少思考（转录不需要思考，省钱省时间） */
function gemini_(model, parts, minThinking) {
  model = String(model || '').replace(/^models\//, '');
  let thinking = null;
  if (minThinking) thinking = /^gemini-[12]\./.test(model) ? { thinkingBudget: 0 } : { thinkingLevel: 'minimal' };
  let r = geminiOnce_(model, parts, thinking);
  if (r.err && thinking && r.code === 400 && /think/i.test(r.err)) r = geminiOnce_(model, parts, null);   // 这个模型不支持这样设，就用默认
  return r;
}
function geminiOnce_(model, parts, thinking) {
  const k = gKey_();
  if (!k) return { err: '：还没配置 Gemini API Key' };
  const gen = {};
  if (thinking) gen.thinkingConfig = thinking;
  const payload = { contents: [{ role: 'user', parts: parts }], generationConfig: gen,
    safetySettings: SAFETY.map(function (c) { return { category: c, threshold: 'BLOCK_ONLY_HIGH' }; }) };
  try {
    const r = UrlFetchApp.fetch(GEMINI_BASE + '/models/' + encodeURIComponent(model) + ':generateContent', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify(payload),
      headers: { 'x-goog-api-key': k }
    });
    const code = r.getResponseCode(), txt = r.getContentText();
    let j = null; try { j = JSON.parse(txt); } catch (e) {}
    if (code !== 200) {
      let msg = String((j && j.error && j.error.message) || txt).slice(0, 300);
      if (code === 429 && /prepay|credit|billing/i.test(msg)) msg += '（Google AI Studio 的结算是预付模式时，要先充值一点余额，赠送的额度才会生效）';
      else if (code === 429) msg += '（请求太多或额度用完，可以稍后点「重新转录」）';
      return { code: code, err: '（' + code + '）：' + msg };
    }
    const cand = j && j.candidates && j.candidates[0];
    const out = cand && cand.content && cand.content.parts ? cand.content.parts.filter(function (p) { return !p.thought; }).map(function (p) { return p.text || ''; }).join('') : '';
    if (!out) {
      const why = (cand && cand.finishReason) || (j && j.promptFeedback && j.promptFeedback.blockReason) || '没有返回文字';
      if (why === 'STOP') return { code: code, text: '' };
      return { code: code, err: '：模型没有返回文字（' + why + '）' };
    }
    return { code: code, text: out };
  } catch (e) {
    return { err: '：' + String(e && e.message || e).slice(0, 300) };
  }
}

/* ---------------- 周摘要 ---------------- */
/* 定时任务入口：每周日 summaryHour 点运行，给每个本周有记录的账号生成摘要 */
function weeklyJob() {
  if (!aiKey_()) return;
  const w = weekRange_(new Date());
  listByPrefix_('user:').forEach(function (u) {
    try { summarizeWeek_(u.name, w, false); } catch (e) { console.error(u.name + ': ' + e); }
  });
}

/* 手动运行一次：在编辑器里选 setup → 运行（首次会要求授权），也可以只在 App 里保存配置 */
function setup() { ensureTrigger_(true); console.log(JSON.stringify(triggerInfo_())); }

function summarizeWeek_(name, w, manual) {
  const E = readJ_(name, 'entries.json', { entries: [], deleted: {} });
  const list = E.entries.filter(function (x) { return x.t >= w.start && x.t < w.end && x.status === 'ok' && x.text; })
    .sort(function (a, b) { return a.t - b.t; });
  if (!list.length) return null;
  const tz = cfg_().tz, wd = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  let body = list.map(function (x) {
    const d = new Date(x.t);
    return '[' + wd[Number(Utilities.formatDate(d, tz, 'u'))] + ' ' + Utilities.formatDate(d, tz, 'MM-dd HH:mm') + '，' + Math.max(1, Math.round(x.dur / 60)) + '分钟] ' + (x.title ? x.title + '：' : '') + x.text;
  }).join('\n\n');
  if (body.length > 600000) body = body.slice(0, 600000) + '\n\n（后面的内容太长，已截断）';
  const range = Utilities.formatDate(new Date(w.start), tz, 'yyyy年M月d日') + ' – ' + Utilities.formatDate(new Date(w.end - 1), tz, 'M月d日');
  const prompt = '下面是我在 ' + range + ' 这一周用「即刻」录下的语音转写文字（自动转写，可能有错别字和口语重复），按时间排列。\n' +
    '请用简体中文帮我写一份周摘要，Markdown 格式，结构如下：\n' +
    '## 本周概览\n3–5 句话概括这一周\n' +
    '## 每天\n每天一个小标题（如「周一 11-17」），用 2–4 个要点写这天的主要内容；没有记录的天跳过\n' +
    '## 要做的事\n提到的待办、计划、答应别人的事，用「- [ ]」列出；没有就写「无」\n' +
    '## 想法与情绪\n反复出现的想法、情绪变化\n' +
    '## 值得记住的\n几句原话或关键信息（人名、数字、日期）\n' +
    '只根据文字内容写，不要编造；转写明显错误的地方按上下文理解。\n\n---\n\n' + body;
  let text, model;
  if (provider_() === 'gemini') {
    model = cfg_().gSummaryModel;
    const g = gemini_(model, [{ text: prompt }], false);
    if (g.err || !g.text) { const msg = '生成摘要失败' + (g.err || '：没有返回文字'); if (manual) fail_(msg); throw new Error(msg); }
    text = g.text;
  } else {
    model = cfg_().summaryModel;
    const r = UrlFetchApp.fetch(OR_BASE + '/chat/completions', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + orKey_(), 'HTTP-Referer': 'https://github.com/Emlikebot/cike', 'X-Title': 'CiKe' },
      payload: JSON.stringify({ model: model, messages: [{ role: 'user', content: prompt }], reasoning: { effort: 'low' } })
    });
    const code = r.getResponseCode(); let j = null;
    try { j = JSON.parse(r.getContentText()); } catch (e) {}
    text = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    if (code !== 200 || !text) {
      const msg = '生成摘要失败（' + code + '）：' + String((j && j.error && (j.error.message || j.error)) || r.getContentText()).slice(0, 300);
      if (manual) fail_(msg);
      throw new Error(msg);
    }
  }
  const id = Utilities.formatDate(new Date(w.start), tz, 'yyyy-MM-dd');
  const s = { id: id, start: w.start, end: w.end, range: range, count: list.length, minutes: Math.round(list.reduce(function (a, x) { return a + (x.dur || 0); }, 0) / 60), text: String(text).trim(), model: model, auto: !manual, created: Date.now() };
  return withLock_(function () {
    const S = readJ_(name, 'summaries.json', { summaries: [], deleted: {} });
    S.summaries = S.summaries.filter(function (x) { return x.id !== id; });
    delete S.deleted[id];
    s.u = Date.now();
    S.summaries.push(s);
    S.summaries.sort(function (a, b) { return b.start - a.start; });
    writeJ_(name, 'summaries.json', S);
    // 同时在 Drive 里存一份方便直接看
    upsert_(sub_(userFolder_(name), '周摘要'), id + ' 周摘要.md', '# ' + range + ' 周摘要\n\n' + s.text, 'text/markdown');
    return s;
  });
}

/* 某个时刻所在的一周：周一 00:00 到下周一 00:00（按配置的时区） */
function weekRange_(d) {
  const tz = cfg_().tz;
  const dow = Number(Utilities.formatDate(d, tz, 'u'));            // 1 = 周一 … 7 = 周日
  const day = Utilities.formatDate(new Date(d.getTime() - (dow - 1) * 86400000), tz, 'yyyy-MM-dd');
  const start = localMidnight_(day, tz);
  const nextDay = Utilities.formatDate(new Date(start + 7.5 * 86400000), tz, 'yyyy-MM-dd');
  return { start: start, end: localMidnight_(nextDay, tz) };
}
function localMidnight_(ymd, tz) {
  const guess = new Date(ymd + 'T12:00:00Z');
  const z = Utilities.formatDate(guess, tz, 'Z');                  // 例如 +0800
  return Date.parse(ymd + 'T00:00:00' + z.slice(0, 3) + ':' + z.slice(3));
}

function ensureTrigger_(force) {
  const c = cfg_();
  const sig = c.tz + '|' + c.summaryHour;
  const mine = ScriptApp.getProjectTriggers().filter(function (t) { return t.getHandlerFunction() === 'weeklyJob'; });
  if (!force && mine.length && props_().getProperty('triggerSig') === sig) return;
  mine.forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('weeklyJob').timeBased().onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(c.summaryHour).inTimezone(c.tz).create();
  props_().setProperty('triggerSig', sig);
}
function triggerInfo_() {
  const n = ScriptApp.getProjectTriggers().filter(function (t) { return t.getHandlerFunction() === 'weeklyJob'; }).length;
  const c = cfg_();
  return { active: n > 0, text: n > 0 ? '每周日 ' + c.summaryHour + ':00 左右（' + c.tz + '）' : '未创建' };
}

/* ---------------- 记录存储 ---------------- */
function trashAudio_(audio) {
  if (!audio || !audio.fileId) return;
  try { DriveApp.getFileById(audio.fileId).setTrashed(true); } catch (e) {}
}
function findEntry_(name, id) {
  const E = readJ_(name, 'entries.json', { entries: [], deleted: {} });
  if (E.deleted[id]) return { deleted: true };
  const e = E.entries.filter(function (x) { return x.id === id; })[0];
  return e ? { entry: e } : null;
}
function saveEntry_(name, entry) {
  return withLock_(function () {
    const E = readJ_(name, 'entries.json', { entries: [], deleted: {} });
    if (E.deleted[entry.id]) return null;
    const i = E.entries.findIndex(function (x) { return x.id === entry.id; });
    if (i >= 0) {
      const old = E.entries[i];
      if (old.edited) { entry.text = old.text; entry.edited = true; entry.status = 'ok'; }
      if (old.title) entry.title = old.title;
      if (old.star) entry.star = old.star;
    }
    entry.u = Date.now();
    if (i >= 0) E.entries[i] = entry; else E.entries.push(entry);
    writeJ_(name, 'entries.json', E);
    return entry;
  });
}
function readJ_(name, fname, def) {
  const it = userFolder_(name).getFilesByName(fname);
  if (!it.hasNext()) return def;
  try { const o = JSON.parse(it.next().getBlob().getDataAsString('UTF-8')); return Object.assign(def, o); } catch (e) { return def; }
}
function writeJ_(name, fname, obj) { upsert_(userFolder_(name), fname, JSON.stringify(obj), 'application/json'); }

/* ---------------- 通用存储 ---------------- */
function props_() { return PropertiesService.getScriptProperties(); }
function getJSON_(k) { const v = props_().getProperty(k); return v ? JSON.parse(v) : null; }
function setJSON_(k, o) { props_().setProperty(k, JSON.stringify(o)); }
function cfg_() { return Object.assign({}, DEFAULT_CFG, getJSON_('config') || {}); }
function orKey_() { return props_().getProperty('OPENROUTER_API_KEY') || ''; }
function gKey_() { return props_().getProperty('GEMINI_API_KEY') || ''; }
function provider_() { return cfg_().provider === 'openrouter' ? 'openrouter' : 'gemini'; }
function providerName_() { return provider_() === 'gemini' ? 'Gemini' : 'OpenRouter'; }
function aiKey_() { return provider_() === 'gemini' ? gKey_() : orKey_(); }
function getUser_(name) { return getJSON_('user:' + String(name).toLowerCase()); }
function putUser_(u) { setJSON_('user:' + u.name.toLowerCase(), u); }
function getInvite_(code) { return code ? getJSON_('inv:' + code) : null; }
function putInvite_(inv) { setJSON_('inv:' + inv.code, inv); }
function anyAdmin_() { return listByPrefix_('user:').some(function (u) { return u.admin; }); }
function listByPrefix_(p) {
  const all = props_().getProperties();
  return Object.keys(all).filter(function (k) { return k.indexOf(p) === 0; }).map(function (k) { return JSON.parse(all[k]); });
}
function sub_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}
function userFolder_(name) {
  const rootIt = DriveApp.getFoldersByName(ROOT_FOLDER);
  const root = rootIt.hasNext() ? rootIt.next() : DriveApp.createFolder(ROOT_FOLDER);
  return sub_(root, name.toLowerCase());
}
function upsert_(folder, fname, content, mime) {
  const it = folder.getFilesByName(fname);
  if (it.hasNext()) it.next().setContent(content);
  else folder.createFile(fname, content, mime || 'application/json');
}
function extOf_(mime) {
  mime = String(mime || '').toLowerCase();
  if (mime.indexOf('webm') >= 0) return 'webm';
  if (mime.indexOf('ogg') >= 0) return 'ogg';
  if (mime.indexOf('mp4') >= 0 || mime.indexOf('m4a') >= 0) return 'm4a';
  if (mime.indexOf('aac') >= 0) return 'aac';   // 安卓 App 后台录音（AAC / ADTS）
  if (mime.indexOf('mpeg') >= 0 || mime.indexOf('mp3') >= 0) return 'mp3';
  if (mime.indexOf('wav') >= 0) return 'wav';
  return 'webm';
}

/* ---------------- 安全 ---------------- */
function secret_() {
  let s = props_().getProperty('TOKEN_SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); props_().setProperty('TOKEN_SECRET', s); }
  return s;
}
function b64_(bytes) { return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, ''); }
function hash_(pw, salt) {
  const key = Utilities.newBlob(salt).getBytes();
  let h = Utilities.computeHmacSha256Signature(Utilities.newBlob(salt + ':' + pw).getBytes(), key);
  for (let i = 0; i < HASH_ROUNDS; i++) h = Utilities.computeHmacSha256Signature(h, key);
  return b64_(h);
}
function sign_(s) { return b64_(Utilities.computeHmacSha256Signature(Utilities.newBlob(s).getBytes(), Utilities.newBlob(secret_()).getBytes())); }
function token_(u) {
  const payload = b64_(Utilities.newBlob(JSON.stringify({ u: u.name.toLowerCase(), pv: u.pv, i: Date.now() })).getBytes());
  return payload + '.' + sign_(payload);
}
function auth_(tok) {
  const parts = String(tok || '').split('.');
  if (parts.length !== 2 || sign_(parts[0]) !== parts[1]) fail_('登录已失效，请重新登录', 'auth');
  let p;
  try {
    let s = parts[0]; while (s.length % 4) s += '=';
    p = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(s)).getDataAsString());
  } catch (e) { fail_('登录已失效，请重新登录', 'auth'); }
  const u = getUser_(p.u);
  if (!u || u.pv !== p.pv || Date.now() - p.i > TOKEN_DAYS * 86400000) fail_('登录已失效，请重新登录', 'auth');
  return u;
}
function adminOnly_(tok) { const u = auth_(tok); if (!u.admin) fail_('只有管理员可以这样做'); return u; }
function pub_(u) { return { username: u.name, admin: !!u.admin, created: u.created }; }
function cleanName_(n) {
  n = String(n || '').trim();
  if (!/^[A-Za-z0-9_一-龥]{2,20}$/.test(n)) fail_('用户名只能用 2–20 位中文、字母、数字或下划线');
  return n;
}
function cleanId_(id) {
  id = String(id || '');
  if (!/^[A-Za-z0-9_-]{6,40}$/.test(id)) fail_('记录编号不对');
  return id;
}
function rand_(n) { return Utilities.getUuid().replace(/-/g, '').slice(0, n); }
function randCode_(n) {
  const cs = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = ''; const src = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  for (let i = 0; i < n; i++) s += cs[parseInt(src.substr(i * 2, 2), 16) % cs.length];
  return s;
}
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try { return fn(); } finally { lock.releaseLock(); }
}
function fail_(msg, code) { const e = new Error(msg); e.userError = true; e.code = code; throw e; }
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
