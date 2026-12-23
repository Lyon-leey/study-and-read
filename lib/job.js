// 刷课任务：N 路无头浏览器并行「重置 + 1x 真实播放」，轮询平台 isPassed
const { CDP, sleep } = require('./cdp');
const cx = require('./cx');

// 打开页面：多路并行时浏览器很慢，导航超时 20 秒不够，这里重试 3 次、每次给 45 秒
async function gotoWithRetry(cdp, url, tries = 3) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try {
      await cdp.send('Page.navigate', { url }, 45000);
      await sleep(4000);
      return true;
    } catch (e) {
      lastErr = e;
      await sleep(2500);
    }
  }
  throw lastErr || new Error('打开页面失败');
}

class Job {
  constructor(opts) {
    this.account = opts.account;
    this.cookies = opts.cookies;
    this.course = opts.course;
    this.laneCount = Math.max(1, Math.min(18, opts.lanes || 3));
    this.onUpdate = opts.onUpdate || (() => {});
    this.running = false;
    this.stopped = false;
    this.stopping = false;
    this.chapters = [];
    this.lanes = [];
    this.events = [];
    this.startedAt = null;
    this.finishedAt = null;
    this.sharedBrowser = null; // 所有路共用的一个浏览器（多标签）
    this._browserPromise = null;
  }

  snapshot() {
    const done = this.chapters.filter(c => c.status === 'passed').length;
    return {
      running: this.running,
      stopping: !!this.stopping,
      account: this.account,
      course: this.course ? this.course.title : null,
      courseId: this.course ? this.course.courseId : null,
      total: this.chapters.length,
      passed: done,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      chapters: this.chapters,
      lanes: this.lanes,
      events: this.events.slice(-30)
    };
  }

  emit(evt) {
    const text = typeof evt === 'string' ? evt : evt.text;
    this.events.push({ ts: new Date().toISOString(), text });
    if (this.events.length > 300) this.events.shift();
    try { this.onUpdate(this.snapshot()); } catch (e) {}
  }

  // 所有路共享一个浏览器（多标签），不再每路开一个浏览器：内存省几倍，端口也只用一次
  // 用 _browserPromise 加锁，避免多路并发初始化时同时拉起多个浏览器
  async ensureBrowser() {
    if (this.sharedBrowser) return this.sharedBrowser;
    if (this._browserPromise) return this._browserPromise;
    this._browserPromise = (async () => {
      const b = new CDP({ headless: true });
      try {
        await b.launch('about:blank');
        const ok = await b.setCookies(this.cookies);
        if (!ok) throw new Error('cookie 注入失败');
        if (this.stopped) {
          try { await b.close(); } catch (e) {}
          throw new Error('任务已停止');
        }
        this.sharedBrowser = b;
        return b;
      } catch (e) {
        try { await b.close(); } catch (x) {}
        this.sharedBrowser = null;
        throw e;
      } finally {
        this._browserPromise = null;
      }
    })();
    return this._browserPromise;
  }
  async newLaneTab() {
    const b = await this.ensureBrowser();
    try {
      return await b.newTab('about:blank');
    } catch (e) {
      // 先探测浏览器是否还活着，避免单次开标签抖动误杀其他路共用的浏览器
      let alive = false;
      if (b.port) {
        try {
          const r = await fetch(`http://127.0.0.1:${b.port}/json/version`, { signal: AbortSignal.timeout(2000) });
          alive = r.ok;
        } catch (x) { alive = false; }
      }
      if (!alive && this.sharedBrowser === b) {
        this.sharedBrowser = null;
        try { await b.close(); } catch (x) {}
      }
      throw e;
    }
  }

  async load() {
    this.emit('正在读取章节列表…');
    const list = await cx.getChapters(this.cookies, this.course);
    if (!list.length) throw new Error('没有读到章节，cookie 可能已失效');
    this.chapters = list.map(c => ({
      index: c.index, chapterId: c.chapterId, title: c.title,
      status: 'pending', playTime: 0, duration: 0, jobId: null
    }));
    this.emit('课程《' + this.course.title + '》共 ' + this.chapters.length + ' 章，开始读取平台通过状态…');
    // 逐章取一次，拿到 isPassed / playTime / jobId（合并并发，避免太慢）
    const queue = this.chapters.slice();
    const workers = [];
    const n = Math.min(4, queue.length);
    let authExpired = false;
    for (let i = 0; i < n; i++) {
      workers.push((async () => {
        for (;;) {
          if (authExpired) return;
          const ch = queue.shift();
          if (!ch) return;
          try {
            let info = await cx.getChapterInfo(this.cookies, this.course, ch.chapterId);
            // 请求失败（被限流/网络抖动）时会返回空 jobs，不能据此判定“没有视频”
            for (let retry = 0; info.err && info.err !== '登录已失效' && retry < 2; retry++) {
              await sleep(1500);
              info = await cx.getChapterInfo(this.cookies, this.course, ch.chapterId);
            }
            if (info.err === '登录已失效') { authExpired = true; return; }
            if (info.err) { ch.status = 'pending'; continue; } // 读不到就留着，开跑后再试
            if (!info.jobs.length) { ch.status = 'no-video'; if (ch.title.indexOf('（无视频') < 0) ch.title += '（无视频任务点）'; continue; }
            ch.jobs = info.jobs;
            ch.jobId = info.jobs[0].jobId;
            ch.duration = info.jobs.reduce((s, j) => s + (j.duration || 0), 0);
            ch.playTime = Math.round(info.jobs.reduce((s, j) => s + (j.playTime || 0), 0) / 1000);
            ch.status = info.jobs.every(j => j.isPassed) ? 'passed' : 'pending';
          } catch (e) {
            ch.status = 'pending';
          }
        }
      })());
    }
    await Promise.all(workers);
    if (authExpired) {
      throw new Error('登录已失效，请重新登录后再试');
    }
    const passed = this.chapters.filter(c => c.status === 'passed').length;
    const noVideo = this.chapters.filter(c => c.status === 'no-video').length;
    // 全军覆没的“无视频”几乎一定是登录失效/没选上这门课，不能当成“刷完了”
    if (this.chapters.length && noVideo >= Math.ceil(this.chapters.length * 0.8)) {
      throw new Error(`读取任务点失败：${noVideo}/${this.chapters.length} 章被判定为无任务点，通常是登录已失效或账号没选这门课，请重新登录后再试`);
    }
    this.emit(`平台已通过 ${passed} / ${this.chapters.length} 章`);
    this.onUpdate(this.snapshot());
    return this.chapters.filter(c => c.status === 'pending');
  }

  async start() {
    this.running = true;
    this.stopped = false;
    this.stopping = false;
    this.startedAt = new Date().toISOString();
    const pending = await this.load();
    if (!pending.length) {
      this.emit('全部章节已通过，无需再刷');
      this.running = false;
      this.finishedAt = new Date().toISOString();
      this.onUpdate(this.snapshot());
      return;
    }
    const laneNum = Math.min(this.laneCount, pending.length);
    this.emit(`启动 ${laneNum} 路并行播放（1 倍速真实播放）`);
    const queue = pending.slice();
    const runners = [];
    for (let i = 0; i < laneNum; i++) {
      runners.push(this.runLane(i + 1, queue));
    }
    await Promise.all(runners);
    if (this.sharedBrowser) { try { await this.sharedBrowser.close(); } catch (e) {} this.sharedBrowser = null; }
    this.running = false;
    this.stopping = false;
    this.finishedAt = new Date().toISOString();
    const done = this.chapters.filter(c => c.status === 'passed').length;
    this.emit(`结束：${done} / ${this.chapters.length} 章已通过`);
    this.onUpdate(this.snapshot());
  }

  async runLane(laneId, queue) {
    const lane = { id: laneId, chapterIndex: null, chapterTitle: null, playTime: 0, state: '启动中' };
    this.lanes.push(lane);
    let cdp = null;
    let recreations = 0;
    let tabErrors = 0;
    let current = null;

    // 错峰启动：18 路同时导航会把浏览器和网络打爆
    if (laneId > 1) await sleep(1200 * (laneId - 1));

    while (!this.stopped) {
      try {
        if (!cdp) {
          cdp = await this.newLaneTab();
          tabErrors = 0;
          lane.state = '就绪';
          this.onUpdate(this.snapshot());
        }

        const ch = queue.shift();
        if (!ch) break;
        current = ch;
        lane.chapterIndex = ch.index;
        lane.chapterTitle = ch.title;
        lane.playTime = 0;
        lane.state = '播放中';
        ch.status = 'playing';
        this.emit(`[${laneId}路] 开始第 ${ch.index} 章：${ch.title}`);
        this.onUpdate(this.snapshot());

        const passed = await this.playChapter(cdp, ch, lane, laneId);
        current = null;

        if (!passed && this.stopped) {
          // 是“被停止”打断的，不是真失败：放回未开始状态，别吓人
          ch.status = 'pending';
          lane.state = '已停止';
          this.emit(`[${laneId}路] 第 ${ch.index} 章已中断（进度已保存在平台，重开会接着刷）`);
          this.onUpdate(this.snapshot());
          break;
        }
        ch.status = passed ? 'passed' : 'failed';
        lane.state = passed ? '已通过' : '未通过';
        this.emit(`[${laneId}路] 第 ${ch.index} 章 ${passed ? '✅ 已通过' : '❌ 未通过'}`);
        this.onUpdate(this.snapshot());
        if (!passed) {
          // 失败章节放回队尾重试一次
          if (!ch.retried) { ch.retried = true; ch.status = 'pending'; queue.push(ch); }
        }
      } catch (e) {
        // 出错：未重试过的章节放回队列重试一次，已重试过的标记失败，防止死循环
        if (current && !this.stopped) {
          if (!current.retried) {
            current.retried = true;
            current.status = 'pending';
            queue.push(current);
          } else {
            current.status = 'failed';
            this.emit(`[${laneId}路] 第 ${current.index} 章多次异常，标记未通过`);
          }
          current = null;
        }
        const tabError = !cdp; // 标签/浏览器创建失败单独计上限，避免无限重试
        if (cdp) { try { await cdp.close(); } catch (x) {} cdp = null; }
        if (this.stopped) { lane.state = '已停止'; break; }
        if (tabError) {
          tabErrors++;
          if (tabErrors >= 3) {
            lane.state = '异常：' + e.message;
            this.emit(`[${laneId}路] 放弃：${e.message}`);
            break;
          }
        } else {
          if (recreations >= 1) {
            lane.state = '异常：' + e.message;
            this.emit(`[${laneId}路] 放弃：${e.message}`);
            break;
          }
          recreations++;
        }
        lane.state = '重建中';
        this.emit(`[${laneId}路] 出错（${e.message}），重建标签页继续`);
        this.onUpdate(this.snapshot());
        await sleep(3000);
      }
    }

    if (cdp) { try { await cdp.close(); } catch (e) {} }
    if (!lane.state.startsWith('异常')) lane.state = this.stopped ? '已停止' : '已结束';
    lane.chapterIndex = null;
    lane.chapterTitle = null;
    this.onUpdate(this.snapshot());
  }

  async playChapter(cdp, ch, lane, laneId) {
    // 若 load 时没拿到任务点信息，先补一次，以便识别多卡片/多视频和计算超时预算
    if (!ch.jobs || !ch.jobs.length) {
      try {
        const info = await cx.getChapterInfo(this.cookies, this.course, ch.chapterId);
        if (info.jobs && info.jobs.length) {
          ch.jobs = info.jobs;
          ch.jobId = ch.jobId || info.jobs[0].jobId;
          ch.duration = info.jobs.reduce((s, j) => s + (j.duration || 0), 0);
          ch.playTime = Math.round(info.jobs.reduce((s, j) => s + (j.playTime || 0), 0) / 1000);
        }
      } catch (e) {}
    }

    const unpassed = (ch.jobs || []).filter(j => !j.isPassed);
    if (ch.jobs && ch.jobs.length && !unpassed.length) return true;
    const cardNums = unpassed.length
      ? [...new Set(unpassed.map(j => Number.isFinite(j.cardNum) ? j.cardNum : 0))].sort((a, b) => a - b)
      : [0];

    // 生成播放脚本；withReset=true 时才会点“重置”（只在首次初始化时点一次，轮询和重载绝不能点）
    const buildAct = (withReset) => `(function(){
      var out = {reset:false, found:0, dur:0, cur:0, paused:true, ended:false};
      var totalEnded = 0;
      function go(doc, depth){
        if (!doc || depth > 3) return;
        ${withReset ? `
        doc.querySelectorAll('button, span, div, a, li').forEach(function(el){
          try { if ((el.innerText || '').trim() === '重置') { el.click(); out.reset = true; } } catch(e){}
        });` : ''}
        doc.querySelectorAll('.vjs-big-play-button').forEach(function(b){ try { b.click(); } catch(e){} });
        doc.querySelectorAll('video').forEach(function(v){
          out.found++;
          var isEnd = !!(v.ended || (v.duration > 0 && v.currentTime >= v.duration - 1.5));
          if (isEnd) totalEnded++;
          try {
            v.muted = true;
            if (v.paused && !isEnd) v.play();
            if (v.duration > out.dur) { out.dur = v.duration || 0; out.cur = v.currentTime || 0; out.paused = v.paused; }
          } catch(e){}
        });
        doc.querySelectorAll('iframe').forEach(function(f){
          try { if (f.contentDocument) go(f.contentDocument, depth + 1); } catch(e){}
        });
      }
      go(document, 0);
      out.ended = out.found > 0 && totalEnded === out.found;
      return JSON.stringify(out);
    })()`;

    const calcBudgetMin = (sec) => Math.min(120, Math.max(20, Math.ceil((sec || 0) * 1.8 / 60) + 6));

    for (const cardNum of cardNums) {
      if (this.stopped) return false;
      const url = `${cx.BASE.mooc1}/mooc-ans/knowledge/cards?clazzid=${this.course.clazzId}&courseid=${this.course.courseId}&knowledgeid=${ch.chapterId}&num=${cardNum}&ut=s&cpi=${this.course.cpi}&v=20160407-3&mooc2=1`;
      await gotoWithRetry(cdp, url);

      const cardJobs = (ch.jobs || []).filter(j => (Number.isFinite(j.cardNum) ? j.cardNum : 0) === cardNum);
      // 只有“平台已记录过进度但没通过”的任务点才在首次进入时点重置
      const needReset = cardJobs.some(j => !j.isPassed && (j.playTime || 0) > 0);
      const actInit = buildAct(needReset);
      const actPlay = buildAct(false);

      if (needReset) {
        await cdp.eval(actInit);
        await sleep(2500);
      }
      for (let i = 0; i < 2; i++) {
        await cdp.eval(actPlay);
        await sleep(2500);
      }

      // 动态超时上限：若初始时长未知，后续从播放器或接口补到时长后重新计算 deadline
      const cardStartedAt = Date.now();
      let durSec = cardJobs.reduce((s, j) => s + (j.duration || 0), 0);
      let budgetMin = calcBudgetMin(durSec);
      let deadline = cardStartedAt + budgetMin * 60 * 1000;
      if (durSec) {
        const cardTag = cardNums.length > 1 ? `（标签页 ${cardNum + 1}）` : '';
        this.emit(`[${laneId}路] 第 ${ch.index} 章${cardTag}时长 ${Math.round(durSec / 60)} 分钟，本次最多等 ${budgetMin} 分钟`);
      }

      let lastPoll = 0;
      let lastCur = -1;
      let stallCount = 0;
      let reloads = 0;
      let graceUntil = Date.now() + 25000; // 刚进页面/刚重载：给播放器 25 秒加载元数据的宽限期
      let cardPassed = false;

      while (Date.now() < deadline && !this.stopped) {
        await sleep(3000);

        // 只做“播放”，不点重置
        const st = await cdp.eval(actPlay);
        let cur = -1, dur = 0, found = 0, ended = false;
        if (st) {
          try {
            const o = JSON.parse(st);
            cur = o.cur;
            dur = o.dur;
            found = o.found;
            ended = !!o.ended;
          } catch (e) {}
        }

        if (!durSec && dur > 0) {
          durSec = Math.round(dur);
          budgetMin = calcBudgetMin(durSec);
          deadline = cardStartedAt + budgetMin * 60 * 1000;
        }

        // 只有“确实找到视频、时长已知且未播完”才算停滞，避免把加载中或已播完误判成卡死
        const ready = found > 0 && dur > 0 && Date.now() > graceUntil;
        if (ended) {
          stallCount = 0;
        } else if (!ready) {
          lastCur = cur > 0 ? cur : lastCur;
          stallCount = 0;
        } else if (cur > lastCur + 0.2) {
          lastCur = cur;
          stallCount = 0;
        } else {
          stallCount++;
        }

        // 连续 5 次（约 15 秒）真的不动才重载，最多 3 次；重载绝不点“重置”，避免清零进度
        if (!ended && ready && stallCount >= 5 && reloads < 3) {
          stallCount = 0;
          reloads++;
          this.emit(`[${laneId}路] 播放卡住，重载第 ${ch.index} 章（第 ${reloads} 次）`);
          await gotoWithRetry(cdp, url);
          await cdp.eval(actPlay);
          graceUntil = Date.now() + 25000;
          await sleep(3000);
        }

        this.onUpdate(this.snapshot());

        const pollInterval = ended ? 5000 : 15000;
        if (Date.now() - lastPoll > pollInterval) {
          lastPoll = Date.now();
          try {
            const info = await cx.getChapterInfo(this.cookies, this.course, ch.chapterId);
            if (info.jobs && info.jobs.length) {
              ch.jobs = info.jobs;
              ch.duration = info.jobs.reduce((s, j) => s + (j.duration || 0), 0);
              ch.playTime = Math.round(info.jobs.reduce((s, j) => s + (j.playTime || 0), 0) / 1000);
              lane.playTime = ch.playTime;
              const updatedCardJobs = cardNums.length === 1
                ? info.jobs
                : info.jobs.filter(j => (Number.isFinite(j.cardNum) ? j.cardNum : 0) === cardNum);
              if (!durSec) {
                const newDur = updatedCardJobs.reduce((s, j) => s + (j.duration || 0), 0);
                if (newDur > 0) {
                  durSec = newDur;
                  budgetMin = calcBudgetMin(durSec);
                  deadline = cardStartedAt + budgetMin * 60 * 1000;
                }
              }
              if (updatedCardJobs.length && updatedCardJobs.every(j => j.isPassed)) {
                cardPassed = true;
                break;
              }
            }
          } catch (e) {}
        }
      }
      if (!cardPassed) return false;
    }
    return true;
  }

  stop() {
    this.stopped = true;
    this.stopping = true;
    this.emit('收到停止指令，正在收尾…');
    const b = this.sharedBrowser;
    this.sharedBrowser = null;
    if (b) b.close().catch(() => {});
    this.onUpdate(this.snapshot());
  }
}

module.exports = { Job };
