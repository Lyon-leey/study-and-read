// 主流程：进考场 → 探测题目 → 三层求解 → 逐题回填 → 校验 → 盯倒计时 → 交卷
// 每一步都往 state 里写进度并回调 onUpdate()，网页靠它做实时面板；stop() 可随时中断
const fs = require('fs');
const path = require('path');
const { sleep } = require('../cdp');
const dom = require('./dom');
const entry = require('./entry');
const { Solver } = require('./solve');
const llm = require('./llm');

const DATA = path.join(__dirname, '..', '..', 'data', 'exam');
const EVID = path.join(DATA, 'evidence');

function parseRemainingMinutes(text) {
  const s = String(text || '');
  let m = s.match(/(\d{1,3})\s*[:：]\s*(\d{2})/);          // 59:24 / 59：24
  if (m) return Number(m[1]) + Number(m[2]) / 60;
  m = s.match(/(\d{1,3})\s*['′]\s*(\d{1,2})/);            // 59' 24''（超星新版就是这个格式）
  if (m) return Number(m[1]) + Number(m[2]) / 60;
  m = s.match(/(\d+)\s*分\s*(\d+)?/);                      // 59 分 24 秒
  if (m) return Number(m[1]) + Number(m[2] || 0) / 60;
  return null;
}

class ExamRunner {
  constructor(opts = {}) {
    this.account = opts.account;
    this.noticeUrl = opts.noticeUrl;
    this.course = opts.course || '';
    this.captchaMode = opts.captchaMode || 'manual';
    this.headless = !!opts.headless;
    this.submitWhenDue = opts.submitWhenDue !== false;     // 到点自动交卷
    this.submitAtMinutes = opts.submitAtMinutes != null ? opts.submitAtMinutes : 3;
    this.doSubmit = !!opts.submit;                          // 填完立即交卷
    this.batch = opts.batch || 12;
    this.watchInterval = opts.watchInterval || 30000;
    this.adapter = Object.assign({}, loadAdapter(), opts.adapter || {});
    this.cookiesOverride = opts.cookies || null;   // 测试用：直接给 cookie，绕过 sessions.json
    this.captureMode = !!opts.capture;              // 跟着点：用户自己点进考试，脚本抓 URL
    this.startUrl = opts.startUrl || opts.noticeUrl;
    this.captureTimeout = opts.captureTimeout || 300000;
    this.bankFile = opts.bankFile || null;         // 测试用：把题库写到临时文件，别污染真实题库
    this.existingCdp = opts.existingCdp || null;   // 复用上一轮保留的浏览器（用于整卷预览续跑）
    this.onCdp = opts.onCdp || (() => {});
    this.onLog = opts.onLog || (() => {});
    this.onUpdate = opts.onUpdate || (() => {});
    this.cdp = opts.existingCdp || null;
    this.net = [];
    this.stopped = false;
    this.recent = [];
    this.log = this.log.bind(this);
    this.state = {
      running: false, stopping: false, stage: 'idle', entered: false,
      rendered: 0, navTotal: null, answered: 0, lowConf: 0, timer: '',
      paper: null, answers: [], error: null, evidence: EVID
    };
  }

  progress(patch) {
    Object.assign(this.state, patch);
    try { this.onUpdate(this.state); } catch (e) {}
  }

  log(text) {
    try { this.onLog(text); } catch (e) {}
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.progress({ stopping: true, stage: '停止中' });
    this.log('收到停止指令，正在收尾…');
    if (this.cdp) { try { this.cdp.close(); } catch (e) {} }
  }

  async run() {
    fs.mkdirSync(DATA, { recursive: true });
    fs.mkdirSync(EVID, { recursive: true });
    // 先确认答案模型能不能用：接不上就直接说清，别让用户以为是"答不出来"
    this.progress({ running: true, stage: '检查答案模型' });
    try {
      const pre = await llm.check();
      if (pre.ok) this.log('答案模型就绪：' + (pre.label || pre.provider) + ' / ' + pre.model + '（' + pre.latencyMs + 'ms）');
      else this.log('答案模型不可用：' + (pre.error || '未知') + '。本次只能用启发式猜，准确率很低，请先配好千问（03 → 答案模型 → 测试连接）');
    } catch (e) {
      this.log('答案模型检查失败：' + e.message + '（本次走启发式）');
    }

    this.progress({ stage: '读取会话' });
    const cookies = this.loadCookies();
    this.log('账号 ' + this.account + '，cookie ' + cookies.length + ' 条');
    try {
      const byDomain = {};
      for (const c of cookies) { const d = c.domain || '(none)'; byDomain[d] = (byDomain[d] || 0) + 1; }
      const names = new Set(cookies.map((c) => c.name));
      const need = ['_uid', 'uf', 'fid', '_d', 'vc3', 'JSESSIONID'];
      this.log('cookie 域分布：' + JSON.stringify(byDomain) + '｜关键项：' + need.map((n) => n + (names.has(n) ? '✓' : '✗')).join(' '));
    } catch (e) {}

    let reused = false;
    if (this.existingCdp) {
      try {
        const curHref = await this.existingCdp.eval('location.href', 5000);
        if (curHref) {
          reused = true;
          this.cdp = this.existingCdp;
          this.existingCdp = null;
          // 若用户在浏览器里点「整卷预览」打开了新标签页，切换 WS 到该标签页（保留主浏览器进程归属）
          if (this.cdp.port) {
            try {
              const curQCount = Number(await this.cdp.eval("document.querySelectorAll('.questionLi, .TiMu').length", 5000)) || 0;
              if (curQCount <= 1) {
                const list = await (await fetch(`http://127.0.0.1:${this.cdp.port}/json/list`, { signal: AbortSignal.timeout(2500) })).json();
                const pages = (list || []).filter(t => t.type === 'page' && t.webSocketDebuggerUrl && !String(t.url).startsWith('devtools://'));
                const previewTab = pages.find(t => /preview/i.test(t.url))
                  || pages.find(t => /reVersionTestStartNew/i.test(t.url) && t.url !== curHref);
                if (previewTab && previewTab.webSocketDebuggerUrl) {
                  const oldWs = this.cdp.ws;
                  this.cdp._rejectAllPending(new Error('切换至整卷预览标签页'));
                  await this.cdp._openSocket(previewTab.webSocketDebuggerUrl, '切换预览标签页');
                  await this.cdp.send('Page.enable');
                  await this.cdp.send('Network.enable');
                  this.cdp.on((msg) => {
                    if (msg.method === 'Page.javascriptDialogOpening') {
                      this.cdp.send('Page.handleJavaScriptDialog', { accept: true }, 8000).catch(() => {});
                    }
                  });
                  if (oldWs && oldWs !== this.cdp.ws) { try { oldWs.close(); } catch (x) {} }
                  this.log('已切换到整卷预览标签页：' + String(previewTab.url).slice(0, 100));
                }
              }
            } catch (x) {}
          }
          this.onCdp(this.cdp);
          this.net = entry.attachNet(this.cdp);
          this.log('已复用当前考试浏览器窗口继续识别（避免多终端顶号）');
        }
      } catch (e) {
        try { await this.existingCdp.close(); } catch (x) {}
        this.existingCdp = null;
        this.cdp = null;
        reused = false;
      }
    }

    if (!reused) {
      this.progress({ stage: '进入考试' });
      const e = await entry.enter({
        cookies,
        noticeUrl: this.noticeUrl,
        headless: this.headless,
        captchaMode: this.captchaMode,
        onLog: this.onLog,
        onCdp: (c) => { this.cdp = c; this.onCdp(c); },
        isStopped: () => this.stopped
      });
      this.cdp = e.cdp;
      this.onCdp(this.cdp);
      this.net = e.net || [];
    }
    this.progress({ entered: true, stage: '等待卷面加载' });
    if (this.stopped) return this.finish(null, '已停止');
    if (!reused) {
      this.progress({ stage: '处理进场弹层' });
      await this.handleEntryPrompts();
    }

    const paper = await this.waitForPaper();
    this.log('探测到 ' + paper.rendered + ' 题，答题卡总数 ' + (paper.navTotal || '未知') +
      (paper.paged ? '，逐题分页模式（有「' + (paper.nextText || '下一题') + '」）' : ''));
    fs.writeFileSync(path.join(EVID, 'paper.json'), JSON.stringify(paper, null, 2), 'utf8');
    // 把真实答题页 DOM 留一份，出问题时不用再猜选择器
    try {
      const html = await this.cdp.eval('document.documentElement.outerHTML');
      if (html) fs.writeFileSync(path.join(EVID, 'live-page.html'), String(html), 'utf8');
    } catch (e) {}
    this.progress({
      rendered: paper.rendered,
      navTotal: paper.navTotal || null,
      timer: paper.timerText || '',
      paper: {
        rendered: paper.rendered,
        navTotal: paper.navTotal,
        paged: !!paper.paged,
        questionSelector: paper.questionSelector,
        optionSelector: paper.optionSelector
      }
    });

    // ===== 整卷已渲染（一页 50 题）：直接按 qid 填，不再绕预览，快且不重复填 =====
    if (!paper.paged && paper.rendered > 1) {
      const signed = await this.hasQidSignature();
      if (!signed) this.log('整卷页没有 qid 签名，改用通用批量填充');
      if (signed) {
        const solverM = new Solver({
          course: this.course,
          minConfidence: this.adapter.minConfidence || 0.55,
          bankFile: this.bankFile || undefined
        });
        const r = await this.runMultiV2(solverM);
        let submitResult = null;
        if (!this.stopped) {
          if (this.doSubmit) submitResult = await this.safeSubmit('用户指定立即交卷');
          else if (this.submitWhenDue) submitResult = await this.watchTimer();
          else this.log('演练模式：只填不交，浏览器保持打开等你核对');
        }
        await this.finish(paper, this.stopped ? '已停止' : '完成');
        return Object.assign({ ok: true, stopped: this.stopped, submit: submitResult, evidence: EVID }, r);
      }
    }


    // 逐题分页（一屏一题）：不自动翻页、不自动开预览，提示用户手动开整卷预览后再跑
    if (paper.paged) {
      const hint = '当前是逐题分页模式（一屏一题）。请在考试页手动点击「整卷预览」，等全部题目显示出来后，再回到这里点「开始任务」。';
      this.log(hint);
      this.progress({ stage: '需要手动打开整卷预览', hint, needManualPreview: true });
      await this.screenshot('paged-hint');
      await this.finish({}, '等待手动打开整卷预览');
      return { ok: false, needManualPreview: true, stage: '等待手动打开整卷预览', message: hint, evidence: EVID };
    }

    const solver = new Solver({
      course: this.course,
      minConfidence: this.adapter.minConfidence || 0.55,
      bankFile: this.bankFile || undefined
    });
    const questions = paper.questions;

    for (let i = 0; i < questions.length; i += this.batch) {
      if (this.stopped) break;
      const slice = questions.slice(i, i + this.batch);
      this.progress({ stage: '求解 ' + (i + 1) + '-' + (i + slice.length) });
      this.log('求解第 ' + (i + 1) + '-' + (i + slice.length) + ' 题…');
      const plan = await solver.solveAll(slice);
      if (this.stopped) break;
      this.progress({ stage: '回填 ' + (i + 1) + '-' + (i + slice.length) });
      const report = await this.fillWithRetry(plan, 2);
      this.log('回填：成功 ' + report.done.length + ' / ' + plan.length +
        (report.failed.length ? '，失败 ' + report.failed.length : ''));
      this.progress({ answered: Math.min(questions.length, i + report.done.length), answers: solver.reviewTable() });
    }

    // 逐题模式走完 → 打开「整卷预览」补漏：超星真正落库的接口是 preview-save，就在这一页
    // 自动打开整卷预览已关闭（由用户手动点开），这里只提示
    const table = solver.reviewTable();
    fs.writeFileSync(path.join(EVID, 'answers.json'), JSON.stringify(table, null, 2), 'utf8');
    this.printTable(table);
    const lowConf = table.filter((r) => r.review);
    if (lowConf.length) this.log('低置信或未作答 ' + lowConf.length + ' 题，已标记待核（见 answers.json）');
    this.progress({ answers: table, lowConf: lowConf.length, answered: table.length, stage: '已作答' });

    await this.screenshot('answered');

    let submitResult = null;
    if (this.stopped) {
      await this.finish(paper, '已停止');
      return { ok: true, stopped: true, answered: table.length, lowConfidence: lowConf.length, evidence: EVID };
    }
    if (this.doSubmit) {
      submitResult = await this.safeSubmit('用户指定立即交卷');
    } else if (this.submitWhenDue) {
      submitResult = await this.watchTimer();
    } else {
      this.log('演练模式：只填不交，浏览器保持打开等你核对');
    }

    fs.writeFileSync(path.join(EVID, 'net.json'), JSON.stringify(this.net || [], null, 2), 'utf8');
    await this.finish(paper, this.stopped ? '已停止' : '完成');
    return {
      ok: true, answered: table.length, lowConfidence: lowConf.length,
      submit: submitResult, evidence: EVID
    };
  }

  async finish(paper, stage) {
    this.progress({ running: false, stopping: false, stage });
  }

  loadCookies() {
    // 会话只在内存：cookie 由 server 显式传入，不再从 sessions.json 读
    if (!this.cookiesOverride || !this.cookiesOverride.length) {
      throw new Error('没有会话 cookie，请先在「① 登录」里登录');
    }
    return this.cookiesOverride;
  }

  // 二次进入考试时超星会弹「继续考试 / 退出考试」自定义层，必须点"继续考试"，绝不能点退出
  async handleEntryPrompts() {
    for (let i = 0; i < 6; i++) {
      let clicked = '';
      try {
        clicked = await this.cdp.eval(`(function(){
          var want = ['继续考试','进入考试','确定','知道了'];
          var hit = [];
          var nodes = [].slice.call(document.querySelectorAll('button,a,div,span,li'));
          for (var i2 = 0; i2 < nodes.length; i2++) {
            var el = nodes[i2];
            var t = (el.innerText || '').trim();
            if (!t || t.length > 5 || want.indexOf(t) < 0) continue;
            var r = el.getBoundingClientRect();
            if (r.width < 2 || r.height < 2) continue;
            // 跳过会触发收卷的按钮
            if (/退出/.test(t)) continue;
            try { el.click(); hit.push(t); } catch (e) {}
          }
          return hit.join(',');
        })()`, 20000);
      } catch (e) {}
      if (clicked) this.log('处理进场弹层：' + clicked);
      await sleep(1500);
      let p = null;
      try { p = JSON.parse(await this.cdp.eval(dom.probeScript(this.adapter), 30000)); } catch (e) {}
      if (p && p.ok && p.questions.length) return true;
    }
    return false;
  }
  // 等答题页把题目渲染出来（懒加载页面先滚一轮）
  async waitForPaper() {
    let best = null;
    for (let round = 0; round < 24; round++) {
      if (this.stopped) throw new Error('已停止');
      await sleep(round === 0 ? 2500 : 1500);
      const raw = await this.cdp.eval(dom.probeScript(this.adapter), 60000);
      let paper = null;
      try { paper = JSON.parse(raw); } catch (e) { paper = null; }
      if (paper && paper.ok && paper.questions.length) {
        best = paper;
        const total = paper.navTotal;
        if (!total || paper.rendered >= total) return paper;
      }
      await this.cdp.eval(dom.scrollScript());
      if (round === 2 || round === 5) await this.handleEntryPrompts();
      this.progress({ stage: '等待卷面加载（第 ' + (round + 1) + ' 轮）' });
    }
    if (best) return best;
    throw new Error('答题页上没有识别出题目：先用「探测卷面」把 DOM 存下来看结构');
  }

  // 打开整卷预览：把所有题目渲染在一页里，补填没选中的题（这一页的保存接口才是真正的落库）
  async previewPass(solver) {
    // 只按文字找「整卷预览」，并排除交卷/提交/返回（.completeBtn 在真站是交卷按钮）
    let opened = false;
    let how = '';
    try {
      // 注入脚本外层已经 JSON.stringify，这里必须再 parse 一次；
      // 否则「没有入口」会得到字符串 '""'（真值），被误判成已打开预览
      const rawEntry = await this.cdp.eval(dom.previewEntryScript(), 20000);
      how = String(JSON.parse(rawEntry || '""') || '');
      opened = !!how;
    } catch (e) { opened = false; }
    if (opened) this.log('打开整卷预览：' + how);
    if (!opened) this.log('页面上没有「整卷预览」入口（交卷按钮已排除，不会点它）');
    // 点了但页面没跳（有的考场是异步渲染/新标签页）→ 等 URL 或题目数变化
    if (opened) {
      for (let w = 0; w < 10; w++) {
        await sleep(1000);
        let st = null;
        try {
          st = JSON.parse(await this.cdp.eval(`(function(){ var n = document.querySelectorAll('.questionLi').length;
            return JSON.stringify({ url: location.href, n: n, title: document.title }); })()`, 10000) || 'null');
        } catch (e) {}
        if (st && (/preview/.test(st.url) || st.n > 3)) { this.log('已进入整卷预览（' + st.n + ' 题）'); break; }
      }
    }
    if (!opened) { this.log('没找到「整卷预览」入口，跳过'); return { opened: false, total: 0, filled: 0, stillEmpty: 0 }; }
    this.log('已打开整卷预览，准备补填漏掉的题');
    this.progress({ stage: '整卷预览补漏' });
    await sleep(3500);

    let paper = null;
    for (let i = 0; i < 6; i++) {
      try { paper = JSON.parse(await this.cdp.eval(dom.probeScript(this.adapter), 60000)); } catch (e) {}
      if (paper && paper.ok && paper.questions.length > 1) break;
      await sleep(1500);
    }
    if (!paper || !paper.ok || !paper.questions.length) { this.log('整卷预览没渲染出题目，跳过'); return { opened: true, total: 0, filled: 0, stillEmpty: 0 }; }
    this.log('整卷预览共 ' + paper.questions.length + ' 题');

    const todo = paper.questions.filter((q) => {
      const hasPick = (q.options || []).some((o) => o.selected);
      const hasText = (q.inputs || []).some((i) => i.current && String(i.current).trim());
      if (hasPick || hasText) return false;
      // 同题已经解过就不再重复解，避免答案表出现重复行
      const key = String(q.stem || '').slice(0, 24);
      if (key && (solver.records || []).some((r) => String(r.stem || '').slice(0, 24) === key)) return false;
      return true;
    });
    if (!todo.length) { this.log('整卷预览检查：全部已作答，无需补填'); return { opened: true, total: paper.questions.length, filled: 0, stillEmpty: 0 }; }
    this.log('整卷预览发现 ' + todo.length + ' 题没作答，开始补填');

    for (let i = 0; i < todo.length; i += this.batch) {
      if (this.stopped) break;
      const slice = todo.slice(i, i + this.batch);
      const plan = await solver.solveAll(slice);
      const rep = await this.fillWithRetry(plan, 2);
      this.progress({ answered: paper.questions.length - todo.length + i + rep.done.length });
    }
    await sleep(1200);
    await this.cdp.eval(`(function(){ window.scrollTo(0, 0); return true; })()`);
    await this.screenshot('preview-filled');
    return { opened: true, total: paper.questions.length, filled: todo.length, stillEmpty: 0 };
  }
  // 整卷模式（50 题同页渲染）：仍然按 qid + 字母逐题填，不靠数组下标
  async runMultiV2(sharedSolver) {
    const solver = sharedSolver || new Solver({
      course: this.course,
      minConfidence: this.adapter.minConfidence || 0.55,
      bankFile: this.bankFile || undefined
    });
    // 答题页是懒渲染：先整页滚一遍，把没渲染出来的题逼出来，再收集
    try {
      const sc = JSON.parse(await this.cdp.eval(dom.sweepScrollScript(), 30000) || 'null');
      if (sc) this.log('已整页滚动 ' + sc.steps + ' 屏（页面高 ' + sc.height + 'px）');
    } catch (e) {}
    await sleep(1200);

    let list = [];
    try { list = JSON.parse(await this.cdp.eval(dom.readVisibleQuestionsScript(), 40000)) || []; } catch (e) { list = []; }
    if (!list.length) { this.log('整卷模式下读不到题目，退出'); return { answered: 0, lowConfidence: 0, multi: true }; }
    this.log('整卷模式：可见 ' + list.length + ' 题，按 qid 逐题填充');
    this.progress({ rendered: list.length, stage: '整卷逐题（共 ' + list.length + '）' });

    let filled = 0;
    let failed = 0;
    for (let i = 0; i < list.length; i += this.batch) {
      if (this.stopped) break;
      const slice = list.slice(i, i + this.batch);
      const qs = slice.map((v, k) => ({
        idx: k,
        num: i + k + 1,
        type: this.typeFromText(v.typeText, v.options.length, v.blanks),
        typeConf: v.typeText ? 0.98 : 0.5,
        stem: v.stem,
        options: v.options.map((o) => ({ key: o.letter, text: o.text })),
        inputs: Array.from({ length: v.blanks || 0 }, () => ({ kind: 'text' })),
        blanks: v.blanks || 0
      }));
      let plans = [];
      try { plans = await solver.solveAll(qs); } catch (e) { this.log('求解失败：' + e.message); }
      const planMap = new Map((plans || []).map((p) => [p.idx, p]));
      this.progress({ stage: '整卷回填 ' + (i + 1) + '-' + (i + slice.length) });

      for (let k = 0; k < slice.length; k++) {
        if (this.stopped) break;
        const v = slice[k];
        const plan = planMap.get(k);
        if (!plan) { failed++; continue; }
        // 显示字母给点击、data 字母给校验（超星这两者可能不一致，混用会点到别的选项）
        const wants = (plan.picks || []).map((p) => {
          const o = (v.options || [])[p] || {};
          return { display: o.letter || String.fromCharCode(65 + p), data: o.data || o.letter || String.fromCharCode(65 + p) };
        });
        const wantLetters = wants.map((w) => w.data);
        for (const w of wants) {
          // 点同一选项 = 取消选中：已选（data 字母在答案里）就跳过
          if (String(v.answers || '').toUpperCase().indexOf(w.data) >= 0) continue;
          let rect = null;
          try { rect = JSON.parse(await this.cdp.eval(dom.locateInQuestionScript(v.qid, w.display), 15000) || 'null'); } catch (e) {}
          if (!rect) { this.log('  · 第 ' + (i + k + 1) + ' 题(qid ' + v.qid + ') 找不到选项 ' + w.display); continue; }
          await this.trustedClick(rect.cx, rect.cy, -1);
          await sleep(150);
        }
        for (const pair of plan.texts || []) {
          try { await this.cdp.eval(dom.setBlankInQuestionScript(v.qid, pair[0], pair[1]), 15000); } catch (e) {}
        }
        // 回读隐藏域确认；单选如果原本有值点击后变空（误取消），补点一次并重新回读
        let got = '';
        try {
          got = await this.cdp.eval(`(function(){ var e = document.getElementById('answer${v.qid}'); return e ? String(e.value || '') : ''; })()`, 10000) || '';
        } catch (e) {}
        if (wantLetters.length === 1 && !got) {
          let rc = null;
          try { rc = JSON.parse(await this.cdp.eval(dom.locateInQuestionScript(v.qid, (wants[0] || {}).display || wantLetters[0]), 10000) || 'null'); } catch (e) {}
          if (rc) {
            await this.trustedClick(rc.cx, rc.cy, -1);
            await sleep(200);
            try {
              got = await this.cdp.eval(`(function(){ var e = document.getElementById('answer${v.qid}'); return e ? String(e.value || '') : ''; })()`, 10000) || '';
            } catch (e) {}
          }
        }
        const ok = wantLetters.length
          ? wantLetters.every((L) => String(got).toUpperCase().indexOf(L) >= 0)
          : !!(plan.texts && plan.texts.length);
        if (ok) filled++;
        else { failed++; this.log('  · 第 ' + (i + k + 1) + ' 题(qid ' + v.qid + ') 未落库：期望 ' + wantLetters.join('') + ' 实得 ' + JSON.stringify(got)); }
      }
      this.progress({ answered: filled });
    }

    this.log('整卷填充完成：成功 ' + filled + ' / ' + list.length + (failed ? '，未落库 ' + failed : ''));
    // 只填上一部分（答题页懒渲染/结构不同）→ 提示人工检查整卷预览
    if (failed > 0 || filled < list.length) {
      this.log('还有 ' + (list.length - filled) + ' 题没落库，请人工核对或检查整卷预览');
    }

    const table = solver.reviewTable();
    fs.writeFileSync(path.join(EVID, 'answers.json'), JSON.stringify(table, null, 2), 'utf8');
    this.printTable(table);
    const lowConf = table.filter((r) => r.review);
    this.progress({ answers: table, lowConf: lowConf.length, answered: filled, stage: '已作答' });
    await this.screenshot('answered');
    return { answered: filled, lowConfidence: lowConf.length, multi: true };
  }
  // ===== V2 主循环：以 qid 认题、以字母点选、以隐藏域回读为准 =====
  // runPagedV2 已移除（逐题分页不再自动答题）


  // 页面是否具备超星考试页的「可验证签名」：隐藏域 input#answer<qid> + 选项 span[data]
  async hasQidSignature() {
    try {
      return !!(await this.cdp.eval(
        "!!document.querySelector('input[id^=\"answer\"]') && !!document.querySelector('.answerBg span[data]')",
        10000
      ));
    } catch (e) { return false; }
  }

  // 题型文本 → 内部类型
  typeFromText(text, optCount, blanks) {
    const t = String(text || '');
    if (/判断/.test(t)) return 'judge';
    if (/(多\s*选|不定项|多\s*项)/.test(t)) return 'multi';
    if (/(单\s*选|单\s*项)/.test(t)) return 'single';
    if (/填空/.test(t)) return 'fill';
    if (/(简答|论述|名词解释|计算|分析|案例|问答|综合)/.test(t)) return 'essay';
    if (blanks) return 'fill';
    if (optCount >= 2) return 'single';
    return 'unknown';
  }
  // 逐题分页考场（V1，保留兜底）：一次只渲染一题，答完点「下一题」再走
  // runPaged 已移除（逐题分页不再自动答题）

  async fillWithRetry(plan, tries) {
    const last = { done: [], failed: [] };
    let pending = plan;
    for (let t = 0; t < tries && pending.length; t++) {
      if (this.stopped) break;
      const raw = await this.cdp.eval(dom.applyScript(pending), 60000);
      const rep = { done: [], failed: [], notes: [], trusted: [] };
      try { Object.assign(rep, JSON.parse(raw)); } catch (e) {}
      last.done.push(...(rep.done || []));
      const doneThisRound = new Set((rep.done || []).map((d) => d.idx));
      if (rep.notes && rep.notes.length) rep.notes.slice(0, 5).forEach((n) => this.log('  · ' + n));

      // 合成点击没生效 → 用 CDP 真实鼠标事件再点一次（超星这版页面只认真实事件）
      if (rep.trusted && rep.trusted.length) {
        for (const tr of rep.trusted) {
          const ok = await this.trustedClick(tr.cx, tr.cy, tr.idx);
          if (ok) {
            last.done.push({ idx: tr.idx, picked: [tr.opt], texted: [] });
            doneThisRound.add(tr.idx);
            this.log('  · 第' + (tr.idx + 1) + '题用真实鼠标点击成功');
          } else if (t === tries - 1) {
            last.failed.push({ idx: tr.idx, picked: [tr.opt], texted: [] });
          }
        }
      } else if (rep.failed.length) {
        last.failed.push(...rep.failed);
      }

      if (rep.failed.length && t < tries - 1) {
        await sleep(600);
        await this.cdp.eval(dom.probeScript(this.adapter), 60000); // 重新打点
      }
      pending = rep.failed
        .filter((f) => !doneThisRound.has(f.idx))
        .map((f) => ({ idx: f.idx, picks: f.picks || [], texts: f.texts || [] }));
    }
    // 去重：同一题既有 done 又有 failed 时以 done 为准
    const doneIdx = new Set(last.done.map((d) => d.idx));
    last.failed = last.failed.filter((f) => !doneIdx.has(f.idx));
    return last;
  }

  // 真实鼠标点击 + 回读隐藏域确认（这套考试页把答案写进 input#answer<qid>）
  async trustedClick(cx, cy, idx) {
    try {
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy }, 10000);
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 }, 10000);
      await sleep(60);
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 }, 10000);
      await sleep(350);
      if (Number(idx) < 0) return true;
      const v = await this.cdp.eval(`(function(){
        var q = document.querySelector('[data-cxq="${idx}"]');
        var inp = q && q.querySelector('input[id^="answer"], input[name^="answer"]');
        return inp ? String(inp.value || '') : '';
      })()`, 10000);
      if (v) return true;
      // 隐藏域没值也认：看视觉选中态
      const sel = await this.cdp.eval(`(function(){
        var q = document.querySelector('[data-cxq="${idx}"]');
        if (!q) return false;
        return !!q.querySelector('.answerBg.on, .answerBg_selected, .answerBg.checked, [aria-checked="true"]');
      })()`, 10000);
      return !!sel;
    } catch (e) { return false; }
  }

  async watchTimer() {
    for (;;) {
      if (this.stopped) return null;
      const raw = await this.cdp.eval(dom.sweepScript(), 30000);
      const info = {};
      try { Object.assign(info, JSON.parse(raw || '{}')); } catch (e) {}
      const mins = parseRemainingMinutes(info.timer);
      if (info.dialogs && info.dialogs.length) this.log('页面弹层：' + info.dialogs[0]);
      if (mins != null) {
        this.progress({ timer: info.timer, stage: '盯倒计时 剩 ' + mins.toFixed(1) + ' 分钟' });
        this.log('剩余 ' + mins.toFixed(1) + ' 分钟');
        if (mins <= this.submitAtMinutes) return this.safeSubmit('剩余时间不足 ' + this.submitAtMinutes + ' 分钟');
      } else {
        this.progress({ timer: info.timer || '', stage: '盯倒计时（未读到时间）' });
      }
      for (let i = 0; i < this.watchInterval / 1000; i++) {
        if (this.stopped) return null;
        await sleep(1000);
      }
    }
  }

  // 演练模式绝不允许提交：任何提交入口都要过这一关
  canSubmit() {
    if (this.doSubmit || this.submitWhenDue) return true;
    this.log('演练模式：已拦截提交动作（' + (this.modeLabel || 'hold') + '）');
    return false;
  }

  async safeSubmit(reason) {
    if (!this.canSubmit()) return { ok: false, blocked: true };
    this.log('准备交卷：' + reason);
    const st = await this.cdp.eval(dom.sweepScript(), 30000);
    this.log('交卷前状态：' + String(st).slice(0, 300));
    const raw = await this.cdp.eval(dom.submitScript({ confirmDelay: 1200 }), 30000);
    this.log('交卷动作：' + String(raw));
    await sleep(4000);
    await this.screenshot('submitted');
    const after = await this.cdp.eval(`(function(){
      var t = document.body.innerText || '';
      var m = t.match(/(已交卷|提交成功|试卷已提交|考试已结束)/);
      return JSON.stringify({ok: !!m, hit: m ? m[1] : '', snippet: t.replace(/\\s+/g,' ').slice(0,200)});
    })()`);
    this.log('交卷结果：' + String(after));
    return after;
  }

  async screenshot(tag) {
    try {
      const shot = await this.cdp.send('Page.captureScreenshot', { format: 'png' });
      if (shot && shot.data) {
        fs.mkdirSync(EVID, { recursive: true });
        fs.writeFileSync(path.join(EVID, 'shot-' + tag + '-' + Date.now() + '.png'), Buffer.from(shot.data, 'base64'));
        pruneShots();
      }
    } catch (e) {}
  }

  printTable(table) {
    table.forEach((r) => {
      const ans = Array.isArray(r.answer) ? r.answer.join('') : String(r.answer == null ? '' : r.answer).slice(0, 40);
      this.log('#' + r.no + ' [' + r.type + '] ' + ans + '  (' + r.source + ' ' +
        (r.confidence != null ? Number(r.confidence).toFixed(2) : '-') + ') ' + (r.review || '') +
        ' | ' + String(r.stem || '').slice(0, 46));
    });
  }

  async close() {
    try { if (this.cdp) await this.cdp.close(); } catch (e) {}
  }
}

// 截图只留最近 12 张：跑几十次以后 evidence 目录会堆上百张同图
function pruneShots(keep = 12) {
  try {
    const files = fs.readdirSync(EVID).filter((n) => /^shot-.*\.png$/.test(n))
      .map((n) => ({ n, t: fs.statSync(path.join(EVID, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    files.slice(keep).forEach((f) => { try { fs.unlinkSync(path.join(EVID, f.n)); } catch (e) {} });
  } catch (e) {}
}

function loadAdapter() {
  try { return JSON.parse(fs.readFileSync(path.join(DATA, 'adapter.json'), 'utf8')); } catch (e) { return {}; }
}

module.exports = { ExamRunner, parseRemainingMinutes };
