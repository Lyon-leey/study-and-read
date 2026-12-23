// 网页侧的任务封装：把 ExamRunner 包成「有状态、可停止、能推给 SSE」的对象
const path = require('path');
const { ExamRunner } = require('./runner');
const { runProbe } = require('./probe');

const MODES = {
  hold: { label: '演练·只填不交', runner: { submit: false, submitWhenDue: false } },
  probe: { label: '探测卷面（会真正进入答题页）', runner: null },
  auto: { label: '正式·到点自动交卷', runner: { submit: false, submitWhenDue: true } },
  submit: { label: '正式·填完立即交卷', runner: { submit: true, submitWhenDue: true } },
  capture: { label: '跟着点 · 打开任务中心后自动识别', runner: { submit: false, submitWhenDue: true, capture: true } }
};

const DATA = path.join(__dirname, '..', '..', 'data', 'exam');

class ExamTask {
  constructor(opts = {}) {
    this.account = opts.account;
    this.noticeUrl = opts.noticeUrl;
    this.mode = MODES[opts.mode] ? opts.mode : 'auto';
    this.course = opts.course || '';
    this.captchaMode = opts.captchaMode === 'slider' ? 'slider' : 'manual';
    this.dueMinutes = Number(opts.dueMinutes || 3);
    this.headless = !!opts.headless;
    this.onUpdate = opts.onUpdate || (() => {});
    this.cookiesOverride = opts.cookies || null;   // 测试用：直接给 cookie
    this.bankFile = opts.bankFile || null;         // 测试用：题库落到临时文件
    this.existingCdp = opts.existingCdp || null;   // 复用待整卷预览的已有浏览器

    this.logs = [];
    this.runner = null;
    this.cdp = opts.existingCdp || null;
    this.stopped = false;
    this.lastBeat = Date.now();
    this.staleMs = Number(opts.staleMs || 240000);
    this.watchdog = null;
    this.state = {
      running: false, stopping: false, stage: '空闲',
      account: this.account, mode: this.mode, modeLabel: MODES[this.mode].label,
      noticeUrl: this.noticeUrl,
      entered: false, needManualPreview: false, rendered: 0, navTotal: null, answered: 0, lowConf: 0,
      timer: '', paper: null, answers: [], error: null,
      evidence: path.join(DATA, 'evidence'),
      startedAt: null, finishedAt: null
    };
  }

  snapshot() {
    return Object.assign({}, this.state, { logs: this.logs.slice(-120) });
  }

  push() {
    try { this.onUpdate(this.snapshot()); } catch (e) {}
  }

  patch(p) {
    Object.assign(this.state, p);
    this.lastBeat = Date.now();
    // 只要进入 running 就必须有看门狗；退出 running 立刻收掉
    if (this.state.running && !this.watchdog) this.startWatchdog();
    if (!this.state.running && this.watchdog) this.stopWatchdog();
    this.push();
  }

  emit(text) {
    this.lastBeat = Date.now();
    this.logs.push({ ts: new Date().toISOString(), text: String(text) });
    if (this.logs.length > 400) this.logs.shift();
    this.push();
  }

  async start() {
    if (this.state.running) throw new Error('已有考试任务在跑');
    if (!this.account) throw new Error('请选择账号');
    if (!this.noticeUrl) throw new Error('请填考试链接');
    this.stopped = false;
    this.patch({
      running: true, stopping: false, stage: '启动中', error: null,
      startedAt: new Date().toISOString(), finishedAt: null,
      entered: false, needManualPreview: false, rendered: 0, answered: 0, lowConf: 0, answers: [], paper: null, timer: ''
    });
    this.emit('任务启动：' + MODES[this.mode].label + ' · 账号 ' + this.account);
    this.startWatchdog();

    try {
      // 会话只在内存：cookie 由 server 显式传入，不再从 sessions.json 读
      const cookies = this.cookiesOverride;
      if (!cookies || !cookies.length) throw new Error('没有会话 cookie，请先登录');
      this.emit('会话 cookie ' + cookies.length + ' 条');

      // 探测卷面：进入答题页后把 DOM 存下来，供定位选择器用（不答题）
      if (this.mode === 'probe') {
        const r = await runProbe({
          cookies,
          noticeUrl: this.noticeUrl,
          headless: this.headless,
          captchaMode: this.captchaMode,
          onLog: (t) => this.emit(t),
          onCdp: (c) => { this.cdp = c; }
        });
        this.patch({ running: false, stopping: false, stage: '探测完成', finishedAt: new Date().toISOString() });
        this.stopWatchdog();
        return r;
      }

      const cfg = MODES[this.mode].runner;
      this.runner = new ExamRunner({
        account: this.account,
        noticeUrl: this.noticeUrl,
        cookies,
        course: this.course,
        captchaMode: this.captchaMode,
        dueMinutes: this.dueMinutes,
        headless: this.headless,
        submit: cfg.submit,
        submitWhenDue: cfg.submitWhenDue,
        submitAtMinutes: this.dueMinutes,
        bankFile: this.bankFile,
        existingCdp: this.existingCdp,
        onCdp: (c) => { this.cdp = c; },
        onLog: (t) => this.emit(t),
        onUpdate: (s) => this.patch(s)
      });
      this.existingCdp = null;
      const result = await this.runner.run();
      this.patch({
        running: false, stopping: false,
        needManualPreview: !!(result && result.needManualPreview),
        stage: (result && result.stage) || (this.stopped ? '已停止' : '完成'),
        finishedAt: new Date().toISOString()
      });
      this.stopWatchdog();
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      this.emit('任务异常：' + msg);
      this.patch({ running: false, stopping: false, error: msg, stage: '异常', finishedAt: new Date().toISOString() });
      this.stopWatchdog();
      // 异常也必须把浏览器收掉：考试页 forbidMultiterminal=1，残留窗口会顶号
      try { if (this.runner) await this.runner.close(); } catch (x) {}
      try { if (this.cdp) await this.cdp.close(); } catch (x) {}
      this.cdp = null;
    }
  }

  // 看门狗：任务 4 分钟没有任何进展就强制收尾，避免卡在 running 把后续任务全堵死
  startWatchdog() {
    this.stopWatchdog();
    this.watchdog = setInterval(() => {
      if (!this.state.running) return;
      const idle = Date.now() - this.lastBeat;
      if (idle < this.staleMs) return;
      this.emit('任务 ' + Math.round(idle / 1000) + ' 秒无进展，判定卡死，已强制结束');
      try { this.stop(); } catch (e) {}
      this.patch({ error: '任务无进展超时（' + Math.round(idle / 1000) + 's），已强制结束', stage: '超时结束' });
    }, 20000);
  }

  stopWatchdog() {
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
  }

  stop() {
    if (!this.state.running) return { ok: true, message: '没有在跑的任务' };
    this.stopped = true;
    this.patch({ stopping: true, stage: '停止中' });
    this.emit('收到停止指令');
    try { if (this.runner) this.runner.stop(); } catch (e) {}
    try { if (this.cdp) this.cdp.close(); } catch (e) {}
    this.cdp = null;
    this.patch({ running: false, stopping: false, stage: '已停止', finishedAt: new Date().toISOString() });
    return { ok: true };
  }

  // 彻底收尾：停任务 + 关掉遗留浏览器（考试 forbidMultiterminal=1，残留窗口会顶号）
  async close() {
    this.stopWatchdog();
    try { this.stop(); } catch (e) {}
    if (this.runner) { try { await this.runner.close(); } catch (e) {} }
    if (this.cdp) { try { await this.cdp.close(); } catch (e) {} }
    this.cdp = null;
    this.runner = null;
  }
}

module.exports = { ExamTask, MODES };
