// 极简 CDP 客户端：启动 Edge（可无头/有头）、注入 cookie、执行 JS、抓网络请求
// v1.3：调试端口默认 0（浏览器自挑空闲端口，从 stderr 解析），消除固定端口碰撞与「接管到别人的浏览器」风险；
//       支持同浏览器多标签（newTab），刷课多路共享一个浏览器省内存；
//       启动时写 .alive 存活标记，供 server.js 清理孤儿浏览器时区分「别人正在用的」与「真孤儿」。
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EDGE_PATHS = [];
(function buildPaths() {
  const local = process.env.LOCALAPPDATA || '';
  if (local) {
    EDGE_PATHS.push(path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    EDGE_PATHS.push(path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  EDGE_PATHS.push(
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  );
})();

function findBrowser() {
  for (const p of EDGE_PATHS) if (p && fs.existsSync(p)) return p;
  throw new Error('找不到 Edge/Chrome');
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let dirSeq = 0;

class CDP {
  constructor(options = {}) {
    // port 0 = 让浏览器自己分配空闲端口，启动后从 stderr 的 "DevTools listening on" 解析真实端口
    this.port = options.port || 0;
    this.headless = options.headless !== false;
    this._ownsUserDataDir = !options.userDataDir;
    this.userDataDir = options.userDataDir ||
      path.join(os.tmpdir(), 'cx-edge-' + process.pid + '-' + Date.now() + '-' + (++dirSeq));
    this.proc = null;
    this.ws = null;
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    this.attached = false;
    this._shared = false;   // 共享浏览器里的标签页：close 只关标签，不杀浏览器
    this._tabId = null;
    this._stderrFile = null;
    this._launchErr = null;
    this._onMessage = this._onMessage.bind(this);
  }

  async launch(startUrl = 'about:blank') {
    const exe = findBrowser();
    const args = [
      '--remote-debugging-port=' + this.port,
      '--user-data-dir=' + this.userDataDir,
      '--no-first-run', '--no-default-browser-check',
      '--disable-sync',
      '--disable-features=msEdgeSyncPromo,msEdgeFeatureSyncPromo,msImplicitSignin,SyncPromoUI',
      '--no-service-autorun',
      '--disable-gpu', '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--window-size=1280,900',
      startUrl
    ];
    if (this.headless) args.unshift('--headless=new');
    try { fs.rmSync(this.userDataDir, { recursive: true, force: true }); } catch (e) {}
    fs.mkdirSync(this.userDataDir, { recursive: true });
    // 存活标记：killOrphanBrowsers 只清理没有该标记的进程，双开时另一份正在用的浏览器不会被误杀
    fs.writeFileSync(path.join(this.userDataDir, '.alive'), String(process.pid), 'utf8');
    // stderr 落文件（而不是管道），浏览器会把 DevTools 端口打在这里
    this._stderrFile = path.join(this.userDataDir, '.stderr.log');
    let fd = null;
    try { fd = fs.openSync(this._stderrFile, 'w'); } catch (e) {}
    this.proc = spawn(exe, args, { stdio: ['ignore', 'ignore', fd !== null ? fd : 'ignore'] });
    if (fd !== null) { try { fs.closeSync(fd); } catch (e) {} }
    this.proc.on('error', (err) => { this._launchErr = err; });

    let port = this.port;
    let target = null;
    for (let i = 0; i < 90; i++) {
      await sleep(500);
      if (this._launchErr) throw new Error('浏览器启动失败：' + this._launchErr.message);
      if (!port) {
        try {
          const txt = fs.readFileSync(this._stderrFile, 'utf8');
          const m = txt.match(/DevTools listening on ws:\/\/[^:/]+:(\d+)\//);
          if (m) { port = parseInt(m[1], 10); this.port = port; }
        } catch (e) {}
      }
      if (!port) continue;
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
        target = list.find(t => t.type === 'page');
        if (target) break;
      } catch (e) {}
    }
    if (!target) {
      await this.close();
      throw new Error('浏览器调试端口未就绪');
    }
    await this._connect(target.webSocketDebuggerUrl);
    return this;
  }

  // 在同一个浏览器里再开一个标签页（多路并行共享浏览器）
  async newTab(startUrl = 'about:blank') {
    if (!this.port) throw new Error('浏览器还没启动');
    const res = await fetch(`http://127.0.0.1:${this.port}/json/new?${encodeURIComponent(startUrl)}`, {
      method: 'PUT',
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) throw new Error('开新标签页失败: HTTP ' + res.status);
    const t = await res.json();
    if (!t || !t.webSocketDebuggerUrl) throw new Error('开新标签页失败');
    const page = new CDP({ headless: this.headless, userDataDir: this.userDataDir });
    page._shared = true;
    page.proc = this.proc;
    page.port = this.port;
    page._tabId = t.id || null;
    page._stderrFile = this._stderrFile;
    await page._connect(t.webSocketDebuggerUrl);
    return page;
  }

  _rejectAllPending(err) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      try { entry.reject(err); } catch (e) {}
    }
    this.pending.clear();
  }

  _openSocket(wsUrl, label = 'CDP 连接') {
    const ws = new WebSocket(wsUrl);
    this.ws = ws;
    ws.onmessage = this._onMessage;
    return new Promise((res, rej) => {
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        clearTimeout(connTimer);
        fn(arg);
      };
      const connTimer = setTimeout(() => {
        try { ws.close(); } catch (e) {}
        done(rej, new Error(label + '超时'));
      }, 15000);
      ws.onopen = () => {
        ws.onclose = () => {
          if (this.ws === ws) this._rejectAllPending(new Error('CDP 连接已断开'));
        };
        ws.onerror = () => {
          if (this.ws === ws) this._rejectAllPending(new Error('CDP 连接已断开'));
        };
        done(res);
      };
      ws.onerror = () => done(rej, new Error(label + '失败'));
    });
  }

  async _connect(wsUrl) {
    await this._openSocket(wsUrl, 'CDP 连接');
    await this.send('Page.enable');
    await this.send('Network.enable');
    // 自动接受页面原生弹窗：超星在「未作答就翻页」时会弹 confirm，不处理会把渲染进程卡住，后续 eval 全部超时
    this.on((msg) => {
      if (msg.method === 'Page.javascriptDialogOpening') {
        this.send('Page.handleJavaScriptDialog', { accept: true }, 8000).catch(() => {});
      }
    });
    // 有些 Edge 一开就跳出 edge://sync-confirmation-dialog/ 之类的页面，把主标签拽回空白页
    try {
      const href = await this.eval('location.href', 8000);
      if (href && String(href).startsWith('edge://')) {
        await this.send('Page.navigate', { url: 'about:blank' }, 15000);
        await sleep(1000);
      }
    } catch (e) {}
  }

  _onMessage(ev) {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg.id && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      msg.error ? entry.reject(new Error(msg.error.message || JSON.stringify(msg.error))) : entry.resolve(msg.result);
      return;
    }
    if (msg.method) for (const fn of this.listeners) { try { fn(msg); } catch (e) {} }
  }

  send(method, params = {}, timeout = 20000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return reject(new Error('CDP 未连接: ' + method));
      }
      const id = ++this.id;
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('CDP 超时: ' + method));
        }
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        return reject(e);
      }
    });
  }

  on(fn) { this.listeners.push(fn); return () => { this.listeners = this.listeners.filter(x => x !== fn); }; }

  async eval(expression, timeout = 30000) {
    try {
      const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeout);
      if (r && r.exceptionDetails) return null;
      return r && r.result ? r.result.value : null;
    } catch (e) {
      // 机器忙（十几路并行时）偶发超时：再试一次
      if (String(e.message).indexOf('CDP 超时') >= 0) {
        await sleep(2000);
        const r2 = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeout);
        if (r2 && r2.exceptionDetails) return null;
        return r2 && r2.result ? r2.result.value : null;
      }
      throw e;
    }
  }

  async goto(url, waitMs = 1500) {
    await this.send('Page.navigate', { url });
    await sleep(waitMs);
  }

  // 接管一个已经在跑的浏览器（不新开窗口，避免考试页多终端被强制收卷）
  async attach(port, preferUrlRe) {
    this.port = port;
    let target = null;
    for (let i = 0; i < 20; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
        const pages = list.filter((t) => t.type === 'page' && !String(t.url).startsWith('devtools://'));
        target = (preferUrlRe && pages.find((t) => preferUrlRe.test(t.url))) || pages[0];
        if (target) break;
      } catch (e) {}
      await sleep(400);
    }
    if (!target) throw new Error('没找到可接管的页面（端口 ' + port + '）');
    await this._openSocket(target.webSocketDebuggerUrl, 'CDP 接管');
    await this.send('Page.enable');
    await this.send('Network.enable');
    this.on((msg) => {
      if (msg.method === 'Page.javascriptDialogOpening') {
        this.send('Page.handleJavaScriptDialog', { accept: true }, 8000).catch(() => {});
      }
    });
    this.attached = true;
    return { url: target.url, title: target.title };
  }
  async setCookies(cookies) {
    let ok = 0;
    for (const c of cookies) {
      try {
        const r = await this.send('Network.setCookie', {
          name: c.name, value: c.value,
          domain: c.domain || '.chaoxing.com',
          path: c.path || '/'
        });
        if (r && r.success) ok++;
      } catch (e) {}
    }
    return ok;
  }

  async getAllCookies() {
    const r = await this.send('Network.getAllCookies');
    return (r && r.cookies) || [];
  }

  async close() {
    this._rejectAllPending(new Error('CDP 已关闭'));
    // 接管的浏览器只断开连接，绝不杀进程（考试页要留着）
    if (this.attached) {
      try { if (this.ws) this.ws.close(); } catch (e) {}
      this.ws = null;
      return;
    }
    // 共享浏览器里的标签页：只关自己的标签，不碰浏览器
    if (this._shared) {
      try { if (this.ws) this.ws.close(); } catch (e) {}
      this.ws = null;
      if (this._tabId) {
        try {
          fetch(`http://127.0.0.1:${this.port}/json/close/${this._tabId}`, { signal: AbortSignal.timeout(5000) }).catch(() => {});
        } catch (e) {}
      }
      return;
    }
    try { if (this.ws) this.ws.close(); } catch (e) {}
    const pid = this.proc && this.proc.pid;
    try {
      if (pid && process.platform === 'win32') {
        // 只 kill 主进程会留下渲染子进程，用 taskkill 杀整棵进程树
        const { spawnSync } = require('child_process');
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 10000 });
      } else if (this.proc) {
        this.proc.kill();
      }
    } catch (e) {}
    // 摘掉存活标记，孤儿清理就不会跳过它
    try { fs.rmSync(path.join(this.userDataDir, '.alive'), { force: true }); } catch (e) {}
    if (this._ownsUserDataDir && this.userDataDir) {
      for (let i = 0; i < 3; i++) {
        try {
          fs.rmSync(this.userDataDir, { recursive: true, force: true });
          break;
        } catch (e) {
          if (i < 2) await sleep(150);
        }
      }
    }
    this.ws = null;
    this.proc = null;
  }
}

module.exports = { CDP, sleep, findBrowser };
