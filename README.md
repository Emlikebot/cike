# 即刻

打开就录音，录完自动转成文字，三端同步，每周日自动写一份周摘要。

一套代码，三个平台：
- **iPhone**：PWA（网页应用），Safari 打开 GitHub Pages 网址 → 分享 → 添加到主屏幕
- **Windows**：Edge / Chrome 打开同一网址 → 地址栏右侧「安装即刻」（想开机就录：`edge://apps` → 即刻 → 勾选「登录时启动」）
- **安卓**：Capacitor 打包的 APK，GitHub Actions 自动编译，下载地址（始终最新）：
  https://github.com/Emlikebot/cike/releases/latest/download/cike.apk

服务器是你 Google 账号下的 **Apps Script 网页应用**（`google-drive/Code.gs`），免费、不用自建服务器。AI 默认用 **Gemini 官方 API**（也可以在 App 里切回 OpenRouter），API Key 只存在服务器上，不会出现在 App 代码里。

## 功能
- **自动录音**：打开 App（或切回 App）自动开始录，点中间的按钮停止 / 继续。可在「我的」里关掉
- **自动分段**：每 5 / 10 / 15 分钟自动切一段（默认 10 分钟），长时间录音不怕丢；**短于 5 秒的直接丢弃**（不保存、不上传、不转录）
- **录完 2 分钟后才上传**：这 2 分钟里录音只在本机，列表上显示倒计时，不想要可以直接删；也可以点开某一段按「立即上传」
- **删除**：首页和记录页每一段右上角都有「删除」，文字、本机录音、Google Drive 里的录音备份一起删，不管有没有上传过（正在上传的也会在服务器那边被丢掉）
- **自动转录**：服务器把录音发给 Gemini 官方 API 逐字转写（默认 `gemini-3.5-flash-lite`，关掉思考，便宜又快；中文用简体字）；切到 OpenRouter 时用 `openai/whisper-large-v3-turbo`。文字存进 App，可搜索、编辑、复制、删除；转录失败可以点「重新转录」
- **录音备份与每周清理**：每段录音上传时备份到 Google Drive「即刻云端/用户名/录音/年-月/」；App 本机的录音每周一自动删除上周及更早的，**只删已经备份成功的**，没备份上的会一直留着并自动重试
- **周摘要**：每周日 21:00（可改）自动把这一周的文字发给摘要模型（默认 `~google/gemini-flash-latest`，始终指向最新的 Gemini Flash），生成「本周概览 / 每天 / 要做的事 / 想法与情绪 / 值得记住的」（Gemini 默认用 `gemini-3.8-flash`），App 里能看，Drive 里也存一份 `.md`。也可以随时手动生成本周或上周的摘要
- **账号**：注册需要**一次性邀请码**（管理员在 App 里生成）；登录后文字和摘要在 iPhone、安卓、Windows 之间自动同步；离线时录音先存本机，联网后自动补传
- **防丢**：录音每 3 秒写一次本机数据库，App 被系统杀掉或闪退后再打开，会把已录的部分补上传

## 限制（请先看）
- **安卓 App 切到后台、锁屏都会继续录**：用系统的前台服务录音，通知栏会一直显示「即刻 正在录音」，点通知回到 App；在 App 里点停止才会停。部分国产手机（小米、华为、OPPO、vivo 等）会杀后台，需要在系统设置里把「即刻」的电池策略设成「无限制」/ 允许后台运行
- **iPhone（网页版）锁屏或切到其他 App，录音会停**，回到 App 自动继续：iPhone 不允许网页应用在后台用麦克风，没有 Mac 和付费开发者账号做不了原生 App。「录音时保持亮屏」默认打开，能避免自动锁屏
- iPhone 的 PWA 可能每次打开都会问一次麦克风权限，点允许即可
- Windows 上最小化也会继续录
- 每段录音会经过 Apps Script 上传，单段建议不超过 15 分钟（10 分钟约 2–4 MB）

## 部署（管理员做一次）
1. **GitHub**：新建仓库 `Emlikebot/cike`，把这个文件夹推上去
   - 仓库 Settings → Pages → Source 选 `main` 分支根目录 → 得到网址 `https://emlikebot.github.io/cike/`
   - 推送后 Actions 会自动编译安卓 APK 并发布到 Releases
2. **服务器**：打开 https://script.google.com → 新建项目 → 粘贴 `google-drive/Code.gs` 全部内容
   - 把顶部 `SETUP_CODE` 改成你自己的一串字 → 保存
   - 「部署」→「新建部署」→ 网页应用，执行身份「我」，访问权限「任何人」→ 部署并授权（提示未验证就点「高级 → 转至…」）
   - 复制 `…/exec` 结尾的网址
3. **App**：打开网址 → 登录页「⚙︎ 服务器设置」填入上面的网址 → 用 `SETUP_CODE` 当邀请码注册，第一个账号就是管理员
   - 把网址填进 `index.html` 里的 `DEFAULT_SERVER` 再推送，朋友打开就不用自己填服务器
4. **API Key**：在 https://aistudio.google.com 点「Get API key」创建 Gemini Key → App「我的 → 管理员 → 服务器配置」选「Gemini 官方 API」、填 Key → 保存（想用 OpenRouter 就选 OpenRouter，Key 在 https://openrouter.ai/keys 创建）（会自动创建每周日生成摘要的定时任务，时区自动用你手机的）→ 点「测试 Key」
5. 在「管理员 → 邀请码」里给朋友生成邀请码，点「复制」把安装说明一起发过去

以后改了 `Code.gs`：Apps Script「部署 → 管理部署 → 铅笔 → 版本选新版本 → 部署」，网址不变。

## 数据在哪
- Google Drive「即刻云端」文件夹，每个账号一个子文件夹：
  - `entries.json` 全部转录文字
  - `summaries.json` 每周摘要；`周摘要/` 里每周一份 Markdown
  - `录音/YYYY-MM/` 录音备份（一直保留；在 App 里删除某一段，这里对应的录音会一起移到 Drive 回收站）
- 账号、密码（加盐哈希）、邀请码、Gemini / OpenRouter Key、配置存在 Apps Script 的「脚本属性」里
- 手机 / 电脑本机：IndexedDB 里缓存文字和本周的录音

## 安卓版构建
推送到 main 后，`.github/workflows/android.yml` 会：`npm ci` → `scripts/build-www.mjs`（把网页和 Capacitor 脚本打包进 `www/`）→ `npx cap add android` → 覆盖 `android-res/` 里的图标和启动图 → 给 `AndroidManifest.xml` 加上麦克风权限 → `gradlew assembleRelease` → 用 `android-signing/cike.jks` 签名 → 发布到 Releases。
- 版本号 = Actions 运行编号，App 内「我的」会提示新版本，覆盖安装即可
- 签名密钥放在仓库里是为了免配置；如需更安全，可在仓库 Secrets 里设置 `ANDROID_KEYSTORE_B64` 和 `ANDROID_KEYSTORE_PASS`（会优先使用）。换密钥后需要卸载重装
- 图标：`icons/icon-source.png` 是原图（`scripts/draw_icon_source.py` 画的），换图标时替换它再运行 `python3 make_icons.py`

## 测试
`test/` 里有一套端到端测试：用 Node 模拟 Apps Script 运行 `Code.gs`（Gemini 和 OpenRouter 也是模拟的），再用 Chrome 的假麦克风跑完整流程——注册、自动录音、分段上传、转录失败重试、管理员配置、三端同步、切后台、离线补传、闪退恢复、周摘要、每周清理、邀请码。
```bash
npm ci && npm i --no-save playwright && npx playwright install chromium
node test/e2e.mjs        # 需要改 e2e.mjs 里 Chrome 的 executablePath
```

## 文件
- `index.html` 应用全部界面与逻辑
- `manifest.webmanifest`、`sw.js` PWA 配置与离线缓存（改了文件后把 `sw.js` 里的 `CACHE` 版本号 +1）
- `google-drive/Code.gs` 服务器
- `icons/`、`make_icons.py`、`scripts/draw_icon_source.py` 图标
- `capacitor.config.json`、`package.json`、`scripts/build-www.mjs`、`android-res/`、`android-signing/`、`.github/workflows/` 安卓打包
- `test/` 测试

## 本地预览
```bash
python3 -m http.server 8000
```
