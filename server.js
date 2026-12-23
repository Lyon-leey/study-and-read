// 学习通刷课站：登录（真浏览器抓 cookie）→ 选课 → N 路并行真实播放 → 实时进度
const http = require('http');
const fs = require('fs');
const path = require('path');
const { CDP, sleep } = require('./lib/cdp');
const cx = require('./lib/cx');
const { Job } = require('./lib/job');
const { ExamTask } = require('./lib/exam/task');
const examLlm = require('./lib/exam/llm');
const online = require('./lib/exam/online');
const examPortal = require('./lib/exam/portal');

const PORT = parseInt(process.env.PORT || '3080', 10);
const VERSION = 'v1.3';
const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const SESSIONS_FILE = path.join(DATA, 'sessions.json');
const EXAM_EVID = path.join(DATA, 'exam', 'evidence');
const PASSPORT_URL = process.env.CX_PASSPORT_URL ||
  'https://passport2.chaoxing.com/login?fid=&refer=https%3A%2F%2Fi.chaoxing.com';
fs.mkdirSync(DATA, { recursive: true });

// 会话只放内存：不写盘、不落 cookie。服务重启后需要重新登录。
const sessions = {};
function saveSessions() { /* 刻意留空：登录信息不做持久化 */ }

// 历史版本曾把 cookie 写进 data/sessions.json，启动时清掉
try {
  if (fs.existsSync(SESSIONS_FILE)) {
    fs.unlinkSync(SESSIONS_FILE);
    console.log('[init] 已删除历史会话文件，登录信息不再落盘');
  }
} catch (e) {}

const state = {
  login: { status: 'idle', account: null, message: '', courses: [] },
  lastCourses: [],
  job: null,
  jobSnapshot: null,
  exam: null,
  examSnapshot: null
};

const streams = new Set();
let examEvidReady = false; // evidence 目录建一次即可，不必每个请求都 mkdir
let lastBroadcast = 0;
let broadcastTimer = null;
let pendingPayload = null;

// 节流：18 路并行时 update 会非常频繁，这里最多 1 秒推一次，避免刷爆 SSE 和 CPU
function broadcast(immediate) {
  const push = () => {
    lastBroadcast = Date.now();
    broadcastTimer = null;
    if (!streams.size) return;
    const payload = JSON.stringify({
      login: state.login,
      job: state.jobSnapshot,
      courses: state.lastCourses,
      exam: state.examSnapshot
    });
    for (const res of streams) {
      try {
        res.write('data: ' + payload + '\n\n');
      } catch (e) {
        streams.delete(res);
      }
    }
  };
  if (immediate || Date.now() - lastBroadcast > 1000) {
    if (broadcastTimer) { clearTimeout(broadcastTimer); broadcastTimer = null; }
    push();
  } else if (!broadcastTimer) {
    broadcastTimer = setTimeout(push, 1000 - (Date.now() - lastBroadcast));
  }
}

function setLogin(patch) {
  Object.assign(state.login, patch);
  broadcast(true);
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let totalLen = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try {
        const text = chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
        resolve(text ? JSON.parse(text) : {});
      } catch (e) { resolve({}); }
    };
    req.on('data', c => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      totalLen += buf.length;
      if (totalLen > 2e6) { req.destroy(); finish(); return; }
      chunks.push(buf);
    });
    req.on('end', finish);
    req.on('close', finish);
    req.on('error', finish);
  });
}

// 跨站请求防护：写操作只接受本机页面发起的请求（浏览器自带 Origin / Sec-Fetch-Site 头）
function checkLocal(req) {
  const site = String(req.headers['sec-fetch-site'] || '');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = String(req.headers.origin || '');
  if (origin) {
    try {
      const u = new URL(origin);
      if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost' && u.hostname !== '::1' && u.hostname !== '[::1]') return false;
    } catch (e) { return false; }
  }
  return true;
}

async function refreshCourses(account) {
  const s = sessions[account];
  if (!s) throw new Error('没有该账号的会话，请先登录');
  const courses = await cx.getCourseList(s.cookies);
  s.courses = courses;
  s.updatedAt = new Date().toISOString();
  saveSessions();
  state.lastCourses = courses;
  return courses;
}

// 用真浏览器登录并抓 cookie（有头模式，遇到验证码用户可在窗口里完成）
async function browserLogin(account, password) {
  // 上一次登录卡住留下的浏览器先关掉，避免端口/窗口冲突
  if (state.pendingCdp) {
    try { await state.pendingCdp.close(); } catch (e) {}
    state.pendingCdp = null;
  }
  setLogin({ status: 'working', account, message: '正在启动浏览器…', courses: [] });
  let cdp = null;
  try {
    cdp = new CDP({ headless: false });
    await cdp.launch('about:blank');
    state.pendingCdp = cdp;
    setLogin({ message: '正在打开学习通登录页…' });
    await cdp.goto(PASSPORT_URL, 8000);

    // 机器在跑多路并行时浏览器很慢，先等页面真正可交互，再填表
    setLogin({ message: '等待登录页加载（机器忙时会慢一点）…' });
    for (let i = 0; i < 20; i++) {
      if (state.pendingCdp !== cdp) return;
      let st = null;
      try { st = await cdp.eval('document.readyState', 15000); } catch (e) { st = null; }
      if (st === 'complete' || st === 'interactive') break;
      await sleep(1500);
    }
    if (state.pendingCdp !== cdp) return;
    try { await cdp.eval('document.querySelector("#phone") ? 1 : 0', 30000); } catch (e) {}
    if (state.pendingCdp !== cdp) return;

    const fill = `(function(){
      function setVal(sel, val){
        var el = document.querySelector(sel);
        if (!el) return false;
        var desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
        desc.set.call(el, val);
        el.dispatchEvent(new Event('input', {bubbles:true}));
        el.dispatchEvent(new Event('change', {bubbles:true}));
        return true;
      }
      var a = setVal('#phone', ${JSON.stringify(account)}) || setVal('input[name="uname"]', ${JSON.stringify(account)});
      var p = setVal('#pwd', ${JSON.stringify(password)}) || setVal('input[name="password"]', ${JSON.stringify(password)});
      var btn = document.querySelector('#loginBtn') || document.querySelector('.btn-big-blue') || document.querySelector('input[type="submit"]');
      var clicked = false;
      if (btn) { try { btn.click(); clicked = true; } catch(e){} }
      return JSON.stringify({filledAccount:a, filledPassword:p, clicked:clicked});
    })()`;

    setLogin({ message: '已填入账号密码，正在登录（如出现验证码请在弹出的浏览器里完成，完成后可点“我已登录完成”）…' });
    const fillResult = await cdp.eval(fill, 60000);
    if (state.pendingCdp !== cdp) return;
    try {
      const fr = JSON.parse(fillResult || '{}');
      if (!fr.filledAccount || !fr.filledPassword) {
        setLogin({ message: '没找到账号/密码输入框，请在弹出的浏览器里手动登录，完成后点“我已登录完成”' });
      } else if (!fr.clicked) {
        setLogin({ message: '已填好账号密码，但没找到登录按钮，请在窗口里手动点一下登录' });
      }
    } catch (e) {}

    const deadline = Date.now() + 180000;
    let ok = false;
    while (Date.now() < deadline) {
      if (state.pendingCdp !== cdp) return;
      await sleep(2500);
      if (state.pendingCdp !== cdp) return;
      const cookies = await cdp.getAllCookies();
      const hasUid = cookies.some(c => c.name === '_uid' && c.value);
      const hasSession = cookies.some(c => (c.name === 'uf' || c.name === 'xxtenc' || c.name === 'JSESSIONID') && c.value);
      if (hasUid && hasSession) { ok = true; break; }
    }
    if (state.pendingCdp !== cdp) return;
    if (!ok) {
      setLogin({ status: 'failed', message: '登录超时：可能是验证码未完成或密码不对。可在弹出的浏览器里手动登录，然后点“我已登录完成”' });
      return;
    }
    const cookies = await cdp.getAllCookies();
    if (state.pendingCdp !== cdp) return;
    state.pendingCdp = null;
    await finishLogin(account, cookies);
    await cdp.close();
  } catch (e) {
    if (state.pendingCdp && cdp && state.pendingCdp !== cdp) return;
    if (!state.pendingCdp && cdp && state.login.status === 'success') return;
    state.pendingCdp = null;
    setLogin({ status: 'failed', message: '登录失败：' + e.message });
    if (cdp) { try { await cdp.close(); } catch (x) {} }
  }
}

function cookieInfo(cookies) {
  const list = cookies || [];
  const has = (n) => list.some((c) => c.name === n && c.value);
  return {
    count: list.length,
    uid: has('_uid'),
    uf: has('uf') || has('xxtenc'),
    session: has('JSESSIONID'),
    fid: has('fid')
  };
}

async function finishLogin(account, cookies) {
  setLogin({ message: '登录成功，正在读取课程列表…' });
  sessions[account] = { account, cookies, courses: [], updatedAt: new Date().toISOString(), source: 'browser' };
  saveSessions();
  try {
    const courses = await refreshCourses(account);
    setLogin({ status: 'success', account, message: '登录成功，共 ' + courses.length + ' 门课程', courses });
  } catch (e) {
    setLogin({ status: 'success', account, message: '已登录，但读取课程失败（' + e.message + '），可点「刷新课程列表」重试', courses: [] });
  }
}

// 首页缓存：文件没变就不重读；改了 index.html 刷新即生效
const htmlCache = { mtime: 0, data: null };
function getHtml() {
  const f = path.join(ROOT, 'public', 'index.html');
  try {
    const st = fs.statSync(f);
    if (!htmlCache.data || st.mtimeMs !== htmlCache.mtime) {
      htmlCache.mtime = st.mtimeMs;
      htmlCache.data = fs.readFileSync(f);
    }
  } catch (e) {
    if (!htmlCache.data) htmlCache.data = Buffer.from('前端文件缺失，请重新解压安装包', 'utf8');
  }
  return htmlCache.data;
}

const server = http.createServer(async (req, res) => {
  if (!examEvidReady) {
    try { fs.mkdirSync(EXAM_EVID, { recursive: true }); examEvidReady = true; } catch (e) {}
  }
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const t0 = Date.now();
  if (req.method !== 'GET' && req.method !== 'HEAD' && p.startsWith('/api') && !checkLocal(req)) {
    console.log('[sec] 拒绝跨站请求 ' + req.method + ' ' + p + ' origin=' + (req.headers.origin || '-'));
    return json(res, 403, { ok: false, message: 'forbidden' });
  }
  if (process.env.CX_REQLOG !== '0' && p.startsWith('/api')) {
    res.on('finish', () => console.log('[req] ' + req.method + ' ' + p + ' ' + res.statusCode + ' ' + (Date.now() - t0) + 'ms'));
  }

  try {
    if (p === '/favicon.ico') {
      res.writeHead(204, { 'Cache-Control': 'max-age=86400' });
      return res.end();
    }

    if (p === '/' || p === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(getHtml());
    }

    if (p === '/api/state') {
      return json(res, 200, { version: VERSION, login: state.login, job: state.jobSnapshot, courses: state.lastCourses, exam: state.examSnapshot });
    }

    if (p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      });
      res.write('\n');
      streams.add(res);
      req.on('close', () => streams.delete(res));
      return;
    }

    if (p === '/api/login' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.account || !body.password) return json(res, 400, { ok: false, message: '账号密码不能为空' });
      if (state.login.status === 'working') return json(res, 400, { ok: false, message: '正在登录中，请稍候' });
      browserLogin(body.account.trim(), body.password).catch(e => console.log(e));
      return json(res, 200, { ok: true });
    }

    if (p === '/api/login/finish' && req.method === 'POST') {
      const cdp = state.pendingCdp;
      if (!cdp) return json(res, 400, { ok: false, message: '没有进行中的浏览器' });
      const cookies = await cdp.getAllCookies();
      if (!cookies.some(c => c.name === '_uid' && c.value)) {
        return json(res, 400, { ok: false, message: '浏览器里还没登录成功' });
      }
      state.pendingCdp = null;
      try { await cdp.close(); } catch (e) {}
      await finishLogin(state.login.account, cookies);
      return json(res, 200, { ok: true });
    }

    if (p === '/api/login/status') {
      return json(res, 200, { login: state.login });
    }

    if (p === '/api/session' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.account || !body.cookies) return json(res, 400, { ok: false, message: '缺少参数' });
      const cookies = Array.isArray(body.cookies) ? body.cookies : String(body.cookies).split(';').map(s => {
        const i = s.indexOf('=');
        return i > 0 ? { name: s.slice(0, i).trim(), value: s.slice(i + 1).trim(), domain: '.chaoxing.com', path: '/' } : null;
      }).filter(Boolean);
      sessions[body.account] = { account: body.account, cookies, courses: [], updatedAt: new Date().toISOString(), source: 'manual' };
      saveSessions();
      const courses = await refreshCourses(body.account);
      return json(res, 200, { ok: true, courses });
    }

    if (p === '/api/courses') {
      const account = url.searchParams.get('account');
      if (!account) return json(res, 400, { ok: false, message: '缺少 account' });
      const courses = await refreshCourses(account);
      return json(res, 200, { ok: true, courses });
    }

    if (p === '/api/start' && req.method === 'POST') {
      const body = await readBody(req);
      const account = body.account;
      const s = sessions[account];
      if (!s) return json(res, 400, { ok: false, message: '请先登录' });
      if (state.job && state.job.running) return json(res, 400, { ok: false, message: '已有任务在跑' });
      let course = (s.courses || []).find(c => String(c.courseId) === String(body.courseId));
      if (!course) {
        const list = await refreshCourses(account);
        course = list.find(c => String(c.courseId) === String(body.courseId));
      }
      if (!course) return json(res, 400, { ok: false, message: '没找到该课程' });

      const job = new Job({
        account, cookies: s.cookies, course,
        lanes: parseInt(body.lanes || '3', 10),
        onUpdate: (snap) => {
          if (state.job !== job) return; // 旧任务的回调不要再覆盖新任务
          state.jobSnapshot = snap;
          broadcast();
        }
      });
      state.job = job;
      state.jobSnapshot = job.snapshot();
      broadcast();
      job.start().catch(e => {
        job.emit('任务异常：' + e.message);
        job.running = false;
        state.jobSnapshot = job.snapshot();
        broadcast();
      });
      return json(res, 200, { ok: true });
    }

    if (p === '/api/stop' && req.method === 'POST') {
      const ref = (req.headers.referer || 'no-referer').slice(0, 80);
      const ua = (req.headers['user-agent'] || '').slice(0, 60);
      console.log('[stop] ' + new Date().toISOString() + ' referer=' + ref + ' ua=' + ua);
      if (state.job) state.job.stop();
      return json(res, 200, { ok: true });
    }

    // 安全自检：用无头浏览器打开某章，只读探测（不点重置、不播放）
    if (p === '/api/check' && req.method === 'POST') {
      const body = await readBody(req);
      const s = sessions[body.account];
      if (!s) return json(res, 400, { ok: false, message: '请先登录' });
      const course = (s.courses || []).find(c => String(c.courseId) === String(body.courseId));
      if (!course) return json(res, 400, { ok: false, message: '没找到课程' });
      const chapters = await cx.getChapters(s.cookies, course);
      const ch = chapters.find(c => String(c.index) === String(body.chapterIndex)) || chapters[0];
      if (!ch) return json(res, 400, { ok: false, message: '没有章节' });

      const cdp = new CDP({ headless: true });
      try {
        await cdp.launch('about:blank');
        await cdp.setCookies(s.cookies);
        const url = 'https://mooc1.chaoxing.com/mooc-ans/knowledge/cards?clazzid=' + course.clazzId
          + '&courseid=' + course.courseId + '&knowledgeid=' + ch.chapterId
          + '&num=0&ut=s&cpi=' + course.cpi + '&v=20160407-3&mooc2=1';
        await cdp.goto(url, 6000);
        const info = await cdp.eval(`(function(){
          var out = {video: 0, dur: 0, resetBtn: false, playBtn: false};
          function scan(doc){
            doc.querySelectorAll('video').forEach(function(v){ out.video++; if (v.duration > out.dur) out.dur = v.duration; });
            doc.querySelectorAll('button, span, div, a, li').forEach(function(el){
              if ((el.innerText || '').trim() === '重置') out.resetBtn = true;
            });
            if (doc.querySelector('.vjs-big-play-button')) out.playBtn = true;
          }
          scan(document);
          document.querySelectorAll('iframe').forEach(function(f){ try { if (f.contentDocument) scan(f.contentDocument); } catch(e){} });
          return JSON.stringify(out);
        })()`);
        await cdp.close();
        return json(res, 200, { ok: true, chapter: ch, probe: info ? JSON.parse(info) : null });
      } catch (e) {
        try { await cdp.close(); } catch (x) {}
        return json(res, 500, { ok: false, message: e.message });
      }
    }

    // ---------- 考试自动答题（exam-ans） ----------
    if (p === '/api/exam/accounts') {
      const list = Object.values(sessions).map(s => ({
        account: s.account,
        courseCount: (s.courses || []).length,
        updatedAt: s.updatedAt,
        courses: (s.courses || []).map(c => ({ courseId: c.courseId, title: c.title, clazzId: c.clazzId, cpi: c.cpi }))
      })).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
      return json(res, 200, { ok: true, accounts: list });
    }

    if (p === '/api/exam/state') {
      return json(res, 200, { ok: true, exam: state.examSnapshot });
    }

    if (p === '/api/exam/start' && req.method === 'POST') {
      const body = await readBody(req);
      const acc = String(body.account || '');
      if (!acc) return json(res, 400, { ok: false, message: '请选择账号' });
      const s = sessions[acc];
      if (!s || !s.cookies || !s.cookies.length) {
        return json(res, 400, { ok: false, message: '账号 ' + acc + ' 还没有登录会话，先在「登录」里登录一次' });
      }
      const info = cookieInfo(s.cookies);
      if (!info.uid || !info.uf) {
        return json(res, 400, { ok: false, message: '登录态不完整（cookie ' + info.count + ' 条，缺 _uid/uf），请重新登录后再启动' });
      }
      if (state.exam && state.exam.state.running) {
        return json(res, 400, { ok: false, message: '已有任务在跑（当前阶段：' + (state.exam.state.stage || '-') + '），先点「停止」再开' });
      }
      // 扫描出来的考试：只要 examId/courseId/classId 就能直接起，不用用户填链接
      // 用会话里的班级信息校正 cpi/classId：跨课程考试沿用旧 cpi 会被超星判成未登录
      if (body.examId && body.courseId) {
        const c = (s.courses || []).find((x) => String(x.courseId) === String(body.courseId));
        if (!c) {
          return json(res, 400, { ok: false, message: '这门课（courseId ' + body.courseId + '）不在账号 ' + acc + ' 的课程列表里，可能不属于你的班，超星会把你踢回登录页' });
        }
        if (c.cpi) body.cpi = c.cpi;
        if (c.clazzId) body.classId = c.clazzId;
      }

      if (!body.url && body.examId) {
        body.url = (process.env.CX_MOOC1_BASE || 'https://mooc1.chaoxing.com') + '/exam-ans/exam/test/examcode/examnotes?courseId=' +
          encodeURIComponent(body.courseId || '') + '&classId=' + encodeURIComponent(body.classId || '') +
          '&examId=' + encodeURIComponent(body.examId) + '&cpi=' + encodeURIComponent(body.cpi || '') + '&ut=s' +
          (body.qbanksystem && String(body.qbanksystem) !== '0' ? '&qbanksystem=' + encodeURIComponent(body.qbanksystem) : '');
      }
      if (!body.url) return json(res, 400, { ok: false, message: '请先扫描并选一场考试，或填考试链接' });

      // 若上一轮停在「等待手动打开整卷预览」，复用同一浏览器窗口；否则必须关掉残留窗口避免多终端收卷
      let reuseCdp = null;
      const prev = state.exam;
      if (prev && !prev.state.running && prev.state.needManualPreview && prev.cdp &&
          prev.account === acc && prev.noticeUrl === body.url) {
        reuseCdp = prev.cdp;
        prev.cdp = null;
        if (prev.runner) prev.runner.cdp = null;
        prev.stopWatchdog();
      } else if (prev) {
        try { await prev.close(); } catch (e) {}
      }

      let task;
      task = new ExamTask({
        account: acc,
        noticeUrl: body.url,
        mode: body.mode || 'auto',
        course: body.course || '',
        cookies: s.cookies,
        captchaMode: body.captcha || 'manual',
        dueMinutes: body.dueMinutes || 3,
        headless: !!body.headless,
        existingCdp: reuseCdp,
        onUpdate: (snap) => {
          if (state.exam !== task) return; // 旧任务的回调不要覆盖新任务
          state.examSnapshot = snap;
          broadcast();
        }
      });
      state.exam = task;
      state.examSnapshot = task.snapshot();
      broadcast(true);
      task.start().catch(e => console.log('[exam] ' + e.message));
      return json(res, 200, { ok: true, reusedBrowser: !!reuseCdp });
    }

    // 抓当前答题页的真实 DOM（调试用；只读取，不点击任何东西）
    if (p === '/api/exam/snapshot' && req.method === 'POST') {
      const t = state.exam;
      if (!t || !t.cdp) return json(res, 400, { ok: false, message: '没有可用的浏览器：先跑一次「演练，只填不交」，它会保留浏览器' });
      try {
        const html = await t.cdp.eval('document.documentElement.outerHTML');
        fs.writeFileSync(path.join(EXAM_EVID, 'live-page.html'), String(html || ''), 'utf8');
        const info = await t.cdp.eval(`(function(){
          var out = { url: location.href, title: document.title };
          var q = document.querySelector('.questionLi, .TiMu, [class*="questionLi"]');
          out.questionHtml = q ? q.outerHTML.slice(0, 3000) : '';
          var btns = [...document.querySelectorAll('button,a,div,span')]
            .filter(function (e) { return /^(下一题|上一题|下一页|上一页|交卷|整卷预览)$/.test((e.innerText || '').trim()); })
            .slice(0, 6)
            .map(function (e) { return { text: (e.innerText || '').trim(), cls: e.className, tag: e.tagName }; });
          out.buttons = btns;
          var card = document.querySelector('[class*="ansNum"], [class*="answerCard"], [class*="card"]');
          out.cardHtml = card ? card.outerHTML.slice(0, 1500) : '';
          out.cardCount = document.querySelectorAll('[class*="ansNum"]').length;
          var first = document.querySelector('.answerBg');
          out.optionHtml = first ? first.outerHTML.slice(0, 1200) : '';
          out.selectedSample = [...document.querySelectorAll('[class*="selected"], [class*="checked"]')].slice(0, 3).map(function (e) { return e.className; });
          return JSON.stringify(out);
        })()`);
        return json(res, 200, { ok: true, file: 'live-page.html', info: JSON.parse(info || '{}') });
      } catch (e) {
        return json(res, 500, { ok: false, message: e.message });
      }
    }
    if (p === '/api/exam/stop' && req.method === 'POST') {
      if (state.exam) state.exam.stop();
      broadcast(true);
      return json(res, 200, { ok: true });
    }

    // ---------- 答案模型（千问）配置 ----------
    // 扫描账号名下所有课程的考试（免手填链接）
    if (p === '/api/exam/scan' && req.method === 'POST') {
      const body = await readBody(req);
      const s = sessions[body.account];
      if (!s) return json(res, 400, { ok: false, message: '没有账号 ' + body.account + ' 的会话，请先登录' });
      const courses = (body.refresh || !(s.courses || []).length) ? await refreshCourses(body.account) : s.courses;
      // 第一层：examlist（快，覆盖题库系统类考试）
      const quick = await examPortal.scanAccount(s.cookies, courses || []);
      const merged = quick.exams.slice();
      const seen = new Set(merged.map(e => e.examId));
      const logs = [];
      let raw = [];
      // 第二层：打开课程任务中心深挖（慢一些，覆盖课程考试）
      // 考试任务在跑的时候不做深度扫描：同一账号再开一个浏览器去上课页，容易被判多终端
      const busy = state.exam && state.exam.state.running;
      if (body.deep !== false && !busy && (courses || []).length) {
        try {
          const deep = await examPortal.scanByBrowser({
            cookies: s.cookies, courses: courses || [],
      cookieInfo: cookieInfo(s.cookies),
            maxCourses: 4, debug: !!body.debug,
            onLog: (t) => logs.push(t)
          });
          raw = deep.raw || [];
          for (const e of deep.exams || []) {
            if (seen.has(e.examId)) continue;
            seen.add(e.examId);
            merged.push(e);
          }
        } catch (e) {
          quick.errors.push('深度扫描失败: ' + e.message);
        }
      }
      return json(res, 200, {
        ok: true, exams: merged, errors: quick.errors, scannedCourses: quick.scannedCourses,
        deep: body.deep !== false, logs, raw: body.debug ? raw : undefined
      });
    }

    if (p === '/api/exam/llm' && req.method === 'GET') {
      const r = examLlm.resolveConfig();
      return json(res, 200, {
        ok: true,
        provider: r.provider,
        presets: Object.keys(examLlm.PRESETS).filter((k) => k !== 'qwen-ollama').map(k => ({
          id: k,
          label: examLlm.PRESETS[k].label,
          base: examLlm.PRESETS[k].base,
          model: examLlm.PRESETS[k].model,
          note: examLlm.PRESETS[k].note
        })),
        config: {
          base: r.llm.base,
          model: r.llm.model,
          temperature: r.llm.temperature,
          jsonMode: r.llm.jsonMode
        },
        onlineBank: r.onlineBank || { url: '', token: '' },
        keyMasked: r.llm.key ? String(r.llm.key).slice(0, 4) + '****' + String(r.llm.key).slice(-4) : ''
      });
    }

    if (p === '/api/exam/llm' && req.method === 'POST') {
      const body = await readBody(req);
      const r = examLlm.saveConfig(body);
      return json(res, 200, {
        ok: true, provider: r.provider,
        config: { base: r.llm.base, model: r.llm.model }
      });
    }

    if (p === '/api/exam/llm/test' && req.method === 'POST') {
      const r = await examLlm.check();
      return json(res, 200, r);
    }

    // 在线题库：检索（不会写任何东西到考试页）
    if (p === '/api/exam/online/search' && req.method === 'POST') {
      const payload = await readBody(req);
      const cfg = examLlm.resolveConfig();
      const url = payload.url || (cfg.onlineBank && cfg.onlineBank.url) || '';
      const token = payload.token != null ? String(payload.token) : String((cfg.onlineBank && cfg.onlineBank.token) || '');
      const q = String(payload.q || '').trim();
      if (!url) return json(res, 400, { ok: false, error: '先填在线题库地址（可用 {q} 占位）' });
      if (!q) return json(res, 400, { ok: false, error: '先填要检索的题干' });
      const result = await online.search(url, q, token);
      return json(res, 200, result); // 上游失败也回 200，前端按 ok 字段判断，避免浏览器控制台报 502
    }

    // 在线题库：保存 / 读取配置
    if (p === '/api/exam/online' && req.method === 'POST') {
      const payload = await readBody(req);
      const saved = examLlm.saveConfig({
        onlineBank: {
          url: String(payload.url || '').trim(),
          token: String(payload.token || '').trim()
        }
      });
      return json(res, 200, { ok: true, onlineBank: saved.onlineBank || { url: '', token: '' } });
    }

    // 登录态诊断：cookie 域分布 + 直接打开 mooc1/考试页看落到哪里（只读，不点按钮）
    if (p === '/api/exam/diag' && req.method === 'POST') {
      let body = await readBody(req);
      const acc = String(body.account || '');
      const url = String(body.url || '');
      const sess = sessions[acc];
      if (!sess) return json(res, 400, { ok: false, message: '账号还没登录会话' });
      const byDomain = {};
      const names = new Set();
      for (const c of sess.cookies || []) {
        const d = c.domain || '(none)';
        byDomain[d] = (byDomain[d] || 0) + 1;
        names.add(c.name);
      }
      const key = ['_uid', 'uf', 'fid', '_d', 'vc3', 'JSESSIONID', 'xxtenc', 'route', 'UID'];
      const present = {};
      key.forEach((k) => { present[k] = names.has(k); });

      const out = { ok: true, cookieCount: (sess.cookies || []).length, byDomain, present, probes: [] };
      const cdp = new CDP({ headless: true });
      try {
        await cdp.launch('about:blank');
        await cdp.setCookies(sess.cookies || []);
        const targets = ['https://mooc1.chaoxing.com/', url].filter(Boolean);
        for (const t of targets) {
          let info = null;
          try {
            await cdp.goto(t, 3500);
            info = await cdp.eval([
              '(function(){',
              '  var body = (document.body ? document.body.innerText : "") || "";',
              '  return JSON.stringify({',
              '    url: location.href,',
              '    title: document.title,',
              '    login: /请登录|扫码登录|手机号登录|密码登录/.test(body) || /passport/.test(location.href),',
              '    hasStart: !!document.querySelector("#startBtn"),',
              '    bodyHead: body.replace(/\\s+/g, " ").slice(0, 120)',
              '  });',
              '})()'
            ].join('\n'), 20000);
          } catch (e) {
            info = JSON.stringify({ error: e.message });
          }
          out.probes.push({ target: t, result: JSON.parse(info || 'null') });
        }
      } catch (e) {
        out.error = e.message;
      } finally {
        try { await cdp.close(); } catch (e) {}
      }
      return json(res, 200, out);
    }

    // 清空题库（自动备份）。注意：有任务在跑时不要清，Solver 内存里的旧行会被写回
    if (p === '/api/exam/bank/clear' && req.method === 'POST') {
      if (state.exam && state.exam.state.running) {
        return json(res, 400, { ok: false, message: '考试任务正在跑，先停止再清库（否则内存里的旧行会被写回）' });
      }
      const bankFile = path.join(DATA, 'exam', 'bank.jsonl');
      let backup = null;
      try {
        if (fs.existsSync(bankFile)) {
          backup = 'bank.backup-' + new Date().toISOString().replace(/[:.]/g, '-') + '.jsonl';
          fs.copyFileSync(bankFile, path.join(DATA, 'exam', backup));
          fs.unlinkSync(bankFile);
        }
      } catch (e) {
        return json(res, 500, { ok: false, message: '清理失败: ' + e.message });
      }
      return json(res, 200, { ok: true, backup: backup });
    }

    // 题库概览：题型分布 + 待核数量（跑完一轮后用它确认"题型有没有记下来"）
    if (p === '/api/exam/bank') {
      const file = path.join(DATA, 'exam', 'bank.jsonl');
      const rows = [];
      try {
        fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line) => {
          if (!line.trim()) return;
          try { rows.push(JSON.parse(line)); } catch (e) {}
        });
      } catch (e) {}
      const byType = {};
      const byStatus = {};
      for (const r of rows) {
        byType[r.type || 'unknown'] = (byType[r.type || 'unknown'] || 0) + 1;
        const st = r.status || ((r.confidence || 0) >= 0.7 ? 'ok' : 'pending');
        byStatus[st] = (byStatus[st] || 0) + 1;
      }
      return json(res, 200, {
        ok: true, total: rows.length, byType, byStatus,
        recent: rows.slice(-5).map((r) => ({
          type: r.type, stem: String(r.stem || '').slice(0, 60),
          answer: r.answer, source: r.source, confidence: r.confidence, status: r.status
        }))
      });
    }
    if (p === '/api/exam/answers') {      const f = path.join(EXAM_EVID, 'answers.json');
      if (!fs.existsSync(f)) return json(res, 200, { ok: true, answers: [] });
      try { return json(res, 200, { ok: true, answers: JSON.parse(fs.readFileSync(f, 'utf8')) }); }
      catch (e) { return json(res, 500, { ok: false, message: 'answers.json 解析失败' }); }
    }

    // 证据文件查看/下载（只允许 evidence 目录下的普通文件）
    if (p === '/api/exam/evidence') {
      const name = path.basename(String(url.searchParams.get('file') || ''));
      if (!name || name === '.' || name === '..') return json(res, 400, { ok: false, message: '缺少 file' });
      const evidRoot = path.resolve(EXAM_EVID);
      const full = path.resolve(evidRoot, name);
      if (!full.startsWith(evidRoot + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
        return json(res, 404, { ok: false, message: '没有这个文件' });
      }
      const ext = path.extname(name).toLowerCase();
      const types = {
        '.json': 'application/json; charset=utf-8',
        '.txt': 'text/plain; charset=utf-8',
        '.log': 'text/plain; charset=utf-8',
        '.html': 'text/html; charset=utf-8',
        '.png': 'image/png'
      };
      const buf = fs.readFileSync(full);
      res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      return res.end(buf);
    }

    if (p === '/api/exam/evidence/list') {
      if (!fs.existsSync(EXAM_EVID)) return json(res, 200, { ok: true, files: [] });
      const files = fs.readdirSync(EXAM_EVID)
        .filter(n => fs.statSync(path.join(EXAM_EVID, n)).isFile())
        .map(n => ({ name: n, size: fs.statSync(path.join(EXAM_EVID, n)).size }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return json(res, 200, { ok: true, files });
    }

    json(res, 404, { ok: false, message: 'not found' });
  } catch (e) {
    if (!res.headersSent) json(res, 500, { ok: false, message: e.message });
    else { try { res.end(); } catch (x) {} }
  }
});

// 启动时清理上次遗留的无头浏览器（服务崩过就会留下，白占内存）。
// 校验 .alive 里的宿主 PID 是否还活着：双开时另一份正在用的浏览器不会被误杀，崩掉遗留的会被清掉。
(function killOrphanBrowsers() {
  try {
    const { spawnSync } = require('child_process');
    const cmd = [
      "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | ForEach-Object {",
      "  $p = $_",
      "  if ($p.CommandLine -match 'cx-edge-') {",
      "    $ud = $null",
      "    if ($p.CommandLine -match '--user-data-dir=\"([^\"]+)\"') { $ud = $Matches[1] }",
      "    elseif ($p.CommandLine -match '--user-data-dir=(\\S+)') { $ud = $Matches[1] }",
      "    if ($ud) {",
      "      $aliveFile = Join-Path $ud '.alive'",
      "      $ownerAlive = $false",
      "      if (Test-Path $aliveFile) {",
      "        $raw = (Get-Content -Path $aliveFile -Raw -ErrorAction SilentlyContinue)",
      "        $ownerPid = 0",
      "        if ($raw -and [int]::TryParse($raw.Trim(), [ref]$ownerPid) -and $ownerPid -gt 0) {",
      "          if (Get-Process -Id $ownerPid -ErrorAction SilentlyContinue) { $ownerAlive = $true }",
      "        }",
      "      }",
      "      if (-not $ownerAlive) { $p.ProcessId }",
      "    }",
      "  }",
      "}"
    ].join('\n');
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', timeout: 15000 });
    const pids = String(r.stdout || '').split(/\s+/).map(x => parseInt(x, 10)).filter(n => n > 0);
    for (const pid of pids) {
      try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 8000 }); } catch (e) {}
    }
    if (pids.length) console.log('[init] 清理遗留浏览器 ' + pids.length + ' 个');
  } catch (e) {}
})();

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error('[错误] 端口 ' + PORT + ' 已被占用：可能已经有一个刷课台在运行，先关掉旧的再启动。');
  } else {
    console.error('[错误] ' + e.message);
  }
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('刷课站 ' + VERSION + ' 已启动: http://localhost:' + PORT);
});
