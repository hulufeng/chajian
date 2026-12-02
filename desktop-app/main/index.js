// ============ BubaiCode Electron 主进程============
// 基于业界 IDE 设计实践：窗口管理/ IPC / 自动更新 / 代理 / 会话存储

const { app, BrowserWindow, ipcMain, Menu, shell, dialog, net, webContents, desktopCapturer, clipboard, screen, Tray, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const { spawn, execFile } = require('child_process');
// 冲突标记解析/解决：与渲染层同一份纯函数实现，判据不会两处漂移
const conflictMarkers = require(path.join(__dirname, '..', 'renderer', 'js', 'git-conflict-markers.js'));
// 出站地址安全闸：任何带着密钥/ token 的请求，发出前先过这道 https/本机 校验
const netGuard = require('../packages/engine/net-guard.js');
// AI 出站退避：429/5xx/网络抖补发，认证/参数/超限类不补发（与渲染层共用 renderer/js/ai-backoff.js 这一份判定）
const aiBackoff = require(path.join(__dirname, '..', 'renderer', 'js', 'ai-backoff.js'));
// 取消编译/烧录要杀的是整棵进程树：arduino-cli 会派生 xtensa/avr 编译器子孙，只杀直接 child 等于没停
const { killProcessTree } = require('./kill-tree.js');
// 可中止任务登记表（纯逻辑，与终端服务共用同一份实现）
const { createKillableTasks } = require('../packages/engine/killable-tasks.js');

// 过闸则返回 ''（调用点继续走），拒发则返回可直接展示给用户的中文错话。
// 各调用点的错误契约不同（有的 return {error}，有的 throw），所以这里只出文案不出手。
function insecureEndpoint(base, label) {
  if (!base) return '';
  try { netGuard.assertHttpsOrLocal(String(base), label); return ''; }
  catch (e) { return e.message || String(e); }
}

// AI 出站的「取响应」统一入口：429 / 5xx / 网络抖最多补发 2 次（1.5s、3s，上游给 Retry-After 就听它的，封顶 30s）。
// 只对「还没产出任何字节」的请求补发 —— 正文已经上屏之后再重发会出现两段答案，所以包的是 net.fetch 这一步，
// 不是整轮对话。补发额度用完时把最后一个响应原样交回调用点，让原有的 !ok 分支继续拼错话（文案零漂移）。
async function fetchWithBackoff(doFetch, opts) {
  const o = opts || {};
  let lastRetryable = null;
  try {
    return await aiBackoff.withBackoff(async () => {
      lastRetryable = null;
      const res = await doFetch();
      if (res && !res.ok && aiBackoff.isRetryableStatus(res.status)) {
        lastRetryable = res;
        throw aiBackoff.annotateError(new Error('API 返回 ' + res.status), res.status, aiBackoff.parseRetryAfter(res));
      }
      return res;
    }, {
      signal: o.signal || null,
      onRetry: (info) => {
        const secs = Math.round(info.delayMs / 1000);
        console.warn('[ai-backoff] ' + (o.label || '') + ' 退避重试（第 ' + info.attempt + '/' + info.maxRetries + ' 次），' + secs + 's 后：' + info.error.message);
        if (typeof o.onRetry === 'function') o.onRetry(info);
      },
    });
  } catch (e) {
    if (lastRetryable) return lastRetryable; // 状态码类失败：交回响应，调用点自己出「API 返回 N: 正文」
    throw e;                                 // 网络异常/取消：原样抛，各调用点现有 catch 的错话不变
  }
}

// ============ 品牌迁移：从旧 旧版 userData 安全迁移到新 BubaiCode userData ============
// 全量改名 name: 旧版→BubaiCode 后，Electron userData 路径随之改变，旧插件/配置留在 旧版 目录。
// 仅在目标子项尚不存在时复制（绝不删旧目录），迁移失败不阻塞启动。
function copyDirSync(s, d) {
  fs.mkdirSync(d, { recursive: true });
  for (const e of fs.readdirSync(s, { withFileTypes: true })) {
    const sp = path.join(s, e.name), dp = path.join(d, e.name);
    if (e.isDirectory()) copyDirSync(sp, dp); else fs.copyFileSync(sp, dp);
  }
}
function migrateLegacyUserData() {
  try {
    const legacy = path.join(app.getPath('appData'), 'BubaiCode');
    const target = app.getPath('userData');
    if (legacy === target || !fs.existsSync(legacy)) return;
    const items = ['plugins', 'config.json', 'sessions'];
    for (const rel of items) {
      const src = path.join(legacy, rel), dst = path.join(target, rel);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        if (fs.statSync(src).isDirectory()) copyDirSync(src, dst); else fs.copyFileSync(src, dst);
      }
    }
  } catch (e) { /* 迁移失败不阻塞启动 */ }
}
migrateLegacyUserData();

// 终端服务
const { getTerminalService } = require('./terminal');
const terminalService = getTerminalService();
const auditStore = require('./audit-store');

// 全局变量
let mainWindow = null;
let isDev = process.argv.includes('--dev');

// 模块化：开发板管理（@bubaicode/core 的 Board 模块，compile/upload 兜底 FQBN 推断）
// 2026-10-17：接入 packages/core/src/board.js（真实模块），fqbn 缺失时用 guessFQBN 推断
const Board = require('../packages/core/src/board.js');

// 用户数据目录
const USER_DATA_PATH = app.getPath('userData');
const CONFIG_PATH = path.join(USER_DATA_PATH, 'config.json');
const SESSIONS_PATH = path.join(USER_DATA_PATH, 'sessions');

// 确保目录存在
function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}
ensureDir(SESSIONS_PATH);

// ============ Arduino 数据目录隔离 ============
// 商业化：BubaiCode 用自己的 arduino15 数据目录，不污染系统 Arduino15
// 迁移逻辑：如果系统 Arduino15 已有 esp32 平台，复用它（开发机/老用户）；否则用隔离目录
const ARDUINO_ISOLATED_DIR = path.join(USER_DATA_PATH, 'arduino15');
const ARDUINO_SYSTEM_DIR = path.join(process.env.LOCALAPPDATA || '', 'Arduino15');

function resolveArduinoDataDir() {
  // 1. 隔离目录已有平台 → 用隔离目录
  const isolatedPkg = path.join(ARDUINO_ISOLATED_DIR, 'packages', 'esp32');
  if (fs.existsSync(isolatedPkg)) return ARDUINO_ISOLATED_DIR;
  // 2. 系统目录已有 esp32 平台 → 复用（开发机/老用户迁移）
  const systemPkg = path.join(ARDUINO_SYSTEM_DIR, 'packages', 'esp32');
  if (fs.existsSync(systemPkg)) return ARDUINO_SYSTEM_DIR;
  // 3. 全新用户 → 隔离目录（触发自动安装）
  return ARDUINO_ISOLATED_DIR;
}
const ARDUINO_DATA_DIR = resolveArduinoDataDir();
process.env.ARDUINO_DIRECTORIES_DATA = ARDUINO_DATA_DIR;
process.env.ARDUINO_DIRECTORIES_DOWNLOADS = path.join(ARDUINO_DATA_DIR, 'staging');
ensureDir(ARDUINO_DATA_DIR);
ensureDir(process.env.ARDUINO_DIRECTORIES_DOWNLOADS);
console.log('📁 Arduino 数据目录:', ARDUINO_DATA_DIR);

// ============ 配置存储 ============
function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
    }
  } catch (e) {
    console.error('加载配置失败:', e.message);
  }
  return getDefaultConfig();
}

function getDefaultConfig() {
  return {
    ai: {
      provider: 'gateway',
      model: 'qwen3-8b',
      apiKey: '',
      thinkingLevel: 'standard',
      agentMode: 'auto'
    },
    proxy: {
      mode: 'system',
      host: '',
      port: ''
    },
    window: {
      width: 1400,
      height: 900,
      maximized: false
    },
    theme: 'light',
    recentProjects: [],
    extra: {
      skills: [],
      mcpServers: [
        // 2026-09-15 对齐参考基线 browser-toolchain：默认注释掉，用户装 playwright 后取消注重
        // { name: 'browser', command: 'npx', args: ['-y', '@playwright/mcp@latest'], env: {} }
      ],
      hooks: {}
    }
  };
}

function saveConfig(config) {
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');
    return true;
  } catch (e) {
    console.error('保存配置失败:', e.message);
    return false;
  }
}

let config = loadConfig();

// ============ 会话存储 ============
function loadSessions() {
  try {
    const files = fs.readdirSync(SESSIONS_PATH).filter(f => f.endsWith('.json'));
    return files.map(f => {
      const content = JSON.parse(fs.readFileSync(path.join(SESSIONS_PATH, f), 'utf-8'));
      return { id: f.replace('.json', ''), ...content };
    }).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } catch (e) {
    console.error('加载会话失败:', e.message);
    return [];
  }
}

// ===== Phase B：完整会话 store（对齐参考基线 session-store.js 的 load/save/revise/search 语义）=====
// sessionId 白名单：防路径穿越（与 参考基线 auto-memory.js / file-change-tracker.js 同源边界）
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
function safeSessionFile(id) {
  if (!SESSION_ID_RE.test(String(id || ''))) return null;
  return path.join(SESSIONS_PATH, `${id}.json`);
}
function readSession(id) {
  const fp = safeSessionFile(id);
  if (!fp || !fs.existsSync(fp)) return null;
  try { return { id, ...JSON.parse(fs.readFileSync(fp, 'utf-8')) }; } catch (e) { return null; }
}

function saveSession(session) {
  try {
    const filePath = safeSessionFile(session && session.id);
    if (!filePath) return false;
    session.updatedAt = Date.now();
    fs.writeFileSync(filePath, JSON.stringify(session, null, 2), 'utf-8');
    return true;
  } catch (e) {
    console.error('保存会话失败:', e.message);
    return false;
  }
}

function deleteSession(id) {
  try {
    const filePath = safeSessionFile(id);
    if (!filePath) return false;
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    return true;
  } catch (e) {
    console.error('删除会话失败:', e.message);
    return false;
  }
}

/** 单会话全量读取（含 messages 的展示字段；对齐参考基线 loadSession 的 display 原样重建语义） */
function loadSessionById(id) { return readSession(id); }

function renameSession(id, title) {
  const s = readSession(id);
  if (!s) return false;
  s.title = String(title || '').slice(0, 120);
  return saveSession(s);
}

/**
 * 修订（单一写者；对齐参考基线 reviseSession 的 ops 语义）。
 * ops: replace_all{messages,meta} | delete_range{fromSeq,toSeq} | insert{atSeq,messages}
 *      | update{seq,message} | rename{title} | meta{...}
 * 单事务：所有 op 在内存数组按序应用后一次写盘；数组下标即 seq，天然连续（等价 参考基线 批末 renumber）。
 */
function reviseSession(id, ops) {
  const s = readSession(id);
  if (!s || !Array.isArray(ops)) return false;
  const msgs = Array.isArray(s.messages) ? s.messages.slice() : [];
  for (const op of ops) {
    if (!op || !op.type) continue;
    switch (op.type) {
      case 'replace_all':
        msgs.length = 0;
        (op.messages || []).forEach(m => msgs.push(m));
        if (op.meta) Object.assign(s, op.meta);
        break;
      case 'delete_range': {
        const from = Math.max(0, Number(op.fromSeq) || 0);
        const to = op.toSeq == null ? msgs.length - 1 : Math.min(msgs.length - 1, Number(op.toSeq));
        if (from <= to && from < msgs.length) msgs.splice(from, to - from + 1);
        break;
      }
      case 'insert': {
        const at = Math.min(msgs.length, Math.max(-1, Number(op.atSeq) || 0));
        msgs.splice(at + 1, 0, ...(op.messages || []));
        break;
      }
      case 'update': {
        const seq = Number(op.seq);
        if (seq >= 0 && seq < msgs.length) msgs[seq] = Object.assign({}, msgs[seq], op.message || {});
        break;
      }
      case 'rename':
        s.title = String(op.title || '').slice(0, 120);
        break;
      case 'meta': {
        // 兼容两种写法：{type:'meta', meta:{...}} 与 {type:'meta', plan:...}
        const src = op.meta || op;
        for (const k of Object.keys(src)) if (k !== 'type') s[k] = src[k];
        break;
      }
    }
  }
  s.messages = msgs;
  return saveSession(s);
}

/**
 * 全文检索（对齐参考基线 searchSessions：3-gram 中文分词 + BM25 相关性排序 + 命中高亮）。
 * Electron 28 内置 Node 18 不支持 node:sqlite/FTS5，故用零依赖内存索引（main/search-index.js）。
 */
const searchIndex = require('./search-index');
let searchCache = null; // { key, sessions } —— 以会话文件目录 mtime 粗略失效
function searchSessions(query, opts) {
  const o = opts || {};
  try {
    // 每次读盘取最新（量级小），并以 id+updatedAt 组合键做缓存失效
    const sessions = loadSessions();
    const key = sessions.map(s => s.id + ':' + (s.updatedAt || 0)).join('|');
    if (!searchCache || searchCache.key !== key) searchCache = { key, sessions };
    return searchIndex.search(searchCache.sessions, query, o);
  } catch (e) {
    console.error('会话检索失败:', e.message);
    return [];
  }
}

// ============ 托盘（常规·关闭窗口时=最小化到托盘） ============
let tray = null;
let isQuitting = false;
function ensureTray() {
  if (tray) return;
  try {
    const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'resources', 'icon.png'));
    tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon.resize({ width: 16, height: 16 }));
    tray.setToolTip('BubaiCode');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示 BubaiCode', click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } } },
      { type: 'separator' },
      { label: '退出 BubaiCode', click: () => { isQuitting = true; try { tray.destroy(); } catch (e) {} tray = null; app.quit(); } }
    ]));
    tray.on('click', () => {
      if (!mainWindow) return;
      if (mainWindow.isVisible()) mainWindow.hide(); else { mainWindow.show(); mainWindow.focus(); }
    });
  } catch (e) {
    console.error('创建托盘失败:', e.message);
    tray = null;
  }
}

// ============ 窗口管理 ============
function createMainWindow() {
  const windowConfig = config.window || {};

  // 自愈历史污染：早期版本曾把"最大化时的全屏尺寸"存成普通窗口尺寸（resize 守卫之前），
  // 导致"最大化/还原"切换肉眼无变化（还原后仍是满屏大小）。≥工作区大小即视为污染，回退默认。
  let cfgW = windowConfig.width || 1400;
  let cfgH = windowConfig.height || 900;
  try {
    const wa = screen.getPrimaryDisplay().workAreaSize;
    if (cfgW >= wa.width - 4 && cfgH >= wa.height - 4) { cfgW = 1400; cfgH = 900; }
  } catch (e) {}

  mainWindow = new BrowserWindow({
    width: cfgW,
    height: cfgH,
    minWidth: 1024,
    minHeight: 680,
    frame: false,
    backgroundColor: '#f5f6f8',
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
      webviewTag: true
    }
  });

  // 加载渲染进程
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // 显示窗口（ready-to-show 时最大化）
  mainWindow.once('ready-to-show', () => {
    if (windowConfig.maximized) mainWindow.maximize();
  });
  
  // 兜底：3秒后强制显示窗口（防止 ready-to-show 不触发）
  setTimeout(() => {
    if (mainWindow && !mainWindow.isVisible()) {
      console.log('兜底显示窗口');
      mainWindow.show();
    }
  }, 3000);

  // 窗口大小变化保存
  mainWindow.on('resize', () => {
    if (!mainWindow.isMaximized()) {
      const bounds = mainWindow.getBounds();
      config.window = { ...config.window, width: bounds.width, height: bounds.height };
      saveConfig(config);
    }
  });

  mainWindow.on('maximize', () => {
    config.window = { ...config.window, maximized: true };
    saveConfig(config);
  });

  mainWindow.on('unmaximize', () => {
    config.window = { ...config.window, maximized: false };
    saveConfig(config);
  });

  // 关闭行为（常规·关闭窗口时）：tray=收进托盘，exit=直接退出
  mainWindow.on('close', (e) => {
    const g = (config.general || {});
    if (!isQuitting && g.closeAction !== 'exit') {
      e.preventDefault();
      try { ensureTray(); } catch (err) {}
      if (tray) {
        try { mainWindow.hide(); } catch (err) {}
      } else {
        try { mainWindow.destroy(); } catch (err) {}
      }
    }
  });

  // 启动时应用代理配置（常规·网络）
  try {
    const p = config.proxy || {};
    if (p.mode === 'manual' && p.host) {
      mainWindow.webContents.session.setProxy({ proxyRules: `${p.host}:${p.port || 8080}` });
    } else if (p.mode === 'direct') {
      mainWindow.webContents.session.setProxy({ mode: 'direct' });
    }
  } catch (err) {}

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // 开发模式打开 DevTools
  if (isDev) {
    mainWindow.webContents.openDevTools();
  }

  return mainWindow;
}

// ============ 菜单 ============
function createMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        { label: '新建项目', accelerator: 'CmdOrCtrl+N', click: () => mainWindow?.webContents.send('menu:new-project') },
        { label: '打开项目', accelerator: 'CmdOrCtrl+O', click: () => mainWindow?.webContents.send('menu:open-project') },
        { type: 'separator' },
        { label: '保存', accelerator: 'CmdOrCtrl+S', click: () => mainWindow?.webContents.send('menu:save') },
        { label: '另存为', accelerator: 'CmdOrCtrl+Shift+S', click: () => mainWindow?.webContents.send('menu:save-as') },
        { type: 'separator' },
        { role: 'quit', label: '退出' }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'forceReload', label: '强制重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '重置缩放' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' }
      ]
    },
    {
      label: '帮助',
      submenu: [
        { label: '文档', click: () => shell.openExternal('https://www.BubaiCode.com/docs') },
        { label: '官网', click: () => shell.openExternal('https://www.BubaiCode.com') },
        { type: 'separator' },
        { label: '关于 BubaiCode', click: () => showAboutDialog() }
      ]
    }
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

function showAboutDialog() {
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: '关于 BubaiCode',
    message: `BubaiCode v${app.getVersion()}`,
    detail: '通用 AI 软件开发智能体\n\n内置真正动手的 AI 智能体：读写代码、执行命令、运行测试、联网查资料。\n\n© 2026 BubaiCode Team. All rights reserved.',
    buttons: ['确定']
  });
}

// ============ 网关凭据（仅用户自己的登录 token）============
// 说明：2026-10-28 起彻底移除「内置云端兜底凭据」——云端 AI 仅使用
// 用户自己登录后的 token；未登录 / token 过期都不再静默回退到任何内置账号。
// 默认网关地址见 AI_PROVIDERS.gateway.baseURL（硬编码兜底，仅用于登录与寻址）。

// 网关凭据候选：仅用户自己的登录 token（不再内置任何兜底凭据）
function gatewayAuthCandidates(aiCfg) {
  const out = [];
  const own = (aiCfg && aiCfg.gatewayToken) || '';
  if (own) out.push({ token: own, url: (aiCfg && aiCfg.gatewayUrl) || '', kind: 'user' });
  return out;
}

// 取当前可用的网关凭据：仅用户自己的登录 token
function resolveGatewayAuth(aiCfg) {
  const c = gatewayAuthCandidates(aiCfg);
  if (c.length) return { token: c[0].token, builtin: c[0].kind !== 'user', url: c[0].url || '' };
  return { token: '', builtin: false, url: (aiCfg && aiCfg.gatewayUrl) || '' };
}

// 网关是否可用（仅取决于用户是否已登录拿到 token）
function gatewayAvailable(aiCfg) {
  return !!resolveGatewayAuth(aiCfg || config.ai || {}).token;
}

// 2026-12-02 产品硬规则：软件必须登录才可用，本地模型也不例外。
// UI 层的 gateLogin 只是第一层（拦正常点击）；这里是 main 进程兜底——
// 任何绕过 UI 的调用（脚本/开发者工具/其他渲染代码）都必须被拒。
// 判据：用户自己的网关 token（gatewayAuthCandidates 已排除内置兜底凭据）。
function requireLoginForAI(aiCfg) {
  return gatewayAuthCandidates(aiCfg || config.ai || {}).length > 0;
}
const AI_LOGIN_REQUIRED = { success: false, error: '请先登录 BubaiCode 账号后再使用 AI（本地模型同样需要登录）', loginRequired: true };

// ============ IPC 接口 ============
function setupIPC() {
  // 窗口控制
  ipcMain.handle('app:getCwd', () => process.cwd());

  ipcMain.handle('window:minimize', () => mainWindow?.minimize());
  ipcMain.handle('window:maximize', () => {
    if (mainWindow?.isMaximized()) mainWindow.unmaximize();
    else mainWindow?.maximize();
    return mainWindow?.isMaximized();
  });
  ipcMain.handle('window:close', () => mainWindow?.close());
  ipcMain.handle('window:isMaximized', () => mainWindow?.isMaximized());

  // 配置
  ipcMain.handle('config:get', () => config);

  // 麦克风权限显式放行（语音输入 getUserMedia；保持其余默认放行不变）
  try {
    require('electron').session.defaultSession.setPermissionRequestHandler((_wc, _permission, cb) => cb(true));
  } catch (e) { /* 会话未就绪时忽略 */ }

  // ===== 语音识别 STT（对齐参考基线 speech.js：16kHz WAV → OpenAI 兼容 /audio/transcriptions 或百炼 input_audio）=====
  let sttAbort = null;
  function sttErr(status, json) {
    const errText = json && typeof json.error === 'string' && json.error.indexOf('<') !== 0 && /[\u4e00-\u9fff]/.test(json.error) ? json.error.slice(0, 200) : '';
    if (errText) return { ok: false, code: 'STT_UPSTREAM_ERROR', message: errText };
    if (status === 413) return { ok: false, code: 'AUDIO_TOO_LARGE', message: '录音过长或上传被拦截，请缩短后重试。' };
    if (status === 429) return { ok: false, code: 'STT_RATE_LIMITED', message: '语音识别请求过于频繁，请稍后重试。' };
    if (status === 401 || status === 403) return { ok: false, code: 'STT_UNAUTHORIZED', message: 'API Key 无效或已过期，请在 设置 → 模型供应商 → 语音识别 中检查。' };
    if (status === 404) return { ok: false, code: 'STT_BAD_CONFIG', message: '语音识别接口地址不正确，请检查设置中的 Base URL。' };
    if (status === 503) return { ok: false, code: 'STT_DISABLED', message: '语音识别服务暂不可用，请稍后重试。' };
    if (status >= 500) return { ok: false, code: 'STT_UPSTREAM_ERROR', message: '语音识别服务暂时不可用，请稍后重试。' };
    return { ok: false, code: 'STT_UPSTREAM_ERROR', message: '语音识别失败（HTTP ' + status + '）。' };
  }
  ipcMain.handle('stt:cancel', () => { if (sttAbort) { try { sttAbort.abort(); } catch (e) {} sttAbort = null; } return { ok: true }; });
  ipcMain.handle('stt:transcribe', async (_e, req) => {
    const raw = req && req.wav;
    let wav = null;
    if (raw instanceof Uint8Array) wav = Buffer.from(raw);
    else if (raw && raw.buffer instanceof ArrayBuffer) wav = Buffer.from(new Uint8Array(raw.buffer, raw.byteOffset || 0, raw.byteLength));
    if (!wav || !wav.length) return { ok: false, code: 'STT_BAD_AUDIO', message: '没有收到音频数据，请重新录音。' };
    const stt = (config && config.ai && config.ai.stt) || {};
    if (!stt.apiKey || !stt.baseURL || !stt.model) {
      return { ok: false, code: 'STT_DISABLED', message: '尚未配置语音识别：请在 设置 → 模型供应商 → 语音识别 填写 API Key / Base URL / 模型。' };
    }
    // 发凭据前先过闸。放在 try 之前：这里的拒绝是可操作配置错误，不能被下面「网络连接失败」兜底文案吃掉。
    const sttUrlMsg = insecureEndpoint(stt.baseURL, '语音识别 baseURL');
    if (sttUrlMsg) return { ok: false, code: 'STT_INSECURE_URL', message: sttUrlMsg };
    if (sttAbort) { try { sttAbort.abort(); } catch (e) {} }
    sttAbort = new AbortController();
    const timer = setTimeout(() => { if (sttAbort) { try { sttAbort.abort(); } catch (e) {} } }, 60000);
    const started = Date.now();
    try {
      const base = String(stt.baseURL).replace(/\/+$/, '');
      const language = stt.language || 'zh';
      let text = '';
      if (String(stt.protocol) === 'dashscope') {
        // 百炼：音频以 input_audio + base64 走 chat/completions（非标准 ASR 端点）
        const payload = {
          model: stt.model,
          messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'data:audio/wav;base64,' + wav.toString('base64') } }] }],
          stream: false,
        };
        const resp = await fetch(base + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + stt.apiKey },
          body: JSON.stringify(payload),
          signal: sttAbort.signal,
        });
        const rawBody = await resp.text().catch(() => '');
        let json; try { json = rawBody ? JSON.parse(rawBody) : undefined; } catch (e) { json = undefined; }
        if (!resp.ok) return sttErr(resp.status, json);
        const content = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
        text = typeof content === 'string' ? content : '';
      } else {
        // OpenAI 兼容：手工拼 multipart（参考基线 教训：undici FormData 喂 electron net.fetch 会序列化成 "[object FormData]" 且不报错）
        const boundary = '----BubaiCodeSTT' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
        const CRLF = '\r\n';
        const headParts = [
          '--' + boundary + CRLF + 'Content-Disposition: form-data; name="model"' + CRLF + CRLF + stt.model + CRLF,
          '--' + boundary + CRLF + 'Content-Disposition: form-data; name="response_format"' + CRLF + CRLF + 'json' + CRLF,
        ];
        if (language) headParts.push('--' + boundary + CRLF + 'Content-Disposition: form-data; name="language"' + CRLF + CRLF + language + CRLF);
        headParts.push('--' + boundary + CRLF + 'Content-Disposition: form-data; name="file"; filename="audio.wav"' + CRLF + 'Content-Type: audio/wav' + CRLF + CRLF);
        const head = Buffer.from(headParts.join(''), 'utf8');
        const tail = Buffer.from(CRLF + '--' + boundary + '--' + CRLF, 'utf8');
        const body = Buffer.concat([head, wav, tail]);
        const resp = await fetch(base + '/audio/transcriptions', {
          method: 'POST',
          headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary, Authorization: 'Bearer ' + stt.apiKey },
          body: body,
          signal: sttAbort.signal,
        });
        const rawBody = await resp.text().catch(() => '');
        let json; try { json = rawBody ? JSON.parse(rawBody) : undefined; } catch (e) { json = undefined; }
        if (!resp.ok) return sttErr(resp.status, json);
        text = json && typeof json.text === 'string' ? json.text : '';
      }
      // 隐私：只记录时长/字节数/状态，绝不记录音频内容与转写正文
      console.log('[STT] bytes=' + wav.length + ' ms=' + (Date.now() - started) + ' ok=' + !!(text && text.trim()));
      if (!text || !text.trim()) return { ok: false, code: 'STT_EMPTY_RESULT', message: '没有识别到内容，请靠近麦克风再说一次。' };
      return { ok: true, text: text.trim() };
    } catch (e) {
      if (e && e.name === 'AbortError') return { ok: false, code: 'STT_CANCELLED', message: '已取消语音识别。' };
      return { ok: false, code: 'STT_NETWORK', message: '网络连接失败，请检查网络后重试。' };
    } finally {
      clearTimeout(timer);
      sttAbort = null;
    }
  });
  // Deep-merge helper: plain objects merged recursively, everything else replaced.
  function deepMergeConfig(target, patch) {
    const out = Array.isArray(target) ? target.slice() : Object.assign({}, target);
    for (const k of Object.keys(patch || {})) {
      const v = patch[k];
      const cur = target ? target[k] : undefined;
      if (v && typeof v === 'object' && !Array.isArray(v) && cur && typeof cur === 'object' && !Array.isArray(cur)) {
        out[k] = deepMergeConfig(cur, v);
      } else {
        out[k] = v;
      }
    }
    return out;
  }
  ipcMain.handle('config:set', (_, key, value) => {
    // Object form (e.g. { ai: { provider: 'gateway' }, ui: { welcomeShown: true } }).
    // Must DEEP merge: a shallow merge would replace whole sub-objects and drop
    // sibling keys such as ai.model / ai.apiKey / ai.baseURL.
    if (key && typeof key === 'object' && !Array.isArray(key)) {
      config = deepMergeConfig(config, key);
      return saveConfig(config);
    }
    const keys = String(key).split('.');
    let obj = config;
    for (let i = 0; i < keys.length - 1; i++) {
      if (!obj[keys[i]]) obj[keys[i]] = {};
      obj = obj[keys[i]];
    }
    const lastKey = keys[keys.length - 1];
    const prevVal = obj[lastKey];
    // 值为普通对象且原值也是普通对象时深合并，而不是整段覆盖。
    // 否则 config.set('ai', { provider, model }) 会把 ai 段整个换掉，
    // 连带清空 gatewayToken / gatewayUrl 等兄弟字段 → 表现为「网关登录失效，需重新登录」。
    if (value && typeof value === 'object' && !Array.isArray(value)
        && prevVal && typeof prevVal === 'object' && !Array.isArray(prevVal)) {
      obj[lastKey] = deepMergeConfig(prevVal, value);
    } else {
      obj[lastKey] = value;
    }
    return saveConfig(config);
  });
  ipcMain.handle('config:save', (_, newConfig) => {
    config = { ...config, ...newConfig };
    return saveConfig(config);
  });

  // ============ MCP 服务器（Model Context Protocol stdio 接入）===========
  const mcpService = require('./mcp').getMcpService();
  require('./mcp').initMcp({ getConfig: () => config, saveConfig });
  ipcMain.handle('mcp:list-servers', () => mcpService.listServers());
  ipcMain.handle('mcp:add-server', (_, cfg) => mcpService.addServer(cfg || {}));
  ipcMain.handle('mcp:remove-server', (_, name) => mcpService.removeServer(name));
  ipcMain.handle('mcp:list-tools', (_, name) => mcpService.listTools(name));
  ipcMain.handle('mcp:call-tool', (_, serverName, toolName, args) => mcpService.callTool(serverName, toolName, args));
  ipcMain.handle('mcp:start-all', () => mcpService.connectAll());
  ipcMain.handle('mcp:stop-all', () => { mcpService.stopAll(); return true; });
  ipcMain.handle('mcp:start-server', (_, name) => {
    const cfgs = (config.extra && config.extra.mcpServers) || [];
    let cfg = cfgs.find(s => s.name === name);
    let cfgDir = null;   // 插件 server 所在目录，用于注入 cwd
    // 插件声明的 mcpServers 不写入 config.extra（宿主启动时临时拉起），
    // 因此这里也要从已启用插件目录里找，否则「启动单个服务器」永远找不到插件 server。
    if (!cfg) {
      try {
        const pluginsDir = path.join(app.getPath('userData'), 'plugins');
        const disabled = (config.pluginStates && Array.isArray(config.pluginStates.disabled)) ? config.pluginStates.disabled : [];
        if (fs.existsSync(pluginsDir)) {
          for (const dir of fs.readdirSync(pluginsDir)) {
            const pj = path.join(pluginsDir, dir, 'plugin.json');
            if (!fs.existsSync(pj)) continue;
            let m; try { m = JSON.parse(fs.readFileSync(pj, 'utf8')); } catch (e) { continue; }
            if (!m || !Array.isArray(m.mcpServers)) continue;
            if (m.id && disabled.includes(m.id)) continue;
            cfg = m.mcpServers.find(s => s && s.name === name);
            if (cfg) { cfgDir = path.join(pluginsDir, dir); break; }
          }
        }
      } catch (e) { /* 插件目录不可读时退回原有错误 */ }
      if (!cfg) return { ok: false, error: '未找到服务器配置: ' + name };
    }
    // 插件自带脚本（如 easyeda/server.cjs）用相对路径，必须把插件目录作为 cwd，
    // 否则 node 会在宿主的进程工作目录里找文件而报 Cannot find module。
    const eff = cfgDir ? Object.assign({}, cfg, { cwd: cfg.cwd || cfgDir }) : cfg;
    return mcpService.startServer(eff);
  });
  ipcMain.handle('mcp:stop-server', (_, name) => { mcpService.stopServer(name); return true; });
  ipcMain.handle('mcp:testConnection', async (_, name) => {
    try {
      const r = mcpService.listTools(name);
      const tools = (r && r.tools) || [];
      if (r && r.ok) return { success: true, connected: true, tools: tools.length, message: 'connected, ' + tools.length + ' tools' };
      return { success: false, connected: false, error: (r && r.error) || 'server not started' };
    } catch (e) { return { success: false, connected: false, error: e.message }; }
  });
  ipcMain.handle('mcp:authorize', async (_, name) => {
    // Local stdio MCP servers in this build need no OAuth handshake; report config state.
    try {
      const servers = mcpService.listServers() || [];
      const found = servers.find(s => s && (s.name === name || s.id === name));
      return { success: true, authorized: true, requiresOAuth: false, name: name || '', configured: !!found, message: 'local stdio server, no OAuth required' };
    } catch (e) { return { success: false, error: e.message }; }
  });

  // ============ clangd LSP 客户端（对齐参考基线 code-symbols.db）===========
  const lspClients = new Map(); // language -> { proc, pending: Map<id, resolve>, buf, initialized }
  function spawnLsp(language, cmd, args) {
    if (lspClients.has(language)) return lspClients.get(language);
    let proc;
    try {
      proc = spawn(cmd, args || [], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      throw new Error('无法启动 ' + cmd + ': ' + e.message);
    }
    const client = { proc, pending: new Map(), buf: '', initialized: false, seq: 1, failed: false };
    proc.on('error', (err) => {
      client.failed = true;
      client.pending.forEach((resolve) => resolve({ error: { code: -2, message: 'spawn 失败: ' + err.message } }));
      client.pending.clear();
      lspClients.delete(language);
    });
    proc.stdout.on('data', (chunk) => {
      client.buf += chunk.toString('utf8');
      // 按Content-Length 头切帴
      while (true) {
        const headerEnd = client.buf.indexOf('\r\n\r\n');
        if (headerEnd < 0) break;
        const m = client.buf.slice(0, headerEnd).match(/Content-Length:\s*(\d+)/i);
        if (!m) { client.buf = client.buf.slice(headerEnd + 4); continue; }
        const len = parseInt(m[1], 10);
        const bodyStart = headerEnd + 4;
        if (client.buf.length < bodyStart + len) break;
        const body = client.buf.slice(bodyStart, bodyStart + len);
        client.buf = client.buf.slice(bodyStart + len);
        try {
          const msg = JSON.parse(body);
          if (msg.id && client.pending.has(msg.id)) {
            client.pending.get(msg.id)(msg);
            client.pending.delete(msg.id);
          }
        } catch (e) {}
      }
    });
    proc.stderr.on('data', (d) => console.warn('[clangd]', d.toString().slice(0, 200)));
    proc.on('close', () => { lspClients.delete(language); });
    lspClients.set(language, client);
    return client;
  }
  function lspSend(client, msg) {
    return new Promise((resolve) => {
      const id = client.seq++;
      client.pending.set(id, resolve);
      msg.id = id;
      const body = JSON.stringify(msg);
      client.proc.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      // 30s 超时
      setTimeout(() => { if (client.pending.has(id)) { client.pending.delete(id); resolve({ error: { code: -1, message: 'timeout' } }); } }, 30000);
    });
  }
  ipcMain.handle('lsp:start', async (_, { language, cmd, args, rootPath }) => {
    try {
      const client = spawnLsp(language, cmd || 'clangd', args || []);
      if (!client.initialized) {
        await lspSend(client, {
          jsonrpc: '2.0',
          method: 'initialize',
          params: {
            processId: process.pid,
            rootUri: 'file://' + (rootPath || '').replace(/\\/g, '/'),
            capabilities: { textDocument: { hover: { contentFormat: ['plaintext', 'markdown'] }, definition: { linkSupport: true }, references: {}, documentSymbol: {} } }
          }
        });
        client.initialized = true;
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('lsp:request', async (_, { language, method, params }) => {
    const client = lspClients.get(language);
    if (!client) return { success: false, error: 'LSP not started' };
    const r = await lspSend(client, { jsonrpc: '2.0', method, params: params || {} });
    return { success: true, result: r.result, error: r.error };
  });
  ipcMain.handle('lsp:notify', async (_, { language, method, params }) => {
    const client = lspClients.get(language);
    if (!client) return { success: false, error: 'LSP not started' };
    const body = JSON.stringify({ jsonrpc: '2.0', method, params: params || {} });
    client.proc.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    return { success: true };
  });
  ipcMain.handle('lsp:stop', (_, { language }) => {
    const c = lspClients.get(language);
    if (c) { try { c.proc.kill(); } catch (e) {} lspClients.delete(language); }
    return { success: true };
  });
  // ============ DAP 调试器客户端（对齐参考基线 路线图：DAP 调试器与断点）============
  const dapClients = new Map(); // sessionId -> { proc, pending, buf, seq, sender }
  function dapSend(sessionId, msg) {
    return new Promise((resolve) => {
      const cli = dapClients.get(sessionId);
      if (!cli) return resolve({ success: false, error: '调试会话不存在' });
      msg.seq = cli.seq++;
      cli.pending.set(msg.seq, resolve);
      const body = JSON.stringify(msg);
      try {
        cli.proc.stdin.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
      } catch (e) {
        cli.pending.delete(msg.seq);
        resolve({ success: false, error: e.message });
      }
      setTimeout(() => {
        if (cli.pending.has(msg.seq)) { cli.pending.delete(msg.seq); resolve({ success: false, error: 'timeout' }); }
      }, 30000);
    });
  }
  ipcMain.handle('dap:start', async (_, { sessionId, dapPath, args, cwd, sender }) => {
    try {
      if (dapClients.has(sessionId)) return { success: true, alreadyRunning: true };
      const proc = spawn(dapPath, args || [], { cwd: cwd || process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
      const cli = { proc, pending: new Map(), buf: '', seq: 1, sender: sender || null };
      proc.on('error', (err) => {
        cli.pending.forEach(r => r({ success: false, error: err.message }));
        cli.pending.clear();
        dapClients.delete(sessionId);
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('dap:event', { sessionId, event: 'terminated', reason: err.message });
      });
      proc.stdout.on('data', (chunk) => {
        cli.buf += chunk.toString('utf8');
        while (true) {
          const he = cli.buf.indexOf('\r\n\r\n');
          if (he < 0) break;
          const m = cli.buf.slice(0, he).match(/Content-Length:\s*(\d+)/i);
          if (!m) { cli.buf = cli.buf.slice(he + 4); continue; }
          const len = parseInt(m[1]);
          const bs = he + 4;
          if (cli.buf.length < bs + len) break;
          const body = cli.buf.slice(bs, bs + len);
          cli.buf = cli.buf.slice(bs + len);
          try {
            const msg = JSON.parse(body);
            if (msg.type === 'response' && cli.pending.has(msg.request_seq)) {
              const resolve = cli.pending.get(msg.request_seq);
              cli.pending.delete(msg.request_seq);
              resolve({ success: msg.success, body: msg });
            } else if (msg.type === 'event') {
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('dap:event', { sessionId, event: msg.event, body: msg.body || {} });
              }
            }
          } catch (e) {}
        }
      });
      proc.stderr.on('data', (d) => console.warn('[dap]', d.toString().slice(0, 200)));
      proc.on('close', () => {
        dapClients.delete(sessionId);
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('dap:event', { sessionId, event: 'terminated' });
      });
      dapClients.set(sessionId, cli);
      // DAP initialize
      const initResp = await dapSend(sessionId, { type: 'request', command: 'initialize', arguments: {
        adapterID: 'bubaicode', clientID: 'bubaicode', clientName: 'BubaiCode',
        linesStartAt1: true, columnsStartAt1: true, pathFormat: 'path',
        supportsRunInTerminalRequest: false, supportsVariableType: true,
        supportsVariablePaging: false, supportsRunInTerminalRequest: false
      }});
      return { success: true, initialized: true, capabilities: initResp.body && initResp.body.body };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('dap:request', async (_, { sessionId, command, args }) => {
    const r = await dapSend(sessionId, { type: 'request', command, arguments: args || {} });
    return r;
  });
  ipcMain.handle('dap:stop', async (_, { sessionId }) => {
    const cli = dapClients.get(sessionId);
    if (cli) {
      try { await dapSend(sessionId, { type: 'request', command: 'disconnect', arguments: {} }); } catch (e) {}
      setTimeout(() => { try { cli.proc.kill(); } catch (e) {} }, 500);
    }
    dapClients.delete(sessionId);
    return { success: true };
  });
  ipcMain.handle('dap:toolPath', (_, name) => {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const ext = process.platform === 'win32' ? '.exe' : '';
    return new Promise((resolve) => {
      execFile(cmd, [name], { timeout: 5000 }, (err, stdout) => {
        if (!err && stdout) { resolve({ found: true, path: (stdout || '').toString().split(/\r?\n/)[0].trim() }); return; }
        // 方案 C 收尾：PATH 未命中时扫描用户工具目录（deps:install 装到这里），
        // 使「一键安装」后的 arm-none-eabi-gdb / openocd 能被检测到，无需手动加 PATH。
        try {
          const tools = path.join(app.getPath('userData'), 'tools');
          if (fs.existsSync(tools)) {
            for (const sub of fs.readdirSync(tools)) {
              const inBin = path.join(tools, sub, 'bin', name + ext);
              if (fs.existsSync(inBin)) { resolve({ found: true, path: inBin }); return; }
              const inRoot = path.join(tools, sub, name + ext);
              if (fs.existsSync(inRoot)) { resolve({ found: true, path: inRoot }); return; }
            }
          }
        } catch (e) {}
        resolve({ found: false, path: '' });
      });
    });
  });
  // 自动下载 debugpy（Python 调试适配器）
  const DEBUGPY_DIR = path.join(app.getPath('userData'), 'tools', 'debugpy');
  const DEBUGPY_PY = path.join(DEBUGPY_DIR, 'venv', 'Scripts', 'python.exe');
  ipcMain.handle('dap:ensureDebugpy', async () => {
    if (fs.existsSync(DEBUGPY_PY)) return { success: true, path: DEBUGPY_PY, cached: true };
    try {
      fs.mkdirSync(DEBUGPY_DIR, { recursive: true });
      await new Promise((resolve, reject) => {
        execFile('python', ['-m', 'venv', DEBUGPY_DIR + '\\venv'], { timeout: 60000 }, (err) => err ? reject(err) : resolve());
      });
      const pip = DEBUGPY_PY;
      await new Promise((resolve, reject) => {
        execFile(pip, ['-m', 'pip', 'install', 'debugpy', '-q', '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple'], { timeout: 120000 }, (err) => err ? reject(err) : resolve());
      });
      return { success: true, path: DEBUGPY_PY, cached: false };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // ============ Git 操作 ============
  const { execFile: gitExec } = require('child_process');
  // 打包后的 GUI 进程常拿不到 shell PATH（裸 'git' → ENOENT 且 stderr 为空）。
  // 解析顺序：常见安装路径（existsSync 确认）→ 兜底 PATH 里的 'git'。结果缓存。
  let _gitPath = null;
  function resolveGit() {
    if (_gitPath !== null) return _gitPath;
    const candidates = [
      process.env.ProgramFiles ? process.env.ProgramFiles + '\\Git\\cmd\\git.exe' : '',
      'C:\\Program Files\\Git\\cmd\\git.exe',
      'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
      (process.env.LOCALAPPDATA || '') + '\\Programs\\Git\\cmd\\git.exe'
    ].filter(Boolean);
    for (const c of candidates) {
      try { if (fs.existsSync(c)) { _gitPath = c; return _gitPath; } } catch (e) { /* 忽略 */ }
    }
    _gitPath = 'git';
    return _gitPath;
  }
  function runGit(cwd, args) {
    return new Promise((resolve) => {
      gitExec(resolveGit(), args, { cwd, encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT') {
          resolve({ ok: false, stdout: '', stderr: '未找到 git.exe（已尝试 Program Files 常见路径与 PATH）。请安装 Git for Windows 后重试。', code: 1 });
          return;
        }
        resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '', code: err ? (err.code || 1) : 0 });
      });
    });
  }
  // 初始化仓库（对齐参考基线 源代码管理空态「在此初始化仓库」）
  ipcMain.handle('git:init', async (_, cwd) => {
    const r = await runGit(cwd, ['init']);
    return { success: r.ok, error: r.stderr };
  });
  // 远程关联（对齐参考基线 源代码管理：面板内直接粘贴 URL 关联 origin；已存在则 set-url 覆盖）
  ipcMain.handle('git:remote-url', async (_, cwd) => {
    const r = await runGit(cwd, ['remote', 'get-url', 'origin']);
    if (!r.ok) return { success: true, url: null };
    return { success: true, url: (r.stdout || '').trim() || null };
  });
  ipcMain.handle('git:remote-add', async (_, cwd, url) => {
    const u = String(url || '').trim();
    if (!u) return { success: false, error: '请输入远程仓库地址' };
    const has = await runGit(cwd, ['remote', 'get-url', 'origin']);
    const r = has.ok ? await runGit(cwd, ['remote', 'set-url', 'origin', u]) : await runGit(cwd, ['remote', 'add', 'origin', u]);
    return { success: r.ok, error: r.stderr };
  });
  ipcMain.handle('git:status', async (_, cwd) => {
    const r = await runGit(cwd, ['status', '--porcelain', '-b']);
    if (!r.ok) return { success: false, error: r.stderr };
    const lines = r.stdout.split('\n').filter(Boolean);
    const head = lines[0] || '';
    let ahead = 0, behind = 0;
    const am = head.match(/ahead (\d+)/); if (am) ahead = parseInt(am[1], 10);
    const bm = head.match(/behind (\d+)/); if (bm) behind = parseInt(bm[1], 10);
    const branch = head.startsWith('##') ? head.slice(3).split('...')[0] : '(unknown)';
    const files = lines.slice(1).map(l => {
      const raw = l.slice(0, 2);
      const path = l.slice(3);
      // 保留原始 2 字符状态码：X 位是暂存区状态，Y 位是工作区状态（trim 会丢失两者区别）
      return { status: raw.trim(), x: raw[0], y: raw[1], staged: raw[0] !== ' ' && raw[0] !== '?', path };
    });
    return { success: true, branch, ahead, behind, files };
  });
  // ===== Git 进行中操作（1:1 仿写 参考基线 detectPendingOp/finishOp） =====
  // 靠 .git 下的标记文件识别 rebase/merge/cherry-pick/revert/bisect/git am
  const PENDING_OP_MARKS = [
    { file: 'MERGE_HEAD', kind: 'merge', label: '正在合并（merge）', canContinue: true, continueLabel: '完成合并', abortLabel: '放弃合并' },
    { file: 'rebase-merge', kind: 'rebase', label: '正在变基（rebase）', canContinue: true, continueLabel: '继续变基', abortLabel: '放弃变基（回到拉取前）' },
    { file: 'rebase-apply', kind: 'rebase', label: '正在变基（apply 后端）', canContinue: true, continueLabel: '继续变基', abortLabel: '放弃变基', altMark: 'rebase-apply/rebasing',
      alt: { kind: 'am', label: '正在应用补丁（git am）', canContinue: true, continueLabel: '继续应用补丁', abortLabel: '放弃应用补丁' } },
    { file: 'CHERRY_PICK_HEAD', kind: 'cherry-pick', label: '正在拣选提交（cherry-pick）', canContinue: true, continueLabel: '继续拣选', abortLabel: '放弃拣选' },
    { file: 'REVERT_HEAD', kind: 'revert', label: '正在还原提交（revert）', canContinue: true, continueLabel: '继续还原', abortLabel: '放弃还原' },
    { file: 'BISECT_LOG', kind: 'bisect', label: '正在二分查找（bisect）', canContinue: false, continueLabel: '', abortLabel: '结束二分查找' }
  ];
  async function detectPendingOp(cwd) {
    try {
      const r = await runGit(cwd, ['rev-parse', '--git-dir']);
      if (!r.ok) return null;
      const gitDir = path.resolve(cwd, r.stdout.trim());
      for (const mk of PENDING_OP_MARKS) {
        if (!fs.existsSync(path.join(gitDir, mk.file))) continue;
        // rebase-apply 缺少 rebasing 文件时是 git am 而非 rebase
        const use = (mk.altMark && !fs.existsSync(path.join(gitDir, ...mk.altMark.split('/')))) ? mk.alt : mk;
        return { kind: use.kind, label: use.label, canContinue: use.canContinue, continueLabel: use.continueLabel, abortLabel: use.abortLabel };
      }
      return null;
    } catch (e) { return null; }
  }
  ipcMain.handle('git:pendingOp', async (_, cwd) => ({ success: true, op: await detectPendingOp(cwd) }));
  ipcMain.handle('git:finishOp', async (_, cwd, action) => {
    const op = await detectPendingOp(cwd);
    if (!op) return { success: false, error: '当前没有进行中的 git 操作（可能已经在终端里收尾了）。刷新即可看到最新状态。' };
    const act = (action === 'abort') ? 'abort' : 'continue';
    if (op.kind === 'bisect' && act === 'continue') return { success: false, error: '用「结束二分查找」回到开始之前' };
    const args = op.kind === 'bisect' ? ['bisect', 'reset'] : [op.kind, '--' + act];
    const r = await runGit(cwd, args);
    if (!r.ok) {
      const raw = ((r.stdout || '').split('\n').map(x => x.trim()).find(x => x && !x.startsWith('hint:')) || (r.stderr || '').split('\n')[0] || '').trim();
      let msg = raw;
      if (/still have unmerged paths|must edit all merge conflicts|unmerged paths|needs merge|not possible to continue/i.test(raw)) msg = '还有没解决的冲突文件 —— 先逐个选好并标记为已解决，再点这里。';
      else if (/no changes|nothing to commit/i.test(raw)) msg = '这一步没有产生改动，git 不肯继续 —— 可以用「放弃」回到操作前。';
      return { success: false, error: msg || r.stderr || ('git ' + args.join(' ') + ' 失败') };
    }
    const after = await detectPendingOp(cwd);
    return { success: true, summary: act === 'abort' ? '已放弃，仓库回到操作前的状态' : (after ? '这一步完成了，但' + after.label + ' —— 继续解决下一处冲突' : '已完成') };
  });

  ipcMain.handle('git:add', async (_, cwd, paths) => {
    const args = (Array.isArray(paths) && paths.length) ? ['add', ...paths] : ['add', '-A'];
    const r = await runGit(cwd, args);
    return { success: r.ok, error: r.stderr };
  });
  ipcMain.handle('git:commit', async (_, cwd, message) => {
    const r = await runGit(cwd, ['commit', '-m', message]);
    return { success: r.ok, stdout: r.stdout, error: r.stderr };
  });
  ipcMain.handle('git:log', async (_, cwd, n) => {
    const r = await runGit(cwd, ['log', `-${n || 10}`, '--pretty=format:%h|%an|%ar|%s']);
    if (!r.ok) return { success: false, error: r.stderr };
    const entries = r.stdout.split('\n').filter(Boolean).map(l => {
      const [hash, author, time, ...msg] = l.split('|');
      return { hash, author, time, message: msg.join('|') };
    });
    return { success: true, entries };
  });
  ipcMain.handle('git:push', async (_, cwd) => {
    const r = await runGit(cwd, ['push']);
    if (r.ok) return { success: true, stdout: r.stdout, error: r.stderr };
    // no upstream -> set upstream automatically
    const br = await runGit(cwd, ['branch', '--show-current']);
    const branch = br.stdout.trim();
    if (branch) {
      const up = await runGit(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
      if (!up.ok) {
        const r2 = await runGit(cwd, ['push', '--set-upstream', 'origin', branch]);
        return { success: r2.ok, stdout: r2.stdout, error: r2.stderr, setUpstream: true };
      }
    }
    return { success: false, stdout: r.stdout, error: r.stderr };
  });
  ipcMain.handle('git:pull', async (_, cwd) => {
    await cpAuto(cwd, 'git pull 前自动快照');
    const r = await runGit(cwd, ['pull']);
    return { success: r.ok, stdout: r.stdout, error: r.stderr };
  });
  ipcMain.handle('git:clone', async (_, url, destDir) => {
    if (!url) return { success: false, error: '缺少仓库地址' };
    const repoName = (String(url).split('/').pop() || 'repo').replace(/\.git$/i, '').replace(/[^\w.-]/g, '_');
    const dest = destDir || path.join(os.homedir(), 'BubaiCodeProjects', repoName);
    const r = await runGit('', ['clone', '--depth', '1', url, dest]);
    if (!r.ok) return { success: false, error: r.stderr || r.stdout || 'clone 失败' };
    return { success: true, path: dest };
  });
  // ===== Git 图形面板：diff / branch（对齐参考基线 路线图第一项）=====
  ipcMain.handle('git:diff', async (_, cwd, filePath) => {
    const args = ['diff', '--unified=3'];
    if (filePath) args.push('--', filePath);
    const r = await runGit(cwd, args);
    return { success: r.ok, diff: r.stdout || '(无变更)', error: r.stderr };
  });
  ipcMain.handle('git:branches', async (_, cwd) => {
    const r = await runGit(cwd, ['branch', '--list', '--format=%(refname:short)|%(objectname:short)|%(subject)|%(committerdate:relative)']);
    if (!r.ok) return { success: false, branches: [], error: r.stderr };
    const branches = r.stdout.split('\n').filter(Boolean).map(l => {
      const [name, hash, ...rest] = l.split('|');
      return { name, hash, subject: rest.slice(0, -1).join('|'), lastCommit: rest[rest.length - 1] || '' };
    });
    // 当前分支
    const cur = await runGit(cwd, ['branch', '--show-current']);
    const current = cur.stdout.trim();
    return { success: true, branches, current };
  });
  ipcMain.handle('git:checkout', async (_, cwd, branchName) => {
    await cpAuto(cwd, 'git checkout 前自动快照');
    const r = await runGit(cwd, ['checkout', branchName]);
    return { success: r.ok, error: r.stderr };
  });

  // ===== Git 检查点（对齐参考基线 影子仓库：userData 下独立 GIT_DIR，add -A → write-tree → commit-tree）=====
  const CP_PREVIEW_LIMIT = 200;
  function cpBaseDir() { try { return path.join(app.getPath('userData'), 'checkpoints'); } catch (e) { return ''; } }
  function cpProjectKey(p) { try { return require('crypto').createHash('sha1').update(String(p)).digest('hex').slice(0, 16); } catch (e) { return 'default'; } }
  function cpRoot(cwd) { const root = path.join(cpBaseDir(), cpProjectKey(cwd)); fs.mkdirSync(root, { recursive: true }); return root; }
  function cpIndexRead(root) { try { return JSON.parse(fs.readFileSync(path.join(root, 'index.json'), 'utf8')); } catch (e) { return { records: [] }; } }
  function cpIndexWrite(root, idx) { try { fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify(idx, null, 2)); } catch (e) {} }
  function cpGi(root, cwd) { return ['--git-dir=' + path.join(root, 'shadow.git'), '--work-tree=' + cwd]; }
  async function cpEnsureShadow(root, cwd) {
    const shadow = path.join(root, 'shadow.git');
    if (!fs.existsSync(path.join(shadow, 'HEAD'))) {
      fs.mkdirSync(shadow, { recursive: true });
      await runGit(cwd, ['init', '--bare', shadow]);
      await runGit(cwd, ['--git-dir=' + shadow, 'config', 'core.bare', 'false']);
    }
    // 字节级精确还原：禁用 autocrlf（否则 checkout 会把 LF 转成 CRLF，恢复≠原字节）
    await runGit(cwd, ['--git-dir=' + shadow, 'config', 'core.autocrlf', 'false']);
    return shadow;
  }
  async function cpCreate(cwd, label) {
    try {
      if (!cwd) return { ok: false, error: '没有打开的项目' };
      const root = cpRoot(cwd);
      await cpEnsureShadow(root, cwd);
      const gi = cpGi(root, cwd);
      await runGit(cwd, [...gi, 'add', '-A']);
      const w = await runGit(cwd, [...gi, 'write-tree']);
      if (!w.ok) return { ok: false, error: ((w.stderr || '') || 'write-tree 失败').slice(0, 200) };
      const tree = w.stdout.trim();
      const idx = cpIndexRead(root);
      const last = idx.records[0];
      if (last && last.tree === tree) return { ok: true, id: last.id, unchanged: true, fileCount: last.fileCount };
      const id = 'cp' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const c = await runGit(cwd, [...gi, 'commit-tree', tree, '-m', 'checkpoint ' + id + '\n' + (label || '')]);
      const cnt = await runGit(cwd, [...gi, 'ls-tree', '-r', '--name-only', tree]);
      const rec = { id, tree, commit: (c.ok ? c.stdout.trim() : ''), ts: Date.now(), label: label || '', fileCount: cnt.ok ? cnt.stdout.split('\n').filter(Boolean).length : 0 };
      idx.records.unshift(rec);
      idx.records = idx.records.slice(0, 50);
      cpIndexWrite(root, idx);
      return { ok: true, ...rec };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  async function cpAuto(cwd, label) { try { await cpCreate(cwd, label); } catch (e) { /* 自动快照失败不阻塞原操作 */ } }
  async function cpList(cwd) {
    try {
      if (!cwd) return { ok: false, error: '没有打开的项目' };
      const root = cpRoot(cwd);
      return { ok: true, root, records: cpIndexRead(root).records };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  async function cpPreview(cwd, id) {
    try {
      if (!cwd) return { ok: false, error: '没有打开的项目' };
      const root = cpRoot(cwd);
      const rec = cpIndexRead(root).records.find(r => r.id === String(id || ''));
      if (!rec) return { ok: false, error: '检查点不存在' };
      const gi = cpGi(root, cwd);
      await runGit(cwd, [...gi, 'add', '-A']);
      const d = await runGit(cwd, [...gi, 'diff', '--name-status', rec.tree]);
      const files = d.ok ? d.stdout.split('\n').map(s => s.trim()).filter(Boolean) : [];
      return { ok: true, id, total: files.length, files: files.slice(0, CP_PREVIEW_LIMIT) };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  async function cpRestore(cwd, id) {
    try {
      if (!cwd) return { ok: false, error: '没有打开的项目' };
      const root = cpRoot(cwd);
      const rec = cpIndexRead(root).records.find(r => r.id === String(id || ''));
      if (!rec) return { ok: false, error: '检查点不存在' };
      const gi = cpGi(root, cwd);
      const pre = await cpCreate(cwd, 'restore 前自动快照');
      if (!pre.ok) return { ok: false, error: '快照当前状态失败: ' + pre.error };
      await runGit(cwd, [...gi, 'add', '-A']);
      const rt = await runGit(cwd, [...gi, 'read-tree', rec.tree]);
      if (!rt.ok) return { ok: false, error: ((rt.stderr || '') || 'read-tree 失败').slice(0, 300) };
      const co = await runGit(cwd, [...gi, 'checkout-index', '-a', '-f']);
      if (!co.ok) return { ok: false, error: ((co.stderr || '') || '恢复文件失败').slice(0, 300) };
      // 删除快照之后新增的文件（快照树没有、当前工作区有的），完整还原
      const ls = await runGit(cwd, [...gi, 'ls-tree', '-r', '--name-only', rec.tree]);
      const keep = new Set(ls.ok ? ls.stdout.split('\n').map(s => s.trim()).filter(Boolean) : []);
      const cur = await runGit(cwd, ['ls-files', '-co', '--exclude-standard']);
      let removed = 0;
      for (const f of (cur.ok ? cur.stdout.split('\n').map(s => s.trim()).filter(Boolean) : [])) {
        if (!keep.has(f)) {
          const full = path.join(cwd, f);
          try { if (fs.existsSync(full) && fs.statSync(full).isFile()) { fs.unlinkSync(full); removed++; } } catch (e) {}
        }
      }
      return { ok: true, removed, preRestoreId: pre.id };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  ipcMain.handle('git:checkpoint:create', (_, cwd, label) => cpCreate(cwd, label));
  ipcMain.handle('git:checkpoint:list', (_, cwd) => cpList(cwd));
  ipcMain.handle('git:checkpoint:preview', (_, cwd, id) => cpPreview(cwd, id));
  ipcMain.handle('git:checkpoint:restore', (_, cwd, id) => cpRestore(cwd, id));

  // ===== Git 凭据管理（参考基线 git:credential:*；明文存 userData 配置——与 参考基线 同样有明文警告；经 insteadOf 注入，免改远端 URL）=====
  function credPublic(c) { return { host: c.host, username: c.username, secretTail: String(c.secret || '').slice(-4), createdAt: c.createdAt }; }
  ipcMain.handle('git:credential:list', () => ({ success: true, credentials: (config.gitCredentials || []).map(credPublic) }));
  ipcMain.handle('git:credential:set', async (_, opts) => {
    try {
      const o = opts || {};
      const host = String(o.host || '').trim().replace(/\/+$/, '');
      const username = String(o.username || '').trim() || 'oauth2';
      const secret = String(o.secret || '');
      const cwd = String(o.cwd || '').trim();
      if (!host || host.indexOf('.') < 0 || !secret) return { success: false, error: '需要 host（如 github.com）、用户名与 secret' };
      if (!cwd) return { success: false, error: '需要项目路径（打开项目后保存）' };
      const authBase = 'https://' + encodeURIComponent(username) + ':' + encodeURIComponent(secret) + '@' + host + '/';
      const prev = (config.gitCredentials || []).find(c => c.host === host);
      if (prev) await runGit(cwd, ['config', '--unset-all', 'url.https://' + encodeURIComponent(prev.username || 'oauth2') + ':' + encodeURIComponent(prev.secret) + '@' + host + '/.insteadOf']);
      const r = await runGit(cwd, ['config', 'url.' + authBase + '.insteadOf', 'https://' + host + '/']);
      if (!r.ok) return { success: false, error: ((r.stderr || '') || '写入仓库配置失败').slice(0, 200) };
      config.gitCredentials = (config.gitCredentials || []).filter(c => c.host !== host);
      config.gitCredentials.push({ host, username, secret, createdAt: Date.now() });
      saveConfig(config);
      return { success: true, host };
    } catch (e) { return { success: false, error: e.message }; }
  });
  ipcMain.handle('git:credential:clear', async (_, opts) => {
    try {
      const host = String((opts && opts.host) || '').trim().replace(/\/+$/, '');
      const cwd = String((opts && opts.cwd) || '').trim();
      const prev = (config.gitCredentials || []).find(c => c.host === host);
      config.gitCredentials = (config.gitCredentials || []).filter(c => c.host !== host);
      if (prev && cwd) {
        const authBase = 'https://' + encodeURIComponent(prev.username || 'oauth2') + ':' + encodeURIComponent(prev.secret) + '@' + host + '/';
        await runGit(cwd, ['config', '--unset-all', 'url.' + authBase + '/.insteadOf']);
        await runGit(cwd, ['config', '--unset-all', 'url.' + authBase + '.insteadOf']);
      }
      saveConfig(config);
      return { success: true };
    } catch (e) { return { success: false, error: e.message }; }
  });

  // ===== Git 仓库 Issues 列表（1:1 仿写 参考基线 git:issues:list：解析 origin remote → provider → 取 gitCredentials 的 PAT → 调 GitHub/Gitee/GitLab API 拉 open issues）=====
  function gitHostToProvider(host) {
    const h = String(host || '').toLowerCase();
    if (h === 'github.com' || h.endsWith('.github.com')) return 'github';
    if (h === 'gitee.com' || h.endsWith('.gitee.com')) return 'gitee';
    if (h === 'gitlab.com' || h.endsWith('.gitlab.com')) return 'gitlab';
    return null;
  }
  function parseGitRemote(url) {
    if (!url) return null;
    const u = String(url).trim();
    let m = /^[\w.-]+@([^:/]+)[:/](.+?)(?:\.git)?$/.exec(u);           // git@host:owner/repo  /  ssh://git@host/owner/repo
    if (m) return { host: m[1], fullPath: m[2].replace(/^\/+/, '') };
    m = /^https?:\/\/([^\/@]+)(?::\d+)?\/([^?]+?)(?:\.git)?$/.exec(u);    // https://host/owner/repo
    if (m) return { host: m[1], fullPath: m[2] };
    return null;
  }
  const GIT_API_BASE = { github: 'https://api.github.com', gitee: 'https://gitee.com/api/v5', gitlab: 'https://gitlab.com/api/v4' };
  ipcMain.handle('git:issues:list', async (_, cwd, limit) => {
    try {
      if (!cwd) return { ok: false, error: 'no-cwd', message: '未选择项目' };
      const ru = await runGit(cwd, ['remote', 'get-url', 'origin']);
      if (!ru.ok || !ru.stdout.trim()) return { ok: false, error: 'no-remote', message: '仓库没有 origin 远程，无法定位 Issues' };
      const parsed = parseGitRemote(ru.stdout);
      if (!parsed) return { ok: false, error: 'unparsable', message: '无法解析远程地址：' + ru.stdout.trim() };
      const provider = gitHostToProvider(parsed.host);
      if (!provider) return { ok: false, error: 'unsupported-host', message: '不支持的托管平台：' + parsed.host + '（仅支持 GitHub / Gitee / GitLab）' };
      const cred = (config.gitCredentials || []).find(c => c.host === parsed.host.toLowerCase());
      if (!cred || !cred.secret) return { ok: false, error: 'not-connected', host: parsed.host, message: '未连接 ' + parsed.host + '，请先在「设置 → 服务商」添加 git 凭据（PAT）' };
      const n = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
      const base = GIT_API_BASE[provider];
      let url, headers = { Accept: 'application/json' };
      if (provider === 'github') {
        url = base + '/repos/' + parsed.fullPath + '/issues?state=open&per_page=' + n;
        headers.Authorization = 'Bearer ' + cred.secret;
        headers.Accept = 'application/vnd.github+json';
      } else if (provider === 'gitlab') {
        url = base + '/projects/' + encodeURIComponent(parsed.fullPath) + '/issues?state=opened&per_page=' + n;
        headers['PRIVATE-TOKEN'] = cred.secret;
      } else { // gitee
        url = base + '/repos/' + parsed.fullPath + '/issues?state=open&per_page=' + n;
        headers.Authorization = 'token ' + cred.secret;
      }
      const resp = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
      const text = await resp.text();
      if (!resp.ok) { let msg = 'HTTP ' + resp.status; try { const j = JSON.parse(text); if (j && j.message) msg = j.message; } catch (e) {} return { ok: false, error: 'api-error', message: msg }; }
      let data; try { data = JSON.parse(text); } catch (e) { return { ok: false, error: 'bad-json', message: '返回数据解析失败' }; }
      const arr = Array.isArray(data) ? data : [];
      const issues = arr.filter(i => !i.pull_request).map(i => ({
        number: i.number || i.iid,
        title: i.title,
        url: i.html_url || i.web_url || ('https://' + parsed.host + '/' + parsed.fullPath + '#' + (i.number || i.iid)),
        state: i.state,
        user: (i.user && (i.user.login || i.user.username)) || '',
        comments: i.comments || 0,
        labels: (i.labels || []).map(l => l.name || l),
        createdAt: i.created_at || i.created_at
      }));
      return { ok: true, issues, provider, host: parsed.host, repo: parsed.fullPath, total: issues.length };
    } catch (e) { return { ok: false, error: 'exception', message: String((e && e.message) || e) }; }
  });

  // ===== 创建 Pull Request（1:1 仿写 参考基线 git:pr:create：解析 origin remote → provider → gitCredentials 取 PAT → 调 GitHub/Gitee/GitLab API 建 PR；无 PAT 回退 gh/glab CLI）=====
  ipcMain.handle('git:pr:create', async (_, cwd, opts) => {
    try {
      opts = opts || {};
      if (!cwd) return { ok: false, error: 'no-cwd', message: '未选择项目' };
      const ru = await runGit(cwd, ['remote', 'get-url', 'origin']);
      if (!ru.ok || !ru.stdout.trim()) return { ok: false, error: 'no-remote', message: '仓库没有 origin 远程，无法创建 PR' };
      const parsed = parseGitRemote(ru.stdout);
      if (!parsed) return { ok: false, error: 'unparsable', message: '无法解析远程地址：' + ru.stdout.trim() };
      const provider = gitHostToProvider(parsed.host);
      if (!provider) return { ok: false, error: 'unsupported-host', message: '不支持的托管平台：' + parsed.host + '（仅支持 GitHub / Gitee / GitLab）' };
      const head = (opts.head && opts.head.trim()) || (await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
      if (!head || head === 'HEAD') return { ok: false, error: 'no-branch', message: '无法确定当前分支' };
      let base = (opts.base && opts.base.trim()) || null;
      if (!base) { const cands = ['origin/main', 'origin/master', 'main', 'master']; for (const c of cands) { const rr = await runGit(cwd, ['rev-parse', '--verify', c]); if (rr.ok && rr.stdout.trim()) { base = c.replace(/^origin\//, ''); break; } } }
      if (!base) base = 'main';
      const title = (opts.title && opts.title.trim()) || '';
      const body = (opts.body != null ? String(opts.body) : '') + '';
      if (!title) return { ok: false, error: 'no-title', message: 'PR 标题不能为空' };
      const cred = (config.gitCredentials || []).find(c => c.host === parsed.host.toLowerCase());
      const baseApi = GIT_API_BASE[provider];
      if (cred && cred.secret) {
        let url, headers = { Accept: 'application/json' }, payload;
        if (provider === 'github') {
          url = baseApi + '/repos/' + parsed.fullPath + '/pulls';
          headers.Authorization = 'Bearer ' + cred.secret; headers.Accept = 'application/vnd.github+json';
          payload = { title, body, head, base };
        } else if (provider === 'gitlab') {
          url = baseApi + '/projects/' + encodeURIComponent(parsed.fullPath) + '/merge_requests';
          headers['PRIVATE-TOKEN'] = cred.secret;
          payload = { title, description: body, source_branch: head, target_branch: base };
        } else { // gitee
          url = baseApi + '/repos/' + parsed.fullPath + '/pulls';
          headers.Authorization = 'token ' + cred.secret;
          payload = { title, body, head, base };
        }
        const resp = await fetch(url, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: JSON.stringify(payload), signal: AbortSignal.timeout(15000) });
        const text = await resp.text();
        if (!resp.ok) { let msg = 'HTTP ' + resp.status; try { const j = JSON.parse(text); if (j && j.message) msg = j.message; } catch (e) {} return { ok: false, error: 'api-error', message: msg }; }
        let data; try { data = JSON.parse(text); } catch (e) { return { ok: false, error: 'bad-json', message: '返回数据解析失败' }; }
        const prUrl = data.html_url || data.web_url || ('https://' + parsed.host + '/' + parsed.fullPath + '/pull/' + (data.number || data.iid));
        return { ok: true, url: prUrl, number: data.number || data.iid, provider };
      }
      // 无 PAT → 回退 gh / glab CLI
      const spawnSync = require('child_process').spawnSync;
      if (provider === 'github') {
        const gh = spawnSync('gh', ['pr', 'create', '--title', title, '--body', body, '--base', base, '--head', head], { cwd, encoding: 'utf8' });
        if (gh.status === 0 && gh.stdout.trim()) return { ok: true, url: gh.stdout.trim().split('\n')[0], number: null, provider, cli: true };
        return { ok: false, error: 'cli-failed', message: (gh.stderr || '').trim() || 'gh pr create 失败（需安装并登录 gh）' };
      } else if (provider === 'gitlab') {
        const gl = spawnSync('glab', ['mr', 'create', '--title', title, '--description', body, '--source-branch', head, '--target-branch', base], { cwd, encoding: 'utf8' });
        if (gl.status === 0) return { ok: true, url: (gl.stdout.trim().split('\n').pop() || ''), provider, cli: true };
        return { ok: false, error: 'cli-failed', message: (gl.stderr || '').trim() || 'glab mr create 失败（需安装并登录 glab）' };
      }
      return { ok: false, error: 'not-connected', host: parsed.host, message: '未连接 ' + parsed.host + '，请先在「设置 → 服务商」添加 git 凭据（PAT），或安装并登录 gh/glab CLI' };
    } catch (e) { return { ok: false, error: 'exception', message: String((e && e.message) || e) }; }
  });

  // ===== Git 审阅 AI 改动（对齐参考基线 git:review / git:applyAndStage）=====
  // 说明：参考基线 把会话改动存于主进程 Sr；BubaiCode 的 FileChangeTracker 在渲染进程，
  // 故由渲染层把本轮改动（path/before/after/action）经 opts.changes 传入，主进程负责
  // hunk 拆分、按 hunk 接受/拒绝、回写磁盘并 git add 暂存。无会话时回退 git diff HEAD。
  const _gitReviewStore = new Map(); // cwd -> 最近一次 review（含 before/hunks，供 apply 使用）

  // 行级 LCS 差异，生成 ops 序列（eq/del/add），索引指向 a/b 行数组
  function _diffLines(a, b) {
    const n = a.length, m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const ops = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) { ops.push({ t: 'eq', a: i, b: j }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: 'del', a: i, b: j }); i++; }
      else { ops.push({ t: 'add', a: i, b: j }); j++; }
    }
    while (i < n) { ops.push({ t: 'del', a: i, b: j }); i++; }
    while (j < m) { ops.push({ t: 'add', a: i, b: j }); j++; }
    return ops;
  }

  // 由 before/after 文本生成带上下文的 hunk 列表（结构对齐参考基线 review）
  function _buildReviewHunks(beforeText, afterText) {
    const a = (beforeText || '').split('\n');
    const b = (afterText || '').split('\n');
    const ops = _diffLines(a, b);
    if (ops.length && ops.every(o => o.t === 'eq')) return [];
    const CONTEXT = 3;
    const hunks = [];
    let i = 0, prevEnd = 0;
    while (i < ops.length) {
      if (ops[i].t === 'eq') { i++; continue; }
      const start = i;
      while (i < ops.length && ops[i].t !== 'eq') i++;
      const end = i;
      let hStart = Math.max(0, start - CONTEXT);
      if (hStart < prevEnd) hStart = prevEnd; // 不与上一个 hunk 重叠
      const hEnd = Math.min(ops.length, end + CONTEXT);
      const lines = [];
      let oldCount = 0, newCount = 0;
      for (let k = hStart; k < hEnd; k++) {
        const op = ops[k];
        if (op.t === 'eq') { lines.push({ type: 'context', text: a[op.a] }); oldCount++; newCount++; }
        else if (op.t === 'del') { lines.push({ type: 'del', text: a[op.a] }); oldCount++; }
        else { lines.push({ type: 'add', text: b[op.b] }); newCount++; }
      }
      let oldNo = 1, newNo = 1;
      for (let k = 0; k < hStart; k++) {
        if (ops[k].t !== 'add') oldNo++;
        if (ops[k].t !== 'del') newNo++;
      }
      hunks.push({
        hunkIndex: hunks.length,
        oldStart: oldNo, newStart: newNo, oldCount, newCount,
        header: '@@ -' + oldNo + ',' + oldCount + ' +' + newNo + ',' + newCount + ' @@',
        lines
      });
      prevEnd = hEnd;
    }
    return hunks;
  }

  // 接受/拒绝部分 hunk 后，基于 before 文本 + hunk 行重建最终文件内容
  function _applyHunkDecisions(beforeText, hunks, rejected) {
    const beforeLines = (beforeText || '').split('\n');
    const result = [];
    let pos = 0;
    for (const hunk of hunks) {
      const oldStart0 = hunk.oldStart - 1;
      while (pos < oldStart0) result.push(beforeLines[pos++]);
      const keep = !rejected.has(hunk.hunkIndex);
      for (const ln of hunk.lines) {
        if (ln.type === 'context') result.push(ln.text);
        else if (ln.type === 'del') { if (!keep) result.push(ln.text); }
        else if (ln.type === 'add') { if (keep) result.push(ln.text); }
      }
      pos = oldStart0 + hunk.oldCount;
    }
    while (pos < beforeLines.length) result.push(beforeLines[pos++]);
    return result.join('\n');
  }

  ipcMain.handle('git:review', async (_, cwd, sessionId, opts) => {
    try {
      if (!cwd) return { ok: false, error: 'no-cwd', message: '未选择项目' };
      const fs = require('fs');
      const path = require('path');
      const fileEntries = [];

      // 数据源 1：渲染层经 FileChangeTracker 传入的本轮 AI 改动
      const changes = (opts && Array.isArray(opts.changes)) ? opts.changes : null;
      if (changes && changes.length) {
        for (const ch of changes) {
          const relPath = ch.path || ch.relPath || '';
          if (!relPath) continue;
          const action = ch.action || (ch.after === null ? 'delete' : (ch.before === null || ch.before === undefined ? 'create' : 'modify'));
          const beforeText = (ch.before === null || ch.before === undefined) ? '' : String(ch.before);
          const afterText = (ch.after === null || ch.after === undefined) ? '' : String(ch.after);
          const baselineNull = (ch.before === null || ch.before === undefined);
          const binary = (typeof ch.before !== 'string' && ch.before !== null && ch.before !== undefined)
                      || (typeof ch.after !== 'string' && ch.after !== null && ch.after !== undefined);
          const hunks = binary ? [] : _buildReviewHunks(beforeText, afterText);
          fileEntries.push({
            relPath, action, beforeText, afterText, baselineNull, binary,
            deleted: ch.after === null,
            hunks,
            addLines: hunks.reduce((s, h) => s + h.lines.filter(l => l.type === 'add').length, 0),
            delLines: hunks.reduce((s, h) => s + h.lines.filter(l => l.type === 'del').length, 0)
          });
        }
      } else {
        // 数据源 2（兜底）：git diff HEAD 的已跟踪改动
        const nameRes = await runGit(cwd, ['diff', '--name-only', 'HEAD']);
        if (nameRes && nameRes.ok && nameRes.stdout) {
          const files = nameRes.stdout.split('\n').map(s => s.trim()).filter(Boolean);
          for (const relPath of files) {
            let beforeText = '';
            const showRes = await runGit(cwd, ['show', 'HEAD:' + relPath]);
            if (showRes && showRes.ok) beforeText = showRes.stdout;
            let afterText = '';
            try { afterText = fs.readFileSync(path.join(cwd, relPath), 'utf8'); } catch (e) { afterText = ''; }
            const hunks = _buildReviewHunks(beforeText, afterText);
            fileEntries.push({
              relPath, action: 'modify', beforeText, afterText, baselineNull: false, binary: false,
              deleted: false, hunks,
              addLines: hunks.reduce((s, h) => s + h.lines.filter(l => l.type === 'add').length, 0),
              delLines: hunks.reduce((s, h) => s + h.lines.filter(l => l.type === 'del').length, 0)
            });
          }
        }
      }

      _gitReviewStore.set(cwd, { repoRoot: cwd, files: fileEntries });
      const review = {
        repoRoot: cwd,
        files: fileEntries.map(f => ({
          relPath: f.relPath, action: f.action, binary: f.binary, deleted: f.deleted,
          addLines: f.addLines, delLines: f.delLines, hunks: f.hunks
        }))
      };
      return { ok: true, review };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  ipcMain.handle('git:review:apply', async (_, cwd, decisions, opts) => {
    try {
      if (!cwd) return { ok: false, error: 'no-cwd', message: '未选择项目' };
      const fs = require('fs'); const path = require('path');
      const store = (opts && opts.review) ? opts.review
                 : (opts && opts.files) ? { repoRoot: cwd, files: opts.files }
                 : _gitReviewStore.get(cwd);
      if (!store || !store.files || !store.files.length) {
        return { ok: false, error: 'no-review', message: '没有可供应用的审阅结果，请先调用 git:review' };
      }
      const decisionMap = new Map(); // relPath -> Set(hunkIndex rejected)
      for (const d of (Array.isArray(decisions) ? decisions : [])) {
        if (!decisionMap.has(d.file)) decisionMap.set(d.file, new Set());
        if (d.action === 'reject') decisionMap.get(d.file).add(Number(d.hunkIndex));
      }
      const applied = []; const staged = []; const skipped = [];
      for (const f of store.files) {
        const rejected = decisionMap.get(f.relPath) || new Set();
        const abs = path.join(cwd, f.relPath);
        let current = null;
        try { current = fs.readFileSync(abs, 'utf8'); } catch (e) { current = null; }
        // 安全校验：modify/delete 时磁盘内容须等于 baseline（before），否则用户已改，跳过以防覆盖
        if ((f.action === 'modify' || f.action === 'delete') && current !== f.beforeText) {
          skipped.push({ file: f.relPath, reason: '磁盘内容已变更，跳过以防覆盖用户改动' });
          continue;
        }
        if (f.action === 'create' && current !== null && current !== f.afterText) {
          skipped.push({ file: f.relPath, reason: '文件已存在且内容不符，跳过以防覆盖' });
          continue;
        }
        let finalText;
        if (f.action === 'create') {
          if (f.hunks && f.hunks.length) {
            const allRejected = f.hunks.every(h => rejected.has(h.hunkIndex));
            finalText = allRejected ? null : _applyHunkDecisions(f.beforeText, f.hunks, rejected);
          } else {
            finalText = rejected.size === 0 ? f.afterText : null;
          }
        } else if (f.action === 'delete') {
          const allKept = f.hunks && f.hunks.length ? f.hunks.every(h => !rejected.has(h.hunkIndex)) : (rejected.size === 0);
          finalText = allKept ? null : f.beforeText;
        } else {
          finalText = f.hunks && f.hunks.length ? _applyHunkDecisions(f.beforeText, f.hunks, rejected) : f.beforeText;
        }
        const baseline = f.baselineNull ? null : f.beforeText;
        if (finalText === null) {
          try { fs.unlinkSync(abs); } catch (e) { /* 可能本就不存在 */ }
        } else {
          try { fs.mkdirSync(path.dirname(abs), { recursive: true }); } catch (e) {}
          fs.writeFileSync(abs, finalText);
        }
        if (finalText !== baseline) {
          const addRes = await runGit(cwd, ['add', '--', f.relPath]);
          if (addRes && addRes.ok) staged.push(f.relPath);
          applied.push(f.relPath);
        } else {
          applied.push(f.relPath);
        }
      }
      return { ok: true, applied, staged, skipped };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  // ===== 远程通道（对齐参考基线 git:fetch / git:pullRebase / git:remoteStatus）=====
  // 获取：拉取所有远程并清理已删除分支
  ipcMain.handle('git:fetch', async (_, cwd) => {
    if (!cwd) return { ok: false, error: '缺少 cwd' };
    const r = await runGit(cwd, ['fetch', '--all', '--prune']);
    return { ok: r.ok, output: (r.stdout || '') + (r.stderr || ''), error: r.ok ? null : (r.stderr || r.stdout || 'fetch 失败') };
  });
  // 拉取并变基：失败复用冲突检测逻辑返回冲突文件列表
  ipcMain.handle('git:pullRebase', async (_, cwd) => {
    if (!cwd) return { ok: false, error: '缺少 cwd' };
    const r = await runGit(cwd, ['pull', '--rebase']);
    if (r.ok) return { ok: true, output: r.stdout };
    const raw = (r.stdout || '') + (r.stderr || '');
    // 复用 git:listConflicts 的冲突判定：U?/?U/AA/DD 视为冲突
    let conflicts = [];
    try {
      const st = await runGit(cwd, ['status', '--porcelain', '-b']);
      if (st.ok) {
        conflicts = st.stdout.split('\n').filter(Boolean).map(l => {
          const s2 = l.slice(0, 2).trim();
          return (s2.length === 2 && /U/.test(s2)) ? l.slice(3) : null;
        }).filter(Boolean);
      }
    } catch (e) {}
    const hasConflict = /conflict|CONFLICT|unmerged paths|still have unmerged/i.test(raw) || conflicts.length > 0;
    return { ok: false, error: raw || 'pull --rebase 失败', conflicts, conflict: hasConflict };
  });
  // 远程状态：ahead/behind + upstream + 远程地址
  ipcMain.handle('git:remoteStatus', async (_, cwd) => {
    if (!cwd) return { ok: false, error: '缺少 cwd' };
    try {
      const sb = await runGit(cwd, ['status', '-sb']);
      if (!sb.ok) return { ok: false, error: sb.stderr || sb.stdout || '读取状态失败' };
      const head = sb.stdout.split('\n')[0] || '';
      let branch = '', upstream = '', ahead = 0, behind = 0;
      const m = head.match(/^##\s+(.+?)(?:\.\.\.(.+?))?\s*(?:\[(.*)\])?$/);
      if (m) {
        branch = m[1] || '';
        upstream = m[2] || '';
        const info = m[3] || '';
        const am = info.match(/ahead (\d+)/); if (am) ahead = parseInt(am[1], 10);
        const bm = info.match(/behind (\d+)/); if (bm) behind = parseInt(bm[1], 10);
      }
      // git status -sb 的 upstream 取第一个 ... 后的部分；兜底用 rev-parse
      if (!upstream) {
        const up = await runGit(cwd, ['rev-parse', '--abbrev-ref', '@{upstream}']);
        if (up.ok) upstream = up.stdout.trim();
      }
      let remoteUrl = null;
      if (upstream) {
        const rm = upstream.match(/^([^/]+)\//);
        const remoteName = rm ? rm[1] : 'origin';
        const ru = await runGit(cwd, ['remote', 'get-url', remoteName]);
        if (ru.ok) remoteUrl = ru.stdout.trim() || null;
      }
      return { ok: true, branch, upstream, ahead, behind, remoteUrl };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // ===== 开发板核心与库管理器（对齐参考基线 board:*/core:*/lib:* 通道）=====
  // 复用现有 arduino-cli 探测（resolveArduinoCli）与 ASCII 联结（asciiCwd），
  // 沿用 ARDUINO_DIRECTORIES_DATA 环境变量隔离数据目录。
  // 查询类走 --format json；安装/卸载类捕获 stderr 百分比进度并回推事件。
  function runCliJson(args) {
    return new Promise((resolve) => {
      const cli = resolveArduinoCli();
      if (!fs.existsSync(cli)) { resolve({ ok: false, error: 'arduino-cli 未找到，请先安装 Arduino 编译插件' }); return; }
      const full = args.concat(['--format', 'json', '--no-color']);
      const ac = asciiCwd(process.cwd());
      execFile(cli, full, { cwd: ac.cwd, maxBuffer: 20 * 1024 * 1024, timeout: 90000 }, (err, stdout, stderr) => {
        if (err && !stdout) {
          resolve({ ok: false, error: (stderr || err.message || '').trim() || 'arduino-cli 执行失败', code: err.code || 1 });
          return;
        }
        const out = (stdout || '').trim();
        try {
          resolve({ ok: true, data: out ? JSON.parse(out) : null });
        } catch (e) {
          // arduino-cli 偶发将提示与 JSON 混排或仅返回文本，回退为文本数组
          resolve({ ok: true, data: out ? [out] : [], raw: true });
        }
      });
    });
  }

  // 安装/卸载类（无 JSON 输出）：捕获进度（arduino-cli 在 stderr 打印百分比），
  // 解析失败也兜底为成功。progress(percent, message) 用于回推 UI 进度。
  function runCliAction(args, progress) {
    return new Promise((resolve) => {
      const cli = resolveArduinoCli();
      if (!fs.existsSync(cli)) { resolve({ ok: false, error: 'arduino-cli 未找到，请先安装 Arduino 编译插件' }); return; }
      const full = args.concat(['--no-color']);
      const ac = asciiCwd(process.cwd());
      let percent = 0;
      const child = execFile(cli, full, { cwd: ac.cwd, maxBuffer: 20 * 1024 * 1024, timeout: 300000 }, (err, stdout, stderr) => {
        const out = ((stdout || '') + (stderr || '')).trim();
        if (err) { resolve({ ok: false, error: out || err.message || '执行失败', code: err.code || 1 }); return; }
        resolve({ ok: true, output: out });
      });
      const pump = (txt) => {
        const m = String(txt).match(/(\d+)%/);
        if (m) { percent = Math.max(percent, parseInt(m[1], 10)); if (progress) progress(percent, String(txt).trim()); }
        else if (progress && String(txt).trim()) progress(percent, String(txt).trim());
      };
      if (child.stdout) child.stdout.on('data', pump);
      if (child.stderr) child.stderr.on('data', pump);
    });
  }

  // ---- 核心（平台）管理：core:* ----
  ipcMain.handle('core:list', async () => {
    const r = await runCliJson(['core', 'list']);
    if (!r.ok) return { ok: false, error: r.error };
    const arr = Array.isArray(r.data) ? r.data : [];
    return { ok: true, platforms: arr.map(p => ({
      id: p.id || p.ID || '',
      name: p.name || p.Name || p.id || '',
      installed: p.installed || '',
      latest: p.latest || p.latest_version || '',
      architectures: p.architectures || []
    })) };
  });

  ipcMain.handle('core:search', async (_e, query) => {
    const r = await runCliJson(['core', 'search', query || '']);
    if (!r.ok) return { ok: false, error: r.error };
    const p = (r.data && r.data.platforms) ? r.data.platforms : (Array.isArray(r.data) ? r.data : []);
    return { ok: true, platforms: p.map(x => ({
      id: x.id || x.ID || '',
      name: x.name || x.Name || '',
      latest: x.latest || x.latest_version || '',
      architectures: x.architectures || (x.boards ? x.boards.map(b => b.architecture) : [])
    })) };
  });

  ipcMain.handle('core:install', async (e, payload) => {
    const id = payload && payload.id;
    if (!id) return { ok: false, error: '缺少平台 id' };
    const args = ['core', 'install', id];
    if (payload.version) args.push(payload.version);
    const r = await runCliAction(args, (pct, msg) => {
      try { e.sender.send('core:installProgress', { id, percent: pct, message: msg }); } catch (_) {}
    });
    return r.ok ? { ok: true, id } : { ok: false, error: r.error };
  });

  ipcMain.handle('core:uninstall', async (_e, payload) => {
    const id = payload && payload.id;
    if (!id) return { ok: false, error: '缺少平台 id' };
    const r = await runCliAction(['core', 'uninstall', id]);
    return r.ok ? { ok: true, id } : { ok: false, error: r.error };
  });

  ipcMain.handle('core:updateIndex', async () => {
    const r = await runCliAction(['core', 'update-index']);
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  });

  // ---- 库管理：lib:* ----
  ipcMain.handle('lib:search', async (_e, query) => {
    const r = await runCliJson(['lib', 'search', query || '']);
    if (!r.ok) return { ok: false, error: r.error };
    const libs = (r.data && r.data.libraries) ? r.data.libraries : (Array.isArray(r.data) ? r.data : []);
    return { ok: true, libraries: libs.map(x => ({
      name: x.name || '',
      version: x.version || x.latest || '',
      author: x.author || '',
      sentence: x.sentence || '',
      paragraph: x.paragraph || ''
    })) };
  });

  ipcMain.handle('lib:list', async () => {
    const r = await runCliJson(['lib', 'list']);
    if (!r.ok) return { ok: false, error: r.error };
    const libs = (r.data && r.data.installed_libraries) ? r.data.installed_libraries : (Array.isArray(r.data) ? r.data : []);
    return { ok: true, libraries: libs.map(x => ({
      name: x.name || '',
      version: x.version || x.installed || '',
      author: x.author || '',
      location: x.location || ''
    })) };
  });

  ipcMain.handle('lib:install', async (e, payload) => {
    const name = payload && payload.name;
    if (!name) return { ok: false, error: '缺少库名' };
    const args = ['lib', 'install', name];
    if (payload.version) args.push(payload.version);
    const r = await runCliAction(args, (pct, msg) => {
      try { e.sender.send('lib:onInstallProgress', { name, percent: pct, message: msg, stage: 'installing' }); } catch (_) {}
    });
    return r.ok ? { ok: true, name } : { ok: false, error: r.error };
  });

  ipcMain.handle('lib:uninstall', async (_e, payload) => {
    const name = payload && payload.name;
    if (!name) return { ok: false, error: '缺少库名' };
    const r = await runCliAction(['lib', 'uninstall', name]);
    return r.ok ? { ok: true, name } : { ok: false, error: r.error };
  });

  ipcMain.handle('lib:updateIndex', async () => {
    const r = await runCliAction(['lib', 'update-index']);
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  });

  // ---- 板卡管理：board:* ----
  ipcMain.handle('board:list', async () => {
    const r = await runCliJson(['board', 'list']);
    if (!r.ok) return { ok: false, error: r.error };
    const arr = Array.isArray(r.data) ? r.data : [];
    return { ok: true, boards: arr.map(b => ({
      port: b.port || b.address || '',
      board_name: b.board_name || b.name || '',
      fqbn: b.fqbn || '',
      matching_boards: b.matching_boards || []
    })) };
  });

  ipcMain.handle('board:search', async (_e, query) => {
    const r = await runCliJson(['board', 'search', query || '']);
    if (!r.ok) return { ok: false, error: r.error };
    const boards = (r.data && r.data.boards) ? r.data.boards : (Array.isArray(r.data) ? r.data : []);
    return { ok: true, boards: boards.map(b => ({
      name: b.name || '',
      fqbn: b.fqbn || '',
      platform: b.platform || b.platform_id || ''
    })) };
  });

  ipcMain.handle('board:listAll', async (_e, payload) => {
    const args = ['board', 'listall'];
    if (payload && payload.search) args.push(payload.search);
    const r = await runCliJson(args);
    if (!r.ok) return { ok: false, error: r.error };
    const boards = (r.data && r.data.boards) ? r.data.boards : (Array.isArray(r.data) ? r.data : []);
    return { ok: true, boards: boards.map(b => ({
      name: b.name || '',
      fqbn: b.fqbn || '',
      platform: b.platform || b.platform_id || ''
    })) };
  });

  ipcMain.handle('board:details', async (_e, payload) => {
    const fqbn = payload && payload.fqbn;
    if (!fqbn) return { ok: false, error: '缺少 fqbn' };
    const r = await runCliJson(['board', 'details', fqbn]);
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, details: r.data };
  });

  // ---- 设备面板：board:attach / board:load（对齐参考基线 board:attach：将选中板卡/端口持久化到项目配置）----
  // 参考基线 在设备面板选好板卡+端口后写入 project.yaml 的 default_fqbn/default_port；
  // BubaiCode 用项目级 .bubaicode/device.json 等价持久化，使重新打开工程时自动恢复选择。
  ipcMain.handle('board:attach', async (_e, payload) => {
    const projectPath = payload && payload.projectPath;
    const fqbn = payload && payload.fqbn;
    if (!projectPath) return { ok: false, error: '缺少 projectPath' };
    try {
      const dir = path.join(projectPath, '.bubaicode');
      fs.mkdirSync(dir, { recursive: true });
      const cfgPath = path.join(dir, 'device.json');
      let cfg = {};
      try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) {}
      if (fqbn !== undefined) cfg.fqbn = fqbn;
      if (payload.port !== undefined) cfg.port = payload.port;
      if (payload.baud !== undefined) cfg.baud = payload.baud;
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf-8');
      return { ok: true, fqbn: cfg.fqbn || '', port: cfg.port || '', baud: cfg.baud || '' };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('board:load', async (_e, payload) => {
    const projectPath = payload && payload.projectPath;
    if (!projectPath) return { ok: false, error: '缺少 projectPath', fqbn: '', port: '', baud: '' };
    try {
      const cfgPath = path.join(projectPath, '.bubaicode', 'device.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      return { ok: true, fqbn: cfg.fqbn || '', port: cfg.port || '', baud: cfg.baud || '' };
    } catch (e) { return { ok: true, fqbn: '', port: '', baud: '' }; }
  });

  // ===== Git 凭据连通性探测（git:probe：验证某 host 的 PAT 能否真正访问对应平台 API；
  //   对齐参考基线 git:probe 的「连接性预检」语义——在添加/选择凭据、或尝试 Issues/PR 前提前暴露
  //   凭据无效 / 权限不足 / 网络不通；复用 parseGitRemote → gitHostToProvider → config.gitCredentials）=====
  ipcMain.handle('git:probe', async (_, cwd, host) => {
    try {
      let targetHost = host ? String(host).trim().replace(/\/+$/, '') : null;
      if (!targetHost) {
        if (!cwd) return { ok: false, error: 'no-cwd', message: '未选择项目' };
        const ru = await runGit(cwd, ['remote', 'get-url', 'origin']);
        if (!ru.ok || !ru.stdout.trim()) return { ok: false, error: 'no-remote', message: '仓库没有 origin 远程，无法定位 host' };
        const parsed = parseGitRemote(ru.stdout);
        if (!parsed) return { ok: false, error: 'unparsable', message: '无法解析远程地址：' + ru.stdout.trim() };
        targetHost = parsed.host;
      }
      const provider = gitHostToProvider(targetHost);
      if (!provider) return { ok: false, error: 'unsupported-host', host: targetHost, message: '不支持的托管平台：' + targetHost + '（仅支持 GitHub / Gitee / GitLab）' };
      const cred = (config.gitCredentials || []).find(c => c.host === targetHost.toLowerCase());
      if (!cred || !cred.secret) return { ok: false, error: 'no-credential', host: targetHost, provider, message: '未连接 ' + targetHost + '，请先在「设置 → 服务商」添加 git 凭据（PAT）' };
      const base = GIT_API_BASE[provider];
      let url, headers = { Accept: 'application/json' };
      if (provider === 'github') {
        url = base + '/user';
        headers.Authorization = 'Bearer ' + cred.secret;
        headers.Accept = 'application/vnd.github+json';
      } else if (provider === 'gitlab') {
        url = base + '/user';
        headers['PRIVATE-TOKEN'] = cred.secret;
      } else { // gitee
        url = base + '/user';
        headers.Authorization = 'token ' + cred.secret;
      }
      let resp, text;
      try {
        resp = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
        text = await resp.text();
      } catch (e) {
        const msg = (e && e.name === 'TimeoutError') ? '连接超时（10s）' : ('网络错误：' + String((e && e.message) || e));
        return { ok: false, error: 'network', host: targetHost, provider, connected: false, message: msg };
      }
      if (!resp.ok) {
        let msg = 'HTTP ' + resp.status;
        try { const j = JSON.parse(text); if (j && j.message) msg = j.message; } catch (e) {}
        if (resp.status === 401) return { ok: true, connected: false, provider, host: targetHost, error: 'invalid-token', message: '凭据无效（401）：' + msg };
        if (resp.status === 403) return { ok: true, connected: false, provider, host: targetHost, error: 'no-permission', message: '权限不足（403）：' + msg };
        return { ok: true, connected: false, provider, host: targetHost, error: 'api-error', message: msg };
      }
      let data; try { data = JSON.parse(text); } catch (e) { return { ok: true, connected: false, provider, host: targetHost, error: 'bad-json', message: '返回数据解析失败' }; }
      const login = (data && (data.login || data.username || data.name)) || '';
      return { ok: true, connected: true, provider, host: targetHost, user: login, message: '已连接 ' + provider + '（@' + login + '）' };
    } catch (e) {
      return { ok: false, error: 'exception', message: String((e && e.message) || e) };
    }
  });

  // ===== 插件管理（对齐参考基线 plugins:* 主进程通道）=====
  // BubaiCode 此前插件管理逻辑主要在渲染层 PluginSystem（list/install/uninstall/setActive/settings/market），
  // 主进程只提供 transport 桥（plugin:cliCall 等）与 deps:*。现补齐与 参考基线 同名的 plugins:* 主进程通道，
  // 使主进程也能直接管理插件（供 AI agent / 外部工具调用），并广播 plugins:changed 让渲染层重载注册表。
  function pluginsRootDir() {
    try { return path.join(app.getPath('userData'), 'plugins'); } catch (e) { return ''; }
  }
  function readPluginManifestSafe(id) {
    try {
      const p = path.join(pluginsRootDir(), String(id), 'plugin.json');
      if (!fs.existsSync(p)) return null;
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) { return null; }
  }
  function ensurePluginStates() {
    if (!config.pluginStates || !Array.isArray(config.pluginStates.disabled)) {
      config.pluginStates = Object.assign({}, config.pluginStates, { disabled: [] });
    }
    return config.pluginStates;
  }
  function listInstalledPlugins() {
    const root = pluginsRootDir();
    const out = [];
    if (!root || !fs.existsSync(root)) return out;
    let dirs = [];
    try { dirs = fs.readdirSync(root).filter(n => !n.startsWith('.')); } catch (e) { return out; }
    const disabled = ensurePluginStates().disabled;
    for (const d of dirs) {
      const m = readPluginManifestSafe(d);
      if (!m || !m.id) continue;
      out.push({
        id: m.id, name: m.name || m.id, version: m.version || '0.0.0',
        description: m.description || '', icon: m.icon || '📦', category: m.category || 'plugin',
        author: m.author || 'BubaiCode', channels: m.channels || [], capabilities: m.capabilities || [],
        active: !disabled.includes(m.id), path: path.join(root, d)
      });
    }
    return out;
  }
  function notifyPluginsChanged(payload) {
    try {
      const wins = (typeof BrowserWindow !== 'undefined' && BrowserWindow.getAllWindows) ? BrowserWindow.getAllWindows() : [];
      for (const w of wins) { if (w && !w.isDestroyed()) w.webContents.send('plugins:changed', payload || {}); }
    } catch (e) {}
  }
  function broadcastPluginProgress(payload) {
    try {
      const wins = (typeof BrowserWindow !== 'undefined' && BrowserWindow.getAllWindows) ? BrowserWindow.getAllWindows() : [];
      for (const w of wins) { if (w && !w.isDestroyed()) w.webContents.send('plugins:installProgress', payload || {}); }
    } catch (e) {}
  }
  function copyDirRecursive(src, dst) {
    fs.mkdirSync(dst, { recursive: true });
    let entries = [];
    try { entries = fs.readdirSync(src, { withFileTypes: true }); } catch (e) { return 0; }
    let n = 0;
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const s = path.join(src, e.name), d = path.join(dst, e.name);
      if (e.isDirectory()) n += copyDirRecursive(s, d);
      else { try { fs.copyFileSync(s, d); n++; } catch (_) {} }
    }
    return n;
  }
  // ZIP 常多包一层目录：递归找含 plugin.json 的目录
  function findManifestDirRecursive(dir, maxDepth) {
    let items = [];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return null; }
    if (items.some(it => it.name === 'plugin.json')) return dir;
    if ((maxDepth || 3) <= 0) return null;
    for (const it of items) {
      if (it.isDirectory() && !it.name.startsWith('.')) {
        const f = findManifestDirRecursive(path.join(dir, it.name), (maxDepth || 3) - 1);
        if (f) return f;
      }
    }
    return null;
  }
  // 内置市场白名单（与渲染层 MARKET_CATALOG 同源；主进程无渲染层清单，这里精简一份用于 marketList/marketInstall 兜底）
  const MAIN_MARKET_CATALOG = {
    'plugin-dev-toolchain': { name: '插件开发工具链', version: '0.1.2', icon: '🧩', category: 'tool', description: '查询已装插件、查看 manifest 规范、校验 plugin.json（内置服务，开箱即用）' },
    'arduino-cli-toolchain': { name: 'Arduino CLI 工具链', version: '0.3.11', icon: '♾️', category: 'tool', description: 'Arduino CLI 工具链插件：声明式工具后端（arduino-cli 编译 / 上传 / 板卡管理）' },
    'browser-toolchain': { name: '浏览器自动化', version: '0.1.6', icon: '🌐', category: 'tool', description: '给 AI 一个可控的真实浏览器：打开网页、点击、读取页面内容、截图（自带 playwright MCP）' },
    'espressif-idf-toolchain': { name: 'ESP-IDF 工具链', version: '0.1.11', icon: '📡', category: 'tool', description: 'ESP-IDF 嵌入式工具链：图形化 Kconfig 配置、编译、烧录与串口监控' },
    'stm32-cube-toolchain': { name: 'STM32Cube 工具链', version: '0.1.2', icon: '🔧', category: 'tool', description: 'STM32Cube 原生工具链：编译 / 烧录 STM32 HAL 工程' },
    'wokwi-simulator': { name: 'Wokwi 模拟器', version: '0.1.4', icon: '⚡', category: 'tool', description: 'Wokwi 嵌入式电路模拟器：用 wokwi-cli 仿真 ESP32 / Arduino 电路与固件' },
    'easyeda-toolchain': { name: '立创EDA', version: '0.3.0', icon: '☁️', category: 'tool', description: '自带零依赖 MCP 桥：连接立创EDA 扩展后可通过 code 真实执行 EDA API' },
    'openscad-toolchain': { name: 'OpenSCAD 工具链', version: '0.1.2', icon: '📦', category: 'tool', description: 'OpenSCAD 程序化建模：把机械外壳 / 结构件写成可参数化代码' },
    'sdcc-51-toolchain': { name: '51 单片机工具链', version: '0.3.3', icon: '🔶', category: 'tool', description: '51 系列单片机（8051）通用开发工具链：SDCC 编译 / 烧录 / 仿真' },
    'ai-hardware-lab': { name: 'AI 硬件拆解工坊', version: '1.0.0', icon: '🤖', category: 'tool', description: '一句话描述想做的设备，AI 拆解为可落地手搓方案' }
  };
  const MAIN_MARKET_ORIGIN = 'https://bluebubai.work';
  async function getMainMarketOrigin() {
    try {
      if (config && config.pluginMarketURL && !/raw\.githubusercontent\.com/.test(String(config.pluginMarketURL))) {
        return String(config.pluginMarketURL).replace(/\/$/, '');
      }
    } catch (e) {}
    return MAIN_MARKET_ORIGIN;
  }

  ipcMain.handle('plugins:list', async () => listInstalledPlugins());

  // 插件运行时依赖探测：扫描每个插件 tools[].cli.command 的首个 token（可执行名），
  // 用 where（Windows）/ which 检查 PATH，返回每个插件的就绪状态。
  // 供插件市场卡片/详情页展示「缺依赖」，避免用户点了工具才看到 ENOENT。
  const _exeCache = new Map(); // exeName -> found bool
  function probeExe(name) {
    if (_exeCache.has(name)) return _exeCache.get(name);
    let found = false;
    try {
      const { spawnSync } = require('child_process');
      const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], {
        encoding: 'utf8', timeout: 4000, windowsHide: true,
        env: process.env
      });
      found = !!(r && r.status === 0 && String(r.stdout || '').trim());
    } catch (e) { found = false; }
    _exeCache.set(name, found);
    return found;
  }
  ipcMain.handle('plugins:probeRuntime', async () => {
    const out = {};
    const root = pluginsRootDir();
    if (!root || !fs.existsSync(root)) return out;
    let dirs = [];
    try { dirs = fs.readdirSync(root).filter(n => !n.startsWith('.')); } catch (e) { return out; }
    for (const d of dirs) {
      const m = readPluginManifestSafe(d);
      if (!m || !m.id) continue;
      const exes = new Set();
      (m.tools || []).forEach(t => {
        const cmd = t && t.cli && (t.cli.command || (typeof t.cli === 'string' ? t.cli : ''));
        if (!cmd) return;
        const first = String(cmd).trim().split(/\s+/)[0].replace(/^["']|["']$/g, '');
        // 跳过占位符 / 内建命令 / 绝对路径依赖（由 deps 惰性下载）
        if (!first || /[{}]/ .test(first) || /^(echo|dir|type|cmd|powershell|node|python|python3)$/i.test(first)) return;
        exes.add(first);
      });
      const list = Array.from(exes).map(name => ({ name, found: probeExe(name) }));
      out[m.id] = { exes: list, ready: list.every(x => x.found) };
    }
    return out;
  });

  ipcMain.handle('plugins:getManifest', async (_, id) => {
    const m = readPluginManifestSafe(id);
    return m ? { ok: true, manifest: m } : { ok: false, error: '未找到插件: ' + id };
  });

  ipcMain.handle('plugins:getSettings', async (_, id) => {
    const s = (config.pluginSettings && config.pluginSettings[id]) || {};
    return { ok: true, id, settings: s };
  });

  ipcMain.handle('plugins:setSettings', async (_, id, settings) => {
    if (!id) return { ok: false, error: '缺插件 id' };
    config.pluginSettings = config.pluginSettings || {};
    config.pluginSettings[id] = Object.assign({}, config.pluginSettings[id], settings || {});
    try { saveConfig(config); } catch (e) { return { ok: false, error: '保存失败: ' + e.message }; }
    notifyPluginsChanged({ updated: [id] });
    return { ok: true, id, settings: config.pluginSettings[id] };
  });

  ipcMain.handle('plugins:setActive', async (_, id, active) => {
    if (!id) return { ok: false, error: '缺插件 id' };
    const st = ensurePluginStates();
    const i = st.disabled.indexOf(id);
    if (active) { if (i >= 0) st.disabled.splice(i, 1); }
    else { if (i < 0) st.disabled.push(id); }
    try { saveConfig(config); } catch (e) { return { ok: false, error: '保存失败: ' + e.message }; }
    notifyPluginsChanged({ updated: [id], active: !!active });
    return { ok: true, id, active: !!active };
  });

  ipcMain.handle('plugins:uninstall', async (_, id) => {
    if (!id) return { ok: false, error: '缺插件 id' };
    const root = pluginsRootDir();
    const dir = path.join(root, String(id));
    try { if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    const st = ensurePluginStates();
    const i = st.disabled.indexOf(id);
    if (i >= 0) st.disabled.splice(i, 1);
    try { saveConfig(config); } catch (e) {}
    notifyPluginsChanged({ removed: [id] });
    return { ok: true, id };
  });

  ipcMain.handle('plugins:installFromPath', async (_, srcDir) => {
    if (!srcDir) return { ok: false, error: '缺插件目录路径' };
    const manifestPath = path.join(srcDir, 'plugin.json');
    if (!fs.existsSync(manifestPath)) return { ok: false, error: '目录内没有 plugin.json' };
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch (e) { return { ok: false, error: 'plugin.json 解析失败: ' + e.message }; }
    if (!manifest || !manifest.id) return { ok: false, error: 'plugin.json 缺 id' };
    const root = pluginsRootDir();
    const dst = path.join(root, String(manifest.id));
    try { if (fs.existsSync(dst)) fs.rmSync(dst, { recursive: true, force: true }); } catch (e) {}
    const n = copyDirRecursive(srcDir, dst);
    if (!n) return { ok: false, error: '没有拷贝到任何文件' };
    notifyPluginsChanged({ added: [manifest.id] });
    return { ok: true, id: manifest.id, name: manifest.name || manifest.id, version: manifest.version || '', path: dst };
  });

  // 重试某插件声明失败的外部依赖（对齐参考基线 plugins:retryDeps）
  ipcMain.handle('plugins:retryDeps', async (_, id) => {
    const m = readPluginManifestSafe(id);
    if (!m) return { ok: false, error: '未找到插件: ' + id };
    const deps = Array.isArray(m.dependencies) ? m.dependencies : [];
    const results = [];
    for (const d of deps) {
      const opts = {
        name: String(d.name || ''),
        url: String(d.url || ''),
        exeRelPath: String(d.exeRelPath || (d.name + '.exe')),
        sha256: String(d.sha256 || ''),
        mirrors: Array.isArray(d.mirrors) ? d.mirrors : [],
        archive: d.archive === 'tar.gz' ? 'tar.gz' : 'zip',
        flatten: !!d.flatten,
        minBytes: d.minBytes || 1000000,
        destDir: String(d.destDir || '')
      };
      try { results.push(await installDependency(opts)); }
      catch (e) { results.push({ ok: false, name: opts.name, error: e.message }); }
    }
    return { ok: true, id, results };
  });

  ipcMain.handle('plugins:marketList', async () => {
    const origin = await getMainMarketOrigin();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      const res = await fetch(origin + '/api/plugins', { signal: controller.signal, cache: 'no-store' });
      clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const list = (data && Array.isArray(data.plugins)) ? data.plugins : [];
      const plugins = list.map(p => ({
        id: p.id, name: p.name, description: p.description || '', version: p.version || '1.0.0',
        author: p.developer || p.author || 'BubaiCode', icon: p.icon || '📦',
        category: p.category || 'tool', channels: p.channels || ['http'],
        capabilities: p.capabilities || [], requires: p.requires || '',
        downloadUrl: /^https?:/i.test(String(p.downloadUrl || '')) ? p.downloadUrl : origin + String(p.downloadUrl || ''),
        source: 'remote'
      }));
      return { ok: true, online: true, plugins };
    } catch (e) {
      // 兜底：返回内置白名单（带官网真实 zip 地址），保证离线也能浏览/安装
      const plugins = Object.keys(MAIN_MARKET_CATALOG).map(id => Object.assign({}, MAIN_MARKET_CATALOG[id], {
        id, author: 'BubaiCode', channels: ['http'], capabilities: [],
        downloadUrl: origin + '/api/plugins/download/' + id + '.zip', source: 'builtin'
      }));
      return { ok: true, online: false, plugins, error: e.message };
    }
  });

  ipcMain.handle('plugins:marketInstall', async (_, id) => {
    if (!id) return { ok: false, error: '缺插件 id' };
    const origin = await getMainMarketOrigin();
    // 解析真实下载地址：先问市场，拿不到就用白名单拼默认地址
    let downloadUrl = origin + '/api/plugins/download/' + id + '.zip';
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      const res = await fetch(origin + '/api/plugins', { signal: controller.signal, cache: 'no-store' });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        const list = (data && Array.isArray(data.plugins)) ? data.plugins : [];
        const hit = list.find(p => p.id === id);
        if (hit && hit.downloadUrl) {
          downloadUrl = /^https?:/i.test(String(hit.downloadUrl)) ? hit.downloadUrl : origin + String(hit.downloadUrl);
        }
      }
    } catch (e) { /* 用默认地址 */ }
    const root = pluginsRootDir();
    const tmp = path.join(root, '_dl-' + id + '-' + Date.now() + '.zip');
    try {
      broadcastPluginProgress({ pluginId: id, phase: 'downloading', percent: 5, name: id });
      await downloadFile(downloadUrl, tmp);
      const size = fs.statSync(tmp).size;
      if (size < 1000) throw new Error('下载内容过小，疑似错误页');
      broadcastPluginProgress({ pluginId: id, phase: 'extracting', percent: 70, name: id });
      const extractDir = path.join(root, '_tmp-' + id + '-' + Date.now());
      fs.mkdirSync(extractDir, { recursive: true });
      await extractZip(tmp, extractDir);
      const md = findManifestDirRecursive(extractDir, 4);
      if (!md) throw new Error('压缩包内未找到 plugin.json');
      let manifest; try { manifest = JSON.parse(fs.readFileSync(path.join(md, 'plugin.json'), 'utf8')); } catch (e) { throw new Error('plugin.json 解析失败: ' + e.message); }
      if (!manifest || !manifest.id) throw new Error('plugin.json 缺 id');
      const dst = path.join(root, String(manifest.id));
      try { if (fs.existsSync(dst)) fs.rmSync(dst, { recursive: true, force: true }); } catch (e) {}
      copyDirRecursive(md, dst);
      try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch (e) {}
      broadcastPluginProgress({ pluginId: manifest.id, phase: 'done', percent: 100, name: manifest.name || manifest.id });
      notifyPluginsChanged({ added: [manifest.id] });
      return { ok: true, id: manifest.id, name: manifest.name || manifest.id, version: manifest.version || '', path: dst };
    } catch (e) {
      broadcastPluginProgress({ pluginId: id, phase: 'error', percent: 0, name: id, error: e.message });
      return { ok: false, error: e.message };
    } finally {
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
  });

  // ===== Python 解释器管理（参考基线 interpreters:* 简版：detect/list/setActive/runPython）=====
  async function probeCmd(cmd, args, timeoutMs) {
    return new Promise((resolve) => {
      const { spawn } = require('child_process');
      let p;
      try { p = spawn(cmd, args || ['--version'], { shell: true }); } catch (e) { resolve(null); return; }
      let out = '';
      p.stdout.on('data', d => out += d);
      p.stderr.on('data', d => out += d);
      const to = setTimeout(() => { try { p.kill(); } catch (e) {} resolve(out.trim() || null); }, timeoutMs || 4000);
      p.on('close', () => { clearTimeout(to); resolve(out.trim() || null); });
      p.on('error', () => { clearTimeout(to); resolve(null); });
    });
  }
  async function detectInterpreters() {
    const found = new Map();
    const py0 = await probeCmd('py -0p', [], 5000);
    if (py0) {
      for (const line of py0.split('\n')) {
        const m = line.match(/([A-Za-z]:\\[^*]*python[^ ]*\.exe)/i) || line.match(/(\/[^\s*]+python3?[^ ]*)/);
        if (m) { const p = m[1].trim(); if (!found.has(p)) found.set(p, { path: p, version: '' }); }
      }
    }
    const where = await probeCmd('where python', [], 4000);
    if (where) {
      for (const line of where.split('\n')) {
        const p = line.trim();
        if (p && /python[^ ]*\.exe$/i.test(p) && !found.has(p)) found.set(p, { path: p, version: '' });
      }
    }
    const arr = [...found.values()].slice(0, 12);
    for (const it of arr) {
      const v = await probeCmd('"' + it.path + '" --version', [], 5000);
      it.version = (v || '').split('\n')[0].trim();
    }
    return arr;
  }
  ipcMain.handle('interpreters:detect', async () => { try { return { success: true, interpreters: await detectInterpreters() }; } catch (e) { return { success: false, error: e.message }; } });
  ipcMain.handle('interpreters:list', () => ({ success: true, active: (config.interpreters || {}).active || '', list: (config.interpreters || {}).list || [] }));
  ipcMain.handle('interpreters:setActive', (_, opts) => {
    try {
      const p = String((opts && opts.path) || '').trim();
      if (!p) return { success: false, error: '需要 path' };
      config.interpreters = Object.assign({}, config.interpreters || {}, { active: p });
      saveConfig(config);
      return { success: true, active: p };
    } catch (e) { return { success: false, error: e.message }; }
  });
  ipcMain.handle('interpreters:runPython', async (_, opts) => {
    const py = String((opts && opts.python) || (config.interpreters || {}).active || 'python');
    const args = (opts && opts.args) || [];
    const cwd = (opts && opts.cwd) || '';
    try {
      return await new Promise((resolve) => {
        const { spawn } = require('child_process');
        // 路径可能含空格（shell:true 不自动加引号）→ 自拼命令行并包裹
        const cmdline = '"' + py + '" ' + args.map(a => /[\s"^&|<>]/.test(String(a)) ? '"' + String(a).replace(/"/g, '\\"') + '"' : a).join(' ');
        let p;
        try { p = spawn(cmdline, { shell: true, cwd: cwd || undefined }); } catch (e) { resolve({ success: false, error: e.message }); return; }
        let out = '', err = '';
        p.stdout.on('data', d => out += d);
        p.stderr.on('data', d => err += d);
        const to = setTimeout(() => { try { p.kill(); } catch (e) {} resolve({ success: true, output: (out + err).slice(-8000), timedOut: true }); }, 60000);
        p.on('close', (code) => { clearTimeout(to); resolve({ success: true, code, output: (out + err).slice(-8000) }); });
        p.on('error', (e) => { clearTimeout(to); resolve({ success: false, error: e.message }); });
      });
    } catch (e) { return { success: false, error: e.message }; }
  });
  ipcMain.handle('git:createBranch', async (_, cwd, branchName) => {
    const r = await runGit(cwd, ['checkout', '-b', branchName]);
    return { success: r.ok, error: r.stderr };
  });
  ipcMain.handle('git:unstage', async (_, cwd, paths) => {
    const args = ['reset', 'HEAD', ...(Array.isArray(paths) ? paths : [paths])];
    const r = await runGit(cwd, args);
    return { success: r.ok, error: r.stderr };
  });
  ipcMain.handle('git:discard', async (_, cwd, paths) => {
    const args = ['checkout', '--', ...(Array.isArray(paths) ? paths : [paths])];
    const r = await runGit(cwd, args);
    return { success: r.ok, error: r.stderr };
  });

  // ============ Git AI 增强（对齐参考基线 AI 提交信息 / 冲突解决 / PR 描述）============
  // 生成提交信息：优先 staged diff，无则 unstaged diff；附带最近提交风格
  async function buildCommitMessage(cwd) {
    let diff = '';
    const staged = await runGit(cwd, ['diff', '--cached', '--unified=3']);
    if (staged.ok && staged.stdout.trim()) diff = staged.stdout;
    else {
      const unstaged = await runGit(cwd, ['diff', '--unified=3']);
      diff = unstaged.ok ? unstaged.stdout : '';
    }
    if (!diff.trim()) throw new Error('没有可提交的变更（请先暂存或修改文件）');
    let trimmed = diff;
    const MAX = 6000;
    if (trimmed.length > MAX) trimmed = trimmed.slice(0, MAX) + '\n…(diff 已截断)';
    let recent = '';
    try {
      const rl = await runGit(cwd, ['log', '--oneline', '-n', '5']);
      if (rl.ok) recent = rl.stdout.trim();
    } catch (e) {}
    const messages = [
      { role: 'system', content: '你是资深工程师。根据 git diff 生成一条简洁、遵循 Conventional Commits 风格的提交信息（中文，第一行不超过 72 字，可含简短正文，不要任何额外解释、引号或代码围栏）。' },
      { role: 'user', content: '最近的提交风格参考：\n' + (recent || '(无)') + '\n\ngit diff：\n' + trimmed + '\n\n请直接输出提交信息：' }
    ];
    const msg = await callAiOnce(messages, { maxTokens: 300, temperature: 0.3 });
    return (msg || '').replace(/^["'`]+|["'`]+$/g, '').trim();
  }

  ipcMain.handle('git:aiCommitMessage', async (_, cwd) => {
    if (!cwd) return { success: false, error: '缺少 cwd' };
    try {
      const message = await buildCommitMessage(cwd);
      if (!message) return { success: false, message: '', error: 'AI 未返回提交信息' };
      return { success: true, message };
    } catch (e) { return { success: false, error: e.message }; }
  });

  ipcMain.handle('git:aiCommit', async (_, cwd) => {
    if (!cwd) return { success: false, error: '缺少 cwd' };
    try {
      const message = await buildCommitMessage(cwd);
      if (!message) return { success: false, message: '', error: 'AI 未返回提交信息' };
      // 先暂存全部改动（与「提交我的修改」预期一致；对齐参考基线 AI 提交）
      await runGit(cwd, ['add', '-A']);
      const r = await runGit(cwd, ['commit', '-m', message]);
      if (!r.ok) return { success: false, message, error: r.stderr || '提交失败（可能没有可提交的改动）' };
      return { success: true, message, stdout: r.stdout };
    } catch (e) { return { success: false, error: e.message }; }
  });

  // 未合并路径清单：git diff --diff-filter=U 为权威（覆盖 AA/DD 等无 U 列态），porcelain 作补集
  async function listUnmergedPaths(cwd) {
    const set = new Set();
    const zr = await runGit(cwd, ['-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U', '-z']);
    if (zr.ok) zr.stdout.split('\0').filter(Boolean).forEach(p => set.add(p.replace(/\\/g, '/')));
    const st = await runGit(cwd, ['status', '--porcelain', '-b']);
    if (st.ok) st.stdout.split('\n').filter(Boolean).forEach(l => {
      const xy = l.slice(0, 2);
      if (xy !== '##' && /[UAD]/.test(xy) && /U/.test(xy)) set.add(l.slice(3).trim().replace(/\\/g, '/'));
    });
    return Array.from(set).filter(Boolean);
  }

  // 变基/应用补丁期间 git 把 HEAD 挪到对方提交上，两侧身份是反的：此时 ours 是远端、theirs 才是用户自己。
  // 展示（解析）与写盘（解决）必须用同一个判定，否则用户点「我的」会得到对方的版本。
  async function sidesAreSwapped(cwd) {
    const op = await detectPendingOp(cwd);
    return !!op && (op.kind === 'rebase' || op.kind === 'am');
  }

  // 列出当前工作区冲突文件与冲突块数（对齐参考基线 在源代码管理面板渲染冲突区块）
  ipcMain.handle('git:listConflicts', async (_, cwd) => {
    if (!cwd) return { success: false, error: '缺少 cwd' };
    try {
      const paths_ = await listUnmergedPaths(cwd);
      const swapSides = await sidesAreSwapped(cwd);
      const conflicts = paths_.map(rel => {
        let hunks = 0;
        try { const content = fs.readFileSync(path.join(cwd, rel), 'utf8'); hunks = (content.match(/^<{7}/gm) || []).length; } catch (e) {}
        return { path: rel, hunks };
      });
      return { success: true, conflicts, swapSides };
    } catch (e) { return { success: false, error: e.message }; }
  });

  // 逐处把冲突交给 AI 解决后写回并暂存（onlyRel 只解决指定文件，对齐参考基线 逐文件 AI 合并）
  // 安全闸：畸形区域不猜、模型输出仍含标记不写盘、写盘后二次复检，绝不把冲突标记当成代码提交进去
  ipcMain.handle('git:aiResolveConflicts', async (_, cwd, onlyRel) => {
    if (!cwd) return { success: false, error: '缺少 cwd' };
    try {
      let conflicted = await listUnmergedPaths(cwd);
      if (onlyRel) {
        const want = String(onlyRel).replace(/\\/g, '/');
        conflicted = conflicted.filter(p => p === want);
        if (!conflicted.length) return { success: false, error: '该文件当前不是未合并状态：' + onlyRel };
      }
      if (!conflicted.length) return { success: true, resolved: 0, message: '没有检测到冲突文件' };
      const swapSides = await sidesAreSwapped(cwd);
      const report = [];
      let resolvedCount = 0;
      for (const rel of conflicted) {
        const full = path.join(cwd, rel);
        if (!fs.existsSync(full)) { report.push('✗ ' + rel + ': 文件不存在'); continue; }
        let content;
        try { content = fs.readFileSync(full, 'utf8'); } catch (e) { report.push('✗ ' + rel + ': 读取失败'); continue; }
        const parsed = conflictMarkers.parseConflictMarkers(content, { swapSides });
        if (parsed.malformed) { report.push('✗ ' + rel + ': 冲突标记不成对（畸形），未改动文件，请手工处理'); continue; }
        if (!parsed.regions.length) { report.push('✗ ' + rel + ': 有未合并状态但找不到冲突区域，未改动文件'); continue; }
        const picks = [];
        let bad = null;
        for (const r of parsed.regions) {
          const prompt = '下面是同一个文件里的一处合并冲突。请输出这一处的最终正确内容（保留双方都需要的改动，不要带任何冲突标记）。只输出解决后的代码，不要解释、不要代码围栏。\n\n'
            + '【用户侧（你的改动）】\n' + (r.ours.lines.join('\n') || '(空)') + '\n\n'
            + (r.base ? '【共同基线（diff3，仅参考，不要直接输出）】\n' + r.base.lines.join('\n') + '\n\n' : '')
            + '【对方侧（传入的改动）】\n' + (r.theirs.lines.join('\n') || '(空)');
          const ai = await callAiOnce([
            { role: 'system', content: '你是资深工程师，负责合并 git 冲突并给出最终内容。' },
            { role: 'user', content: prompt }
          ], { maxTokens: 2048, temperature: 0.1 });
          const cleaned = String(ai || '').replace(/^```[a-zA-Z0-9_+-]*\n?/, '').replace(/```\s*$/, '').trim();
          if (!cleaned) { bad = '模型未给出内容'; break; }
          if (conflictMarkers.hasConflictMarkers(cleaned)) { bad = '模型输出仍含冲突标记'; break; }
          picks.push(cleaned);
        }
        if (bad) { report.push('✗ ' + rel + '：' + bad + '，未改动文件'); continue; }
        let resolvedText;
        try { resolvedText = conflictMarkers.resolveConflicts(content, picks, { swapSides }); }
        catch (e) { report.push('✗ ' + rel + '：' + e.message + '，未改动文件'); continue; }
        if (conflictMarkers.hasConflictMarkers(resolvedText)) { report.push('✗ ' + rel + ': 解决结果仍含标记，未写盘'); continue; }
        try { fs.writeFileSync(full, resolvedText, 'utf8'); } catch (e) { report.push('✗ ' + rel + ': 写盘失败 ' + e.message); continue; }
        await runGit(cwd, ['add', rel]);
        resolvedCount++;
        report.push('✓ ' + rel + ': 已解决 ' + parsed.regions.length + ' 处并暂存');
      }
      return { success: true, resolved: resolvedCount, total: conflicted.length, swapSides, report: report.join('\n'), message: resolvedCount ? '' : report.join('\n') };
    } catch (e) { return { success: false, error: e.message }; }
  });

  // 生成 PR 标题 + 描述，对比 base 分支
  ipcMain.handle('git:aiPrDescription', async (_, cwd) => {
    if (!cwd) return { success: false, error: '缺少 cwd' };
    try {
      let base = null;
      const remotes = await runGit(cwd, ['remote']);
      const hasOrigin = remotes.ok && /origin/.test(remotes.stdout);
      const candidates = hasOrigin ? ['origin/main', 'origin/master', 'main', 'master'] : ['main', 'master'];
      for (const c of candidates) {
        const rr = await runGit(cwd, ['rev-parse', '--verify', c]);
        if (rr.ok && rr.stdout.trim()) { base = c; break; }
      }
      let diff = '';
      if (base) {
        const d = await runGit(cwd, ['diff', base + '...HEAD', '--unified=3']);
        diff = d.ok ? d.stdout : '';
      }
      if (!diff.trim()) {
        const d2 = await runGit(cwd, ['diff', 'HEAD', '--unified=3']);
        diff = d2.ok ? d2.stdout : '';
      }
      if (!diff.trim()) return { success: false, error: '没有可生成 PR 描述的变更' };
      let trimmed = diff;
      if (trimmed.length > 6000) trimmed = trimmed.slice(0, 6000) + '\n…(diff 已截断)';
      const logr = await runGit(cwd, ['log', '--oneline', '-n', '20']);
      const log = logr.ok ? logr.stdout.trim() : '';
      const out = await callAiOnce([
        { role: 'system', content: '你是资深工程师。根据 git diff 生成 Pull Request 的标题（一行不超过 72 字）与描述（中文，分点说明改动目的与内容）。用分隔符分开标题和描述：先标题，然后一行 "===BODY==="，再描述。不要任何额外解释或代码围栏。' },
        { role: 'user', content: '对比基准: ' + (base || '(HEAD)') + '\n提交历史:\n' + log + '\n\ndiff:\n' + trimmed + '\n\n请输出 PR 标题与描述：' }
      ], { maxTokens: 1024, temperature: 0.3 });
      const text = (out || '').trim();
      const sep = text.indexOf('===BODY===');
      let title = '', body = '';
      if (sep >= 0) { title = text.slice(0, sep).trim(); body = text.slice(sep + '===BODY==='.length).trim(); }
      else { title = text.split('\n')[0].trim(); body = text; }
      title = title.replace(/^#+\s*/, '').replace(/^["'`]+|["'`]+$/g, '');
      if (!title) return { success: false, error: 'AI 未返回有效 PR 描述' };
      return { success: true, title, body, base };
    } catch (e) { return { success: false, error: e.message }; }
  });

  // ============ 工具自动下载（clangd 等，不打包进安装包，首次用时拉）============
  const TOOLS_DIR = path.join(app.getPath('userData'), 'tools');
  const CLANGD_DIR = path.join(TOOLS_DIR, 'clangd');
  const CLANGD_EXE = path.join(CLANGD_DIR, 'bin', 'clangd.exe');

  function downloadFile(url, dest, redirects = 5) {
    return new Promise((resolve, reject) => {
      const follow = (u) => {
        https.get(u, { headers: { 'User-Agent': 'BubaiCode' } }, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            if (redirects <= 0) return reject(new Error('too many redirects'));
            return follow(res.headers.location);
          }
          if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          const ws = fs.createWriteStream(dest);
          res.pipe(ws);
          ws.on('finish', () => ws.close(() => resolve(dest)));
          ws.on('error', reject);
        }).on('error', reject);
      };
      follow(url);
    });
  }

  function extractZip(zipPath, destDir) {
    // 用PowerShell Expand-Archive
    return new Promise((resolve, reject) => {
      execFile('powershell', ['-NoProfile', '-Command', `Expand-Archive -Path '${zipPath}' -DestinationPath '${destDir}' -Force`],
        { encoding: 'utf8', timeout: 120000 }, (err) => err ? reject(err) : resolve());
    });
  }

  ipcMain.handle('tools:ensure-clangd', async () => {
    if (fs.existsSync(CLANGD_EXE)) return { success: true, path: CLANGD_EXE, cached: true };
    const mirrors = [
      'https://github.com/clangd/clangd/releases/download/22.1.6/clangd-windows-22.1.6.zip',
      'https://ghproxy.net/https://github.com/clangd/clangd/releases/download/22.1.6/clangd-windows-22.1.6.zip',
      'https://mirror.ghproxy.com/https://github.com/clangd/clangd/releases/download/22.1.6/clangd-windows-22.1.6.zip'
    ];
    const zipPath = path.join(TOOLS_DIR, 'clangd.zip');
    let lastErr = null;
    for (const url of mirrors) {
      try {
        console.log('[clangd] trying', url);
        await downloadFile(url, zipPath);
        const sz = fs.statSync(zipPath).size;
        if (sz < 1000000) throw new Error('download too small (' + sz + ' bytes), likely error page');
        await extractZip(zipPath, CLANGD_DIR);
        // clangd zip 解压后是 clangd_18.1.8/bin/clangd.exe，需要铺平
        const subDir = fs.readdirSync(CLANGD_DIR).find(f => f.startsWith('clangd'));
        if (subDir) {
          const src = path.join(CLANGD_DIR, subDir);
          fs.cpSync(src, CLANGD_DIR, { recursive: true });
          fs.rmSync(src, { recursive: true, force: true });
        }
        fs.unlinkSync(zipPath);
        if (fs.existsSync(CLANGD_EXE)) return { success: true, path: CLANGD_EXE, cached: false };
        throw new Error('解压后找不到 clangd.exe');
      } catch (e) { lastErr = e; console.warn('[clangd] mirror failed:', e.message); }
    }
    return { success: false, error: '所有镜像都失败: ' + (lastErr && lastErr.message) };
  });

  // ============ AI 对话（OpenAI 兼容 API：DeepSeek / 本地 llama 引擎 / Ollama / 自定义）============

  // ============ 文件系统检查点 + 回滚（借鉴 Hermes Agent）============
  const CHECKPOINT_DIR = path.join(USER_DATA_PATH, 'checkpoints');
  function ensureCheckpointDir() { fs.mkdirSync(CHECKPOINT_DIR, { recursive: true }); }
  function snapshotFile(filePath) {
    if (!fs.existsSync(filePath)) return null;
    ensureCheckpointDir();
    const ts = Date.now();
    const hash = require('crypto').createHash('md5').update(filePath).digest('hex').slice(0, 8);
    const cpPath = path.join(CHECKPOINT_DIR, ts + '_' + hash + '.json');
    const content = fs.readFileSync(filePath, 'utf8');
    fs.writeFileSync(cpPath, JSON.stringify({ filePath, content, timestamp: ts }), 'utf8');
    return cpPath;
  }
  ipcMain.handle('checkpoint:list', () => {
    if (!fs.existsSync(CHECKPOINT_DIR)) return [];
    return fs.readdirSync(CHECKPOINT_DIR).filter(f => f.endsWith('.json')).map(f => {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(CHECKPOINT_DIR, f), 'utf8'));
        return { file: f, filePath: d.filePath, timestamp: d.timestamp };
      } catch (e) { return null; }
    }).filter(Boolean).sort((a, b) => b.timestamp - a.timestamp).slice(0, 50);
  });
  ipcMain.handle('checkpoint:rollback', (_, cpFile) => {
    try {
      const p = path.join(CHECKPOINT_DIR, cpFile);
      if (!fs.existsSync(p)) return { success: false, error: '检查点不存在' };
      const d = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (!fs.existsSync(path.dirname(d.filePath))) fs.mkdirSync(path.dirname(d.filePath), { recursive: true });
      fs.writeFileSync(d.filePath, d.content, 'utf8');
      return { success: true, filePath: d.filePath, timestamp: d.timestamp };
    } catch (e) { return { success: false, error: e.message }; }
  });
  ipcMain.handle('checkpoint:clearOld', (_, keep) => {
    keep = keep || 50;
    if (!fs.existsSync(CHECKPOINT_DIR)) return { success: true };
    const files = fs.readdirSync(CHECKPOINT_DIR).filter(f => f.endsWith('.json'));
    files.sort();
    const toDelete = files.slice(0, Math.max(0, files.length - keep));
    toDelete.forEach(f => { try { fs.unlinkSync(path.join(CHECKPOINT_DIR, f)); } catch (e) {} });
    return { success: true, deleted: toDelete.length };
  });

  // 2026-10-14 错误信息脱敏：抹除 API Key / sk- 令牌 / Bearer 凭证 / 长令牌 / 邮箱，并截断到 500 字，
  // 防止敏感信息进入前端 UI 或日志（最小暴露原则）。
  function redactError(msg) {
    if (msg == null) return msg;
    let s = String(msg);
    s = s.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***');
    s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***');
    s = s.replace(/\b[A-Za-z0-9_-]{24,}\b/g, (m) => m.slice(0, 4) + '***' + m.slice(-2));
    s = s.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '***@***');
    return s.slice(0, 500);
  }

  // 2026-10-14 思考档位 → 厂商 reasoning 参数映射（云推理模型）。
  // renderer 存 ai.thinkingLevel（fast/light/standard/deep，对应 effort: disabled/low/high/max），
  // 按 provider 归一化为对应厂商字段。默认 standard 对非特殊厂商返回 {reasoning_effort:'high'}。
  const THINKING_LEVEL_EFFORT = { fast: 'disabled', light: 'low', standard: 'high', deep: 'max' };
  function buildThinkingParams(provider, level) {
    const effort = THINKING_LEVEL_EFFORT[level];
    if (!effort || effort === 'disabled') return {};
    const p = String(provider || '').toLowerCase();
    if (p.includes('claude') || p.includes('anthropic')) return { thinking: { type: 'enabled' } };
    if (p.includes('doubao')) return { reasoning_split: true };
    // OpenAI 系 / deepseek / qwen / minimax / kimi / zhipu / openai / custom：reasoning_effort
    return { reasoning_effort: effort === 'max' ? 'high' : effort };
  }

  // AI provider 注册表（单一数据源，参考基线 provider-registry）
  // 合并：内置(builtin) + 用户自定义(config.ai.customProviders) + 未来云端；派生旧版 AI_PROVIDERS 形状
  const providerRegistry = require('../packages/engine/provider-registry');
  function refreshProvidersFromConfig() {
    const ai = (config && config.ai) || {};
    providerRegistry.setCustom((ai.customProviders || []).map((p) => Object.assign({}, p)));
    if (ai.providerEnabled) {
      for (const [id, en] of Object.entries(ai.providerEnabled)) providerRegistry.setOverride(id, { enabled: !!en });
    }
  }
  refreshProvidersFromConfig();
  function buildAiProviders() { return providerRegistry.toAiProviders(); }
  let AI_PROVIDERS = buildAiProviders();
  // 网关取址的唯一口径：先过出站安全闸（https 或本机），再去尾斜杠。
  // 空值沿用内置网关地址，行为与改前一致；填了 http://  LAN 地址则拒发，不带 token 出门。
  const gwEndpoint = (raw) => netGuard.guardEndpoint(raw || AI_PROVIDERS.gateway.baseURL, '账号 API 地址');

  // 网关可用模型。旧版把白名单硬编码成 ['qwen3-8b']，任何其它模型（含用户显式选的
  // DeepSeek PRO）都被 normalizeGwModel 静默替换成 qwen3-8b，用户以为在用付费模型、
  // 实际走免费模型且毫不知情（2026-11-14 实机确认）。
  // 现在改为从网关 /api/models 动态拉取「available:true」的 id，带 60s 缓存；
  // 拉取失败时回退到内置的 GW_FALLBACK_MODEL，保证离线/网关异常时仍可用。
  const GW_FALLBACK_MODEL = 'qwen3-8b';
  const GW_MODEL_POOL_TTL = 60 * 1000;
  // 缓存完整模型池（含 available:false 项），一次请求同时支撑「可用列表」与「显式不可用判定」。
  let gwModelPool = { models: [{ id: GW_FALLBACK_MODEL, name: GW_FALLBACK_MODEL, available: true }], at: 0, ok: false };
  async function getGatewayModelPool(baseURL) {
    if (gwModelPool.ok && Date.now() - gwModelPool.at < GW_MODEL_POOL_TTL) return gwModelPool;
    try {
      const gwBase = String(baseURL || AI_PROVIDERS.gateway.baseURL || 'https://bluebubai.work').replace(/\/$/, '');
      const res = await net.fetch(gwBase + '/api/models');
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        const models = (Array.isArray(data.models) ? data.models : [])
          .filter(m => m && m.id).map(m => ({ id: String(m.id), name: String(m.name || m.id), available: m.available === true }));
        if (models.length && models.some(m => m.available)) {
          gwModelPool = { models, at: Date.now(), ok: true };
          return gwModelPool;
        }
      }
    } catch (e) { /* 拉取失败：沿用缓存或回退 */ }
    if (!gwModelPool.ok) gwModelPool.at = Date.now(); // 避免每次请求都重试失败的拉取
    return gwModelPool;
  }
  const gwUsableIds = (pool) => (pool.models || []).filter(m => m.available).map(m => m.id);
  // 同步矫正：用于流式/回退等不便 await 的路径，基于最近一次池快照。
  const normalizeGwModel = (m) => {
    const ids = gwUsableIds(gwModelPool);
    return ids.includes(m) ? m : (ids[0] || GW_FALLBACK_MODEL);
  };
  // 显式指定的模型若存在于模型池但被标记不可用 → 返回明确错误，不再静默降级。
  // 未知 / 旧配置残留的 id 仍走矫正（避免历史配置导致 404 无响应）。
  async function checkExplicitGwModel(requested, baseURL) {
    if (!requested) return null;
    const pool = await getGatewayModelPool(baseURL);
    const usable = gwUsableIds(pool);
    if (usable.includes(requested)) return null;
    const hit = (pool.models || []).find(m => m.id === requested);
    if (hit && hit.available === false) {
      return { success: false, unavailableModel: requested, availableModels: usable.join('、'),
        error: `模型「${hit.name}」当前未开放（网关标记不可用）。请改用：${usable.join('、') || '无可用模型'}` };
    }
    return null;
  }

  // 2026-11-14：本地模型默认优选 7B。qwen2.5-coder-3b 太小，对本 app 的本地 GBNF 工具决策格式
  // 常产出畸形输出（如 {"":}），用户看到乱码而非真实答案；其专用 LoRA 修正也未必生效。
  // 故本地通道一律把 3B 重定向到 7B，保证默认/自动选用的本地模型可用。
  const LOCAL_WEAK_MODEL = 'qwen2.5-coder-3b-instruct-q4_k_m.gguf';
  const LOCAL_PREFERRED_MODEL = 'qwen2.5-coder-7b-instruct-q4_k_m.gguf';
  function resolveModel(model, aiCfg, provider) {
    let m = model || (aiCfg && aiCfg.model) || (provider && provider.defaultModel) || '';
    if (provider && provider.type === 'local' && m === LOCAL_WEAK_MODEL) {
      m = LOCAL_PREFERRED_MODEL;
    }
    return m;
  }

  // 网关一次性对话（非流式 /api/chat）。用途：本地来源（ollama/local/custom）连不上时，
  // 若用户已登录（有网关 token）则回退云端，避免直接把 net::ERR_CONNECTION_REFUSED 抛给用户。
  async function gatewayChatOnce(aiCfg, { messages, temperature = 0.7, model }) {
    const candidates = gatewayAuthCandidates(aiCfg);
    if (!candidates.length) return { ok: false, error: 'not logged in, please login in settings' };
    const gwModel = normalizeGwModel(model || aiCfg.model);
    let resp = null, lastErr = '';
    for (const c of candidates) {
      const cUrl = gwEndpoint(c.url) + '/api/chat';
      try {
        resp = await fetchWithBackoff(
          () => net.fetch(cUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + c.token },
            body: JSON.stringify({ model: gwModel, messages, temperature })
          }),
          { label: '网关回退' }
        );
      } catch (e) { lastErr = e.message || String(e); resp = null; continue; }
      if (resp.status !== 401) break;
    }
    if (!resp) return { ok: false, error: lastErr || '网关不可达' };
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return {
        ok: false, status: resp.status,
        error: data.error || ('网关返回 ' + resp.status),
        creditsInsufficient: resp.status === 402,
        needReauth: resp.status === 401,
      };
    }
    return {
      ok: true, content: data.content || '', creditsLeft: data.creditsLeft,
      dailyRemaining: data.dailyRemaining, cost: data.cost, totalTokens: data.totalTokens, model: gwModel,
    };
  }

  // 兼容历史配置的 baseURL/baseUrl 大小写字段（旧版 UI 写入 ai.baseUrl，新版读 ai.baseURL）。
  // 优先大写 baseURL；为空时回退小写 baseUrl；custom provider 下 baseUrl 指向本地 127.0.0.1 优先。
  function resolveAiBaseURL(aiCfg) {
    if (!aiCfg) return '';
    const upper = aiCfg.baseURL || '';
    const lower = aiCfg.baseUrl || '';
    if (aiCfg.provider === 'custom') {
      // custom 场景：本地端点（127.0.0.1/localhost）优先采用小写字段，云端官方地址按大写处理
      if (lower && /^(http:\/\/)?(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(lower)) return lower;
      return upper || lower;
    }
    return upper || lower;
  }

  ipcMain.handle('ai:chat', async (_, options) => {
    const { messages, model, temperature = 0.7, maxTokens = 4096 } = options || {};
    const aiCfg = config.ai || {};
    // 2026-12-02：必须登录才可用（本地模型也拦），main 进程兜底
    if (!requireLoginForAI(aiCfg)) return AI_LOGIN_REQUIRED;
    const provider = AI_PROVIDERS[aiCfg.provider] || AI_PROVIDERS.deepseek;
    // 网关地址：用户设置 > 内置凭据里的地址 > 默认地址
    const gwBuiltinUrl = (aiCfg.provider === 'gateway') ? AI_PROVIDERS.gateway.baseURL : '';
    const baseURL = (aiCfg.provider === 'gateway' && (aiCfg.gatewayUrl || gwBuiltinUrl))
      ? (aiCfg.gatewayUrl || gwBuiltinUrl)
      : (resolveAiBaseURL(aiCfg) || provider.baseURL);
    const useModel = resolveModel(model, aiCfg, provider);
    const apiKey = aiCfg.apiKey || '';

    if (!baseURL) {
      return { success: false, error: '未配置 API baseURL，请在设置中配置' };
    }
    // 出站安全闸：密钥/token 绝不走明文 http（本机端点除外）
    {
      const epMsg = insecureEndpoint(baseURL, aiCfg.provider === 'gateway' ? '账号 API 地址' : 'API 地址');
      if (epMsg) return { success: false, error: epMsg };
    }
    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return { success: false, error: '消息为空' };
    }

    try {
      // ===== 网关模式（用户登录后积分扣费）=====
      if (aiCfg.provider === 'gateway') {
        // 云端凭据仅用户自己的登录 token；未登录或 token 过期则直接失败，不回退任何内置兜底。
        const candidates = gatewayAuthCandidates(aiCfg);
        if (!candidates.length) return { success: false, error: 'not logged in, please login in settings' };
        // 2026-11-14：显式指定不可用模型时明确拒绝，避免用户选了 DeepSeek PRO
        // 却静默走 qwen3-8b（旧行为）。仅当调用方传了 model 才校验；
        // 配置里残留的旧 id 仍由 normalizeGwModel 矫正，保证历史配置可用。
        if (model) {
          const rejected = await checkExplicitGwModel(String(model), baseURL);
          if (rejected) return rejected;
        }
        await getGatewayModelPool(baseURL); // 刷新动态池，供下方同步矫正使用
        const gwModel = normalizeGwModel(useModel); // 矫正旧配置残留的不可用模型（基于动态池）
        if (gwModel !== useModel) console.warn(`[ai:chat] 网关模型 ${useModel} 不可用，已改用 ${gwModel}`);
        let gwResp = null, gwData = {}, triedKind = null;
        for (const c of candidates) {
          const cUrl = gwEndpoint(c.url) + '/api/chat';
          triedKind = c.kind;
          gwResp = await fetchWithBackoff(
            () => net.fetch(cUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + c.token },
              body: JSON.stringify({ model: gwModel, messages, temperature })
            }),
            { label: 'ai:chat 网关非流式' }
          );
          if (gwResp.status !== 401) break; // 401 才试下一个候选
        }
        gwData = await gwResp.json().catch(() => ({}));
        if (!gwResp.ok) {
          if (gwResp.status === 402) {
            return { success: false, error: gwData.error || '积分不足', creditsInsufficient: true, creditsLeft: gwData.creditsLeft };
          }
          if (gwResp.status === 401) {
            // 所有候选都 401 → 区分原因给用户清晰提示
            const msg = triedKind === 'user'
              ? '登录已过期或未登录，请在设置中重新登录'
              : '云端后端 API Key 无效或未配置，请在「设置 → 云端后端」检查';
            return { success: false, error: msg, needReauth: triedKind === 'user' };
          }
          return { success: false, error: `网关返回 ${gwResp.status}: ${(gwData.error || '')}` };
        }
        return { success: true, content: gwData.content || '', creditsLeft: gwData.creditsLeft, dailyRemaining: gwData.dailyRemaining, cost: gwData.cost, totalTokens: gwData.totalTokens, model: gwModel, gateway: true };
      }

      // ===== 参考基线 对齐：Anthropic (/v1/messages) 协议分支 =====
      // provider.type 是唯一新增的「协议类型」概念（registry 一直产出但此前无人读取）；
      // 只有 type==='claude' 才走这里，其余 provider 行为逐字不变。
      if (provider && provider.type === 'claude') {
        try {
          const AP = require('../packages/engine/anthropic-protocol.cjs');
          const aUrl = AP.buildAnthropicUrl(baseURL);
          const aHeaders = AP.toAnthropicHeaders(apiKey);
          const aBody = AP.toAnthropicBody({
            messages, model: useModel, maxTokens: maxTokens, temperature: temperature,
          });
          const aResp = await fetchWithBackoff(
            () => net.fetch(aUrl, {
              method: 'POST', headers: aHeaders, body: JSON.stringify(aBody),
            }),
            { label: 'ai:chat Anthropic' }
          );
          const aJson = await aResp.json().catch(() => ({}));
          if (!aResp.ok) {
            const msg = (aJson && aJson.error && aJson.error.message) || ('Anthropic 返回 ' + aResp.status);
            return { success: false, error: msg };
          }
          const parsed = AP.parseAnthropicResponse(aJson);
          return {
            success: true, content: parsed.content, toolCalls: parsed.toolCalls,
            usage: parsed.usage, model: useModel,
          };
        } catch (e) {
          return { success: false, error: 'Anthropic 调用失败：' + (e.message || String(e)) };
        }
      }

      const url = baseURL.replace(/\/$/, '') + '/chat/completions';
      // 本地引擎：先确认引擎加载的就是本次请求的模型。
      // llama-server 忽略 model 字段，若引擎还跑着别的模型就会「答非所问」（静默降级）。
      if (aiCfg.provider === 'local') {
        const ensured = await ensureEngineServesModel(useModel);
        if (!ensured.ok) return { success: false, error: ensured.error };
      }
      // 云推理模型思考档位：仅当显式配置 thinkingParams 才附加，默认空 → 零回归
      const thinkingExtra = (aiCfg.thinkingParams && typeof aiCfg.thinkingParams === 'object' && Object.keys(aiCfg.thinkingParams).length)
        ? aiCfg.thinkingParams
        : buildThinkingParams(aiCfg.provider, aiCfg.thinkingLevel);
      const bodyObj = {
        model: useModel,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: false,
        ...(thinkingExtra && Object.keys(thinkingExtra).length ? thinkingExtra : {})
      };

      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;

      let response = await fetchWithBackoff(
        () => net.fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(bodyObj)
        }),
        { label: 'ai:chat 非流式' }
      );

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        return { success: false, error: `API 返回 ${response.status}: ${redactError(errText)}` };
      }

      let data = await response.json();
      let content = data?.choices?.[0]?.message?.content || '';
      // 思考模型（Qwen3.5 等）在非流式通道里可能把整段思考写进 reasoning_content，
      // 而这里只取 content → 正文为空（工作流节点会拿到空结果）。
      // 与流式路径一致：正文为空就关掉思考重试一次，保证一定有正文。
      if (aiCfg.provider === 'local' && !String(content).trim()) {
        const retryBody = Object.assign({}, bodyObj, { chat_template_kwargs: { enable_thinking: false } });
        try {
          const r2 = await net.fetch(url, { method: 'POST', headers, body: JSON.stringify(retryBody) });
          if (r2.ok) {
            const d2 = await r2.json();
            const c2 = d2?.choices?.[0]?.message?.content || '';
            if (String(c2).trim()) { content = c2; data = d2; }
          }
        } catch (e2) { /* 保留原结果 */ }
      }
      const usage = data?.usage || {};
      return { success: true, content, usage, model: useModel };
    } catch (e) {
      // 本地来源（ollama/local/custom）不可用：已登录则回退云端网关，避免直接抛连接失败
      if (aiCfg.provider !== 'gateway' && gatewayAvailable(aiCfg)) {
        try {
          const gw = await gatewayChatOnce(aiCfg, { messages, temperature, model: useModel });
          if (gw.ok) {
            console.warn('[ai:chat] 本地来源不可用，已回退云端网关:', e.message);
            return {
              success: true, content: gw.content, creditsLeft: gw.creditsLeft,
              dailyRemaining: gw.dailyRemaining, cost: gw.cost, totalTokens: gw.totalTokens,
              model: gw.model, gateway: true, fallbackFrom: aiCfg.provider,
            };
          }
          if (gw.creditsInsufficient) return { success: false, error: gw.error || '积分不足', creditsInsufficient: true };
          if (gw.needReauth) return { success: false, error: gw.error, needReauth: true };
        } catch (e2) { /* 回退失败：保留原始错误 */ }
      }
      return { success: false, error: 'AI 请求失败: ' + redactError(e.message || String(e)) };
    }
  });

  // ============ AI 流式对话（SSE + 真 function calling）===========
  // 通过 ai:stream 事件推送执行过程：delta / tool_calls / usage / done / error
  const activeAiStreams = new Map();
  // 2026-09-15：每 runId 一个 AbortController，cancel/看门狗回退时真发 fetch，
  // 否则 llama-server 旧请求还占着 slot，新请求又进来，GPU 并发跑满 → 客户端崩
  const activeAiControllers = new Map();

  // 解析 OpenAI 兼容 SSE 流
  // 解析 OpenAI 兼容 SSE 流（保留 event: 行，供网关 credits/error 事件透传）
  async function* parseSSEStream(body) {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let pendingEvent = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of chunk.split('\n')) {
            const trimmed = line.trim();
            if (trimmed.startsWith('event:')) {
              pendingEvent = trimmed.slice(6).trim();
              continue;
            }
            if (!trimmed.startsWith('data:')) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === '[DONE]') { pendingEvent = ''; continue; }
            try {
              const obj = JSON.parse(payload);
              if (pendingEvent) { obj._event = pendingEvent; pendingEvent = ''; }
              yield obj;
            } catch (e) { /* 忽略坏行 */ }
          }
        }
      }
    } finally {
      try { reader.releaseLock(); } catch (e) {}
    }
  }

  // ===== Phase1：本地模型 GBNF 约束工具决策轮（借鉴 DeepInfer 约束解码）=====
  // 实测（内置 llama-server 0.4.0-dev + RTX 5060 Ti，2026-10-21）：
  //   grammar 非流式 9/9 全部合法 JSON；response_format=json_object 成功也输出 ```json 围巾且流式偶发 socket hang up；
  //   原生 tools API 直接打挂连接。故仅 local + 有工具 + 开关允许时，先用「非流式 + GBNF」做一次工具决策；
  //   选到工具 → 回传 tool_calls 事件；选 none / 超时 / 解析失败 → 落回原有流式无约束路径（零回归）。
  function localToolGrammarEnabled(aiCfg) {
    const v = aiCfg && aiCfg.localToolGrammar;
    if (v === true || v === 'on') return true;
    if (v === false || v === 'off') return false;
    // 自动：7B/9B/14B+ 默认开；1.5B/3B 默认关（learnings：3B 工具循环局限）；未知大小保守关闭
    const m = String((aiCfg && aiCfg.model) || '').toLowerCase();
    if (/(^|[^0-9a-z])(1\.5b|3b)([^0-9a-z]|$)/.test(m)) return false;
    return /(^|[^0-9a-z])(7b|9b|14b|32b|70b)([^0-9a-z]|$)/.test(m);
  }

  // 由工具清单生成 GBNF：{"tool":<工具名枚举>,"arguments":<通用 JSON 对象>}
  // arguments 用通用 JSON 语法（含字符串转义），无需逐工具生成 schema；"none" 表示不需要工具。
  function buildToolGbnf(toolNames) {
    // 注意：GBNF 字符串字面量 "x" 表示无引号的 x；JSON 里的 "read_file" 必须写成 "\"read_file\""（内嵌引号），
    // 否则拼出的 JSON 缺引号 → 非法 → 模型只能退到 "none"（2026-10-21 实测教训）。
    const alts = toolNames.map(n => `"\\"${n}\\""`).join(' | ');
    return [
      'root ::= "{" ws "\\"tool\\"" ws ":" ws tool ws "," ws "\\"arguments\\"" ws ":" ws obj ws "}"',
      `tool ::= "\\"none\\"" | ${alts}`,
      'obj ::= "{" ws (pair (ws "," ws pair)*)? ws "}"',
      'pair ::= "\\"" key "\\"" ws ":" ws value',
      'key ::= [a-zA-Z0-9_]+',
      'value ::= string | number | boolean | obj | arr | "null"',
      'string ::= "\\"" chars "\\""',
      'chars ::= (esc | [^"\\\\])*',
      'esc ::= "\\\\" .',
      'number ::= [0-9]+ ("." [0-9]+)?',
      'boolean ::= "true" | "false"',
      'arr ::= "[" ws (value (ws "," ws value)*)? ws "]"',
      'ws ::= [ \\t\\n\\r]*'
    ].join('\n');
  }

  // 非流式 + GBNF 工具决策。返回 { toolCalls: [{id,name,arguments}] } 或 null（none/失败，调用方落回原路径）。
  async function toolDecisionWithGrammar({ messages, tools, model, baseURL, maxTokens }) {
    const names = [...new Set((tools || [])
      .map(t => (t && t.function && t.function.name) || '')
      .filter(n => /^[a-z0-9_]+$/i.test(n)))];
    if (!names.length) return null;
    const grammar = buildToolGbnf(names);
    const decisionMessages = (messages || []).concat([{
      role: 'system',
      content: '【工具决策】现在只决定是否调用工具：按 {"tool":"工具名","arguments":{...}} 输出；不需要工具时输出 {"tool":"none","arguments":{}}。不要输出任何其他内容。'
    }]);
    const url = String(baseURL || '').replace(/\/$/, '') + '/chat/completions';
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch (e) {} }, 60000);
    try {
      const resp = await net.fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: decisionMessages,
          temperature: 0.1,
          max_tokens: maxTokens || 4096,
          stream: false,
          grammar,
          chat_template_kwargs: { enable_thinking: false }
        }),
        signal: controller.signal
      });
      if (!resp.ok) return null;
      const data = await resp.json().catch(() => null);
      const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (!content) return null;
      const parsed = JSON.parse(String(content).trim());
      if (!parsed || typeof parsed !== 'object' || parsed.tool === 'none' || !names.includes(parsed.tool)) return null;
      const args = (parsed.arguments && typeof parsed.arguments === 'object' && !Array.isArray(parsed.arguments)) ? parsed.arguments : {};
      return { toolCalls: [{ id: 'call_grammar_' + Date.now().toString(36), name: parsed.tool, arguments: args }] };
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  // 单轮流式调用（支持 tools / function calling，失败自动回退非流式）
  async function streamChatCompletion(sender, runId, { messages, model, temperature, maxTokens, tools, aiCfg }) {
    const provider = AI_PROVIDERS[aiCfg.provider] || AI_PROVIDERS.deepseek;
    const baseURL = (aiCfg.provider === 'gateway' && aiCfg.gatewayUrl) ? aiCfg.gatewayUrl : (resolveAiBaseURL(aiCfg) || provider.baseURL);
    // 出站安全闸：抛错即由 ai:chatStream 的 catch 转成流错误事件，原话进 UI
    if (baseURL) netGuard.assertHttpsOrLocal(baseURL, aiCfg.provider === 'gateway' ? '账号 API 地址' : 'API 地址');
    let useModel = resolveModel(model, aiCfg, provider);
    const abortCtrl = new AbortController();
    activeAiControllers.set(runId, abortCtrl);
    const acSignal = abortCtrl.signal;
    // 2026-09-14：修复轮自动路由到coder 模型
    // 根因：qwen3.5:9b 在ollama 下有 ~4096 token 生成硬限到+ 长上下文下输出空（think=true/false 均空），
    // 无法自愈编译错误。qwen2.5-coder:7b 是专用编码模型，已验证能输出完整代码并编译通过　
    const _lastUserMsg = messages.filter(m => m.role === 'user').pop();
    const _isFixTurn = !!(aiCfg.provider === 'ollama' && _lastUserMsg && /翻译失败|修复代码|仍然失败|编译错误|代码不完整|被截断/.test(_lastUserMsg.content || ''));
    if (_isFixTurn) {
      useModel = 'qwen2.5-coder:7b';
      console.warn('[chatStream] 修复轮自动切换到 qwen2.5-coder:7b（长上下文输出空）');
    }
    const apiKey = aiCfg.apiKey || '';
    // isGateway / url / bodyObj 用 let：本地来源请求失败时 switchToGateway() 会把本次请求
    // 原地切换成网关通道（复用下方同一套流式解析与工具调用处理）。
    let isGateway = aiCfg.provider === 'gateway';
    // 本次请求是否由「本地来源失败」自动回退到网关（true 时不注入本地专用思考参数）
    let gwFallback = false;
    // 网关模式：先按动态模型池校验「显式指定的不可用模型」（抛错 → ai:stream error 事件），
    // 再矫正旧配置残留的不可用 id，避免 404 静默失败。
    if (isGateway) {
      if (model) {
        const rejected = await checkExplicitGwModel(String(model), baseURL);
        if (rejected) throw new Error(rejected.error);
      }
      await getGatewayModelPool(baseURL);
      const corrected = normalizeGwModel(useModel);
      if (corrected !== useModel) console.warn(`[chatStream] 网关模型 ${useModel} 不可用，已改用 ${corrected}`);
      useModel = corrected;
    }
    // ===== 参考基线 对齐：Anthropic (/v1/messages) 流式分支 =====
    const isClaude = !!(provider && provider.type === 'claude');
    const AP = isClaude ? require('../packages/engine/anthropic-protocol.cjs') : null;
    // 网关模式：走内置模型 + 积分扣费；请求体只发模型 id 与消息（Key 在服务端）
    let url = isGateway
      ? (baseURL || '').replace(/\/$/, '') + '/api/chat/stream'
      : (isClaude ? AP.buildAnthropicUrl(baseURL) : (baseURL || '').replace(/\/$/, '') + '/chat/completions');
    if (!url || url === '/api/chat/stream' || url === '/chat/completions') throw new Error('未配置API baseURL，请在设置中配置');

    const headers = { 'Content-Type': 'application/json' };
    let gwCandidates = [];
    if (isGateway) {
      // 云端凭据候选：用户自己的 token > 管理后台/内置后端 key（token 过期时回退）
      gwCandidates = gatewayAuthCandidates(aiCfg);
      if (!gwCandidates.length) throw new Error('not logged in, please login in settings');
      headers['Authorization'] = 'Bearer ' + gwCandidates[0].token;
    } else if (isClaude) {
      // Anthropic 用 x-api-key + anthropic-version（无 Bearer）
      Object.assign(headers, AP.toAnthropicHeaders(apiKey));
    } else if (apiKey) {
      headers['Authorization'] = 'Bearer ' + apiKey;
    }
    let bodyObj = isClaude
      ? Object.assign(AP.toAnthropicBody({
          messages, tools, model: useModel, maxTokens: maxTokens, temperature: temperature,
        }), { stream: true })
      : (isGateway
        ? { model: useModel, messages, temperature }
        : { model: useModel, messages, temperature, max_tokens: maxTokens, stream: true });
    // 网关模式同样透传 tools（网关支持 function calling 转发）
    if (isGateway && Array.isArray(tools) && tools.length > 0) {
      bodyObj.tools = tools;
    }
    // 本地引擎不注入 tools，llama.cpp --jinja + tools 会用 grammar 强制模型输出工具 JSON，
    // 本地小模型（Qwen3.5-9B）在 grammar 约束下会输出空失败（正文丢失）
    // 本地模型的主路径是正文代码块 → 应用层落地自动编译验证，，不依赖工具调用　
    if (Array.isArray(tools) && tools.length > 0 && aiCfg.provider !== 'local' && aiCfg.provider !== 'ollama' && !isGateway) {
      bodyObj.tools = tools;
    }
    // 本地引擎（Qwen3 等思考模型）：
    // 已实测：enable_thinking=true + 流式 + max_tokens 充足时，reasoning_content 与正文会先后输出，
    // finish=stop（真实豆包式思考流）。思考过长占满 max_tokens 时正文可能为空，
    // 用 doStreamOnce 决空正文 → 关闭思考重话降级兜底，保证正文输出　




    if (aiCfg.provider === 'local') {
      // bodyObj.chat_template_kwargs 用doStreamOnce(enableThinking) 按轮次设置
      // 2026-09-15：工具决策轮可选JSON 约束　
      // 冒烟（curl）实测 response_format=json_object 下 9B 吐合法 JSON，
      // 但真链路实测：约束导致流式60s 无数据→回退非流式→新旧请求叠加→GPU 并发跑满→客户端崩　
      // 故默认关闭，仅当 ai.localForceToolJson=true 显式开启　
      if (Array.isArray(tools) && tools.length > 0 && aiCfg.localForceToolJson === true) {
        bodyObj.response_format = { type: 'json_object' };
      }
    } else if (aiCfg.provider === 'ollama') {
      bodyObj.think = false;
    }

    // 把本次请求原地切换为「云端网关」通道：本地来源连不上时的回退路径。
    // 复用同一套 SSE 解析 / tool_calls 事件 / usage 处理，因此回退后仍具备工具调用能力。
    function switchToGateway() {
      gwCandidates = gatewayAuthCandidates(aiCfg);
      if (!gwCandidates.length) return false;
      isGateway = true;
      gwFallback = true;
      useModel = normalizeGwModel(model || aiCfg.model);
      url = gwEndpoint(aiCfg.gatewayUrl) + '/api/chat/stream';
      headers['Authorization'] = 'Bearer ' + gwCandidates[0].token;
      bodyObj = { model: useModel, messages, temperature };
      if (Array.isArray(tools) && tools.length > 0) bodyObj.tools = tools;
      return true;
    }

    const send = (type, data) => {
      try { if (sender && !sender.isDestroyed()) sender.send('ai:stream', { runId, type, ...data }); } catch (e) {}
    };

    // 本地引擎：确保引擎加载的就是本次请求的模型。
    // llama-server 忽略 model 字段，引擎若还跑着别的模型就会「答非所问」（静默降级）。
    // 失败不在此处直接抛出（否则会绕过下方 try/catch 的云端回退），改为在 try 内抛出。
    let engineReady = true;
    let engineError = '';
    if (aiCfg.provider === 'local') {
      const ensured = await ensureEngineServesModel(useModel);
      if (!ensured.ok) { engineReady = false; engineError = ensured.error; }
    }

    // ===== Phase1：本地模型 GBNF 约束工具决策轮 =====
    // 条件：provider=local + 有工具 + 开关允许（自动：7B/9B 开、3B 关）。
    // 选到工具 → 发 tool_calls 事件 + done，渲染层直接执行；选 none/超时/失败 → 继续下面原有流式路径。
    if (aiCfg.provider === 'local' && engineReady && Array.isArray(tools) && tools.length > 0 && localToolGrammarEnabled(aiCfg)) {
      const decision = await toolDecisionWithGrammar({ messages, tools, model: useModel, baseURL, maxTokens: 4096 });
      if (activeAiStreams.get(runId)) {
        // 决策期间用户取消：不再发起新请求，直接结束
        send('done', { content: '', toolCalls: [], usage: null });
        return { success: true, content: '', toolCalls: [], cancelled: true };
      }
      if (decision && decision.toolCalls.length > 0) {
        console.log('[grammar] 本地工具决策:', decision.toolCalls.map(t => t.name).join(', '));
        send('tool_calls', { toolCalls: decision.toolCalls });
        send('done', { content: '', toolCalls: decision.toolCalls, usage: null });
        return { success: true, content: '', toolCalls: decision.toolCalls };
      }
      console.log('[grammar] 本地工具决策: none（落回流式无约束路径）');
    }

    // 单次请求 + 流解析（供首次与引擎重启后重试共用）
    async function doStreamOnce(enableThinking, candIdx = 0) {
      // 网关：按候选顺序使用 token；当前候选 401 时由下方自动换下一个（登录 token 过期→后端 key）
      if (isGateway && gwCandidates[candIdx]) {
        headers['Authorization'] = 'Bearer ' + gwCandidates[candIdx].token;
      }
      const b = Object.assign({}, bodyObj);
      // gwFallback（本地失败→网关）时不注入 llama.cpp/ollama 专用思考参数，保持网关请求体干净
      if (aiCfg.provider === 'local') {
        if (!gwFallback) b.chat_template_kwargs = { enable_thinking: enableThinking !== false };
      } else if (aiCfg.provider === 'ollama') {
        if (!gwFallback) b.think = enableThinking !== false;
      }
      // 2026-10-14 云推理模型思考档位（BYOK reasoning 强度）：
      // 仅当 renderer 显式传了 thinkingParams（按厂商预设展开后的字段，如
      // {reasoning_effort:'high'} / {thinking:{type:'enabled'}} / {reasoning_split:true}）才附加。
      // 本地/ollama/gateway 已各自用 think 控制，跳过；默认空 → 不附加任何字段，零回归。
      else {
        // 云推理模型思考档位：renderer 存 ai.thinkingLevel（fast/light/standard/deep），按厂商映射；
        // 显式 thinkingParams（已展开对象）优先。本地/ollama 已各自用 think 控制，走上面分支。
        const tp = (aiCfg.thinkingParams && typeof aiCfg.thinkingParams === 'object' && Object.keys(aiCfg.thinkingParams).length)
          ? aiCfg.thinkingParams
          : buildThinkingParams(aiCfg.provider, aiCfg.thinkingLevel);
        if (tp && Object.keys(tp).length) Object.assign(b, tp);
      }
      const toolCalls = [];
      const response = await fetchWithBackoff(
        () => net.fetch(url, { method: 'POST', headers, body: JSON.stringify(b), signal: acSignal }),
        {
          signal: acSignal,
          label: 'ai:chatStream',
          // 把「正在退避」告诉渲染层：用户看到的是「网络波动，N 秒后自动重试（第 x/y 次）」，
          // 不是「卡在原地」——静默等待比失败更容易被理解成软件坏了。
          onRetry: (info) => send('status', {
            status: 'retrying',
            retryCount: info.attempt,
            retryMax: info.maxRetries,
            delayMs: info.delayMs,
          }),
        }
      );
      if (!response.ok) {
        // 网关：当前候选 token 401 → 换下一个候选（用户登录失效时回退到管理后台后端 key）
        if (response.status === 401 && isGateway && gwCandidates[candIdx + 1]) {
          return doStreamOnce(enableThinking, candIdx + 1);
        }
        const errText = await response.text().catch(() => '');
        const err = new Error(`API 返回 ${response.status}: ${redactError(errText)}`);
        if (response.status === 402) err.creditsInsufficient = true;
        throw Object.assign(err, { status: response.status, errText });
      }

      let fullText = '';
      let lastFinish = '';
      let lastUsage = null;
      for await (const evt of parseSSEStream(response.body)) {
        if (activeAiStreams.get(runId)) { activeAiStreams.delete(runId); break; }
        // 网关事件行（event: credits / event: error）透传给 renderer
        if (evt._event === 'credits') {
          send('credits', { used: evt.used, totalTokens: evt.totalTokens, remaining: evt.remaining, dailyRemaining: evt.dailyRemaining });
          continue;
        }
        if (evt._event === 'error') {
          send('error', { error: redactError(evt.error) || '网关错误' });
          continue;
        }
        // ===== 参考基线 对齐：Anthropic SSE 事件（事件名与 OpenAI 完全不同，不能走 choices 分支）=====
        if (isClaude) {
          const ae = AP.parseAnthropicEvent(evt);
          if (!ae) continue;
          if (ae.type === 'text') {
            fullText += ae.delta;
            send('delta', { delta: ae.delta });
          } else if (ae.type === 'thinking') {
            send('thinking_delta', { delta: ae.delta });
          } else if (ae.type === 'tool_start') {
            const idx = ae.index || 0;
            if (!toolCalls[idx]) toolCalls[idx] = { id: ae.id || ('call_' + idx), name: '', arguments: '' };
            if (ae.id) toolCalls[idx].id = ae.id;
            if (ae.name) toolCalls[idx].name += ae.name;
          } else if (ae.type === 'tool_delta') {
            const idx = ae.index || 0;
            if (!toolCalls[idx]) toolCalls[idx] = { id: 'call_' + idx, name: '', arguments: '' };
            toolCalls[idx].arguments += ae.delta;
          } else if (ae.type === 'usage') {
            if (ae.usage && Object.keys(ae.usage).length) {
              lastUsage = Object.assign({}, lastUsage || {}, ae.usage);
              send('usage', { usage: ae.usage });
            }
          } else if (ae.type === 'done') {
            lastFinish = ae.stopReason || lastFinish || 'stop';
          } else if (ae.type === 'error') {
            send('error', { error: redactError(ae.error) || 'Anthropic 流式错误' });
          }
          continue;
        }
        if (evt.usage) lastUsage = evt.usage;
        const choice = evt.choices && evt.choices[0];
        if (!choice) continue;
        if (choice.finish_reason) lastFinish = choice.finish_reason;
        if (choice.delta && choice.delta.reasoning_content) {
          send('thinking_delta', { delta: choice.delta.reasoning_content });
        }
        if (choice.delta && choice.delta.content) {
          fullText += choice.delta.content;
          send('delta', { delta: choice.delta.content });
        }
        if (choice.delta && Array.isArray(choice.delta.tool_calls)) {
          for (const tc of choice.delta.tool_calls) {
            const idx = tc.index || 0;
            if (!toolCalls[idx]) toolCalls[idx] = { id: tc.id || ('call_' + idx), name: '', arguments: '' };
            if (tc.id) toolCalls[idx].id = tc.id;
            if (tc.function) {
              if (tc.function.name) toolCalls[idx].name += tc.function.name;
              if (tc.function.arguments) toolCalls[idx].arguments += tc.function.arguments;
            }
          }
        }
        if (evt.usage) send('usage', { usage: evt.usage });
      }

      const parsedToolCalls = toolCalls
        .filter(tc => tc.name)
        .map(tc => {
          let args = {};
          try { args = JSON.parse(tc.arguments || '{}'); } catch (e) { args = { _raw: tc.arguments }; }
          return { id: tc.id, name: tc.name, arguments: args };
        });

      // ===== 本地思考流降级：思考过长占满 max_tokens → 正文为空 → 关闭思考重试一次 =====
      // 2026-09-14：扩展到 ollama（Qwen3.5-9B 等思考模型同样会思考占满预算导致正文截断空输出）
      if ((aiCfg.provider === 'local' || aiCfg.provider === 'ollama') && enableThinking !== false && !String(fullText || '').trim()) {
      console.warn('[streamChat] local thinking stream produced no text, retry without thinking');
        return doStreamOnce(false);
      }

      // 注意：不在此 send('done')——外层可能需要自动续写，由外层统一发送最终 done
      return { success: true, content: fullText, toolCalls: parsedToolCalls, finishReason: lastFinish, usage: lastUsage };
    }

    // ===== 2026-09-14 自动续写：ollama/local 模型代码块未闭合时，自动续写拼接 =====
    // 根因：ollama 0.33.x + qwen3.5:9b 未~4096 token 生成硬限制（num_predict 不生效），长代码在4096 token 处被切断　
    // 检测：``` 计数为奇数（代码块未闭合）或花括号不匹配 → 发请继续请求拼接，最多 3 次　
    function hasUnclosedCodeBlock(text) {
      const t = text || '';
      const ticks = t.match(/```/g);
      if (ticks && ticks.length % 2 === 1) return true;
      // 代码块未闭合（正则号不匹配，函数未写完）也视为未完成
      const open = (t.match(/\{/g) || []).length;
      const close = (t.match(/\}/g) || []).length;
      return open > close;
    }
    async function continueStream(prevContent, attempt) {
      const continueMessages = [
        ...messages,
        { role: 'assistant', content: prevContent },
      { role: 'user', content: 'continue outputting remaining code directly, do not output ``` closing markers, do not repeat output, do not write explanations, until all functions and logic are complete and all braces are closed' }
      ];
      const b = Object.assign({}, bodyObj, { messages: continueMessages });
      if (aiCfg.provider === 'local') b.chat_template_kwargs = { enable_thinking: false };
      else if (aiCfg.provider === 'ollama') b.think = false;
      const resp = await fetchWithBackoff(
        () => net.fetch(url, { method: 'POST', headers, body: JSON.stringify(b), signal: acSignal }),
        {
          signal: acSignal,
          label: 'ai:chatStream 续写',
          onRetry: (info) => send('status', { status: 'retrying', retryCount: info.attempt, retryMax: info.maxRetries, delayMs: info.delayMs }),
        }
      );
      if (!resp.ok) throw new Error(`续写 API 返回 ${resp.status}`);
      let cont = '';
      let fin = '';
      for await (const evt of parseSSEStream(resp.body)) {
        if (activeAiStreams.get(runId)) break;
        const choice = evt.choices && evt.choices[0];
        if (!choice) continue;
        if (choice.finish_reason) fin = choice.finish_reason;
        if (choice.delta && choice.delta.content) { cont += choice.delta.content; send('delta', { delta: choice.delta.content }); }
      }
      return { content: cont, finishReason: fin };
    }

    try {
      // 本地引擎不可用（已在上面探测）：在此抛出，交由下方 catch 统一走「云端回退」或报错
      if (!engineReady) throw new Error(engineError || '本地引擎不可用');
      // 2026-09-14：修复轮（编译失败提示）强制关闭思考——避免思考占满 4096 token 预算导致正文空输出
      const lastUserMsg = messages.filter(m => m.role === 'user').pop();
      const isFixTurn = !!(lastUserMsg && /编译失败|淇代码|仍然失败|编译错误/.test(lastUserMsg.content || ''));
      const thinkForTurn = isFixTurn ? false : true;
      if (isFixTurn) _log('检测到编译修复轮，强制 think=false');
      let result = await doStreamOnce(thinkForTurn);
      // 自动续写循环（仅 ollama/local，代码块未闭合时——不依赖 finish_reason，llama 流式可能不传）
      const _fs = require('fs'); const _log = (s) => { try { _fs.appendFileSync(require('path').join(require('os').tmpdir(), 'bubaicode_stream.log'), new Date().toISOString() + ' ' + s + '\n'); } catch(e){} };
      _log(`doStreamOnce done, len=${result.content.length}, unclosed=${hasUnclosedCodeBlock(result.content)}`);
      if ((aiCfg.provider === 'ollama' || aiCfg.provider === 'local') && hasUnclosedCodeBlock(result.content)) {
        for (let i = 0; i < 3; i++) {
          _log(`续写笉${i + 1} 次开姩 当前 len=${result.content.length}`);
          try {
            const cont = await continueStream(result.content, i + 1);
            _log(`续写笉${i + 1} 次完成 续接 len=${cont.content.length}, finish=${cont.finishReason}`);
            result.content += cont.content;
            result.finishReason = cont.finishReason;
      if (!hasUnclosedCodeBlock(result.content)) { _log('code block closed, stop continuing'); break; }
          } catch (ce) {
            _log(`续写失败: ${ce.message}`);
            console.warn('[streamChat] 续写失败:', ce.message);
            break;
          }
        }
      }
      _log(`最终 done, len=${result.content.length}`);
      // 统一发送最终 done（noStreamOnce 内部不再发 done，避免续决 delta 被忽略）
      send('done', { content: result.content, toolCalls: result.toolCalls, usage: result.usage || null });
      return result;
    } catch (e) {
      // 用户/看门狗主动取消：不重试、不回退非流式，直接静默结束
      if (e && (e.name === 'AbortError' || e.aborted)) {
        activeAiControllers.delete(runId);
        return { success: false, aborted: true };
      }
      // ===== 本地引擎自动恢复：连接失败（含覆盖安装后旧实例假活）→ 强杀残留并重启引擎 → 重试一次 =====
      if (!e.noFallback && aiCfg.provider === 'local' && !activeAiStreams.get(runId)) {
        try {
          console.warn('[streamChat] 本地引擎请求失败，自动重启引擎后重试:', e.message);
          const sr = await startEngineInternal(aiCfg.model);
          if (sr && sr.success) {
            return await doStreamOnce(true);
          }
        } catch (re) { console.warn('[streamChat] 引擎重启重试失败:', re.message); }
      }
      // 回退：去掉 tools + stream:false 再试一次（兼容不支持 function calling 的模型）
      if (!e.noFallback && !activeAiStreams.get(runId)) {
        try {
          // 网关模式回退到非流式端点 /api/chat
          const fbUrl = isGateway ? (baseURL || '').replace(/\/$/, '') + '/api/chat' : url;
          const fbBody = isGateway
            ? { model: useModel, messages, temperature }
            : { model: useModel, messages, temperature, max_tokens: maxTokens, stream: false };
          if (aiCfg.provider === 'local') fbBody.chat_template_kwargs = { enable_thinking: false };
          else if (aiCfg.provider === 'ollama') fbBody.think = false;
          // 云推理模型思考档位：降级重试也保持与原请求一致的思考参数
          else {
            // 云推理模型思考档位：降级重试也保持与原请求一致的思考参数（thinkingLevel 映射或显式 thinkingParams）
            const fbTp = (aiCfg.thinkingParams && typeof aiCfg.thinkingParams === 'object' && Object.keys(aiCfg.thinkingParams).length)
              ? aiCfg.thinkingParams
              : buildThinkingParams(aiCfg.provider, aiCfg.thinkingLevel);
            if (fbTp && Object.keys(fbTp).length) Object.assign(fbBody, fbTp);
          }
          const fbResp = await fetchWithBackoff(
            () => net.fetch(fbUrl, { method: 'POST', headers, body: JSON.stringify(fbBody), signal: acSignal }),
            {
              signal: acSignal,
              label: 'ai:chatStream 无思考降级',
              onRetry: (info) => send('status', { status: 'retrying', retryCount: info.attempt, retryMax: info.maxRetries, delayMs: info.delayMs }),
            }
          );
          if (fbResp.ok) {
            const data = await fbResp.json();
            if (isGateway) {
              // 网关非流式响应：{ content, creditsLeft, cost, totalTokens }
              const gwContent = data?.content || '';
              send('credits', { used: data?.cost || 0, totalTokens: data?.totalTokens || 0, remaining: data?.creditsLeft || 0, dailyRemaining: data?.dailyRemaining });
              send('done', { content: gwContent, toolCalls: [] });
              return { success: true, content: gwContent, toolCalls: [] };
            }
            const content = data?.choices?.[0]?.message?.content || '';
            const tc = data?.choices?.[0]?.message?.tool_calls || [];
            const parsed = Array.isArray(tc) ? tc.map(t => ({
              id: t.id,
              name: (t.function && t.function.name) || '',
              arguments: (() => { try { return JSON.parse((t.function && t.function.arguments) || '{}'); } catch (err) { return { _raw: t.function && t.function.arguments }; } })()
            })) : [];
            send('done', { content, toolCalls: parsed });
            return { success: true, content, toolCalls: parsed };
          }
        } catch (fbErr) { /* 继续抛原始错话*/ }
      }
      // ===== 云端回退：本地来源（ollama/local/custom）不可用且用户已登录 → 切网关通道重试一次 =====
      // 网关节点的请求体与工具定义在此重建（switchToGateway），故回退后仍保留 function calling 能力。
      if (!isGateway && aiCfg.provider !== 'gateway' && !activeAiStreams.get(runId) && gatewayAvailable(aiCfg)) {
        try {
          if (switchToGateway()) {
            console.warn('[streamChat] 本地来源不可用，已回退云端网关:', e.message);
            const gwResult = await doStreamOnce(true);
            send('done', { content: gwResult.content, toolCalls: gwResult.toolCalls, usage: gwResult.usage || null });
            return gwResult;
          }
        } catch (ge) { console.warn('[streamChat] 网关回退失败:', ge.message); }
      }
      send('error', { error: e.message || String(e), creditsInsufficient: !!e.creditsInsufficient });
      return { success: false, error: e.message || String(e), creditsInsufficient: !!e.creditsInsufficient };
    }
  }

  ipcMain.handle('ai:chatStream', async (event, options = {}) => {
    const { runId = 'run_' + Date.now(), messages, model, temperature, maxTokens, tools } = options;
    const aiCfg = config.ai || {};
    activeAiStreams.delete(runId);
    // 2026-12-02：必须登录才可用（本地模型也拦），main 进程兜底。
    // 流式路径结果经事件推送，未登录时直接发 error 事件并拒绝。
    if (!requireLoginForAI(aiCfg)) {
      try { event.sender.send('ai:stream', { runId, type: 'error', error: AI_LOGIN_REQUIRED.error, loginRequired: true }); } catch (_) {}
      return { success: false, error: AI_LOGIN_REQUIRED.error, loginRequired: true };
    }
    // 异步执行，立即返回runId，结果经 ai:stream 事件推选
    (async () => {
      try {
        await streamChatCompletion(event.sender, runId, { messages, model, temperature, maxTokens, tools, aiCfg });
      } catch (e) {
        try { event.sender.send('ai:stream', { runId, type: 'error', error: e.message || String(e) }); } catch (_) {}
      } finally {
        activeAiControllers.delete(runId);
      }
    })();
    return { success: true, runId };
  });

  // 取消流式对话
  ipcMain.handle('ai:chatCancel', (_, runId) => {
    if (runId) {
      activeAiStreams.set(runId, true);
      const ctrl = activeAiControllers.get(runId);
      if (ctrl) { try { ctrl.abort(); } catch (e) {} }
    }
    return { success: true };
  });

  // 本地模型服务状态探测（Ollama 等 OpenAI 兼容端点）。
  // 与 ai:checkConnection 的区别：这里只 GET /models，不发起推理（快、不烧算力），
  // 用来在模型下拉里显示「已就绪 / 未运行 / 缺模型」状态签。
  ipcMain.handle('ai:localStatus', async (_, testConfig) => {
    const aiCfg = { ...(config.ai || {}), ...(testConfig || {}) };
    const baseURL = String(aiCfg.baseURL || aiCfg.baseUrl || '').replace(/\/$/, '');
    if (!baseURL) return { running: false, error: '未配置本地服务地址' };
    try {
      // 超时保护：Ollama 没开时若连接被丢弃而非拒绝，UI 不能一直停在"检测中"
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 2500);
      let resp;
      try {
        resp = await net.fetch(baseURL + '/models', { method: 'GET', signal: ac.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!resp.ok) return { running: false, status: resp.status, baseURL, error: 'HTTP ' + resp.status };
      const data = await resp.json().catch(() => ({}));
      const list = Array.isArray(data.data) ? data.data : (Array.isArray(data.models) ? data.models : []);
      const models = list.map(m => (m && (m.id || m.name || m.model)) || '').filter(Boolean);
      return { running: true, baseURL, models };
    } catch (e) {
      return { running: false, baseURL, error: e.message || String(e) };
    }
  });

  ipcMain.handle('ai:checkConnection', async (_, testConfig) => {
    // 测试 AI 连接（发一条最短消息）
    const aiCfg = { ...(config.ai || {}), ...(testConfig || {}) };
    const provider = AI_PROVIDERS[aiCfg.provider] || AI_PROVIDERS.deepseek;
    const baseURL = (aiCfg.provider === 'gateway' && aiCfg.gatewayUrl) ? aiCfg.gatewayUrl : (resolveAiBaseURL(aiCfg) || provider.baseURL);
    const useModel = resolveModel(null, aiCfg, provider);
    if (!baseURL) return { success: false, error: '未配置baseURL' };
    // 出站安全闸：这是设置页「测试连接」的入口，用户在填错地址的当场就能看到原因
    {
      const epMsg = insecureEndpoint(baseURL, aiCfg.provider === 'gateway' ? '账号 API 地址' : 'API 地址');
      if (epMsg) return { success: false, error: epMsg };
    }
    try {
      // 网关模式：用 /api/me 验证 token 有效性（不消耗积分）
      // 遍历候选（用户 token 过期时回退到管理后台后端 key），任一有效即算连通
      if (aiCfg.provider === 'gateway') {
        const candidates = gatewayAuthCandidates(aiCfg);
        if (!candidates.length) return { success: false, status: 401, error: '未登录，请在设置中登录' };
        let lastStatus = null, lastKind = null;
        for (const c of candidates) {
          const gwUrl = gwEndpoint(c.url) + '/api/me';
          lastKind = c.kind;
          const gwResp = await net.fetch(gwUrl, { headers: { Authorization: 'Bearer ' + c.token } });
          lastStatus = gwResp.status;
          if (gwResp.ok) {
            const data = await gwResp.json().catch(() => ({}));
            const u = data?.user || {};
            return { success: true, model: useModel, gateway: true, usingBackend: c.kind === 'backend', creditsLeft: u.totalCredits ?? (u.planCredits || 0) + (u.rechargeCredits || 0) };
          }
          if (gwResp.status !== 401) break; // 非 401（如网络错）不再试
        }
        return { success: false, status: lastStatus, usingBackend: lastKind === 'backend', error: lastKind === 'user' ? '网关登录失效，请重新登录' : '云端后端 API Key 无效或未配置' };
      }
      const url = baseURL.replace(/\/$/, '') + '/chat/completions';
      // 本地引擎：探测前先对齐模型，否则「测试连接」会打到别的模型上得到假阳性
      if (aiCfg.provider === 'local') {
        const ensured = await ensureEngineServesModel(useModel);
        if (!ensured.ok) return { success: false, error: ensured.error };
      }
      const headers = { 'Content-Type': 'application/json' };
      if (aiCfg.apiKey) headers['Authorization'] = 'Bearer ' + aiCfg.apiKey;
      const response = await net.fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: useModel, messages: [{ role: 'user', content: 'hi' }], max_tokens: 5, stream: false })
      });
      return { success: response.ok, status: response.status, model: useModel };
    } catch (e) {
      return { success: false, error: e.message || String(e) };
    }
  });

  // ============ 网关账号（登录/ 注册 / 余额 / 登出）===========
  // 网关可用性状态：UI 据此决定要不要强制用户先登录。
  // 产品取向：云端 AI 必须登录后才能使用，无内置兜底凭据。
  ipcMain.handle('ai:gatewayStatus', async () => {
    const aiCfg = config.ai || {};
    const candidates = gatewayAuthCandidates(aiCfg);
    let creditsLeft = null, dailyRemaining = null, email = aiCfg.gatewayEmail || '';
    let valid = false, usingBackend = false;
    // 逐个候选打 /api/me，第一个有效即停（用户 token 过期时回退到管理后台后端 key）
    for (const c of candidates) {
      try {
        // 取址过闸放进 try 内：地址不安全就当这个候选不可用，既不发 token，也不把拒因变成 IPC 异常
        const gwBase = gwEndpoint(c.url);
        const res = await net.fetch(gwBase + '/api/me', { headers: { Authorization: 'Bearer ' + c.token } });
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          const u = data.user || {};
          creditsLeft = u.totalCredits ?? ((u.planCredits || 0) + (u.rechargeCredits || 0));
          dailyRemaining = u.dailyRemaining ?? null;
          email = u.email || email;
          valid = true;
          usingBackend = c.kind === 'backend';
          break;
        }
      } catch (e) { /* 试下一个候选 */ }
    }
    return {
      available: candidates.length > 0,
      valid,
      usingBackend,
      loggedIn: !!aiCfg.gatewayToken,
      creditsLeft,
      dailyRemaining,
      email
    };
  });

  // 网关真实模型池（/api/models，免鉴权）——云端模型列表不再写死在客户端
  ipcMain.handle('ai:gatewayModels', async () => {
    const aiCfg = config.ai || {};
    const gwBase = (aiCfg.gatewayUrl || process.env.GATEWAY_URL || AI_PROVIDERS.gateway.baseURL || 'https://bluebubai.work').replace(/\/$/, '');
    try {
      const res = await net.fetch(gwBase + '/api/models');
      if (!res.ok) return { success: false, error: `网关返回 ${res.status}` };
      const data = await res.json().catch(() => ({}));
      const list = Array.isArray(data.models) ? data.models : [];
      // 同步刷新动态模型池缓存，供 ai:chat / ai:chatStream 的显式校验与矫正复用（避免重复请求）
      if (list.length) {
        gwModelPool = {
          models: list.filter(m => m && m.id).map(m => ({
            id: String(m.id), name: String(m.name || m.id), available: !!m.available
          })),
          at: Date.now(), ok: true
        };
      }
      return {
        success: true,
        models: list.map(m => ({
          id: m.id,
          name: m.name,
          desc: m.desc || '',
          available: !!m.available,
          costPerCall: Number(m.costPerCall || 0),
          multiplier: Number(m.multiplier || 1)
        }))
      };
    } catch (e) {
      return { success: false, error: redactError(e.message || String(e)) };
    }
  });

  // ---- provider 注册表（单一数据源）----
  // 返回合并后的完整 provider 列表（含 enabled / needsApiKey / builtin / custom 等元数据），供渲染端统一注册 UI
  ipcMain.handle('ai:providers', async () => {
    refreshProvidersFromConfig();
    const list = providerRegistry.getProviders().map((p) => ({
      id: p.id,
      name: p.name,
      type: p.type,
      baseURL: p.baseURL || '',
      defaultModel: p.defaultModel || '',
      builtin: !!p.builtin,
      custom: !!p.custom,
      enabled: p.enabled !== false,
      needsApiKey: !!p.needsApiKey,
      description: p.description || ''
    }));
    return { providers: list };
  });

  // 持久化 provider 配置：自定义列表 + 每 provider 启用状态 + 每 provider 的 apiKey/baseURL 覆盖
  ipcMain.handle('ai:providerSave', async (_, payload) => {
    if (!payload || typeof payload !== 'object') return { ok: false, error: '无效参数' };
    try {
      const ai = config.ai || {};
      if (Array.isArray(payload.customProviders)) {
        ai.customProviders = payload.customProviders.map((p) => Object.assign({}, p));
      }
      if (payload.apiKeys && typeof payload.apiKeys === 'object') {
        ai.providerKeys = Object.assign({}, ai.providerKeys || {}, payload.apiKeys);
      }
      if (payload.enabledOverrides && typeof payload.enabledOverrides === 'object') {
        ai.providerEnabled = Object.assign({}, ai.providerEnabled || {}, payload.enabledOverrides);
      }
      if (payload.baseUrls && typeof payload.baseUrls === 'object') {
        ai.providerBaseUrls = Object.assign({}, ai.providerBaseUrls || {}, payload.baseUrls);
      }
      config.ai = ai;
      const ok = saveConfig(config);
      refreshProvidersFromConfig();
      AI_PROVIDERS = buildAiProviders();
      return { ok: !!ok };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  });

  ipcMain.handle('ai:gatewayAuth', async (_, { action, email, password, gatewayUrl, inviteCode, code, username } = {}) => {
    // 优先级：显式传入 > 已保存config.ai.gatewayUrl > 环境变量 > 默认生产域名
    const savedGw = (config.ai || {}).gatewayUrl || '';
    // 登录/注册把邮箱与密码明文送出去的风险最高：先过闸，拒发时给出可操作原因
    let gwBase = '';
    try { gwBase = gwEndpoint(gatewayUrl || savedGw || process.env.GATEWAY_URL); }
    catch (e) { return { success: false, error: e.message || String(e) }; }
    try {
      if (action === 'send-code') {
      if (!email) return { success: false, error: '请输入邮箱' };
        const res = await net.fetch(`${gwBase}/api/auth/send-code`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return { success: false, error: data.error || `网关返回 ${res.status}` };
        return { success: true, ...(data.consoleMode ? { consoleMode: true, devCode: data.devCode } : {}) };
      }
      if (action === 'login' || action === 'register') {
        if (!email || !password) return { success: false, error: '请输入邮箱和密码' };
        const body = { email, password };
        if (action === 'register') {
          if (username) body.username = username;
          if (inviteCode) body.inviteCode = inviteCode;
          if (code) body.code = code;
        }
        const res = await net.fetch(`${gwBase}/api/auth/${action}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return { success: false, error: data.error || `网关返回 ${res.status}` };
        if (!data.token) return { success: false, error: '网关未返回token' };
        const u = data.user || {};
        // 持久化到 config.ai
        const aiCfg = config.ai || {};
        aiCfg.gatewayToken = data.token;
        aiCfg.gatewayEmail = email;
        aiCfg.gatewayUrl = gwBase;
        config.ai = aiCfg;
        saveConfig(config);
        return {
          success: true,
          action,
          user: { email: u.email, totalCredits: u.totalCredits, planCredits: u.planCredits, rechargeCredits: u.rechargeCredits, dailyRemaining: u.dailyRemaining, dailyUsed: u.dailyUsed }
        };
      }
      // 找回密码：网关 /api/auth/reset-password（2026-11-13 已部署）。
      // 字段按原品 TrieCode 规范用 newPassword；发码走独立 /api/auth/send-reset-code。
      // 不再降级到 register —— 注册码通道会拒绝已注册邮箱，找回密码根本走不通。
      // 透传后端真实错误，绝不假装成功。
      if (action === 'send-reset-code') {
        if (!email) return { success: false, error: '请输入邮箱' };
        const res = await net.fetch(`${gwBase}/api/auth/send-reset-code`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return { success: false, error: data.error || `网关返回 ${res.status}` };
        return { success: true, ...(data.consoleMode ? { consoleMode: true, devCode: data.devCode } : {}) };
      }
      if (action === 'reset-password') {
        if (!email || !password || !code) return { success: false, error: '请填写邮箱、验证码和新密码' };
        if (String(password).length < 6) return { success: false, error: '新密码至少 6 位' };
        const res = await net.fetch(`${gwBase}/api/auth/reset-password`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, code, newPassword: password })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return { success: false, error: data.error || `网关返回 ${res.status}` };
        return { success: true };
      }
      if (action === 'me') {
        const token = (config.ai || {}).gatewayToken || '';
    if (!token) return { success: false, error: 'not logged in' };
        const res = await net.fetch(`${gwBase}/api/me`, { headers: { Authorization: 'Bearer ' + token } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return { success: false, error: data.error || `网关返回 ${res.status}` };
        const u = data.user || {};
        // 对齐参考基线 getProfile：透传套餐/邀请码/用户名（网关返回什么透什么，缺失则 undefined）
        return { success: true, user: { email: u.email, username: u.username, plan: u.plan, inviteCode: u.inviteCode, totalCredits: u.totalCredits, planCredits: u.planCredits, rechargeCredits: u.rechargeCredits, dailyRemaining: u.dailyRemaining, dailyUsed: u.dailyUsed } };
      }
      if (action === 'logout') {
        const aiCfg = config.ai || {};
        delete aiCfg.gatewayToken;
        delete aiCfg.gatewayEmail;
        config.ai = aiCfg;
        saveConfig(config);
        return { success: true };
      }
      return { success: false, error: '未知操作: ' + action };
    } catch (e) {
      return { success: false, error: '网关请求失败: ' + redactError(e.message || String(e)) };
    }
  });

  // 会话（Phase B：list / load / save / revise / search / rename / delete）
  ipcMain.handle('sessions:list', () => loadSessions());
  ipcMain.handle('sessions:load', (_, id) => loadSessionById(id));
  ipcMain.handle('sessions:save', (_, session) => saveSession(session));
  ipcMain.handle('sessions:delete', (_, id) => deleteSession(id));
  ipcMain.handle('sessions:rename', (_, id, title) => renameSession(id, title));
  ipcMain.handle('sessions:revise', (_, id, ops) => reviseSession(id, ops));
  ipcMain.handle('sessions:search', (_, query, opts) => searchSessions(query, opts));

  // 参考基线 对齐：Agent 注入埋点日志（可观测性，不参与决策）。
  // 与会话落盘解耦：append-only JSONL、512KB 轮转、失败静默，绝不阻断主流程。
  ipcMain.handle('log:append', (_, name, record) => {
    try {
      const safe = String(name || 'agent-injections').replace(/[^A-Za-z0-9_.-]/g, '_');
      const dir = path.join(USER_DATA_PATH, 'logs');
      ensureDir(dir);
      const file = path.join(dir, safe + '.jsonl');
      const MAX = 512 * 1024;
      try { if (fs.existsSync(file) && fs.statSync(file).size > MAX) fs.writeFileSync(file, '', 'utf-8'); } catch (e) {}
      fs.appendFileSync(file, JSON.stringify(record || {}) + '\n', 'utf-8');
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // 文件操作
  ipcMain.handle('dialog:openFile', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [
        { name: '所有文件', extensions: ['*'] },
        { name: '代码文件', extensions: ['js', 'ts', 'py', 'cpp', 'c', 'ino', 'rs', 'go', 'java'] }
      ]
    });
    return result.canceled ? null : result.filePaths[0];
  });

  // 读取图片为 data URL（AI 视觉输入：多模态消息 image_url part）
  ipcMain.handle('fs:read-image-data-url', (_, filePath) => {
    try {
      const ext = String(filePath).split('.').pop().toLowerCase();
      const mimeMap = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
      const mime = mimeMap[ext];
      if (!mime) return { success: false, error: '仅支持图片文件（png/jpg/jpeg/gif/webp/bmp）' };
      const buf = require('fs').readFileSync(filePath);
      if (buf.length > 8 * 1024 * 1024) return { success: false, error: '图片超过 8MB，请压缩后再试' };
      return { success: true, dataUrl: 'data:' + mime + ';base64,' + buf.toString('base64'), name: require('path').basename(filePath) };
    } catch (e) { return { success: false, error: e.message }; }
  });

  ipcMain.handle('dialog:openDirectory', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory']
    });
    return result.canceled ? null : result.filePaths[0];
  });

  ipcMain.handle('dialog:saveFile', async (_, defaultPath) => {
    const result = await dialog.showSaveDialog(mainWindow, {
      defaultPath: defaultPath || 'untitled'
    });
    return result.canceled ? null : result.filePath;
  });

  // ===== Plugin transports: stdio / grpc / mqtt =====
  // These need OS level access (child process, sockets), so they live in the main
  // process; the renderer calls them through preload -> window.BubaiCode.plugin.*.

  // stdio: spawn a child process and speak JSON-RPC over stdin/stdout (one JSON per line)
  ipcMain.handle('plugin:stdioCall', async (_, opts) => {
    try {
      const o = opts || {};
      const command = o.command || '';
      if (!command) return { success: false, error: 'command is required' };
      const args = Array.isArray(o.args) ? o.args : [];
      const timeoutMs = o.timeoutMs || 30000;
      const req = o.request || {};
      const { spawn } = require('child_process');
      const child = spawn(command, args, {
        cwd: o.cwd || undefined,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let out = '';
      let err = '';
      child.stdout.on('data', d => { out += d.toString(); });
      child.stderr.on('data', d => { err += d.toString(); });
      const done = new Promise((resolve) => {
        let finished = false;
        const finish = (r) => { if (!finished) { finished = true; resolve(r); } };
        child.on('exit', (code) => finish({ exitCode: code }));
        child.on('error', (e) => finish({ error: e.message }));
        setTimeout(() => { try { child.kill(); } catch (e) {} finish({ timeout: true }); }, timeoutMs);
      });
      try {
        child.stdin.write(JSON.stringify(req) + '\n');
        // must close stdin: most plugins read until EOF, otherwise they never reply
        child.stdin.end();
      } catch (e) {
        return { success: false, error: 'write stdin failed: ' + e.message };
      }
      const r = await done;
      if (r.error) return { success: false, error: r.error };
      if (r.timeout) return { success: false, error: 'timeout after ' + timeoutMs + 'ms', stderr: err.slice(0, 2000) };
      // pick the last valid JSON line from stdout
      const lines = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      for (let k = lines.length - 1; k >= 0; k--) {
        try { return { success: true, result: JSON.parse(lines[k]), exitCode: r.exitCode }; } catch (e) { /* not json */ }
      }
      return { success: true, raw: out.slice(0, 8000), stderr: err.slice(0, 2000), exitCode: r.exitCode };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // cli: spawn with an ARGV array (NO shell). Plugin tool arguments must never be
  // interpolated into a shell string — that was an injection hole (AI-controlled
  // values reaching a shell). envScript (e.g. ESP-IDF export.ps1) is wrapped here
  // with per-argument quoting so a value can never break out of its argument.
  ipcMain.handle('plugin:cliCall', async (_, opts) => {
    try {
      const o = opts || {};
      const command = o.command || '';
      if (!command) return { success: false, error: 'command is required' };
      const args = Array.isArray(o.args) ? o.args.map(String) : [];
      const timeoutMs = o.timeoutMs || 120000;
      const { spawn } = require('child_process');
      const psQuote = (s) => "'" + String(s).replace(/'/g, "''") + "'";
      let bin = command;
      let binArgs = args;
      if (o.envScript) {
        bin = 'powershell';
        binArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
          '& ' + psQuote(o.envScript) + '; & ' + [command].concat(args).map(psQuote).join(' ')];
      }
      const child = spawn(bin, binArgs, {
        cwd: o.cwd || undefined,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let out = '';
      let err = '';
      child.stdout.on('data', d => { out += d.toString(); });
      child.stderr.on('data', d => { err += d.toString(); });
      const done = new Promise((resolve) => {
        let finished = false;
        const finish = (r) => { if (!finished) { finished = true; resolve(r); } };
        child.on('exit', (code) => finish({ exitCode: code }));
        child.on('error', (e) => finish({
          error: e && e.code === 'ENOENT'
            ? 'spawn ENOENT: "' + command + '" 不是可执行文件。Windows 内建命令（echo/dir/type 等）不能用于 cli transport——请改用真实程序（node / python / arduino-cli / esptool 等），例如 node -e "..."'
            : (e && e.message) || String(e)
        }));
        setTimeout(() => { try { child.kill(); } catch (e) {} finish({ timeout: true }); }, timeoutMs);
      });
      const r = await done;
      if (r.error) return { success: false, error: r.error };
      if (r.timeout) return { success: false, error: 'timeout after ' + timeoutMs + 'ms', stderr: err.slice(0, 2000) };
      return {
        success: r.exitCode === 0,
        exitCode: r.exitCode,
        stdout: out.slice(0, 16000),
        stderr: err.slice(0, 4000)
      };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // grpc: load the plugin's .proto dynamically and make a unary call
  ipcMain.handle('plugin:grpcCall', async (_, opts) => {
    try {
      const o = opts || {};
      if (!o.protoPath || !o.service || !o.method || !o.host) {
        return { success: false, error: 'protoPath/service/method/host are required' };
      }
      const grpc = require('@grpc/grpc-js');
      const protoLoader = require('@grpc/proto-loader');
      const packageDefinition = await protoLoader.load(o.protoPath, {
        keepCase: false, longs: String, enums: String, defaults: true, oneofs: true
      });
      const proto = grpc.loadPackageDefinition(packageDefinition);
      // supports "pkg.Service" style names
      const parts = String(o.service).split('.');
      let Service = proto;
      for (const part of parts) { Service = Service && Service[part]; }
      if (!Service) return { success: false, error: 'service not found in proto: ' + o.service };
      const client = new Service(o.host, o.insecure === false
        ? grpc.credentials.createSsl()
        : grpc.credentials.createInsecure());
      const deadline = Date.now() + (o.timeoutMs || 30000);
      const result = await new Promise((resolve, reject) => {
        client[o.method](o.request || {}, { deadline }, (e, resp) => {
          if (e) reject(e); else resolve(resp);
        });
      });
      return { success: true, result };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // mqtt: publish to a topic and (optionally) wait for a reply on responseTopic
  ipcMain.handle('plugin:mqttCall', async (_, opts) => {
    try {
      const o = opts || {};
      if (!o.brokerUrl || !o.topic) return { success: false, error: 'brokerUrl/topic are required' };
      const mqtt = require('mqtt');
      const timeoutMs = o.timeoutMs || 15000;
      const client = mqtt.connect(o.brokerUrl, {
        username: o.username || undefined,
        password: o.password || undefined,
        clientId: o.clientId || ('bubaicode-plugin-' + Math.random().toString(16).slice(2, 10)),
        reconnectPeriod: 0,
        connectTimeout: Math.min(timeoutMs, 10000)
      });
      const payload = typeof o.payload === 'string' ? o.payload : JSON.stringify(o.payload || {});
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          try { client.end(true); } catch (e) {}
          resolve({ success: false, error: 'timeout waiting for response (' + timeoutMs + 'ms)' });
        }, timeoutMs);
        const finish = (r) => {
          clearTimeout(timer);
          try { client.end(true); } catch (e) {}
          resolve(r);
        };
        client.on('error', (e) => finish({ success: false, error: e.message }));
        client.on('connect', () => {
          if (o.responseTopic) {
            client.subscribe(o.responseTopic, (se) => {
              if (se) return finish({ success: false, error: 'subscribe failed: ' + se.message });
              client.publish(o.topic, payload, { qos: o.qos || 0 }, (pe) => {
                if (pe) return finish({ success: false, error: 'publish failed: ' + pe.message });
              });
            });
          } else {
            client.publish(o.topic, payload, { qos: o.qos || 0 }, (pe) => {
              if (pe) finish({ success: false, error: 'publish failed: ' + pe.message });
              else finish({ success: true, published: true });
            });
          }
        });
        if (o.responseTopic) {
          client.on('message', (topic, message) => {
            if (topic !== o.responseTopic) return;
            const text = message.toString();
            try { finish({ success: true, result: JSON.parse(text), topic }); }
            catch (e) { finish({ success: true, raw: text.slice(0, 8000), topic }); }
          });
        }
      });
      return result;
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // ===== Phase C · MQTT 长连接（对齐参考基线 mqtt manager：持久 client + 状态/消息推送）=====
  // 与上面 plugin:mqttCall 的一次性请求/应答并存：那个给插件工具用，这个给用户面板用。
  const MQTT_URL_PREFIXES = ['mqtt://', 'mqtts://', 'ws://', 'wss://', 'tcp://', 'tls://'];
  const mqttClients = new Map(); // id -> { client, url, topics, allowPublish, buffer, status, error }
  const MQTT_BUFFER_MAX = 200;   // 对齐 BubaiCode mqtt.js:2-9 默认 maxMessages

  function mqttSend(channel, payload) {
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload); } catch (e) {}
  }
  function mqttStatuses() {
    const out = [];
    mqttClients.forEach((v, id) => out.push({
      id, url: v.url, status: v.status, error: v.error || null,
      topics: v.topics.slice(), allowPublish: v.allowPublish.slice(),
      messageCount: v.buffer.length
    }));
    return out;
  }
  function mqttPushStatus() { mqttSend('mqtt:status', { statuses: mqttStatuses() }); }
  function mqttPushMessage(id, topic, text) {
    const v = mqttClients.get(id);
    if (!v) return;
    v.buffer.push({ topic, payload: text, ts: Date.now() });
    if (v.buffer.length > MQTT_BUFFER_MAX) v.buffer.shift();
    mqttSend('mqtt:message', { id, topic, payload: text, ts: Date.now() });
  }
  function mqttSetStatus(id, status, error) {
    const v = mqttClients.get(id);
    if (!v) return;
    v.status = status;
    v.error = error || null;
    mqttPushStatus();
  }

  ipcMain.handle('mqtt:connect', async (_, opts) => {
    const o = opts || {};
    const url = String(o.url || '').trim();
    if (!MQTT_URL_PREFIXES.some(p => url.toLowerCase().startsWith(p))) {
      return { success: false, error: '不支持的 broker 协议（仅 mqtt/mqtts/ws/wss/tcp/tls）' };
    }
    const id = String(o.id || 'default').slice(0, 64);
    if (mqttClients.has(id)) {
      try { mqttClients.get(id).client.end(true); } catch (e) {}
      mqttClients.delete(id);
    }
    let mqtt;
    try { mqtt = require('mqtt'); }
    catch (e) { return { success: false, error: 'mqtt 依赖未安装: ' + e.message }; }
    const entry = {
      client: null, url,
      topics: Array.isArray(o.topics) ? o.topics.filter(t => typeof t === 'string' && t) : [],
      allowPublish: Array.isArray(o.allowedPublishTopics) ? o.allowedPublishTopics.filter(t => typeof t === 'string' && t) : [],
      buffer: [], status: 'connecting', error: null
    };
    mqttClients.set(id, entry);
    try {
      const client = mqtt.connect(url, {
        username: o.username || undefined,
        password: o.password || undefined,
        clientId: o.clientId || ('bubaicode-' + id + '-' + Math.random().toString(16).slice(2, 8)),
        keepalive: Number(o.keepalive) || 60,
        clean: o.clean !== false,
        reconnectPeriod: Number(o.reconnectPeriod) || 2000,
        connectTimeout: 10000
      });
      entry.client = client;
      client.on('connect', () => {
        mqttSetStatus(id, 'connected');
        if (entry.topics.length) {
          client.subscribe(entry.topics, { qos: Number(o.qos) || 0 }, (err) => {
            if (err) mqttSetStatus(id, 'connected', '订阅失败: ' + err.message);
          });
        }
      });
      client.on('reconnect', () => mqttSetStatus(id, 'reconnecting'));
      client.on('offline', () => mqttSetStatus(id, 'offline'));
      client.on('close', () => { const v = mqttClients.get(id); if (v && v.status !== 'disconnected') mqttSetStatus(id, 'offline'); });
      client.on('error', (e) => mqttSetStatus(id, 'error', e.message));
      client.on('message', (topic, message) => mqttPushMessage(id, topic, message.toString()));
      mqttPushStatus();
      return { success: true, id };
    } catch (e) {
      mqttClients.delete(id);
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('mqtt:disconnect', async (_, id) => {
    const key = String(id || 'default');
    const v = mqttClients.get(key);
    if (!v) return { success: true, already: true };
    try { v.client.end(true); } catch (e) {}
    mqttClients.delete(key);
    mqttPushStatus();
    return { success: true };
  });

  ipcMain.handle('mqtt:subscribe', async (_, opts) => {
    const o = opts || {};
    const v = mqttClients.get(String(o.id || 'default'));
    if (!v) return { success: false, error: '未连接' };
    const topic = String(o.topic || '').trim();
    if (!topic) return { success: false, error: 'topic 不能为空' };
    return new Promise(resolve => {
      v.client.subscribe(topic, { qos: Number(o.qos) || 0 }, (err) => {
        if (err) return resolve({ success: false, error: err.message });
        if (v.topics.indexOf(topic) < 0) v.topics.push(topic);
        mqttPushStatus();
        resolve({ success: true });
      });
    });
  });

  ipcMain.handle('mqtt:publish', async (_, opts) => {
    const o = opts || {};
    const v = mqttClients.get(String(o.id || 'default'));
    if (!v) return { success: false, error: '未连接' };
    const topic = String(o.topic || '').trim();
    if (!topic) return { success: false, error: 'topic 不能为空' };
    // 对齐参考基线 fail-closed：配置了白名单时，仅允许白名单内主题发布
    if (v.allowPublish.length && v.allowPublish.indexOf(topic) < 0) {
      return { success: false, error: 'topic 不在允许发布白名单内' };
    }
    const payload = typeof o.payload === 'string' ? o.payload : JSON.stringify(o.payload || {});
    return new Promise(resolve => {
      v.client.publish(topic, payload, { qos: Number(o.qos) || 0, retain: !!o.retain }, (err) => {
        if (err) return resolve({ success: false, error: err.message });
        mqttPushMessage(String(o.id || 'default'), topic, '[TX] ' + payload); // 本地回显
        resolve({ success: true });
      });
    });
  });

  ipcMain.handle('mqtt:getStatus', () => mqttStatuses());

  ipcMain.handle('mqtt:testConnection', async (_, opts) => {
    const o = opts || {};
    const url = String((o.config && o.config.url) || o.url || '').trim();
    if (!MQTT_URL_PREFIXES.some(p => url.toLowerCase().startsWith(p))) {
      return { success: false, error: '不支持的 broker 协议' };
    }
    let mqtt;
    try { mqtt = require('mqtt'); } catch (e) { return { success: false, error: 'mqtt 依赖未安装' }; }
    return new Promise(resolve => {
      const client = mqtt.connect(url, {
        username: o.config && o.config.username || undefined,
        password: o.config && o.config.password || undefined,
        reconnectPeriod: 0, connectTimeout: 8000
      });
      const done = (r) => { try { client.end(true); } catch (e) {} resolve(r); };
      const timer = setTimeout(() => done({ success: false, error: '连接超时 (8s)' }), 8000);
      client.once('connect', () => { clearTimeout(timer); done({ success: true }); });
      client.once('error', (e) => { clearTimeout(timer); done({ success: false, error: e.message }); });
    });
  });

  // ===== Phase C · 账户订阅 / 套餐（对齐参考基线 payment:getPlans + auth:openPaymentPage）=====
  // 桌面端不做本地 checkout/订单（参考基线 亦如此）：套餐列表取远端，购买入口打开外部账户页。
  const PAYMENT_PLANS_FALLBACK = [
    { id: 'free', name: '免费版', price: 0, credits: 0, features: ['每日免费积分', '自带 Key 模型'] },
    { id: 'lite', name: '轻量版', price: null, credits: null, features: ['更多套餐积分', '账号模型'] },
    { id: 'pro', name: '专业版', price: null, credits: null, features: ['更高额度', '优先队列'] },
    { id: 'max', name: '旗舰版', price: null, credits: null, features: ['最高额度', '全部能力'] }
  ];
  const PAYMENT_PORTAL_PLANS = ['lite', 'pro', 'max'];

  ipcMain.handle('payment:getPlans', async () => {
    const savedGw = (config.ai || {}).gatewayUrl || '';
    const token = (config.ai || {}).gatewayToken || '';
    try {
      // 取址过闸：不安全就直接走内置兜底套餐，绝不带着 token 出门
      const gwBase = gwEndpoint(savedGw || process.env.GATEWAY_URL);
      const res = await net.fetch(gwBase + '/api/payment/plans', {
        headers: token ? { Authorization: 'Bearer ' + token } : {}
      });
      const data = await res.json().catch(() => ({}));
      const plans = Array.isArray(data.plans) ? data.plans : (Array.isArray(data) ? data : null);
      if (plans && plans.length) return { success: true, plans, source: 'gateway' };
    } catch (e) { /* 远端不可用时用内置兜底，不阻塞 UI */ }
    return { success: true, plans: PAYMENT_PLANS_FALLBACK, source: 'fallback' };
  });

  ipcMain.handle('payment:openPortal', async (_, opts) => {
    const o = opts || {};
    const plan = PAYMENT_PORTAL_PLANS.indexOf(o.plan) >= 0 ? o.plan : '';
    const savedGw = (config.ai || {}).gatewayUrl || '';
    const gwBase = (savedGw || process.env.GATEWAY_URL || AI_PROVIDERS.gateway.baseURL || 'https://bluebubai.work').replace(/\/$/, '');
    const url = gwBase + '/pricing' + (plan ? '?plan=' + plan : '');
    try { await shell.openExternal(url); return { success: true, url }; }
    catch (e) { return { success: false, error: e.message }; }
  });

  // ===== Phase D · 产品工厂（磁盘为状态唯一真相）=====
  const productFactory = require('./product-factory');
  const pfSend = (payload) => {
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('product:files-changed', payload); } catch (e) {}
  };
  ipcMain.handle('product:state', (_, opts) => {
    try { return { success: true, ...productFactory.computeStages((opts || {}).root) }; }
    catch (e) { return { success: false, error: e.message }; }
  });
  ipcMain.handle('product:create', (_, opts) => productFactory.createScaffold((opts || {}).root, (opts || {}).name));
  ipcMain.handle('product:package', (_, opts) => productFactory.buildPackage((opts || {}).root));
  ipcMain.handle('product:readFile', (_, opts) => productFactory.readStateFile((opts || {}).root, (opts || {}).rel));
  ipcMain.handle('product:writeFile', (_, opts) => productFactory.writeStateFile((opts || {}).root, (opts || {}).rel, (opts || {}).content));
  ipcMain.handle('product:watch', (_, opts) => productFactory.startWatch((opts || {}).root, pfSend));
  ipcMain.handle('product:unwatch', () => productFactory.stopWatch());

  // unzip: plugins are usually distributed as a ZIP; extraction needs OS access
  ipcMain.handle('plugin:unzip', async (_, opts) => {
    try {
      const o = opts || {};
      if (!o.zipPath || !o.destDir) return { success: false, error: 'zipPath/destDir are required' };
      const { execFile } = require('child_process');
      await fs.promises.rm(o.destDir, { recursive: true, force: true }).catch(() => {});
      await fs.promises.mkdir(o.destDir, { recursive: true });
      const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
      await new Promise((resolve, reject) => {
        execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
          'Expand-Archive -Path ' + q(o.zipPath) + ' -DestinationPath ' + q(o.destDir) + ' -Force'],
          { windowsHide: true, timeout: 180000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) reject(new Error(String(stderr || stdout || err.message).slice(0, 600)));
            else resolve();
          });
      });
      return { success: true, destDir: o.destDir };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // 文件读写（带编码自动检测：UTF-8 BOM / 纯 UTF-8 / GBK 回退）
  ipcMain.handle('fs:readFile', (_, filePath) => {
    try {
      const buf = fs.readFileSync(filePath);
      // 1) UTF-8 BOM 直接按UTF-8
      if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
        return { success: true, content: buf.toString('utf-8').replace(/^\uFEFF/, ''), encoding: 'utf-8' };
      }
      // 2) 尝试严格 UTF-8 解码（TextDecoder fatal 模式）
      try {
        const td = new TextDecoder('utf-8', { fatal: true });
        const content = td.decode(buf);
        // 时BOM 但纯 ASCII/UTF-8 时直接返回
        return { success: true, content, encoding: 'utf-8' };
      } catch (utfErr) {
        // 3) UTF-8 解码失败 →GBK（覆盖中文Windows 常见 GB2312/GBK 编码文件）
        const iconv = (() => {
          try { return require('iconv-lite'); } catch (e) { return null; }
        })();
        if (iconv) {
          return { success: true, content: iconv.decode(buf, 'gbk'), encoding: 'gbk' };
        }
        // 无 iconv-lite 时的回退：手动 GBK→UTF-8 表不现实，用 latin1 兜底
        return { success: true, content: buf.toString('utf-8'), encoding: 'utf-8(疑似GBK)' };
      }
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // ============ 区域截图（对齐 Ekko regionSelection） ============
  let regionOverlay = null;
  let regionPending = null; // { resolve, reject }

  ipcMain.handle('screenshot:region', async () => {
    return new Promise((resolve, reject) => {
      regionPending = { resolve, reject };
      const display = screen.getPrimaryDisplay();
      const { width, height, scaleFactor } = display;
      if (regionOverlay && !regionOverlay.isDestroyed()) regionOverlay.destroy();
      regionOverlay = new BrowserWindow({
        x: display.bounds.x, y: display.bounds.y,
        width: display.bounds.width, height: display.bounds.height,
        frame: false, transparent: true, resizable: false,
        alwaysOnTop: true, skipTaskbar: true, hasShadow: false,
        backgroundColor: '#00000000',
        webPreferences: {
          preload: path.join(__dirname, 'region-preload.js'),
          contextIsolation: true, nodeIntegration: false, sandbox: false
        }
      });
      regionOverlay.setAlwaysOnTop(true, 'screen-saver');
      regionOverlay.loadFile(path.join(__dirname, '..', 'renderer', 'region-capture.html'));
      regionOverlay.show();
      regionOverlay.focus(); // 确保键盘焦点在遮罩，Esc 可取消
      regionOverlay.once('closed', () => {
        regionOverlay = null;
        if (regionPending) { regionPending.reject(new Error('已取消')); regionPending = null; }
      });
    });
  });

  // 遮罩框选完成 → 全屏截图并裁剪
  ipcMain.handle('region:selected', async (_, rect) => {
    // 先取走 pending，避免 destroy 触发 closed 事件抢先 reject
    const pending = regionPending;
    regionPending = null;
    try {
      if (regionOverlay && !regionOverlay.isDestroyed()) { regionOverlay.destroy(); regionOverlay = null; }
      if (!rect || rect.w <= 0 || rect.h <= 0) {
        if (pending) pending.reject(new Error('选区无效'));
        return { success: false, error: '选区无效' };
      }
      const display = screen.getPrimaryDisplay();
      const scale = display.scaleFactor || 1;
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: display.size.width * scale, height: display.size.height * scale } });
      const src = sources.find(s => s.display_id === String(display.id)) || sources[0];
      if (!src) {
        if (pending) pending.reject(new Error('无法捕获屏幕'));
        return { success: false, error: '无法捕获屏幕' };
      }
      // rect 来自遮罩页（CSS px / DIP）→ 按实际 thumbnail 与期望物理尺寸比例换算裁剪
      const expectW = Math.round(display.size.width * scale);
      const expectH = Math.round(display.size.height * scale);
      const real = src.thumbnail.getSize();
      const sx = real.width / expectW, sy = real.height / expectH;
      const crop = {
        x: Math.max(0, Math.round(rect.x * scale * sx)),
        y: Math.max(0, Math.round(rect.y * scale * sy)),
        width: Math.min(real.width, Math.round(rect.w * scale * sx)),
        height: Math.min(real.height, Math.round(rect.h * scale * sy))
      };
      const img = src.thumbnail.crop(crop);
      const png = img.toPNG();
      if (pending) pending.resolve({ success: true, png });
      return { success: true, png };
    } catch (e) {
      if (pending) pending.reject(e);
      return { success: false, error: e.message };
    }
  });
  ipcMain.handle('region:cancel', () => {
    if (regionOverlay && !regionOverlay.isDestroyed()) regionOverlay.destroy();
    regionOverlay = null;
    if (regionPending) { regionPending.reject(new Error('已取消')); regionPending = null; }
    return true;
  });

  // 剪贴板（朗读用）
  ipcMain.handle('clipboard:readText', () => clipboard.readText());
  ipcMain.handle('clipboard:writeText', (_, text) => { clipboard.writeText(String(text || '')); return true; });

  // ============ 看板统计（对齐 Ekko 看板） ============
  ipcMain.handle('dashboard:stats', async (_, rootPath) => {
    const start = Date.now();
    const result = { files: 0, dirs: 0, totalBytes: 0, extMap: {}, recent: [], skipped: 0 };
    const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '__pycache__', '.venv', 'venv', 'target', 'out', 'coverage']);
    const MAX_FILES = 60000;
    const walk = (dir, depth) => {
      if (result.files > MAX_FILES || depth > 9) { result.skipped++; return; }
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const en of entries) {
        if (result.files > MAX_FILES) { result.skipped++; return; }
        const full = path.join(dir, en.name);
        if (en.isDirectory()) {
          if (SKIP_DIRS.has(en.name)) { result.skipped++; continue; }
          result.dirs++;
          walk(full, depth + 1);
        } else {
          result.files++;
          try {
            const st = fs.statSync(full);
            result.totalBytes += st.size;
            if (result.recent.length < 10) result.recent.push({ name: en.name, path: full, mtime: st.mtimeMs });
          } catch (e) {}
          const ext = path.extname(en.name).toLowerCase() || '(无扩展名)';
          result.extMap[ext] = (result.extMap[ext] || 0) + 1;
        }
      }
    };
    try { walk(rootPath || '', 0); } catch (e) {}
    result.recent.sort((a, b) => b.mtime - a.mtime);
    result.recent = result.recent.slice(0, 10).map(r => ({ name: r.name, path: String(r.path).replace(rootPath || '', '…'), mtime: r.mtime }));
    result.elapsedMs = Date.now() - start;
    result.topExts = Object.entries(result.extMap).sort((a, b) => b[1] - a[1]).slice(0, 10);
    return result;
  });

  ipcMain.handle('fs:writeFile', (_, filePath, content) => {    try {
      ensureDir(path.dirname(filePath));
      // 自动快照（agent 修改前备份）
      try { snapshotFile(filePath); } catch (e) {}
      // 兼容 Buffer / ArrayBuffer / TypedArray / 字符串；Buffer 或二进制按原样写，字符串按 UTF-8
      let data = content;
      if (content && typeof content === 'object' && !Buffer.isBuffer(content)) {
        data = Buffer.from(content);
      }
      fs.writeFileSync(filePath, data, Buffer.isBuffer(data) ? undefined : 'utf-8');
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('fs:exists', (_, filePath) => fs.existsSync(filePath));

  ipcMain.handle('fs:listDir', (_, dirPath) => {
    try {
      const items = fs.readdirSync(dirPath, { withFileTypes: true });
      return {
        success: true,
        files: items.map(item => ({
          name: item.name,
          isDirectory: item.isDirectory(),
          path: path.join(dirPath, item.name)
        }))
      };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // 复制文件
  ipcMain.handle('fs:copyFile', (_, srcPath, destPath) => {
    try {
      fs.copyFileSync(srcPath, destPath);
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // ===== 读取 PDF 文件（对齐参考基线 pdf.js）=====
  ipcMain.handle('fs:readPdf', async (_, filePath, maxPages = 20) => {
    try {
      if (!fs.existsSync(filePath)) return { success: false, error: '文件不存在' };
      try {
        const pdf = require('pdf-parse');
        const buf = fs.readFileSync(filePath);
        const data = await pdf(buf);
        const pages = data.numpages || 1;
        const text = data.text || '';
        const pageTexts = text.split('\f');
        const limited = pageTexts.slice(0, maxPages);
        return { success: true, text: limited.join('\n---\n').slice(0, 30000), pages: limited.length, totalPages: pages, truncated: pageTexts.length > maxPages };
      } catch (pdfErr) {
        // pdf-parse 未安装，降级为简单字符串提取
        const buf = fs.readFileSync(filePath);
        const latin1 = buf.toString('latin1');
        const strings = latin1.match(/\((?:[^()\\]|\\.)*\)/g) || [];
        const extracted = strings.map(s => s.slice(1, -1)).filter(s => s.length > 10).join('\n');
        return { success: true, text: extracted.slice(0, 20000), pages: 1, totalPages: 1, truncated: extracted.length > 20000, note: 'pdf-parse未安装，降级提取' };
      }
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // ===== 图片分析（对齐参考基线 vision.js，需视觉模型）=====
  ipcMain.handle('fs:analyzeImage', async (_, filePath, prompt) => {
    try {
      if (!fs.existsSync(filePath)) return { success: false, error: '文件不存在' };
      const buf = fs.readFileSync(filePath);
      const ext = filePath.split('.').pop().toLowerCase();
      const mime = ext === 'jpg' ? 'image/jpeg' : 'image/' + ext;
      const b64 = buf.toString('base64');
      const dataUrl = 'data:' + mime + ';base64,' + b64;
      const aiCfg = config.ai || {};
      const provider = AI_PROVIDERS[aiCfg.provider] || AI_PROVIDERS.deepseek;
      const baseURL = netGuard.guardEndpoint(resolveAiBaseURL(aiCfg) || provider.baseURL, '识图 baseURL');
      const apiKey = aiCfg.apiKey || '';
      const url = baseURL + '/chat/completions';
      const resp = await fetchWithBackoff(() => net.fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
        body: JSON.stringify({
          model: resolveModel(null, aiCfg, provider),
          messages: [{ role: 'user', content: [
            { type: 'text', text: prompt || '请描述这张图片的内容' },
            { type: 'image_url', image_url: { url: dataUrl } }
          ]}],
          max_tokens: 1000
        })
      }), { label: 'fs:analyzeImage' });
      if (!resp.ok) {
        // 5xx/429 是服务的事，不是「模型不支持视觉」——退避重试用完还失败就这样说，别把用户推向换模型的死路。
        if (aiBackoff.isRetryableStatus(resp.status)) {
          return { success: false, error: '识图服务暂时不可用（' + resp.status + '），已自动重试仍失败，请稍后再试' };
        }
        return { success: false, error: 'API ' + resp.status + '（当前模型可能不支持视觉）' };
      }
      const data = await resp.json();
      return { success: true, description: (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '（无描述）' };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // ============ 终端 IPC ============
  
  // 创建终端
  ipcMain.handle('terminal:create', (_, options = {}) => {
    try {
      const terminal = terminalService.createTerminal(options);
      
      // 监听终端数据输出，通过 webContents 发送到渲染进程
      terminalService.onData(terminal.id, (data) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(`terminal:data:${terminal.id}`, data);
        }
      });
      
      // 监听终端退出
      terminalService.onExit(terminal.id, ({ exitCode, signal }) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(`terminal:exit:${terminal.id}`, { exitCode, signal });
        }
      });
      
      return { success: true, terminal };
    } catch (e) {
      console.error('创建终端失败:', e);
      return { success: false, error: e.message };
    }
  });
  
  // 向终端写入数据
  ipcMain.handle('terminal:write', (_, id, data) => {
    try {
      terminalService.write(id, data);
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  
  // 调整终端大小
  ipcMain.handle('terminal:resize', (_, id, cols, rows) => {
    try {
      terminalService.resize(id, cols, rows);
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  
  // 获取终端缓冲化
  ipcMain.handle('terminal:getBuffer', (_, id) => {
    try {
      const buffer = terminalService.getBuffer(id);
      return { success: true, buffer };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  
  // 清除终端缓冲化
  ipcMain.handle('terminal:clearBuffer', (_, id) => {
    try {
      terminalService.clearBuffer(id);
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  
  // 杀死终端
  ipcMain.handle('terminal:kill', (_, id) => {
    try {
      terminalService.kill(id);
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  
  // 获取终端列表
  ipcMain.handle('terminal:list', () => {
    try {
      const terminals = terminalService.listTerminals();
      return { success: true, terminals };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });
  
  // 执行命令（一次性执行）
  ipcMain.handle('terminal:execute', async (_, command, cwd, timeout, opts) => {
    try {
      const result = await terminalService.executeCommand(command, cwd, timeout, opts);
      return result;
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // ============ 审批审计落盘（ALIGN_LEDGER R2）============
  // 护栏结论由 terminal.js 自己写（audit-store.recordGuardVerdict），这里只开读写口：
  // 渲染层的 agent 轴决策/处置也汇到同一个目录，面板看的是「一份历史」而不是两套各记各的。
  ipcMain.handle('audit:append', (_e, ev) => auditStore.appendEvent(ev));
  ipcMain.handle('audit:list', (_e, filter) => auditStore.listEvents(filter || {}));
  ipcMain.handle('audit:clear', () => auditStore.clearEvents());
  ipcMain.handle('audit:openDir', () => {
    try {
      fs.mkdirSync(auditStore.getDir(), { recursive: true });
      return { ok: true, path: auditStore.getDir(), opened: shell.openPath(auditStore.getDir()) === '' };
    } catch (e) {
      return { ok: false, error: String(e && e.message) };
    }
  });

  // ============ Arduino 编译/烧录 ============
  // 自研本体 P0-1：arduino-cli 多路径探测（固定目录 → 用户配置 → PATH/常见安装位置）
  function resolveArduinoCli() {
    const candidates = [
      path.join(app.getPath('appData'), 'codelab-desktop', 'tools', 'arduino-cli', 'arduino-cli.exe'),
      path.join('C:\\Program Files\\Arduino CLI', 'arduino-cli.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Arduino15', 'arduino-cli.exe'),
      path.join(process.env.USERPROFILE || '', 'AppData', 'Local', 'Arduino15', 'arduino-cli.exe')
    ];
    for (const c of candidates) {
      try { if (fs.existsSync(c)) return c; } catch (e) {}
    }
    // 最后尝试 PATH（where.exe）
    try {
      const r = execSync('where.exe arduino-cli', { encoding: 'utf8', timeout: 4000 });
      const first = r.split(/\r?\n/).map(s => s.trim()).find(s => s && fs.existsSync(s));
      if (first) return first;
    } catch (e) {}
    return candidates[0]; // 兜底：返回默认路径（runArduinoCli 内会判不存在）
  }
  const ARDUINO_CLI = resolveArduinoCli();
  // 例renderer run_test 获取真实路径（避免 PATH 缺失导致 'arduino-cli' 裸命令失败）
  ipcMain.handle('toolchain:getArduinoCliPath', () => {
    const p = resolveArduinoCli();
    return { path: p, exists: fs.existsSync(p) };
  });

  // toolchain.status：检测 arduino-cli + 平台 + 库（对齐参考基线）
  ipcMain.handle('toolchain:status', async () => {
    const p = resolveArduinoCli();
    const cliExists = fs.existsSync(p);
    let version = '';
    let platforms = [];
    if (cliExists) {
      try {
        const v = await new Promise(r => execFile(p, ['version'], { timeout: 10000 }, (e, so) => r((so || '').trim())));
        version = v;
        const pl = await new Promise(r => execFile(p, ['core', 'list'], { timeout: 10000 }, (e, so) => r(so || '')));
        platforms = pl.split('\n').slice(1).filter(l => l.trim()).map(l => l.split(/\s{2,}/)[0].trim());
      } catch (e) {}
    }
    return {
      ok: cliExists && platforms.length > 0,
      cliPath: p,
      cliExists,
      version,
      platforms,
    error: cliExists ? (platforms.length ? '' : 'no platforms installed') : 'arduino-cli not installed'
    };
  });

  // 方案 C 收尾：统一依赖/工具链聚合状态（deps:install 装到 TOOLS_DIR 的工具 + arduino-cli）
  ipcMain.handle('deps:status', async () => {
    const TOOLS_DIR = path.join(app.getPath('userData'), 'tools');
    const items = [];
    const duSync = (d) => {
      let total = 0;
      try {
        for (const e of fs.readdirSync(d)) {
          const fp = path.join(d, e);
          try { const st = fs.statSync(fp); if (st.isDirectory()) total += duSync(fp); else total += st.size; } catch (_) {}
        }
      } catch (_) {}
      return total;
    };
    try {
      if (fs.existsSync(TOOLS_DIR)) {
        for (const sub of fs.readdirSync(TOOLS_DIR)) {
          const dir = path.join(TOOLS_DIR, sub);
          let isDir = false;
          try { isDir = fs.statSync(dir).isDirectory(); } catch (_) {}
          if (!isDir) continue;
          const binDir = path.join(dir, 'bin');
          let hasBin = false, mainExe = '';
          try {
            if (fs.existsSync(binDir) && fs.statSync(binDir).isDirectory()) {
              hasBin = true;
              const exe = fs.readdirSync(binDir).find(f => /\.exe$/i.test(f));
              if (exe) mainExe = exe;
            }
          } catch (_) {}
          let sizeBytes = 0;
          try { sizeBytes = duSync(dir); } catch (_) {}
          items.push({ name: sub, hasBin, mainExe, sizeBytes });
        }
      }
    } catch (e) {}
    const p = resolveArduinoCli();
    return { toolsDir: TOOLS_DIR, exists: fs.existsSync(TOOLS_DIR), items, arduino: { cliExists: fs.existsSync(p), path: p } };
  });

  // ============ Coding-Agent CLI 安装/检测（对齐 Ekko Agent Manager：npm 安装真实 CLI）============
  const CLI_AGENTS = [
    { id: 'claude-code', name: 'Claude Code', command: 'claude', packageName: '@anthropic-ai/claude-code', docs: '', manual: false },
    { id: 'codex', name: 'Codex', command: 'codex', packageName: '@openai/codex', docs: '', manual: false },
    { id: 'pi', name: 'Pi', command: 'pi', packageName: '@earendil-works/pi-coding-agent', docs: '', manual: false },
    { id: 'grok', name: 'Grok', command: 'grok', packageName: '@xai-official/grok', docs: '', manual: false },
    { id: 'opencode', name: 'OpenCode', command: 'opencode', packageName: 'opencode-ai', docs: '', manual: false },
    { id: 'dsh', name: 'DeepSeek Harness', command: 'dsh', packageName: '@deepseek-ai/dsh', docs: '', manual: false },
    { id: 'qwen', name: 'Qwen Code', command: 'qwen', packageName: '@qwen-code/qwen-code', docs: '', manual: false },
    { id: 'kimi', name: 'Kimi Code', command: 'kimi', packageName: '@moonshot-ai/kimi-code', docs: '', manual: false },
    { id: 'codebuddy', name: 'CodeBuddy', command: 'codebuddy', packageName: '@tencent-ai/codebuddy-code', docs: '', manual: false },
    { id: 'qoder', name: 'Qoder', command: 'qoder', packageName: '@qoder-ai/qodercli', docs: '', manual: false },
    { id: 'copilot', name: 'GitHub Copilot', command: 'copilot', packageName: '@github/copilot', docs: '', manual: false },
    { id: 'cursor', name: 'Cursor', command: 'agent', packageName: '', docs: 'https://cursor.com/install', manual: true },
    { id: 'antigravity', name: 'Antigravity', command: 'agy', packageName: '', docs: 'https://antigravity.google/docs/cli/install', manual: true },
    { id: 'zcode', name: 'ZCode', command: 'zcode', packageName: '', docs: 'https://zcode.z.ai/', manual: true }
  ];
  const agentCliBusy = new Set();
  // 单轮非交互执行参数（对齐各 CLI print/run 模式；不支持的返回明确提示）
  function cliRunArgs(def, prompt) {
    const P = prompt || '';
    switch (def.id) {
      case 'claude-code': return ['-p', P, '--output-format', 'text'];
      case 'codex': return ['exec', P];
      case 'opencode': return ['run', P];
      case 'qwen': return ['-p', P];
      case 'kimi': return ['-p', P];
      case 'grok': return ['-p', P];
      case 'codebuddy': return ['-p', P];
      case 'pi': return ['-p', P];
      case 'dsh': return ['--profile', 'headless', P]; // dsh 单轮执行：--profile headless <task>（-p 是 --profile 简写，会把 prompt 当 profile 名）
      default: return null;
    }
  }
  async function runAgentCli(id, prompt) {
    const def = CLI_AGENTS.find(a => a.id === id);
    if (!def || def.manual) return { success: false, error: '未知或需手动安装的 Agent: ' + id };
    const args = cliRunArgs(def, prompt);
    if (!args) return { success: false, error: '该 CLI 暂不支持单轮执行（' + def.name + '）' };
    const cmdPath = await resolveCommandPath(def.command);
    if (!cmdPath) return { success: false, error: def.command + ' 未安装' };
    try {
      const out = await runCli(cmdPath, args, 5 * 60 * 1000);
      if (out.code === 0 && out.out.trim()) return { success: true, output: out.out.trim(), error: '' };
      if (out.code === 0 && !out.out.trim()) return { success: false, error: 'CLI 无输出（' + (out.err.trim().slice(0, 200) || '可能是交互模式或未登录') + '）' };
      return { success: false, error: (out.err.trim() || out.msg).slice(0, 300) };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  function npmCmd() { return process.platform === 'win32' ? 'npm.cmd' : 'npm'; }
  function resolveCommandPath(command) {
    return new Promise((resolve) => {
      const cmd = process.platform === 'win32' ? 'where' : 'which';
      execFile(cmd, [command], { timeout: 5000 }, (err, stdout) => {
        // where 输出 CRLF；Windows 上优先 .cmd/.bat/.exe（npm bin 第一行常是无扩展名 shell 脚本，无法直接 spawn）
        const lines = err ? [] : String(stdout || '').trim().split('\n').map(s => s.trim()).filter(Boolean);
        const line = lines.find(s => /\.(cmd|bat|exe)$/i.test(s)) || lines[0] || '';
        resolve(line);
      });
    });
  }
  // Windows 上 npm 全局安装的 CLI 是 .cmd 批处理：execFile 无法直跑 .cmd，cmd.exe /c 又被引号/空格截断困扰。
  // 根治：解析 npm 生成的 .cmd，提取其真实 node 入口脚本（node_modules/<pkg>/bin/*.js），用 node 直接执行。
  function resolveNodeScriptFromCmd(cmdPath) {
    try {
      const txt = fs.readFileSync(cmdPath, 'utf8');
      // npm .cmd 执行行形如 "%_prog%"  "%dp0%\node_modules\<pkg>\bin\<bin>" %* —— 匹配 %_prog% 之后的 bin 入口
      // 注意不能匹配前面 SET "_prog=%dp0%\node.exe" 那行（第一个 %dp0% 出现）
      const m = txt.match(/"%_prog%"\s+"%dp0%[\\/]([^"%\s]+)/i);
      if (!m) return '';
      return path.join(path.dirname(cmdPath), m[1].replace(/\\/g, path.sep));
    } catch (e) { return ''; }
  }
  function runCli(cmdPath, args, timeoutMs) {
    return new Promise((resolve) => {
      const opts = { timeout: timeoutMs || 5 * 60 * 1000, maxBuffer: 20 * 1024 * 1024, env: process.env, windowsHide: true };
      const done = (e, so, se) => resolve({ code: e ? e.code : 0, out: String(so || ''), err: String(se || ''), msg: e ? e.message : '' });
      const lower = String(cmdPath).toLowerCase();
      if (process.platform === 'win32' && /\.(cmd|bat|ps1)$/.test(lower)) {
        const script = resolveNodeScriptFromCmd(cmdPath);
        if (script) {
          const nodeBin = path.join(path.dirname(cmdPath), 'node.exe');
          const nodeCmd = fs.existsSync(nodeBin) ? nodeBin : 'node';
          execFile(nodeCmd, [script, ...args], opts, done);
        } else {
          execFile(process.env.ComSpec || 'cmd.exe', ['/c', cmdPath, ...args], opts, done);
        }
      } else {
        execFile(cmdPath, args, opts, done);
      }
    });
  }
  function extractCliVersion(raw) {
    const m = String(raw || '').match(/\d+\.\d+\.\d+[^\s]*/);
    return m ? m[0] : String(raw || '').trim().slice(0, 40);
  }
  async function detectAgentCli(def) {
    if (def.manual) return { id: def.id, name: def.name, manual: true, docs: def.docs, installed: false, error: '需手动安装（见指南）' };
    try {
      const cmdPath = await resolveCommandPath(def.command);
      if (!cmdPath) return { id: def.id, name: def.name, installed: false, error: '未安装（可用「安装」一键 npm 安装）' };
      const r = await runCli(cmdPath, ['--version'], 8000);
      const raw = (r.out || r.err || '').trim();
      return { id: def.id, name: def.name, installed: true, version: extractCliVersion(raw), path: cmdPath };
    } catch (e) {
      return { id: def.id, name: def.name, installed: false, error: e.message };
    }
  }
  async function mutateAgentCli(action, id) {
    const def = CLI_AGENTS.find(a => a.id === id);
    if (!def) return { success: false, error: '未知 Agent: ' + id };
    if (def.manual || !def.packageName) return { success: false, error: '该 Agent 需手动安装（见安装指南）', docs: def.docs };
    if (agentCliBusy.has(id)) return { success: false, error: '操作已在进行中' };
    agentCliBusy.add(id);
    const send = (percent, message) => { try { mainWindow.webContents.send('codingAgents:progress', { id, percent, message }); } catch (e) {} };
    try {
      send(3, 'npm ' + action + ' ' + def.packageName + ' …');
      const args = action === 'install' ? ['install', '-g', def.packageName]
        : action === 'update' ? ['update', '-g', def.packageName]
        : ['uninstall', '-g', def.packageName];
      const result = await new Promise((resolve) => {
        let out = '';
        const proc = spawn(npmCmd(), args, { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
        const onData = (d) => { const s = String(d || '').trim(); if (s) { out += s + '\n'; send(Math.min(85, 5 + out.length / 8), s.slice(0, 120)); } };
        proc.stdout.on('data', onData); proc.stderr.on('data', onData);
        const timer = setTimeout(() => { try { proc.kill(); } catch (e) {} resolve({ ok: false, error: '超时（10 分钟）', out }); }, 10 * 60 * 1000);
        proc.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message, out }); });
        proc.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, out }); });
      });
      send(95, result.ok ? (action === 'install' ? '安装完成' : action === 'update' ? '更新完成' : '已卸载') : '失败');
      if (!result.ok) send(100, String(result.error || result.out).slice(-200));
      return { success: result.ok, error: result.ok ? '' : (result.error || String(result.out).slice(-300)), out: String(result.out).slice(-400) };
    } catch (e) {
      send(100, '失败：' + e.message);
      return { success: false, error: e.message };
    } finally {
      agentCliBusy.delete(id);
    }
  }

  ipcMain.handle('codingAgents:list', async () => ({ success: true, agents: await Promise.all(CLI_AGENTS.map(detectAgentCli)) }));
  ipcMain.handle('codingAgents:detect', async (_, opts) => {
    const def = CLI_AGENTS.find(a => a.id === (opts && opts.id));
    return def ? await detectAgentCli(def) : { id: (opts && opts.id), installed: false, error: 'unknown' };
  });
  ipcMain.handle('codingAgents:install', (_, opts) => mutateAgentCli('install', opts && opts.id));
  ipcMain.handle('codingAgents:update', (_, opts) => mutateAgentCli('update', opts && opts.id));
  ipcMain.handle('codingAgents:remove', (_, opts) => mutateAgentCli('remove', opts && opts.id));
  ipcMain.handle('codingAgents:run', (_, opts) => runAgentCli(opts && opts.id, opts && opts.prompt));

  // ============ ESP32 工具链自动安装（商业化：首次启动自动下载） ============
  const ESP32_ADDITIONAL_URLS = [
    'https://jihulab.com/esp32-arduino/esp32/-/raw/gh-pages/package_esp32_index.json',
    'https://espressif.github.io/arduino-esp32/package_esp32_index.json'
  ].join(',');

  function isEsp32Installed() {
    try {
      const hwDir = path.join(ARDUINO_DATA_DIR, 'packages', 'esp32', 'hardware', 'esp32');
      if (!fs.existsSync(hwDir)) return false;
      return fs.readdirSync(hwDir).some(v => /^\d+\.\d+\.\d+/.test(v));
    } catch (e) { return false; }
  }

  function sendToolchainProgress(stage, percent, message) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('toolchain:progress', { stage, percent, message });
    }
  }

  async function ensureEsp32Toolchain() {
    if (isEsp32Installed()) {
      console.log('✅ ESP32 平台已安装，跳过自动下载');
      sendToolchainProgress('done', 100, 'ESP32 工具链已就绪');
      return { installed: true, skipped: true };
    }
    if (!fs.existsSync(ARDUINO_CLI)) {
      const msg = 'arduino-cli 未找到，无法自动安装 ESP32 工具链';
      console.error('❌', msg);
      sendToolchainProgress('error', 0, msg);
      return { installed: false, error: msg };
    }
    console.log('📦 开始自动安装 ESP32 工具链（约 1.5GB，请耐心等待）...');
    sendToolchainProgress('installing', 0, '正在准备 ESP32 工具链，首次需要下载约 1.5GB...');

    return new Promise((resolve) => {
      const args = ['core', 'install', 'esp32:esp32@3.3.11', '--additional-urls', ESP32_ADDITIONAL_URLS, '--no-color'];
      const child = spawn(ARDUINO_CLI, args, {
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stderrBuf = '';
      let lastProgress = 0;

      child.stderr.on('data', (data) => {
        const text = data.toString();
        stderrBuf += text;
        // arduino-cli 进度格式："Downloading packages: [===>    ] 45% ..."
        // 或 "Downloading esp32:esp32@3.3.11: 12%"
        const m = text.match(/(\d+)%/);
        if (m) {
          const pct = parseInt(m[1], 10);
          if (pct > lastProgress) {
            lastProgress = pct;
            // 下载阶段 0-90%，安装阶段 90-100%
            const mapped = Math.min(90, pct);
            sendToolchainProgress('downloading', mapped, `正在下载 ESP32 工具链... ${mapped}%`);
          }
        }
        // 识别关键阶段
        if (/Installing platform/.test(text)) sendToolchainProgress('installing', 92, '正在安装 ESP32 平台...');
        if (/Installing tool esp32-arduino-libs/.test(text)) sendToolchainProgress('installing', 95, '正在安装 ESP32 库文件...');
        if (/Configuring esp32:esp32/.test(text)) sendToolchainProgress('installing', 98, '正在配置...');
      });
      child.stdout.on('data', (data) => { stderrBuf += data.toString(); });

      child.on('close', (code) => {
        if (code === 0 && isEsp32Installed()) {
          console.log('✅ ESP32 工具链安装完成');
          sendToolchainProgress('done', 100, 'ESP32 工具链安装完成');
          resolve({ installed: true, skipped: false });
        } else {
          const tail = stderrBuf.split('\n').slice(-10).join('\n');
          const msg = `ESP32 工具链安装失败（退出码 ${code}）: ${tail.slice(-500)}`;
          console.error('❌', msg);
          sendToolchainProgress('error', 0, '安装失败，请检查网络后重试');
          resolve({ installed: false, error: msg });
        }
      });
      child.on('error', (err) => {
        const msg = '启动 arduino-cli 失败: ' + err.message;
        console.error('❌', msg);
        sendToolchainProgress('error', 0, msg);
        resolve({ installed: false, error: msg });
      });
    });
  }

  // IPC：手动触发工具链安装（前端"重试"按钮）
  ipcMain.handle('toolchain:ensure', async () => {
    return await ensureEsp32Toolchain();
  });

  // ============ arduino-cli 本体一键安装（跨平台）============
  // 检测未安装时下载官方二进制到应用数据目录；已有则跳过。进度经 toolchain:progress 推送。
  ipcMain.handle('toolchain:installCli', async () => {
    const p = resolveArduinoCli();
    if (fs.existsSync(p)) return { ok: true, path: p, message: 'arduino-cli 已存在' };
    const send = (data) => { try { mainWindow.webContents.send('toolchain:progress', { stage: 'cli', ...data }); } catch (e) {} };
    try {
      const os = process.platform;
      const arch = process.arch === 'arm64' ? 'arm64' : (process.arch === 'x64' ? '64bit' : '32bit');
      const ver = '1.1.1';
      let url;
      if (os === 'win32') url = 'https://downloads.arduino.cc/arduino-cli/arduino-cli_' + ver + '_Windows_64bit.zip';
      else if (os === 'darwin') url = 'https://downloads.arduino.cc/arduino-cli/arduino-cli_' + ver + '_macOS_' + (process.arch === 'arm64' ? 'ARM64' : '64bit') + '.tar.gz';
      else url = 'https://downloads.arduino.cc/arduino-cli/arduino-cli_' + ver + '_Linux_' + arch + '.tar.gz';
      send({ message: '开始下载 arduino-cli ' + ver + ' …', progress: 5 });
      const dlDir = path.join(app.getPath('appData'), 'codelab-desktop', 'tools', 'arduino-cli');
      fs.mkdirSync(dlDir, { recursive: true });
      const tmp = path.join(dlDir, 'dl-' + Date.now());
      const resp = await new Promise((resolve, reject) => {
        const req = require('https').get(url, res => {
          if (res.statusCode >= 400) { reject(new Error('HTTP ' + res.statusCode)); return; }
          resolve(res);
        });
        req.on('error', reject);
        req.setTimeout(60000, () => { req.destroy(new Error('下载超时')); });
      });
      const total = parseInt(resp.headers['content-length'] || '0', 10);
      let got = 0;
      const ws = fs.createWriteStream(tmp);
      resp.pipe(ws);
      resp.on('data', chunk => { got += chunk.length; if (total) send({ progress: 10 + Math.round(80 * got / total) }); });
      await new Promise((resolve, reject) => { ws.on('finish', resolve); ws.on('error', reject); });
      send({ progress: 92, message: '解压安装…' });
      // 解压：zip 用 unzip，tar.gz 用 tar
      const exeName = os === 'win32' ? 'arduino-cli.exe' : 'arduino-cli';
      const outDir = dlDir;
      if (os === 'win32') {
        await new Promise((resolve, reject) => {
          const cp = require('child_process').spawn('powershell', ['-NoProfile', '-Command', 'Expand-Archive -Path "' + tmp + '" -DestinationPath "' + outDir + '" -Force']);
          cp.on('close', resolve); cp.on('error', reject);
        });
      } else {
        await new Promise((resolve, reject) => {
          const cp = require('child_process').spawn('tar', ['-xzf', tmp, '-C', outDir]);
          cp.on('close', resolve); cp.on('error', reject);
        });
      }
      // 清理下载临时文件
      try { fs.unlinkSync(tmp); } catch (e) {}
      const installed = path.join(outDir, exeName);
      send({ progress: 100, message: '安装完成', path: installed });
      return { ok: fs.existsSync(installed), path: installed, message: 'arduino-cli 安装' + (fs.existsSync(installed) ? '完成' : '失败') };
    } catch (e) {
      send({ message: '安装失败：' + e.message });
      return { ok: false, error: e.message };
    }
  });

  // ===== 方案 C：通用外部依赖一键安装（复用 downloadFile/extractZip 底座）=====
  // 与 toolchain:installCli 完全独立：不改动旧进度事件，新开 deps:progress channel，
  // payload 统一 {stage, percent, message, name}，避免影响 ESP32 安装条与全局 modal。
  const depsAbort = new Map();
  function sendDepsProgress(name, stage, percent, message) {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('deps:progress', { name, stage, percent, message });
      }
    } catch (e) {}
  }
  async function installDependency(opts) {
    const o = opts || {};
    const name = String(o.name || '');
    const send = (stage, percent, message) => sendDepsProgress(name, stage, percent, message);
    // 参考基线 对齐：exeRelPath 现在可缺省（装完按 destDir 自动探测可执行文件），
    // 但 name / url 仍是硬性前置。
    if (!name || !o.url) {
      return { ok: false, name, stage: 'args', error: '缺少 name/url' };
    }
    const destDir = o.destDir || path.join(TOOLS_DIR, name);
    const mirrors = Array.isArray(o.mirrors) && o.mirrors.length ? o.mirrors : [o.url];
    const controller = new AbortController();
    depsAbort.set(name, controller);
    try {
      send('checking', 0, '检查是否已安装');
      // 已安装判定：有 exeRelPath 时按它判；否则看 destDir 里是否已有可执行文件
      let exePath = '';
      if (o.exeRelPath) {
        exePath = path.join(destDir, o.exeRelPath);
        if (fs.existsSync(exePath)) {
          send('done', 100, '已安装，跳过下载');
          return { ok: true, name, path: exePath, cached: true, skipped: true };
        }
      } else {
        const SPEC = require('../packages/engine/plugin-installer-spec.cjs');
        const probe = SPEC.detectExeRelPath(destDir, name, SPEC.exeCandidates(process.platform));
        if (probe) {
          exePath = path.join(destDir, probe);
          send('done', 100, '已安装，跳过下载');
          return { ok: true, name, path: exePath, cached: true, skipped: true };
        }
      }
      fs.mkdirSync(destDir, { recursive: true });
      const tmp = path.join(destDir, 'dl-' + Date.now() + (o.archive === 'tar.gz' ? '.tgz' : '.zip'));
      let lastErr = null;
      for (let i = 0; i < mirrors.length; i++) {
        if (controller.signal.aborted) return { ok: false, name, cancelled: true, stage: 'cancelled', error: '用户取消' };
        try {
          send('downloading', 5, '下载中（源 ' + (i + 1) + '/' + mirrors.length + '）');
          // 参考基线 对齐：fileName 通配时，先 HEAD 探测真实文件名，避免 404 静默失败
          let srcUrl = mirrors[i];
          if (o.fileNamePattern && o.fileNamePattern.prefix) {
            try {
              const SPEC = require('../packages/engine/plugin-installer-spec.cjs');
              const dirUrl = mirrors[i].replace(/\/[^/]*$/, '');
              const listing = await fetch(dirUrl, { headers: { 'User-Agent': 'BubaiCode' } });
              if (listing.ok) {
                const html = await listing.text();
                const re = new RegExp('href="([^"]*)"', 'gi');
                let m2, hit = '';
                const pfx = o.fileNamePattern.prefix, sfx = o.fileNamePattern.suffix || '';
                while ((m2 = re.exec(html)) !== null) {
                  const nm = m2[1].split('/').pop();
                  if (nm.startsWith(pfx) && (!sfx || nm.endsWith(sfx))) { hit = m2[1]; break; }
                }
                if (hit) srcUrl = /^https?:/i.test(hit) ? hit : dirUrl.replace(/\/+$/, '') + '/' + hit.replace(/^\/+/, '');
              }
            } catch (e) { /* 探测失败则用原 URL 继续 */ }
          }
          await downloadFile(srcUrl, tmp);
          const size = fs.statSync(tmp).size;
          if (size < (o.minBytes || 1000000)) throw new Error('下载内容过小(' + size + 'B)，疑似错误页');
          if (o.sha256) {
            send('verifying', 80, '校验 sha256');
            const digest = require('crypto').createHash('sha256').update(fs.readFileSync(tmp)).digest('hex');
            if (digest.toLowerCase() !== String(o.sha256).toLowerCase()) throw new Error('sha256 校验失败');
          }
          send('extracting', 90, '解压中');
          if (o.archive === 'tar.gz') {
            await new Promise((resolve, reject) => {
              const cp = require('child_process');
              cp.execFile('tar', ['-xzf', tmp, '-C', destDir], { timeout: 120000 }, (err) => err ? reject(err) : resolve());
            });
          } else {
            await extractZip(tmp, destDir);
            // 顶层单目录时铺平（clangd 型 zip），避免 exeRelPath 落空
            if (o.flatten) {
              const entries = fs.readdirSync(destDir).filter(n => n !== path.basename(tmp));
              if (entries.length === 1 && fs.statSync(path.join(destDir, entries[0])).isDirectory()) {
                const inner = path.join(destDir, entries[0]);
                for (const f of fs.readdirSync(inner)) {
                  try { fs.renameSync(path.join(inner, f), path.join(destDir, f)); } catch (e) {}
                }
                try { fs.rmdirSync(inner); } catch (e) {}
              }
            }
          }
          try { fs.unlinkSync(tmp); } catch (e) {}
          // exeRelPath 缺省 → 解压后自动探测
          if (!o.exeRelPath) {
            const SPEC = require('../packages/engine/plugin-installer-spec.cjs');
            const probe = SPEC.detectExeRelPath(destDir, name, SPEC.exeCandidates(process.platform));
            if (!probe) throw new Error('解压后未找到可执行文件（可显式声明 exeRelPath）');
            exePath = path.join(destDir, probe);
          }
          if (!fs.existsSync(exePath)) throw new Error('解压后未找到 ' + o.exeRelPath + '（可尝试 flatten:true）');
          send('done', 100, '安装完成');
          return { ok: true, name, path: exePath, cached: false, skipped: false };
        } catch (e) {
          if (controller.signal.aborted) return { ok: false, name, cancelled: true, stage: 'cancelled', error: '用户取消' };
          lastErr = e.message;
          try { fs.unlinkSync(tmp); } catch (e2) {}
        }
      }
      send('error', 0, '安装失败：' + lastErr);
      return { ok: false, name, stage: 'download', error: lastErr || '未知错误', triedUrls: mirrors.length };
    } finally {
      depsAbort.delete(name);
    }
  }
  ipcMain.handle('deps:install', async (_e, opts) => installDependency(opts));
  ipcMain.handle('deps:cancel', async (_e, payload) => {
    const name = String((payload && payload.name) || '');
    const c = depsAbort.get(name);
    if (c) { c.abort(); sendDepsProgress(name, 'cancelled', 0, '已取消'); return { ok: true, name, cancelled: true }; }
    return { ok: false, name, error: '没有进行中的安装' };
  });

  // Windows: arduino-cli / CMake / python subprocesses fail silently on
  // non-ASCII project paths (e.g. a Chinese project folder name) because the
  // spawned tools resolve scripts/paths with the system codepage. Map such a
  // cwd to an ASCII directory junction (mklink /J, no admin needed) so the
  // child runs from an ASCII path while all writes land in the real project
  // directory. The junction is keyed by a hash of the real path and reused.
  function asciiCwd(realCwd) {
    if (!realCwd || process.platform !== 'win32') return { cwd: realCwd, link: null };
    if (/^[\x00-\x7F]*$/.test(realCwd)) return { cwd: realCwd, link: null };
    try {
      const key = require('crypto').createHash('md5').update(realCwd).digest('hex').slice(0, 12);
      const link = path.join(os.tmpdir(), 'bubaicode-ac-' + key);
      if (!fs.existsSync(link)) {
        try { fs.symlinkSync(realCwd, link, 'junction'); } catch (e) { return { cwd: realCwd, link: null }; }
      }
      return { cwd: link, link };
    } catch (e) { return { cwd: realCwd, link: null }; }
  }

  // 正在跑的 arduino-cli（编译/烧录），compile:cancel 按这份登记杀进程树。
  // 终端服务里另有一份（executeCommand 走 exec 的那条编译路径），取消时两处一起收口。
  const compileTasks = createKillableTasks({
    kill: killProcessTree,
    onError: (e) => console.warn('[compile] 取消失败:', (e && e.message) || e)
  });

  // opts.cancelTag 非空（「编译」/「烧录」）时才可被 compile:cancel 中止；
  // core:list、board:list 这类秒级查询不登记，免得取消按钮捎带杀掉无关查询。
  function runArduinoCli(args, cwd, opts) {
    const tag = opts && typeof opts.cancelTag === 'string' ? opts.cancelTag : '';
    return new Promise((resolve) => {
      if (!fs.existsSync(ARDUINO_CLI)) {
        resolve({ success: false, error: 'arduino-cli 未找到，请先安装 Arduino 编译插件', code: -1 });
        return;
      }
      const ac = asciiCwd(cwd || process.cwd());
      let taskId = 0;
      const child = execFile(ARDUINO_CLI, args, { cwd: ac.cwd, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
        const output = (stdout || '') + (stderr || '');
        const cancelled = taskId > 0 && compileTasks.isCancelled(taskId);
        if (taskId > 0) compileTasks.end(taskId);
        if (cancelled) {
          // 被杀的 err 是信号退出，不先分流就会报成「编译失败: null」，上层还会顺势唤起 AI 误诊
          resolve({ success: false, cancelled: true, error: tag + '已取消', output, code: -1 });
          return;
        }
        resolve({ success: !err, error: err ? err.message : '', output, code: err ? (err.code || 1) : 0 });
      });
      // child 的 pid 在 execFile 返回时已确定，登记必须紧跟其后（回调至少晚一个 tick）
      if (tag) taskId = compileTasks.begin(tag, child);
    });
  }

  // 取消编译/烧录：两条出站都收口，用户点一次就全停（对齐 ChipCode compile:cancel 的语义）
  ipcMain.handle('compile:cancel', async () => {
    const killed = compileTasks.cancel().concat(terminalService.cancelExecutions());
    if (!killed.length) return { ok: false, cancelled: [], error: '没有进行中的编译/烧录' };
    const tags = killed.map(k => k.tag);
    console.log('[compile] 已取消: ' + tags.join(','));
    return { ok: true, cancelled: tags, count: killed.length };
  });

  /**
   * Arduino sketch 目录规范化：
   * arduino-cli 要求 .ino 文件名必须与所在目录同名（如 esp32_robot/esp32_robot.ino）
   * 若用户的 .ino 位于不同名目录（如 PlatformIO 风格 src/esp32_robot.ino），
   * 自动创建临时同名目录并复到sketch 源文件，编译完成后清理　
   * @returns {{ target: string, cleanup: string|null, created: boolean }}
   */
  function normalizeSketchDir(sketchPath) {
    if (!sketchPath || !/\.ino$/i.test(sketchPath)) {
      return { target: sketchPath, cleanup: null, created: false };
    }
    const dir = path.dirname(sketchPath);
    const base = path.basename(sketchPath, path.extname(sketchPath));
    if (path.basename(dir) === base) {
      return { target: dir, cleanup: null, created: false };
    }
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bubaicode-sketch-'));
    const target = path.join(tmpRoot, base);
    fs.mkdirSync(target, { recursive: true });
    let copied = 0;
    for (const f of fs.readdirSync(dir)) {
      const src = path.join(dir, f);
      const dst = path.join(target, f);
      try {
        if (fs.statSync(src).isFile()) { fs.copyFileSync(src, dst); copied++; }
      } catch (e) { /* 跳过不可复制项*/ }
    }
    return { target, cleanup: tmpRoot, created: copied > 0 };
  }

  // 编译核心：供 compile:arduino 与 compile:aiFix 复用
  async function doCompile(sketchPath, fqbn, outputDir, opts) {
    if (!sketchPath) return { success: false, error: '缺少 sketchPath' };
    // 2026-10-17：fqbn 缺失时用 Board.guessFQBN 兜底（无需先 select_board）
    let effectiveFqbn = fqbn;
    if (!effectiveFqbn) {
      effectiveFqbn = Board.guessFQBN(sketchPath);
      if (effectiveFqbn) console.log('📌 已按 sketch 推断 FQBN:', effectiveFqbn);
    }
    if (!effectiveFqbn) return { success: false, error: '缺少 fqbn（开发板型号）' };
    const norm = normalizeSketchDir(sketchPath);
    const args = ['compile', '--fqbn', effectiveFqbn];
    if (outputDir) args.push('--output-dir', outputDir);
    args.push(norm.target);
    const result = await runArduinoCli(args, path.dirname(norm.target), opts);
    if (norm.cleanup) { try { fs.rmSync(norm.cleanup, { recursive: true, force: true }); } catch (e) {} }
    return result;
  }
  ipcMain.handle('compile:arduino', async (_, options) => {
    const { sketchPath, fqbn, outputDir } = options || {};
    return doCompile(sketchPath, fqbn, outputDir, { cancelTag: '编译' });
  });

  ipcMain.handle('compile:upload', async (_, options) => {
    const { sketchPath, fqbn, port } = options || {};
    if (!sketchPath) return { success: false, error: '缺少 sketchPath' };
    // 2026-10-17：fqbn 缺失时用 Board.guessFQBN 兜底
    let effectiveFqbn = fqbn;
    if (!effectiveFqbn) {
      effectiveFqbn = Board.guessFQBN(sketchPath);
      if (effectiveFqbn) console.log('📌 已按 sketch 推断 FQBN:', effectiveFqbn);
    }
    if (!effectiveFqbn) return { success: false, error: '缺少 fqbn' };
    if (!port) return { success: false, error: '缺少端口（port）' };
    const norm = normalizeSketchDir(sketchPath);
    // 2026-11-16 修复：改用 compile -u（现编现烧），避免 `arduino-cli upload` 上传缓存里的旧产物
    // （compile:arduino 与 upload 各自 normalizeSketchDir 生成不同临时目录，upload 可能烧到旧 .bin）。
    const args = ['compile', '-u', '--fqbn', effectiveFqbn, '--port', port, norm.target];
    const result = await runArduinoCli(args, path.dirname(norm.target), { cancelTag: '烧录' });
    if (norm.cleanup) { try { fs.rmSync(norm.cleanup, { recursive: true, force: true }); } catch (e) {} }
    return result;
  });

  // 从 AI 返回文本中提取首个代码块（```lang ... ```），无则返回 null
  function extractCodeBlock(text) {
    const m = String(text || '').match(/```[a-zA-Z0-9_+\-]*\n([\s\S]*?)```/);
    if (m && m[1] && m[1].trim()) return m[1].replace(/\r\n/g, '\n');
    return null;
  }

  // 编译错误 AI 自修复：编译收集错误 → 调 AI 产出修复后源码 →（可选）写回并重新编译验证
  ipcMain.handle('compile:aiFix', async (_, options) => {
    const { sketchPath, fqbn, outputDir, apply = true, maxRounds = 1 } = options || {};
    if (!sketchPath) return { success: false, error: '缺少 sketchPath' };
    if (!fs.existsSync(sketchPath)) return { success: false, error: '文件不存在: ' + sketchPath };
    try {
      const first = await doCompile(sketchPath, fqbn, outputDir, { cancelTag: '编译' });
      if (first.success) {
        return { success: true, alreadyOk: true, message: '编译已通过，无需修复', output: first.output };
      }
      // 用户取消 = 整条修复链停在这里：不能把「已取消」当编译错误喂给 AI 去修
      if (first.cancelled) {
        return { success: false, cancelled: true, stage: 'cancelled', message: '编译已取消，未做修复', output: first.output };
      }
      const ext = path.extname(sketchPath).toLowerCase();
      const sourceCode = fs.readFileSync(sketchPath, 'utf8');
      const langHint = (ext === '.c' || ext === '.h') ? 'c' : 'cpp';
      let current = sourceCode;
      let lastError = String(first.error || '') + '\n' + String(first.output || '');
      let lastExplanation = null, lastFixed = null;
      const rounds = Math.max(1, Math.min(3, maxRounds | 0));
      for (let i = 0; i < rounds; i++) {
        const messages = [
          { role: 'system', content: '你是资深嵌入式 C/C++ 工程师，擅长修复 Arduino/ESP32 编译错误。只返回修复后的完整源文件内容，放在一个 ```' + langHint + ' 代码块中，不要任何额外解释。务必保证修复后代码可编译通过。' },
          { role: 'user', content: '编译错误日志：\n\n' + lastError + '\n\n当前源文件（' + path.basename(sketchPath) + '）内容：\n\n' + current + '\n\n请分析错误并给出修复后的完整源码。' }
        ];
        let aiText;
        try {
          aiText = await callAiOnce(messages, { maxTokens: 4096, temperature: 0.2 });
        } catch (e) {
          return { success: false, stage: 'ai-error', message: 'AI 调用失败：' + (e.message || e), compileError: lastError };
        }
        if (!aiText || !aiText.trim()) {
          return { success: false, stage: 'ai-empty', message: 'AI 未返回有效内容', compileError: lastError };
        }
        const fixed = extractCodeBlock(aiText) || aiText;
        lastExplanation = aiText; lastFixed = fixed;
        if (!apply) {
          return { success: true, applied: false, fixedCode: fixed, explanation: aiText, compileError: lastError, roundsUsed: i + 1 };
        }
        // 备份并写回
        const backup = sketchPath + '.aifix.bak';
        try { fs.copyFileSync(sketchPath, backup); } catch (e) {}
        fs.writeFileSync(sketchPath, fixed, 'utf8');
        current = fixed;
        const second = await doCompile(sketchPath, fqbn, outputDir, { cancelTag: '编译' });
        if (second.cancelled) {
          // 修复已写回，只是验证被取消：保留修复与备份并如实说「未验证」，
          // 不能把「已取消」当错误日志喂给下一轮 AI——那会让它去修一个并不存在的问题。
          return {
            success: false, cancelled: true, applied: true, fixedCode: fixed, explanation: aiText,
            compileErrorBefore: String(first.error || '') + '\n' + String(first.output || ''),
            backupPath: fs.existsSync(backup) ? backup : null,
            recompiled: { success: false, cancelled: true, output: second.output },
            roundsUsed: i + 1, message: 'AI 已修复并写回，但重新编译被取消（未验证）'
          };
        }
        if (second.success) {
          return {
            success: true, applied: true, fixedCode: fixed, explanation: aiText,
            compileErrorBefore: String(first.error || '') + '\n' + String(first.output || ''),
            backupPath: fs.existsSync(backup) ? backup : null,
            recompiled: { success: true, output: second.output, error: second.error },
            roundsUsed: i + 1, message: 'AI 已修复，重新编译通过'
          };
        }
        // 仍失败：把新错误喂回下一轮
        lastError = String(second.error || '') + '\n' + String(second.output || '');
      }
      return {
        success: false, applied: true, fixedCode: lastFixed, explanation: lastExplanation,
        compileErrorBefore: String(first.error || '') + '\n' + String(first.output || ''),
        recompiled: { success: false, error: '多次尝试仍未通过编译' },
        roundsUsed: rounds, message: 'AI 已尝试修复，但重新编译仍失败'
      };
    } catch (e) {
      return { success: false, error: 'aiFix 异常：' + (e.message || e) };
    }
  });

  // 递归查找编译产物：.bin / .hex / .elf（优先匹配 sketch 名）
  function findBinaries(dir, base) {
    const out = [];
    if (!dir || !fs.existsSync(dir)) return out;
    const walk = (d) => {
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(bin|hex|elf)$/i.test(e.name)) out.push(p);
      }
    };
    walk(dir);
    if (base) {
      out.sort((a, b) => {
        const am = path.basename(a).startsWith(base) ? 0 : 1;
        const bm = path.basename(b).startsWith(base) ? 0 : 1;
        return am - bm;
      });
    }
    return out;
  }

  // 导出固件：编译并复制二进制产物到用户指定路径（保存对话框）
  // ============ Wokwi 仿真运行器（对齐参考基线 Wokwi 工具链：编译产物 → wokwi-cli → 串口回传）============
  ipcMain.handle('wokwi:run', async (_, options) => {
    const { projectPath, timeoutMs = 90000 } = options || {};
    if (!projectPath) return { success: false, stage: 'args', error: '缺少 projectPath' };
    const { spawn } = require('child_process');
    // 1) wokwi-cli 可用性（未安装则给出引导，不假装能仿真）
    const cliVer = await new Promise((resolve) => {
      let p;
      try { p = spawn('wokwi-cli', ['--version'], { shell: true }); } catch (e) { resolve(null); return; }
      let out = '';
      p.stdout.on('data', d => out += d);
      p.on('error', () => resolve(null));
      const to = setTimeout(() => { try { p.kill(); } catch (e) {} resolve(null); }, 8000);
      p.on('close', (code) => { clearTimeout(to); resolve(code === 0 ? (out.trim() || 'ok') : null); });
    });
    if (!cliVer) {
      return {
        success: false, stage: 'no-cli', error: '未安装 wokwi-cli（Wokwi 官方仿真 CLI）',
        guide: '到 github.com/wokwi/wokwi-cli/releases 下载 wokwi-cli-win-x64.exe，重命名为 wokwi-cli.exe 并加入 PATH；再到 wokwi.com/cli 获取 token 设置环境变量 WOKWI_CLI_TOKEN'
      };
    }
    // 2) 定位 diagram.json
    const diagram = path.join(projectPath, 'diagram.json');
    if (!fs.existsSync(diagram)) return { success: false, stage: 'no-diagram', error: '项目缺少 diagram.json（Wokwi 电路图）' };
    // 3) 运行仿真（串口输出随 stdout 返回；token 缺失时 wokwi-cli 会输出授权错误）
    const r = await new Promise((resolve) => {
      let p;
      try { p = spawn('wokwi-cli', [diagram], { cwd: projectPath, shell: true, env: { ...process.env } }); } catch (e) { resolve({ success: false, stage: 'spawn', error: e.message }); return; }
      let out = '', err = '';
      p.stdout.on('data', d => out += d);
      p.stderr.on('data', d => err += d);
      const to = setTimeout(() => { try { p.kill(); } catch (e) {} resolve({ success: true, code: null, timedOut: true, output: (out + err).slice(-8000) }); }, timeoutMs);
      p.on('error', (e) => { clearTimeout(to); resolve({ success: false, stage: 'spawn', error: e.message }); });
      p.on('close', (code) => { clearTimeout(to); resolve({ success: code === 0, code, output: (out + '\n' + err).slice(-8000) }); });
    });
    if (r.success === false && /token|auth|login|unauthor/i.test(r.output || r.error || '')) {
      return { success: false, stage: 'no-token', error: 'wokwi-cli 未授权', guide: '到 wokwi.com/cli 获取 token，并设置环境变量 WOKWI_CLI_TOKEN 后重启应用', output: r.output };
    }
    return { ...r, stage: 'run' };
  });

  // AI 单次推理（插件 internal service 用，如 AI 硬件拆解工坊）
  ipcMain.handle('ai:once', async (_, { messages, maxTokens = 2000 } = {}) => {
    try { return { success: true, content: await callAiOnce(messages || [], { maxTokens }) }; }
    catch (e) { return { success: false, error: e.message }; }
  });

  // MicroPython（mpremote 真实执行：run/upload/reset）
  ipcMain.handle('mpython:run', async (_, { args } = {}) => {
    const r = await new Promise((resolve) => {
      const { spawn } = require('child_process');
      let p;
      try { p = spawn('mpremote', args || [], { shell: true }); } catch (e) { resolve({ success: false, error: e.message }); return; }
      let out = '', err = '';
      p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
      const to = setTimeout(() => { try { p.kill(); } catch (e) {} resolve({ success: true, output: (out + err).slice(-6000), timedOut: true }); }, 60000);
      p.on('error', (e) => { clearTimeout(to); resolve({ success: false, error: 'mpremote 未安装: ' + e.message, guide: 'pip install mpremote' }); });
      p.on('close', (c) => { clearTimeout(to); resolve({ success: c === 0, output: (out + '\n' + err).slice(-6000) }); });
    });
    if (r.success === false && /mpremote/i.test(r.error || '')) return r;
    return r;
  });

  // 代码格式化（真实执行：JSON 内置；C/C++ → clang-format；Python → black；stdin/stdout 管道）
  ipcMain.handle('formatter:format', async (_, { code = '', lang = 'json' } = {}) => {
    try {
      if (lang === 'json') return { success: true, code: JSON.stringify(JSON.parse(code), null, 2) };
      const isPy = lang === 'python' || lang === 'py';
      const tool = isPy ? 'black' : 'clang-format';
      const args = isPy ? ['-'] : ['--assume-filename', 'input.' + (lang === 'c' ? 'c' : 'cpp')];
      const r = await new Promise((resolve) => {
        const { spawn } = require('child_process');
        let p;
        try { p = spawn(tool, args, { shell: true }); } catch (e) { resolve({ success: false, error: e.message }); return; }
        let out = '', err = '';
        p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
        try { p.stdin.write(code); p.stdin.end(); } catch (e) {}
        const to = setTimeout(() => { try { p.kill(); } catch (e) {} resolve({ success: false, error: tool + ' 超时' }); }, 15000);
        p.on('error', (e) => { clearTimeout(to); resolve({ success: false, error: tool + ' 未安装: ' + e.message }); });
        p.on('close', (c) => { clearTimeout(to); resolve({ success: c === 0, code: out, error: err }); });
      });
      return r;
    } catch (e) { return { success: false, error: e.message }; }
  });

  // 本地导入模型（用户上传 .gguf → 复制进模型目录，引擎即刻可扫描）
  ipcMain.handle('models:import', async () => {
    try {
      const r = await dialog.showOpenDialog(mainWindow, { title: '选择模型文件（.gguf）', filters: [{ name: 'GGUF 模型', extensions: ['gguf'] }], properties: ['openFile'] });
      if (r.canceled || !r.filePaths || !r.filePaths.length) return { success: false, canceled: true };
      const src = r.filePaths[0];
      const dir = getModelsDir();
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, path.basename(src));
      fs.copyFileSync(src, dest);
      return { success: true, file: path.basename(src), dest, size: fs.statSync(dest).size, modelsDir: dir };
    } catch (e) { return { success: false, error: e.message }; }
  });

  ipcMain.handle('compile:exportBinary', async (_, options) => {
    const { sketchPath, fqbn, outputDir, exportPath } = options || {};
    if (!sketchPath) return { success: false, error: '缺少 sketchPath' };
    if (!fs.existsSync(sketchPath)) return { success: false, error: '文件不存在: ' + sketchPath };
    if (!exportPath) return { success: false, error: '未指定导出路径（exportPath）' };
    const buildDir = outputDir || path.join(path.dirname(sketchPath), 'build');
    try { if (!fs.existsSync(buildDir)) fs.mkdirSync(buildDir, { recursive: true }); } catch (e) {}
    const res = await doCompile(sketchPath, fqbn, buildDir, { cancelTag: '编译' });
    if (!res.success) {
      return { success: false, stage: 'compile', error: res.error, output: res.output };
    }
    const base = path.basename(sketchPath, path.extname(sketchPath));
    const binaries = findBinaries(buildDir, base);
    if (!binaries.length) {
      return { success: false, stage: 'no-binary', error: '编译成功但未找到二进制产物', buildDir, output: res.output };
    }
    try {
      fs.copyFileSync(binaries[0], exportPath);
    } catch (e) {
      return { success: false, stage: 'copy', error: '导出失败：' + e.message, binaries, output: res.output };
    }
    let size = 0;
    try { size = fs.statSync(exportPath).size; } catch (e) {}
    return { success: true, binaryPath: binaries[0], exportedTo: exportPath, size, binaries, output: res.output };
  });

  ipcMain.handle('compile:list-cores', async () => {
    return await runArduinoCli(['core', 'list']);
  });

  ipcMain.handle('compile:list-boards', async () => {
    return await runArduinoCli(['board', 'listall']);
  });

  ipcMain.handle('compile:list-ports', async () => {
    return await runArduinoCli(['board', 'list']);
  });

  ipcMain.handle('compile:cli-exists', async () => {
    return { exists: fs.existsSync(ARDUINO_CLI), path: ARDUINO_CLI };
  });

  // ============ 串口（原生实现，替代 arduino-cli monitor 子进程）============
  // 多口 / 二进制 / VID-PID 枚举 / 热插拔；不再依赖外部 arduino-cli 是否在场。
  let activeSerialPort = null;     // 当前打开的原生 SerialPort 实例
  let activeSerialPath = null;
  let activeSerialBaud = 115200;
  const serialLogBuffer = [];      // [{ts, line}] 后台日志缓冲，供 serialLog tail/grep/analyzeCrash 使用
  const MAX_LOG_LINES = 5000;
  let lastPlugged = new Set();     // 热插拔轮询基准
  let hotplugInitialized = false;

  // VID/PID 从 pnpId 解析（Windows: USB\VID_xxxx&PID_yyyy；Linux: usb-...）
  function parseVidPid(pnpId) {
    if (!pnpId) return {};
    const m = pnpId.match(/VID_([0-9A-Fa-f]{4})/i);
    const p = pnpId.match(/PID_([0-9A-Fa-f]{4})/i);
    return { vid: m ? m[1].toUpperCase() : null, pid: p ? p[1].toUpperCase() : null };
  }

  // 懒加载 serialport（原生模块缺失时返回 null，避免影响主进程启动）
  function loadSerialPort() {
    try { return require('serialport'); } catch (e) { return null; }
  }

  ipcMain.handle('serial:list', async () => {
    const sp = loadSerialPort();
    if (!sp) return { success: false, error: 'serialport 原生模块不可用', ports: [] };
    try {
      const list = await sp.SerialPort.list();
      const ports = list.map((p) => {
        const vp = parseVidPid(p.pnpId);
        return {
          port: p.path,
          board: p.friendlyName || p.manufacturer || (p.vendorId ? 'VID:' + p.vendorId : '未知设备'),
          friendlyName: p.friendlyName || '',
          manufacturer: p.manufacturer || '',
          vendorId: p.vendorId || vp.vid || null,
          productId: p.productId || vp.pid || null,
          pnpId: p.pnpId || ''
        };
      });
      lastPlugged = new Set(list.map((p) => p.path)); // 同步热插拔基准
      return { success: true, ports };
    } catch (e) {
      return { success: false, error: e.message, ports: [] };
    }
  });

  ipcMain.handle('serial:open', async (_, options) => {
    const { port, baud } = options || {};
    if (!port) return { success: false, error: '缺少串口' };
    const sp = loadSerialPort();
    if (!sp) return { success: false, error: 'serialport 原生模块不可用' };
    // 关闭已打开的串口
    if (activeSerialPort) { try { activeSerialPort.close(); } catch (e) {} activeSerialPort = null; }
    activeSerialPath = port;
    activeSerialBaud = baud || 115200;
    try {
      const SerialPort = sp.SerialPort;
      const p = new SerialPort({ path: port, baudRate: activeSerialBaud, autoOpen: false });
      await new Promise((resolve, reject) => { p.open((err) => { if (err) reject(err); else resolve(); }); });
      activeSerialPort = p;
      p.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        text.split(/\r?\n/).forEach((line) => {
          if (line.trim()) {
            serialLogBuffer.push({ ts: Date.now(), line });
            if (serialLogBuffer.length > MAX_LOG_LINES) serialLogBuffer.shift();
          }
        });
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('serial:data', text);
      });
      p.on('close', () => {
        activeSerialPort = null;
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('serial:closed', { code: 0 });
      });
      // 等待 800ms 看是否打开失败
      await new Promise((r) => setTimeout(r, 800));
      if (!activeSerialPort) return { success: false, error: '串口打开失败' };
      return { success: true, port, baud: activeSerialBaud };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('serial:close', async () => {
    if (activeSerialPort) { try { activeSerialPort.close(); } catch (e) {} activeSerialPort = null; }
    return { success: true };
  });

  ipcMain.handle('serial:write', async (_, data) => {
    if (!activeSerialPort) return { success: false, error: '串口未打开' };
    try {
      activeSerialPort.write(data + '\n'); // 保持原行为：每次写入视为一行
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // 热插拔监听：每 2s 轮询 SerialPort.list()，diff 后发出 serial:plug / serial:unplug
  setInterval(async () => {
    const sp = loadSerialPort();
    if (!sp || !mainWindow || mainWindow.isDestroyed()) return;
    try {
      const list = await sp.SerialPort.list();
      const current = new Set(list.map((p) => p.path));
      if (!hotplugInitialized) { lastPlugged = current; hotplugInitialized = true; return; }
      for (const path of current) if (!lastPlugged.has(path)) mainWindow.webContents.send('serial:plug', { port: path });
      for (const path of lastPlugged) if (!current.has(path)) mainWindow.webContents.send('serial:unplug', { port: path });
      lastPlugged = current;
    } catch (e) { /* 枚举失败忽略 */ }
  }, 2000);

  ipcMain.handle('serial:log-tail', async (_, opts) => {
    const n = Math.min((opts && opts.line) || 50, 500);
    return { success: true, lines: serialLogBuffer.slice(-n).map(e => e.line) };
  });
  ipcMain.handle('serial:log-grep', async (_, opts) => {
    if (!opts || !opts.pattern) return { success: false, error: '缺 pattern' };
    const re = new RegExp(opts.pattern, 'i');
    const max = Math.min((opts.max) || 30, 200);
    const hits = serialLogBuffer.filter(e => re.test(e.line)).slice(-max).map(e => e.line);
    return { success: true, lines: hits };
  });
  ipcMain.handle('serial:log-analyze-crash', async () => {
    const patterns = [
      /Guru Meditation|Backtrace:/, /HardFault/, /panic\s*\(/.source, /assertion failed/,
      /segfault|stack overflow|watchdog|out of memory|heap corruption/, /abort\(\)/
    ];
    const matches = serialLogBuffer.filter(e => patterns.some(p => p instanceof RegExp ? p.test(e.line) : new RegExp(p).test(e.line)));
    if (!matches.length) return { success: true, diagnosis: '未检测到崩溃签名' };
    return { success: true, lines: matches.map(m => m.line), diagnosis: '检测到 ' + matches.length + ' 行崩溃相关日志' };
  });

  // 外部链接
  ipcMain.handle('shell:openExternal', (_, url) => shell.openExternal(url));
  // 在文件管理器中显示（对齐参考基线 产品包已生成时点击 pf-export 打开 hardware-package）
  ipcMain.handle('shell:showItemInFolder', (_, p) => { try { shell.showItemInFolder(String(p || '')); return { success: true }; } catch (e) { return { success: false, error: e.message }; } });

  // ============ Web 搜索/抓取（真实联网，渲染端 WebTools 优先走这里）============
  // 模块：main/web-search.js（Bing HTML 端点，无 API Key；SSRF 防护 + 15min 缓存 + 会话上限）
  const webSearch = require('./web-search');
  ipcMain.handle('web:search', async (_, query, options = {}) => {
    try {
      const result = await webSearch.search(query, options);
      if (!result.success) {
        // 明确失败信息（含反爬提示），渲染端据此决定降级并标注
        return result;
      }
      return result;
    } catch (e) {
      return { success: false, error: `搜索模块异常: ${e.message}` };
    }
  });
  ipcMain.handle('web:fetch', async (_, url, options = {}) => {
    try {
      return await webSearch.fetchPage(url, options);
    } catch (e) {
      return { success: false, error: `抓取模块异常: ${e.message}` };
    }
  });
  ipcMain.handle('web:stats', () => webSearch.getStats());
  ipcMain.handle('web:clear-cache', () => webSearch.clearCache());


  // ============ Hermes 借鉴：FTS5 记忆搜索 + 并行子代理 + Webhook + SSH ============

  // ---- 1. FTS5 记忆全文搜索（简化版：倒排索引）----
  const MEMORY_DIR = path.join(USER_DATA_PATH, 'memory');
  ipcMain.handle('memory:search', (_, query) => {
    try {
      const f = path.join(MEMORY_DIR, 'memories.json');
      if (!fs.existsSync(f)) return { results: [] };
      const memories = JSON.parse(fs.readFileSync(f, 'utf8'));
      const q = query.toLowerCase();
      const results = memories.filter(m => {
        const text = (m.name + ' ' + m.content).toLowerCase();
        return text.includes(q);
      }).slice(0, 10);
      return { results };
    } catch (e) { return { results: [], error: e.message }; }
  });

  // ---- 2. Webhook 服务器（多平台消息接入）----
  let webhookServer = null;
  ipcMain.handle('webhook:start', (_, port) => {
    if (webhookServer) { try { webhookServer.close(); } catch (e) {} }
    const http = require('http');
    webhookServer = http.createServer((req, res) => {
      if (req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const data = JSON.parse(body);
            mainWindow.webContents.send('webhook:message', data);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          } catch (e) {
            res.writeHead(400); res.end('bad request');
          }
        });
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ service: 'BubaiCode', status: 'running' }));
      }
    });
    webhookServer.listen(port || 9876, '127.0.0.1', () => {
      console.log('[webhook] listening on http://127.0.0.1:' + (port || 9876));
    });
    webhookServer.on('error', (e) => console.error('[webhook] error', e.message));
    return { success: true, port: port || 9876 };
  });
  ipcMain.handle('webhook:stop', () => {
    if (webhookServer) { try { webhookServer.close(); } catch (e) {} webhookServer = null; }
    return { success: true };
  });

  // ---- 3. SSH 远程执行 ----
  ipcMain.handle('ssh:exec', async (_, { host, port, username, password, command }) => {
    // 简单实现：用 sshpass 或 plink（Windows）
    // 先检查有没有 ssh 命令
    const { execFile: sshExec } = require('child_process');
    return new Promise((resolve) => {
      const args = ['-o', 'StrictHostKeyChecking=no', '-o', 'ConnectTimeout=10',
        username + '@' + host, command];
      // Windows 下用 ssh.exe（OpenSSH 客户端自带）
      sshExec('ssh', args, { timeout: 30000, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err) resolve({ success: false, error: stderr || err.message });
        else resolve({ success: true, output: stdout });
      });
    });
  });

  // ============ Ollama 管理（本地模型一键安装）============
  const { execFile: ollExec } = require('child_process');
  function ollamaCheck() {
    return new Promise((resolve) => {
      ollExec('ollama', ['--version'], { timeout: 5000 }, (err, stdout) => {
        if (err) return resolve({ installed: false });
        resolve({ installed: true, version: (stdout || '').trim() });
      });
    });
  }
  ipcMain.handle('ollama:status', async () => {
    const status = await ollamaCheck();
    try {
      const r = await fetch('http://localhost:11434/api/tags', { signal: AbortSignal.timeout(2000) });
      if (r.ok) {
        const data = await r.json();
        return { ...status, running: true, models: (data.models || []).map(m => m.name) };
      }
    } catch (e) {}
    return { ...status, running: false, models: [] };
  });
  ipcMain.handle('ollama:pull', (_, model) => {
    return new Promise((resolve) => {
      ollExec('ollama', ['pull', model], { timeout: 600000, maxBuffer: 1024 * 1024 * 100 }, (err, stdout, stderr) => {
        if (err) return resolve({ success: false, error: stderr || err.message });
        resolve({ success: true, output: (stdout || '').slice(-500) });
      });
    });
  });
  ipcMain.handle('ollama:startServer', () => {
    return new Promise((resolve) => {
      const p = spawn('ollama', ['serve'], { detached: true, stdio: 'ignore' });
      p.unref();
      setTimeout(() => resolve({ success: true }), 2000);
    });
  });
  ipcMain.handle('ollama:openDownload', () => {
    shell.openExternal('https://ollama.com/download/windows');
    return { success: true };
  });

  // 应用信息
  ipcMain.handle('app:getVersion', () => app.getVersion());
  ipcMain.handle('app:getPath', (_, name) => app.getPath(name));
  ipcMain.handle('app:getPlatform', () => process.platform);

  // ============ 系统配置检测（大模型推荐用）============
  ipcMain.handle('system:getInfo', async () => {
    const cpus = os.cpus();
    const cpuModel = cpus[0] ? cpus[0].model : 'Unknown';
    const totalMemGB = Math.round(os.totalmem() / 1024 / 1024 / 1024);
    const freeMemGB = Math.round(os.freemem() / 1024 / 1024 / 1024);

    // 磁盘可用空间（用 PowerShell Get-PSDrive，比 wmic 可靠）
    let diskFreeGB = 0;
    try {
      const { execSync } = require('child_process');
      if (process.platform === 'win32') {
        const out = execSync('powershell -NoProfile -Command "(Get-PSDrive C).Free"', { encoding: 'utf8', timeout: 5000 });
        const free = parseInt(out.trim());
        if (!isNaN(free)) diskFreeGB = Math.round(free / 1024 / 1024 / 1024);
      }
    } catch (e) { console.error('磁盘检测失败', e.message); }

    // GPU 检测（快速方式：读注册表或环境变量，避免慢的 CIM 查询）
    let gpus = [];
    let hasNvidia = false;
    let maxVramGB = 0;
    try {
      if (process.platform === 'win32') {
        const { execSync } = require('child_process');
        // 用 nvidia-smi 检查 NVIDIA GPU（更快更准确）
        try {
          const out = execSync('nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits', { encoding: 'utf8', timeout: 5000 });
          const lines = out.trim().split('\n').filter(l => l.trim());
          lines.forEach(line => {
            const parts = line.split(',').map(s => s.trim());
            const name = parts[0] || 'NVIDIA GPU';
            const vram = parseInt(parts[1]) || 0;
            gpus.push({ name, vramGB: Math.round(vram / 1024), driver: 'nvidia' });
            hasNvidia = true;
            maxVramGB = Math.max(maxVramGB, Math.round(vram / 1024));
          });
        } catch (e) { /* 忽略 NVIDIA GPU 检测失败 */ }
        // 如果没有 NVIDIA，用 PowerShell 快速检测其硬件 GPU
        if (gpus.length === 0) {
          try {
            const out = execSync('powershell -NoProfile -Command "Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name"', { encoding: 'utf8', timeout: 5000 });
            const names = out.trim().split('\n').filter(n => n.trim());
            names.forEach(name => {
              gpus.push({ name: name.trim(), vramGB: 0, driver: 'unknown' });
            });
          } catch (e) { /* GPU 检测失败*/ }
        }
      }
    } catch (e) { console.error('GPU 检测失败', e.message); }

    return {
      cpu: { model: cpuModel, cores: cpus.length },
      memory: { totalGB: totalMemGB, freeGB: freeMemGB },
      disk: { freeGB: diskFreeGB },
      gpus,
      hasNvidia,
      maxVramGB,
      platform: process.platform,
      arch: process.arch
    };
  });

  // ============ 本地大模型引擎（llama.cpp，内置，无需 Ollama）===========
  // 引擎目录：resources/llama（安装包内置）；模型目录：D:\BubaiCode\models（插件市场下载）
  function getEngineDir() {
    // 开发模式：D:\BubaiCode\runtime\llama-cpp-*；打包后：resources/llama
    const candidates = [
      path.join(process.resourcesPath, 'llama'),           // 打包后内置
      path.join(__dirname, '..', 'resources', 'llama'),    // 开发目录
      'D:\\BubaiCode\\runtime\\llama-cpp-vulkan',            // 本机验证目录
      'D:\\BubaiCode\\runtime\\llama-cpp-cpu'
    ];
    for (const c of candidates) {
      try { if (fs.existsSync(path.join(c, 'llama-server.exe'))) return c; } catch (e) {}
    }
    return '';
  }

  // ===== 模型目录：跨平台探测可用卷 + 介质类型，自动给出推荐位置 =====
  // 商业化要求：不假设盘符、不假设平台、不让用户敲命令。
  // 冷启动慢的根因是「模型放在机械盘上」（实测 HDD 冷读 110MB/s → 4.4GB 要 40s，
  // SSD 约 3s），所以模型**下载时**就该落在 SSD 上，而不是事后让用户自己搬。
  let recommendedModelsDir = '';   // 启动时异步探测填充
  async function probeVolumes() {
    const vols = [];
    if (process.platform === 'win32') {
      try {
        const { execFile } = require('child_process');
        const ps = 'Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object { ' +
          '$letter=$_.DeviceID.TrimEnd(":"); $free=[math]::Round($_.FreeSpace/1GB,1); $size=[math]::Round($_.Size/1GB,1); ' +
          '$media="unknown"; ' +
          '$p = Get-Partition -DriveLetter $letter -ErrorAction SilentlyContinue; ' +
          'if ($p) { $d = Get-Disk -Number $p.DiskNumber -ErrorAction SilentlyContinue; ' +
          '  if ($d) { $media = (Get-PhysicalDisk | Where-Object { $_.FriendlyName -eq $d.FriendlyName } | Select-Object -First 1).MediaType } } ' +
          '[PSCustomObject]@{ letter=$letter; freeGB=$free; sizeGB=$size; media=$media } } | ConvertTo-Json -Compress';
        const out = await new Promise((resolve) => {
          execFile('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 30000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
            (err, stdout, stderr) => {
              if (err) console.error('[LLM引擎] 卷探测失败:', err.message, String(stderr || '').slice(0, 200));
              resolve(String(stdout || ''));
            });
        });
        const t = out.trim();
        const parsed = t ? JSON.parse(t) : [];
        for (const v of (Array.isArray(parsed) ? parsed : [parsed])) {
          if (!v || !v.letter) continue;
          vols.push({
            path: v.letter + ':\\',
            label: v.letter + ':',
            freeGB: Number(v.freeGB) || 0,
            sizeGB: Number(v.sizeGB) || 0,
            disk: /HDD/i.test(v.media) ? 'hdd' : (/SSD/i.test(v.media) ? 'ssd' : 'unknown'),
            system: String(v.letter).toUpperCase() === String(process.env.SystemDrive || 'C:').toUpperCase().replace(':', '')
          });
        }
      } catch (e) { console.error('[LLM引擎] 卷探测异常:', e.message); }
    } else {
      // 类 Unix：df 拿剩余空间；介质类型未知（不猜，交给 free space 排序）
      try {
        const { execFile } = require('child_process');
        const out = await new Promise((resolve) => {
          execFile('df', ['-k'], { timeout: 10000 }, (err, stdout) => resolve(String(stdout || '')));
        });
        for (const ln of out.split('\n').slice(1)) {
          const p = ln.trim().split(/\s+/);
          if (p.length < 6) continue;
          const mount = p[5];
          if (!mount.startsWith('/')) continue;
          vols.push({
            path: mount, label: mount,
            freeGB: Number(p[3]) / 1024 / 1024, sizeGB: 0,
            disk: 'unknown', system: mount === '/'
          });
        }
      } catch (e) {}
    }
    return vols;
  }

  // 推荐模型目录：优先 SSD（机械盘冷读模型要 40s+），其次剩余空间大；
  // 系统盘空间紧张时优先非系统盘。模型单个 2~6GB，至少留 10GB 余量。
  function pickRecommendedDir(volumes) {
    const cands = (volumes || []).filter(v => v.freeGB >= 10);
    if (!cands.length) return '';
    const ssd = cands.filter(v => v.disk === 'ssd');
    const pool = ssd.length ? ssd : cands;
    const nonSys = pool.filter(v => !v.system);
    const finalPool = (nonSys.length && nonSys.some(v => v.freeGB >= 15)) ? nonSys : pool;
    finalPool.sort((a, b) => b.freeGB - a.freeGB);
    // 卷根下的应用子目录（不往卷根里散落文件）
    const root = String(finalPool[0].path || '').replace(/[\\/]+$/, '');
    if (!root) return '';
    return path.join(root, 'BubaiCode', 'models');
  }

  function getModelsDir() {
    // ① 用户显式配置（设置里改过，或一键迁移后写入）
    try {
      const custom = config && config.ai && config.ai.modelsDir;
      if (typeof custom === 'string' && custom.trim()) {
        const p = custom.trim();
        try { if (fs.existsSync(p)) return p; } catch (e) {}
      }
    } catch (e) {}
    // ② 旧默认路径：用户已有模型在这里要保持兼容（别让人的模型"消失"）
    const legacy = 'D:\\BubaiCode\\models';
    try {
      if (fs.existsSync(legacy) && fs.readdirSync(legacy).some(f => f.toLowerCase().endsWith('.gguf'))) return legacy;
    } catch (e) {}
    // ③ 自动推荐（SSD + 空间够）—— 新用户零操作就落在对的地方
    if (recommendedModelsDir) return recommendedModelsDir;
    // ④ 兜底：用户主目录下的应用目录（任何平台、几乎总能写）。
    //    不能直接用 D:\BubaiCode\models —— 别人的机器可能根本没有 D 盘，
    //    那样模型会下载失败（商业化必须假设各种机器都有各种盘）。
    try {
      const os = require('os');
      return path.join(os.homedir(), 'BubaiCode', 'models');
    } catch (e) {}
    return legacy;
  }

  // 该目录里是否已有模型文件
  function dirHasModels(dir) {
    try {
      if (!dir || !fs.existsSync(dir)) return false;
      return fs.readdirSync(dir).some(f => f.toLowerCase().endsWith('.gguf'));
    } catch (e) { return false; }
  }

  // 探测目录所在磁盘类型（机械盘 hdd / 固态 ssd）。
  // 机械盘冷读 4~6GB 模型要 30~60s（实测 110MB/s），SSD 只要 3s → 用来给用户提示。
  // 注意：必须异步（execFile）——同步 execSync 会阻塞主进程，把 IPC 通道拖死。
  const _diskKindCache = new Map();
  const _diskKindPending = new Set();
  function probeDiskKind(dirPath) {
    let root, letter;
    try {
      root = path.parse(path.resolve(dirPath)).root.toUpperCase();
      letter = root[0];
    } catch (e) { return 'unknown'; }
    if (_diskKindCache.has(root)) return _diskKindCache.get(root);
    if (_diskKindPending.has(letter)) return 'unknown';
    _diskKindPending.add(letter);
    try {
      const { execFile } = require('child_process');
      // Get-Disk 不带 MediaType（那是 PhysicalDisk 的属性），要再取一次
      const script = '$d = Get-Partition -DriveLetter ' + letter + ' | Get-Disk; ' +
        'if ($d) { (Get-PhysicalDisk | Where-Object { $_.FriendlyName -eq $d.FriendlyName } | ' +
        'Select-Object -First 1).MediaType }';
      execFile('powershell.exe', ['-NoProfile', '-Command', script], { timeout: 10000, windowsHide: true },
        (err, stdout) => {
          _diskKindPending.delete(letter);
          const t = String(stdout || '').trim();
          let kind = 'unknown';
          if (/HDD/i.test(t)) kind = 'hdd';
          else if (/SSD/i.test(t)) kind = 'ssd';
          else if (t) kind = t.toLowerCase();
          _diskKindCache.set(root, kind);
          console.log('[LLM引擎] 模型目录所在磁盘 ' + letter + ' → ' + kind);
        });
    } catch (e) { _diskKindPending.delete(letter); }
    return 'unknown';
  }

  function scanLocalModels() {
    const dir = getModelsDir();
    const models = [];
    // 友好显示名映射（对扫描到的 GGUF 文件名做可读化）
    const friendlyName = (f) => {
      const base = f.replace(/\.gguf$/i, '');
      const lower = base.toLowerCase();
      if (lower.includes('qwen3.5') || lower.includes('qwen-3.5')) return 'Qwen3.5-9B (Q4_K_M)';
      if (lower.includes('qwen2.5-coder-14b')) return 'Qwen2.5-Coder 14B';
      if (lower.includes('qwen2.5-coder-7b')) return 'Qwen2.5-Coder 7B';
      if (lower.includes('qwen2.5-coder-3b')) return 'Qwen2.5-Coder 3B';
      if (lower.includes('qwen2.5-coder-1.5b')) return 'Qwen2.5-Coder 1.5B';
      // generic fallback: qwen2.5-coder-3b-instruct-q4_k_m -> Qwen2.5 Coder 3B
      const generic = base
        .replace(/[-_]instruct.*$/i, '')
        .replace(/[-_]q4_k_m$/i, '')
        .replace(/[-_]+/g, ' ')
        .replace(/\b\w/g, c => c.toUpperCase())
        .replace(/(\d)\s*b\b/gi, '$1B')
        .replace(/\s+/g, ' ')
        .trim();
      return generic || base;
    };
    try {
      if (fs.existsSync(dir)) {
        fs.readdirSync(dir).forEach(f => {
          if (f.toLowerCase().endsWith('.gguf')) {
            const full = path.join(dir, f);
            const stat = fs.statSync(full);
            models.push({ file: f, name: friendlyName(f), sizeGB: (stat.size / 1024 / 1024 / 1024) });
          }
        });
      }
    } catch (e) { console.error('扫描本地模型失败:', e.message); }
    // 2026-11-14：本地模型默认优选 7B（3B 太小、工具决策易畸形），排到列表首位，
    // 影响自动选模型 + 下拉默认高亮；其余按体积降序（更大=更聪明）。
    models.sort((a, b) => {
      const a7 = /qwen2\.5-coder-7b/i.test(a.file) ? 0 : 1;
      const b7 = /qwen2\.5-coder-7b/i.test(b.file) ? 0 : 1;
      if (a7 !== b7) return a7 - b7;
      return (b.sizeGB || 0) - (a.sizeGB || 0);
    });
    return models;
  }

  // 检查 llama 引擎是否运行（8080 OpenAI 兼容端点）
  async function isEngineRunning() {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      const res = await net.fetch('http://127.0.0.1:8080/health', { signal: controller.signal });
      clearTimeout(timer);
      return res.ok;
    } catch (e) { return false; }
  }

  // 获取当前引擎加载的模型名（/props 的 model_alias）
  async function getEngineRunningModel() {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      const res = await net.fetch('http://127.0.0.1:8080/props', { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) return '';
      const data = await res.json().catch(() => ({}));
      const alias = (data && data.model_alias) || '';
      if (alias) return alias.split(/[\\/]/).pop();
      return '';
    } catch (e) { return ''; }
  }

  // llama-server 会忽略请求里的 model 字段：它永远用「已加载的那个模型」应答。
  // 因此若配置/工作流切了模型而引擎还在跑旧模型，用户会「以为在用 A、实际在用 B」，
  // 且完全没有提示。这里用 /v1/models（返回引擎实际加载的模型全路径）核对。
  async function getEngineLoadedModel() {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      const res = await net.fetch('http://127.0.0.1:8080/v1/models', { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const d = await res.json().catch(() => ({}));
        const list = Array.isArray(d.models) ? d.models : (Array.isArray(d.data) ? d.data : []);
        if (list.length) {
          const m = list[0].model || list[0].name || list[0].id || '';
          if (m) return String(m).split(/[\\/]/).pop();
        }
      }
    } catch (e) { /* 引擎没起或端点不可用 */ }
    return await getEngineRunningModel();
  }

  // 确保引擎加载的正是目标模型；不一致就把引擎切过去（startEngineInternal 内部会 kill 旧进程重载）。
  // 引擎未运行时不处理：交给既有的「自动启动/自动恢复」流程。
  async function ensureEngineServesModel(modelFile) {
    if (!modelFile) return { ok: true };
    const want = String(modelFile);
    const running = await getEngineLoadedModel();
    if (!running) return { ok: true };
    if (running.toLowerCase() === want.toLowerCase()) return { ok: true };
    console.log(`[LLM引擎] 引擎当前加载 ${running}，与目标 ${want} 不一致 → 切换模型`);
    const r = await startEngineInternal(want);
    if (!r || !r.success) return { ok: false, error: (r && r.error) || '切换本地模型失败' };
    return { ok: true };
  }

  // 检测本地大模型运行时（BubaiCode 内置 llama 引擎）
  let currentEngineModel = null;
  ipcMain.handle('system:checkLLMRuntime', async () => {
    const result = {
      engine: false, engineVersion: null, engineRunning: false, models: [], engineDir: '', runningModel: '',
      modelsDir: '', modelsDirDisk: 'unknown', modelsOnHdd: false
    };
    try {
      const engineDir = getEngineDir();
      if (engineDir) {
        result.engine = true;
        result.engineDir = engineDir;
        try {
          const verFile = path.join(engineDir, '..', '..', 'llama-version.txt');
          if (fs.existsSync(verFile)) result.engineVersion = fs.readFileSync(verFile, 'utf8').trim();
        } catch (e) {}
        if (!result.engineVersion) result.engineVersion = '内置引擎（llama.cpp）';
      }
      result.engineRunning = await isEngineRunning();
      result.models = scanLocalModels();
      result.runningModel = currentEngineModel || '';
      // 模型目录与所在磁盘类型（机械盘 → 冷启动慢，给 UI 提示用）
      try {
        result.modelsDir = getModelsDir();
        result.modelsDirDisk = probeDiskKind(result.modelsDir);
        result.modelsOnHdd = result.modelsDirDisk === 'hdd';
      } catch (e) {}
    } catch (e) { console.error('LLM 运行时检测失败', e.message); }
    return result;
  });

  // 启动 llama 引擎（加载指定模型）
  let engineProcess = null;

  // ===== Optional LoRA adapter for local model (tool-decision fine-tune) =====
  // Mounts a GGUF LoRA on top of the base model so the local model picks tools correctly.
  // config.ai.localLora: 'off' | 'auto' (default) | 'on' | absolute path to a .gguf adapter
  // Only mounted for the matching base model (qwen2.5-coder-3b); other bases are left alone.
  function resolveLocalLora(modelFile) {
    try {
      const setting = (config.ai && config.ai.localLora) || 'auto';
      if (setting === 'off') return null;
      if (setting !== 'auto' && setting !== 'on') {
        return fs.existsSync(setting) ? setting : null;
      }
      if (!/qwen2\.5-coder-3b/i.test(modelFile || '')) return null;
      const candidates = [];
      const engineDir = getEngineDir();
      if (engineDir) candidates.push(path.join(engineDir, '..', 'lora', 'tools-lora-f16.gguf'));
      try {
        const md = getModelsDir();
        if (md) candidates.push(path.join(md, 'lora', 'tools-lora-f16.gguf'));
      } catch (e) { /* ignore */ }
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
      return null;
    } catch (e) { return null; }
  }
  async function startEngineInternal(modelFile) {
    try {
      const engineDir = getEngineDir();
      if (!engineDir) return { success: false, error: '找不到内置引擎，请重新安装 BubaiCode' };
      const serverExe = path.join(engineDir, 'llama-server.exe');
      if (!fs.existsSync(serverExe)) return { success: false, error: '引擎文件缺少: llama-server.exe' };

      // 选模型：优先指定，否则取 models 目录第一个
      let modelPath = '';
      const modelsDir = getModelsDir();
      if (modelFile) modelPath = path.join(modelsDir, modelFile);
      if (!fs.existsSync(modelPath)) {
        const models = scanLocalModels();
        if (models.length > 0) modelPath = path.join(modelsDir, models[0].file);
      }
      if (!fs.existsSync(modelPath)) return { success: false, error: '找不到模型，请先在插件市场安装大模型' };

      // ===== 引擎复用优化 =====（不占用 C 盘，引擎已打开同模型时直接复用，减少冷启动，
      if (await isEngineRunning()) {
        const runningModel = await getEngineRunningModel();
        if (!modelFile || runningModel === path.basename(modelPath)) {
          currentEngineModel = runningModel || path.basename(modelPath);
          return { success: true, model: currentEngineModel, url: 'http://127.0.0.1:8080/v1', reused: true };
        }
        // 模型不同才强制重启（新安装后旧实例：假占用 8080，
        // 注意用异步 execFile：同步 taskkill 会与"被杀子进程的管道关闭"互相等待，卡死主进程
        await new Promise((resolve) => {
          try {
            const { execFile } = require('child_process');
            execFile('taskkill', ['/IM', 'llama-server.exe', '/F'], { timeout: 5000, windowsHide: true }, () => resolve());
          } catch (e) { resolve(); }
        });
        await new Promise(r => setTimeout(r, 800));
      }

      if (engineProcess) { try { engineProcess.kill(); } catch (e) {} engineProcess = null; }
      currentEngineModel = null;

      const { spawn } = require('child_process');
      const loraPath = resolveLocalLora(path.basename(modelPath));
      if (loraPath) console.log('[LLM engine] LoRA adapter mounted:', loraPath);
      // ===== 引擎参数优化 =====（-fa Flash Attention / -b -ub 增强 batch / -c 支持 config.ai.engineCtx 配置）
      const engineCtx = (config.ai && config.ai.engineCtx) || 16384;
      engineProcess = spawn(serverExe, [
        '-m', modelPath,
        ...(loraPath ? ['--lora', loraPath] : []),
        '--host', '127.0.0.1',
        '--port', '8080',
        '-ngl', '99',          // 全层 GPU（无独立显卡自动回退 CPU）
        '-np', '1',            // 单并发 slot：BubaiCode 是单用户单会话。默认 4 slot 会让 KV cache
                               // 变成 4×ctx（16K×4=64K token），撑爆显存导致部分层回落 CPU，
                               // 实测单 slot 推理快 17%（69 → 81 tok/s）且显存占用大降
        '-c', String(engineCtx), // 上下文：为思考流（reasoning）预留空间
        '-b', '2048',          // batch size：GPU 下 512-2048 更优
        '-ub', '512',          // 均衡 batch：与 batch 配平，显存受限时自动回退
        '--flash-attn', 'on',      // Flash Attention，GPU 加速注意力，TTFT 显著下降
        '--jinja'              // 使用 GGUF 内嵌聊天模板（Qwen 等）
      ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

      // ===== 加载阶段上报 =====
      // 引擎冷启动要读 4~6GB 权重（机械盘 30~60s），而 llama.cpp 在这段**完全不打日志**，
      // 于是用户只看到"卡住"。这里把阶段推给渲染进程，让它显示"正在加载模型…"。
      const emitEngineProgress = (phase, extra) => {
        try {
          const payload = { phase, model: path.basename(modelPath), ts: Date.now(), ...(extra || {}) };
          for (const w of BrowserWindow.getAllWindows()) {
            if (w && !w.isDestroyed() && w.webContents) w.webContents.send('system:engineProgress', payload);
          }
        } catch (e) {}
      };
      emitEngineProgress('loading');
      engineProcess.stdout.on('data', d => { const s = String(d); if (s.includes('server is listening') || s.includes('HTTP server')) console.log('[LLM引擎] 启动成功'); });
      engineProcess.stderr.on('data', d => {
        const s = String(d);
        console.error('[LLM引擎]', s.slice(0, 300));
        // 阶段识别（llama.cpp 的日志格式）：
        //   load_model: loading model '...'   → 开始读权重
        //   init: llama threadpool init       → 权重读完，开始建计算图/上 GPU
        //   load_model: initializing, n_slots → 分配 KV cache
        //   model loaded / listening on       → 就绪
        if (s.includes('loading model')) emitEngineProgress('loading');
        else if (s.includes('threadpool init') || s.includes('offload') || s.includes('offloaded')) emitEngineProgress('gpu');
        else if (s.includes('initializing') || s.includes('KV cache') || s.includes('kv_cache')) emitEngineProgress('ctx');
        else if (s.includes('model loaded') || s.includes('listening on')) emitEngineProgress('ready');
      });
      engineProcess.on('exit', () => { engineProcess = null; currentEngineModel = null; emitEngineProgress('stopped'); });

      // 等待引擎就绪（最多 60s，大模型加载需时间）
      // Wait up to 180s: first load of a cold model (plus a LoRA adapter) can take well
      // over the old 60s window, e.g. when the disk is busy.
      for (let i = 0; i < 180; i++) {
        await new Promise(r => setTimeout(r, 1000));
        if (await isEngineRunning()) {
          currentEngineModel = path.basename(modelPath);
          return { success: true, model: path.basename(modelPath), url: 'http://127.0.0.1:8080/v1' };
        }
      }
      // Timeout: kill the half-started process, otherwise it keeps holding port 8080
      // and every later start attempt fails the same way.
      if (engineProcess) { try { engineProcess.kill(); } catch (e) {} engineProcess = null; }
      currentEngineModel = null;
    return { success: false, error: 'engine start timeout (model loading slow or out of memory)' };
    } catch (e) {
      return { success: false, error: '启动引擎失败: ' + redactError(e.message || String(e)) };
    }
  }
  ipcMain.handle('system:startLLMEngine', async (_, opts) => startEngineInternal((opts || {}).modelFile));

  // ===== 可用卷缓存（跨平台）+ 模型目录建议 =====
  let _volumesCache = { at: 0, list: [] };
  async function getVolumes() {
    const now = Date.now();
    // 空结果不缓存：探测失败（CIM 慢/权限）不该粘住 60s
    if (_volumesCache.list.length && now - _volumesCache.at < 60000) return _volumesCache.list;
    const list = await probeVolumes();
    if (list.length) _volumesCache = { at: now, list };
    return list.length ? list : _volumesCache.list;
  }

  // 设置面板用：当前目录 / 推荐目录 / 各卷情况
  ipcMain.handle('system:probeModelDirs', async () => {
    try {
      const vols = await getVolumes();
      const current = getModelsDir();
      const rec = pickRecommendedDir(vols);
      return {
        current,
        currentDisk: probeDiskKind(current),
        recommended: rec,
        volumes: vols
      };
    } catch (e) {
      return { current: getModelsDir(), currentDisk: 'unknown', recommended: '', volumes: [] };
    }
  });

  // 一键迁移：把已装模型复制到目标目录（跨平台，不要求用户敲命令）
  // 复制完逐个校验大小，一致才删除源文件（避免半途失败把模型搞没）
  ipcMain.handle('system:migrateModels', async (_, opts) => {
    const target = (opts && opts.target) || '';
    const keepOriginal = !!(opts && opts.keepOriginal);
    const srcDir = getModelsDir();
    if (!target) return { success: false, error: '目标目录不能为空' };
    if (path.resolve(target) === path.resolve(srcDir)) return { success: true, moved: 0, message: '已在目标目录' };
    try {
      if (!fs.existsSync(srcDir)) return { success: false, error: '源目录不存在：' + srcDir };
      fs.mkdirSync(target, { recursive: true });
      const files = fs.readdirSync(srcDir).filter(f => f.toLowerCase().endsWith('.gguf'));
      if (!files.length) return { success: false, error: '当前目录里没有模型文件' };
      const emit = (payload) => {
        try {
          for (const w of BrowserWindow.getAllWindows()) {
            if (w && !w.isDestroyed() && w.webContents) w.webContents.send('system:migrateProgress', payload);
          }
        } catch (e) {}
      };
      let done = 0, copied = 0, totalBytes = files.reduce((s, f) => {
        try { return s + fs.statSync(path.join(srcDir, f)).size; } catch (e) { return s; }
      }, 0), movedBytes = 0;
      for (const f of files) {
        const src = path.join(srcDir, f);
        const dst = path.join(target, f);
        emit({ phase: 'copying', file: f, index: done, total: files.length, percent: totalBytes ? Math.round((movedBytes / totalBytes) * 100) : 0 });
        try {
          if (fs.existsSync(dst)) {
            const a = fs.statSync(src).size, b = fs.statSync(dst).size;
            if (a === b) { movedBytes += a; done++; copied++; continue; }  // 目标已有同尺寸文件，跳过复制
          }
          await new Promise((resolve, reject) => {
            const rs = fs.createReadStream(src);
            const ws = fs.createWriteStream(dst);
            let written = 0;
            rs.on('data', (chunk) => {
              written += chunk.length;
              emit({ phase: 'copying', file: f, index: done, total: files.length, percent: totalBytes ? Math.round(((movedBytes + written) / totalBytes) * 100) : 0 });
            });
            rs.on('error', reject);
            ws.on('error', reject);
            ws.on('finish', () => { movedBytes += written; resolve(); });
            rs.pipe(ws);
          });
          // 校验：大小一致才算成功
          const a = fs.statSync(src).size, b = fs.statSync(dst).size;
          if (a !== b) throw new Error('大小不一致');
          if (!keepOriginal) { try { fs.unlinkSync(src); } catch (e) {} }
          copied++; done++;
        } catch (e) {
          emit({ phase: 'error', file: f, error: e.message });
          return { success: false, error: '复制 ' + f + ' 失败：' + e.message, copied, total: files.length };
        }
      }
      // 迁移成功后：把配置切到新目录（用户已装模型不应"消失"）
      try { config.ai = config.ai || {}; config.ai.modelsDir = target; saveConfig(config); } catch (e) {}
      recommendedModelsDir = target;
      emit({ phase: 'done', copied, total: files.length, target });
      return { success: true, copied, total: files.length, target, srcDir, keepOriginal };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // ===== 后台预热引擎 =====
  // 冷启动要把 4~6GB 权重读进内存（机械盘 30~60s），如果等到用户第一条消息才加载，
  // 用户就撞上 60s 静默等待。这里在应用启动后就后台预热当前配置的本地模型，
  // 用户打开聊天/工作流时引擎通常已经就绪。
  // 延后 8s：避开应用刚启动时的 IO 高峰，也不影响首屏。
  setTimeout(() => {
    try {
      const ai = config.ai || {};
      if (ai.provider === 'local' && ai.model) {
        console.log('[LLM引擎] 后台预热本地模型:', ai.model);
        startEngineInternal(ai.model)
          .then(r => { if (r && r.success) console.log('[LLM引擎] 预热完成:', r.model || ai.model); })
          .catch(e => console.error('[LLM引擎] 预热失败:', e.message));
      }
    } catch (e) { /* 预热失败不影响主流程 */ }
  }, 8000);

  // ===== 启动时探测可用卷 → 填推荐模型目录 =====
  // 新用户（还没设过目录、也没有旧模型）默认落在 SSD 上：模型下载即落在快盘，
  // 免得用户第一次用本地模型就撞上 40~60s 冷启动。
  setTimeout(() => {
    getVolumes().then(vols => {
      const rec = pickRecommendedDir(vols);
      if (rec) {
        recommendedModelsDir = rec;
        console.log('[LLM引擎] 推荐模型目录（SSD 优先）:', rec);
        // 固定下来：推荐目录若"晚到"（探测需要几秒），用户在这之前下载的模型
        // 会落在兜底目录，之后目录一变，那些模型就"消失"了。
        // 所以在还没有模型时把目录定死；已有模型的（老用户）保持原样，迁移由用户一键触发。
        try {
          if (!config.ai.modelsDir && !dirHasModels(getModelsDir())) {
            config.ai = config.ai || {};
            config.ai.modelsDir = rec;
            saveConfig(config);
            console.log('[LLM引擎] 模型目录已固定为:', rec);
          }
        } catch (e) {}
      }
    }).catch(() => {});
  }, 2500);

  // 停止 llama 引擎
  ipcMain.handle('system:stopLLMEngine', async () => {
    try {
      // 先杀自己持有的子进程句柄（不等外部命令，瞬时返回）
      if (engineProcess) { try { engineProcess.kill(); } catch (e) {} engineProcess = null; }
      currentEngineModel = null;
      // 再兜底清理可能残留的实例。
      // 注意：这里必须用**异步** execFile —— 被杀子进程的 stdout/stderr 管道由主进程持有，
      // 同步 execSync 等待 taskkill 返回会与管道关闭互相等待，把主进程（连带整个 IPC 通道）卡死。
      await new Promise((resolve) => {
        try {
          const { execFile } = require('child_process');
          execFile('taskkill', ['/IM', 'llama-server.exe', '/F'], { timeout: 5000, windowsHide: true }, () => resolve());
        } catch (e) { resolve(); }
      });
      return { success: true };
    } catch (e) { return { success: false, error: e.message }; }
  });

  // 检测本地大模型运行时（兼容旧调用：返回 ollama 字段 + 新引擎字段）
  ipcMain.handle('system:checkLLMRuntimeLegacy', async () => {
    const result = { ollama: false, ollamaVersion: null, ollamaRunning: false, models: [] };
    try {
      const { execSync } = require('child_process');
      try {
        const ver = execSync('ollama --version', { encoding: 'utf8', timeout: 5000 });
        result.ollama = true;
        result.ollamaVersion = ver.trim();
      } catch (e) { /* ollama 未安装*/ }
      if (result.ollama) {
        try {
          const list = execSync('ollama list', { encoding: 'utf8', timeout: 5000 });
          result.ollamaRunning = true;
          const lines = list.trim().split('\n').slice(1);
          result.models = lines.map(l => {
            const parts = l.split(/\s+/);
            return { name: parts[0], id: parts[1] ? parts[1].substring(0, 12) : '', size: parts[2] || '' };
          }).filter(m => m.name);
        } catch (e) { /* ollama 未运行*/ }
      }
    } catch (e) { console.error('LLM 运行时检测失败', e.message); }
    return result;
  });

  // 代理设置
  ipcMain.handle('proxy:set', async (_, proxyConfig) => {
    try {
      if (proxyConfig.mode === 'manual' && proxyConfig.host) {
        await mainWindow.webContents.session.setProxy({
          proxyRules: `${proxyConfig.host}:${proxyConfig.port || 8080}`
        });
      } else if (proxyConfig.mode === 'system') {
        await mainWindow.webContents.session.setProxy({ mode: 'system' });
      } else {
        await mainWindow.webContents.session.setProxy({ mode: 'direct' });
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // 检测系统代理（常规·网络「检测到的系统代理」）
  ipcMain.handle('proxy:detect', async () => {
    try {
      const w = mainWindow || BrowserWindow.getAllWindows()[0];
      if (!w) return '未知';
      return (await w.webContents.session.resolveProxy('https://www.baidu.com')) || 'DIRECT';
    } catch (e) {
      return '未知';
    }
  });

  // ============ fs helpers referenced by preload but never registered ============
  ipcMain.handle('fs:deleteFile', (_, filePath) => {
    try {
      if (!filePath) return { success: false, error: 'missing filePath' };
      const p = String(filePath);
      if (!fs.existsSync(p)) return { success: true, skipped: true };
      if (fs.statSync(p).isDirectory()) fs.rmSync(p, { recursive: true, force: true });
      else fs.unlinkSync(p);
      return { success: true };
    } catch (e) { return { success: false, error: e.message }; }
  });

  ipcMain.handle('fs:mkdir', (_, dirPath) => {
    try {
      if (!dirPath) return { success: false, error: 'missing dirPath' };
      fs.mkdirSync(String(dirPath), { recursive: true });
      return { success: true };
    } catch (e) { return { success: false, error: e.message }; }
  });

  ipcMain.handle('fs:readDir', (_, dirPath) => {
    try {
      if (!dirPath) return [];
      const items = fs.readdirSync(String(dirPath), { withFileTypes: true });
      return items.map(i => ({ name: i.name, isDirectory: i.isDirectory(), path: path.join(String(dirPath), i.name) }));
    } catch (e) { return []; }
  });

  // ============ one-shot AI call (non-streaming), reused by ghost + schedule ============
  async function callAiOnce(messages, opts = {}) {
    const aiCfg = config.ai || {};
    const provider = AI_PROVIDERS[aiCfg.provider] || AI_PROVIDERS.deepseek;
    const baseURL = (aiCfg.provider === 'gateway' && aiCfg.gatewayUrl) ? aiCfg.gatewayUrl : (resolveAiBaseURL(aiCfg) || provider.baseURL);
    const useModel = opts.model || aiCfg.model || provider.defaultModel;
    if (!baseURL) throw new Error('AI baseURL not configured');
    const isGateway = aiCfg.provider === 'gateway';
    // 出站安全闸：ghost/定时任务这类一次性调用同样不许把 key 走明文
    const ep = netGuard.guardEndpoint(baseURL, isGateway ? '账号 API 地址' : 'API 地址');
    const url = isGateway ? ep + '/api/chat' : ep + '/chat/completions';
    const headers = { 'Content-Type': 'application/json' };
    if (isGateway) {
      const gwAuth = resolveGatewayAuth(aiCfg);
      if (!gwAuth.token) throw new Error('gateway account not logged in');
      headers['Authorization'] = 'Bearer ' + gwAuth.token;
    } else if (aiCfg.apiKey) {
      headers['Authorization'] = 'Bearer ' + aiCfg.apiKey;
    }
    const body = isGateway
      ? { model: useModel, messages, temperature: opts.temperature !== undefined ? opts.temperature : 0.3 }
      : { model: useModel, messages, temperature: opts.temperature !== undefined ? opts.temperature : 0.3, max_tokens: opts.maxTokens || 512, stream: false };
    const resp = await fetchWithBackoff(() => net.fetch(url, { method: 'POST', headers, body: JSON.stringify(body) }), { label: 'callAiOnce' });
    if (!resp.ok) throw new Error('AI HTTP ' + resp.status);
    const data = await resp.json();
    return isGateway
      ? ((data && data.content) || '')
      : (((data && data.choices && data.choices[0] && data.choices[0].message) || {}).content || '');
  }

  // ============ ai:getCompletion (Monaco ghost inline completion) ============
  ipcMain.handle('ai:getCompletion', async (_, opts) => {
    const { prefix = '', suffix = '', language = '' } = opts || {};
    if (!String(prefix).trim()) return { completion: '' };
    try {
      const messages = [
        { role: 'system', content: 'You are a code completion engine. Output ONLY the text that should be inserted at the cursor. No explanation, no markdown, no code fences. Match the surrounding indentation and code style. If no sensible completion exists, output nothing.' },
        { role: 'user', content: 'Language: ' + language + '\n\nBefore cursor:\n' + String(prefix).slice(-4000) + '\n\nAfter cursor:\n' + String(suffix).slice(0, 1000) + '\n\nCompletion:' }
      ];
      const out = await callAiOnce(messages, { maxTokens: 128, temperature: 0.2 });
      let text = String(out || '');
      text = text.replace(/^```[a-zA-Z0-9_+-]*\n?/, '').replace(/```\s*$/, '');
      return { completion: text };
    } catch (e) {
      return { completion: '', error: e.message };
    }
  });

  // ============ context:compactPreview ============
  ipcMain.handle('context:compactPreview', () => {
    try {
      const sessions = loadSessions();
      const kept = [], dropped = [];
      sessions.forEach((s, i) => {
        const entry = { id: s.id, title: s.title || '(untitled)', updatedAt: s.updatedAt || 0 };
        if (i < 5) kept.push(entry); else dropped.push(entry);
      });
      return {
        success: true,
        summary: 'Heuristic preview: newest 5 sessions kept, older ones dropped on compaction.',
        kept,
        dropped
      };
    } catch (e) {
      return { success: false, summary: 'preview unavailable: ' + e.message, kept: [], dropped: [] };
    }
  });

  // ============ schedule (persisted tasks + runs) ============
  const SCHEDULE_PATH = path.join(app.getPath('userData'), 'schedule.json');
  let scheduleStore = { tasks: [], runs: [] };
  function loadSchedule() {
    try {
      if (fs.existsSync(SCHEDULE_PATH)) {
        const parsed = JSON.parse(fs.readFileSync(SCHEDULE_PATH, 'utf-8'));
        scheduleStore = {
          tasks: Array.isArray(parsed && parsed.tasks) ? parsed.tasks : [],
          runs: Array.isArray(parsed && parsed.runs) ? parsed.runs : []
        };
      }
    } catch (e) { console.error('[schedule] load failed:', e.message); }
  }
  function saveSchedule() {
    try { fs.writeFileSync(SCHEDULE_PATH, JSON.stringify(scheduleStore, null, 2), 'utf-8'); return true; }
    catch (e) { console.error('[schedule] save failed:', e.message); return false; }
  }
  function schedNextId(prefix) { return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function schedFindRun(runId) {
    return scheduleStore.runs.find(r => r.runId === runId || r.id === runId);
  }
  // Minimal 5-field cron matcher: "*", "*/n", "a-b", "a,b", plain numbers.
  function cronMatches(expr, date) {
    const parts = String(expr || '').trim().split(/\s+/);
    if (parts.length < 5) return false;
    const fields = [date.getMinutes(), date.getHours(), date.getDate(), date.getMonth() + 1, date.getDay()];
    for (let i = 0; i < 5; i++) {
      const f = parts[i];
      if (f === '*' || f === '?') continue;
      let ok = false;
      for (const seg of String(f).split(',')) {
        let m = /^\*\/(\d+)$/.exec(seg);
        if (m) { const step = parseInt(m[1], 10); if (step > 0 && fields[i] % step === 0) { ok = true; break; } continue; }
        m = /^(\d+)-(\d+)$/.exec(seg);
        if (m) { if (fields[i] >= parseInt(m[1], 10) && fields[i] <= parseInt(m[2], 10)) { ok = true; break; } continue; }
        if (/^\d+$/.test(seg) && parseInt(seg, 10) === fields[i]) { ok = true; break; }
      }
      if (!ok) return false;
    }
    return true;
  }
  function schedIsDue(task, now) {
    if (!task || !task.enabled) return false;
    if (task.type === 'interval') {
      const secs = parseInt(String(task.expr).replace(/[^\d]/g, ''), 10);
      if (!secs || secs <= 0) return false;
      return (now - (task.lastRunAt || 0)) >= secs * 1000;
    }
    return cronMatches(task.expr, new Date(now));
  }
  async function schedRunTask(task) {
    const runId = schedNextId('run');
    const run = { id: runId, runId, taskId: task.id, startedAt: Date.now(), finishedAt: null, status: 'running', prompt: task.prompt, patch: null, slots: null, error: null };
    scheduleStore.runs.unshift(run);
    if (scheduleStore.runs.length > 200) scheduleStore.runs.length = 200;
    saveSchedule();
    try {
      // 工作流模式：调度触发渲染进程执行可视化工作流，结果回报入库
      if (task.mode === 'workflow') {
        const execResult = await schedExecWorkflow(task, run);
        run.status = execResult.ok ? 'done' : 'error';
        run.finishedAt = Date.now();
        run.patch = execResult.summary || String(execResult.error || '');
        run.slots = [{ label: 'workflow', size: String(run.patch || '').length }];
        if (!execResult.ok) run.error = execResult.error;
        // 待审补丁：桥接执行捕获到文件级改动（JSON change-list）→ 进审查流，不直接生效
        if (execResult.patch) {
          try {
            const pp = JSON.parse(execResult.patch);
            if (pp && Array.isArray(pp.changes) && pp.changes.length) {
              run.patchData = execResult.patch;
              run.patchStatus = 'pending';
              run.patchSummary = pp.changes.length + ' 个文件待审：' + pp.changes.map(c => c.path).slice(0, 5).join('、') + (pp.changes.length > 5 ? ' 等' : '');
            }
          } catch (e) { /* 非法补丁按文本输出处理 */ }
        }
        task.lastRunAt = Date.now();
        saveSchedule();
        return run;
      }
      const out = await callAiOnce([
        { role: 'system', content: 'You are an autonomous coding agent running on a schedule. Produce concrete, reviewable output for the requested task.' },
        { role: 'user', content: task.prompt || '' }
      ], { maxTokens: 2048, temperature: 0.3 });
      run.status = 'done';
      run.finishedAt = Date.now();
      run.patch = String(out || '');
      run.slots = [{ label: 'output', size: String(out || '').length }];
    } catch (e) {
      run.status = 'error';
      run.finishedAt = Date.now();
      run.error = e.message;
    }
    task.lastRunAt = Date.now();
    saveSchedule();
    return run;
  }

  // 调度触发工作流：向渲染进程发送执行请求并等待结果（agent 实跑可达数分钟 → 10 分钟超时）
  function schedExecWorkflow(task, run) {
    return new Promise((resolve) => {
      if (!mainWindow || mainWindow.isDestroyed()) { resolve({ ok: false, error: '窗口未就绪' }); return; }
      const token = 'wf_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
      const onResult = (_ev, data) => {
        if (data && data.token === token) {
          ipcMain.removeListener('schedule:workflow-result', onResult);
          clearTimeout(timer);
          resolve({ ok: !!data.ok, summary: data.summary || '', error: data.error || '', patch: typeof data.patch === 'string' ? data.patch : '' });
        }
      };
      ipcMain.on('schedule:workflow-result', onResult);
      const timer = setTimeout(() => {
        ipcMain.removeListener('schedule:workflow-result', onResult);
        resolve({ ok: false, error: '工作流执行超时（10 分钟）' });
      }, 600000);
      mainWindow.webContents.send('schedule:exec-workflow', { token, taskId: task.id, runId: run ? run.id : '', prompt: task.prompt, mode: task.mode });
    });
  }
  loadSchedule();
  const scheduleTimer = setInterval(() => {
    try {
      const now = Date.now();
      for (const t of scheduleStore.tasks) {
        if (schedIsDue(t, now)) schedRunTask(t).catch(e => console.error('[schedule] run failed:', e.message));
      }
    } catch (e) { console.error('[schedule] tick error:', e.message); }
  }, 30000);
  if (scheduleTimer && typeof scheduleTimer.unref === 'function') scheduleTimer.unref();
  app.on('before-quit', () => { try { clearInterval(scheduleTimer); } catch (e) {} });

  ipcMain.handle('schedule:createTask', (_, opts) => {
    try {
      const o = opts || {};
      const t = { id: schedNextId('task'), name: String(o.name || '').slice(0, 120), type: o.type === 'interval' ? 'interval' : 'cron', expr: String(o.expr || ''), prompt: String(o.prompt || ''), mode: o.mode === 'workflow' ? 'workflow' : 'chat', enabled: true, createdAt: Date.now(), lastRunAt: 0 };
      scheduleStore.tasks.push(t);
      saveSchedule();
      return { success: true, id: t.id, task: t };
    } catch (e) { return { success: false, error: e.message }; }
  });
  ipcMain.handle('schedule:listInbox', () => scheduleStore.tasks.slice());
  ipcMain.handle('schedule:listRuns', (_, opts) => {
    const taskId = opts && opts.taskId;
    return (taskId ? scheduleStore.runs.filter(r => r.taskId === taskId) : scheduleStore.runs).slice();
  });
  ipcMain.handle('schedule:runNow', async (_, opts) => {
    try {
      const t = scheduleStore.tasks.find(x => x.id === (opts && opts.taskId));
      if (!t) return { success: false, error: 'task not found: ' + (opts && opts.taskId) };
      const run = await schedRunTask(t);
      return { success: true, runId: run.runId, run };
    } catch (e) { return { success: false, error: e.message }; }
  });
  ipcMain.handle('schedule:status', () => ({
    success: true,
    enabled: true,
    taskCount: scheduleStore.tasks.length,
    runCount: scheduleStore.runs.length,
    message: scheduleStore.tasks.filter(t => t.enabled).length + ' active / ' + scheduleStore.tasks.length + ' total'
  }));
  ipcMain.handle('schedule:getPatch', (_, opts) => {
    const r = schedFindRun(opts && opts.runId);
    if (!r) return { success: false, error: 'run not found' };
    if (!r.patchData) return { success: true, patch: r.patch || '', files: [], stats: { added: 0, removed: 0 }, appliedAtMs: r.patchAppliedAtMs || null, status: r.patchStatus || 'text' };
    try {
      const pp = JSON.parse(r.patchData);
      const files = (pp.changes || []).map(c => ({ path: c.path, kind: c.kind || (c.before == null ? 'create' : c.after == null ? 'delete' : 'modify'), added: c.before == null, deleted: c.after == null }));
      const stats = { added: files.filter(f => f.added).length, removed: files.filter(f => f.deleted).length };
      return { success: true, patch: r.patchData, workspace: pp.workspace || '', files, stats, appliedAtMs: r.patchAppliedAtMs || null, status: r.patchStatus || 'pending' };
    } catch (e) {
      return { success: false, error: '补丁解析失败: ' + e.message };
    }
  });
  ipcMain.handle('schedule:patch:submit', (_, opts) => {
    const r = schedFindRun(opts && opts.runId);
    if (!r) return { success: false, error: 'run not found' };
    try {
      const pp = JSON.parse(String(opts.patch || ''));
      if (!pp || !Array.isArray(pp.changes)) return { success: false, error: '补丁格式非法（需要 changes 数组）' };
      r.patchData = String(opts.patch);
      r.patchStatus = 'pending';
      r.patchSummary = pp.changes.length + ' 个文件待审';
      saveSchedule();
      return { success: true, runId: r.id, files: pp.changes.length };
    } catch (e) { return { success: false, error: e.message }; }
  });
  ipcMain.handle('schedule:listNotifications', () => (scheduleStore.runs || []).filter(r => r.patchData).map(r => ({
    runId: r.id, taskId: r.taskId, prompt: (scheduleStore.tasks.find(t => t.id === r.taskId) || {}).prompt || '',
    status: r.patchStatus || 'pending', summary: r.patchSummary || '', at: r.patchAppliedAtMs || r.finishedAt || r.startedAt || 0
  })));
  ipcMain.handle('schedule:previewSlots', (_, opts) => {
    const r = schedFindRun(opts && opts.runId);
    return (r && r.slots) || [];
  });
  ipcMain.handle('schedule:applyPatch', (_, opts) => {
    const r = schedFindRun(opts && opts.runId);
    if (!r) return { success: false, error: 'run not found' };
    if (!r.patchData) return { success: false, error: '该运行没有待审的文件级改动' };
    if (r.patchStatus && r.patchStatus !== 'pending') return { success: false, error: '该改动已经处理过了（' + r.patchStatus + '）' };
    let pp;
    try { pp = JSON.parse(r.patchData); } catch (e) { return { success: false, error: '补丁解析失败: ' + e.message }; }
    const workspace = pp.workspace || '';
    if (!workspace) return { success: false, error: '补丁缺少工作区信息，无法应用' };
    let applied = 0;
    const skipped = [];
    try {
      for (const c of (pp.changes || [])) {
        const full = require('path').join(workspace, c.path);
        let cur = null;
        try { cur = fs.readFileSync(full, 'utf8'); } catch (e) { cur = null; }
        if (c.after == null) {
          // 删除类改动：仅当前内容与快照一致时才删，拒绝盲删
          if (cur === null) { skipped.push(c.path + '（文件已不存在）'); continue; }
          if (c.before != null && cur !== c.before) { skipped.push(c.path + '（内容已变化，拒绝删除）'); continue; }
          try { fs.unlinkSync(full); applied++; } catch (e) { skipped.push(c.path + '（删除失败）'); }
          continue;
        }
        if (cur !== null && c.before != null && cur !== c.before) { skipped.push(c.path + '（当前内容与快照不一致）'); continue; }
        try {
          fs.mkdirSync(require('path').dirname(full), { recursive: true });
          fs.writeFileSync(full, c.after, 'utf8');
          applied++;
        } catch (e) { skipped.push(c.path + '（写入失败: ' + e.message + '）'); }
      }
    } catch (e) { return { success: false, error: e.message }; }
    const summary = applied + ' 个文件已应用' + (skipped.length ? '，' + skipped.length + ' 个跳过' : '');
    if (applied === 0) return { success: true, applied: 0, skipped, summary, keptPending: true };
    r.patchStatus = 'applied';
    r.patchAppliedAtMs = Date.now();
    saveSchedule();
    return { success: true, applied, skipped, summary };
  });
  ipcMain.handle('schedule:discardPatch', (_, opts) => {
    const r = schedFindRun(opts && opts.runId);
    if (!r) return { success: false, error: 'run not found' };
    if (!r.patchData) return { success: false, error: '该运行没有待审的文件级改动' };
    if (r.patchStatus && r.patchStatus !== 'pending') return { success: false, error: '该改动已经处理过了（' + r.patchStatus + '）' };
    r.patchStatus = 'discarded';
    r.patchAppliedAtMs = Date.now();
    saveSchedule();
    return { success: true, message: '已丢弃改动，未对工作区做任何修改' };
  });
  // ── 编辑 / 删除 / 启停（补齐 参考基线 schedule 域的 CRUD；复用同一 scheduleStore 持久化）──
  ipcMain.handle('schedule:getTask', (_, opts) => {
    try {
      const t = scheduleStore.tasks.find(x => x.id === (opts && opts.taskId));
      if (!t) return { success: false, error: 'task not found: ' + (opts && opts.taskId) };
      return { success: true, task: t };
    } catch (e) { return { success: false, error: e.message }; }
  });
  // 编辑任务：白名单字段（对齐参考基线 schedule-store 的 UPDATABLE 思路，仅允许安全字段）
  ipcMain.handle('schedule:update', (_, opts) => {
    try {
      const o = opts || {};
      const t = scheduleStore.tasks.find(x => x.id === o.taskId);
      if (!t) return { success: false, error: 'task not found: ' + o.taskId };
      const allowed = { name: 1, type: 1, expr: 1, prompt: 1, mode: 1, enabled: 1 };
      let changed = false;
      for (const k of Object.keys(allowed)) {
        if (k in o && o[k] !== undefined && o[k] !== null) {
          if (k === 'enabled') t.enabled = !!o[k];
          else if (k === 'type') t.type = o[k] === 'interval' ? 'interval' : 'cron';
          else if (k === 'mode') t.mode = o[k] === 'workflow' ? 'workflow' : 'chat';
          else t[k] = String(o[k]);
          changed = true;
        }
      }
      if (!changed) return { success: false, error: '没有可更新的字段' };
      saveSchedule();
      return { success: true, task: t };
    } catch (e) { return { success: false, error: e.message }; }
  });
  ipcMain.handle('schedule:delete', (_, opts) => {
    try {
      const taskId = opts && opts.taskId;
      const idx = scheduleStore.tasks.findIndex(x => x.id === taskId);
      if (idx < 0) return { success: false, error: 'task not found: ' + taskId };
      scheduleStore.tasks.splice(idx, 1);
      // 级联清理该任务的运行记录（对齐参考基线 deleteTask 的事务级联）
      scheduleStore.runs = scheduleStore.runs.filter(r => r.taskId !== taskId);
      saveSchedule();
      return { success: true, deleted: taskId };
    } catch (e) { return { success: false, error: e.message }; }
  });
  ipcMain.handle('schedule:setEnabled', (_, opts) => {
    try {
      const o = opts || {};
      const t = scheduleStore.tasks.find(x => x.id === o.taskId);
      if (!t) return { success: false, error: 'task not found: ' + o.taskId };
      t.enabled = !!o.enabled;
      saveSchedule();
      return { success: true, task: t, enabled: t.enabled };
    } catch (e) { return { success: false, error: e.message }; }
  });

  // ESP32 toolchain auto-install on first launch (async, non-blocking).
  // ensureEsp32Toolchain is a nested function of setupIPC, so it MUST be called here
  // (module scope cannot see it). Deferred by one tick via setImmediate so that
  // createMainWindow() has already run and mainWindow exists -> progress events land.
  setImmediate(() => {
    ensureEsp32Toolchain().catch(e => console.error('[ESP32] auto install failed:', e && e.message));
  });
}

// ============ 自动更新 ============
function setupAutoUpdate() {
  try {
    const { autoUpdater } = require('electron-updater');

    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;

    const autoUpdateDisabled = process.env.AUTO_UPDATE_DISABLED === '1' || process.env.AUTO_UPDATE_DISABLED === 'true';

    autoUpdater.on('update-available', (info) => {
      mainWindow?.webContents.send('update:available', info);
    });

    autoUpdater.on('update-not-available', () => {
      mainWindow?.webContents.send('update:not-available');
    });

    autoUpdater.on('download-progress', (progress) => {
      mainWindow?.webContents.send('update:progress', progress);
    });

    autoUpdater.on('update-downloaded', (info) => {
      mainWindow?.webContents.send('update:downloaded', info);
      // 强制更新：下载完 3 秒后自动重启安装
      // Hand off to UI: install only after the user confirms (renderer invokes update:install).
    });

    autoUpdater.on('error', (error) => {
      console.error('自动更新错误:', error.message);
    });

    ipcMain.handle('update:check', async () => {
      if (typeof autoUpdateDisabled !== 'undefined' && autoUpdateDisabled) return { disabled: true };
      try {
        const result = await autoUpdater.checkForUpdates();
        const info = result && (result.updateInfo || result.versionInfo);
        return {
          version: info ? info.version : null,
          releaseDate: info ? info.releaseDate : null,
          files: (result && result.files ? result.files : []).map(f => ({ url: f.url, size: f.size })),
        };
      } catch (e) {
        return { error: e && e.message ? e.message : String(e) };
      }
    });
    ipcMain.handle('update:download', () => autoUpdater.downloadUpdate());
    ipcMain.handle('update:install', async () => {
      try {
        await autoUpdater.downloadUpdate();
        autoUpdater.quitAndInstall(true, true);
      } catch (e) {
        dialog.showErrorBox('Update install failed', e.stack || String(e));
      }
    });

    // 自动检查更新已停用（用户要求不弹更新提示）；保留 update:check/download/install IPC 供手动触发
    // setTimeout(() => {
    //   if (!isDev && !autoUpdateDisabled) autoUpdater.checkForUpdates().catch(() => {});
    // }, 5000);

    // 每 1 小时定时检查（已停用）
    // setInterval(() => {
    //   if (!isDev && !autoUpdateDisabled) autoUpdater.checkForUpdates().catch(() => {});
    // }, 60 * 60 * 1000);

  } catch (e) {
    console.warn('自动更新模块加载失败:', e.message);
  }
}


// ============ 应用生命周期 ============
app.whenReady().then(() => {
  console.log('馃殌 BubaiCode 启动不..');
  console.log('馃搧 用户数据目录:', USER_DATA_PATH);
  console.log('馃敡 开发模式', isDev);

  createMenu();
  setupIPC();
  setupAutoUpdate();
  createMainWindow();

  // 首次启动自动安装 ESP32 工具链（异步，不阻塞 UI）
  // moved: ensureEsp32Toolchain() is now invoked inside setupIPC via setImmediate
  // (it is a nested function of setupIPC and was NOT visible at module scope here)

  // 启动已配置的 MCP 服务器（stdio）
  try {
    require('./mcp').getMcpService().connectAll();
    console.log('[MCP] server check complete');
  } catch (e) {
    console.error('MCP 启动失败:', e.message);
  }

  // 启动插件声明的 MCP 服务器（对齐参考基线 browser-toolchain：插件在 plugin.json 里自带
  // mcpServers，宿主在主进程侧自动拉起，无需用户手填 config.extra.mcpServers；被 disabled 的插件跳过）
  try {
    const mcpService = require('./mcp').getMcpService();
    const pluginsDir = path.join(app.getPath('userData'), 'plugins');
    if (fs.existsSync(pluginsDir)) {
      const disabled = (config.pluginStates && Array.isArray(config.pluginStates.disabled)) ? config.pluginStates.disabled : [];
      for (const dir of fs.readdirSync(pluginsDir)) {
        const pj = path.join(pluginsDir, dir, 'plugin.json');
        if (!fs.existsSync(pj)) continue;
        let manifest; try { manifest = JSON.parse(fs.readFileSync(pj, 'utf8')); } catch (e) { continue; }
        if (!manifest || !Array.isArray(manifest.mcpServers)) continue;
        if (manifest.id && disabled.includes(manifest.id)) continue;
        for (const s of manifest.mcpServers) {
          // 插件自带脚本用相对路径 → 注入插件目录为 cwd（mcp.js StdioTransport 已支持 cfg.cwd）
          const eff = Object.assign({}, s, { cwd: s.cwd || path.join(pluginsDir, dir) });
          // startServer 是 async：必须 .then/.catch 才能拿到真实结果并捕获异步失败，
          // 同时保持多个 server 并行启动（await 会串行等待，最坏拖到超时）。
          mcpService.startServer(eff)
            .then(r => console.log('[MCP] plugin server started:', s.name, JSON.stringify(r)))
            .catch(e => console.error('[MCP] plugin server start failed:', s.name, e.message));
        }
      }
    }
  } catch (e) {
    console.error('[MCP] plugin mcpServers scan failed:', e.message);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
  saveConfig(config);
  // 清理所有终端
  try {
    terminalService.destroyAll();
    console.log('所有终端已清理');
  } catch (e) {
    console.error('清理终端失败:', e);
  }
  // 清理 MCP 服务器进程
  try {
    require('./mcp').getMcpService().stopAll();
    console.log('MCP 服务器已清理');
  } catch (e) {
    console.error('清理 MCP 失败:', e);
  }
});

// 防止 GPU 进程崩溃
app.on('gpu-process-crashed', (event, killed) => {
  console.error('GPU 进程崩溃:', killed);
});
