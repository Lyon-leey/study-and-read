// 任务中心/考试列表扫描器：把「用户手动找链接」变成「点一下就扫出来」。
//
// 实测入口（2026-10，只需登录 cookie，不需要 enc / t）：
//   https://mooc1.chaoxing.com/exam-ans/exam/test/examcode/examlist?courseId=&classId=&cpi=&ut=s
// 返回 HTML，每条考试是一个 <tr class="dataTr">，操作列 onclick="go('<transfer url>', '0')"
// transfer url 里的 refer 参数被 URL 编码两次，解出来就是 须知页地址（含 courseId/classId/examId/qbanksystem）。
const cx = require('../cx');

const MOOC1 = process.env.CX_MOOC1_BASE || 'https://mooc1.chaoxing.com';
const LIST_URL = MOOC1 + '/exam-ans/exam/test/examcode/examlist';
const NOTICE_URL = MOOC1 + '/exam-ans/exam/test/examcode/examnotes';

const collapse = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')
  .replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

function decodeTwice(s) {
  let out = String(s || '');
  for (let i = 0; i < 2; i++) {
    try { const d = decodeURIComponent(out); if (d === out) break; out = d; } catch (e) { break; }
  }
  return out;
}

function param(name, text) {
  const m = String(text || '').match(new RegExp('[?&]' + name + '=([^&]+)'));
  return m ? m[1] : '';
}

// 解析一页考试列表 HTML
function parseExamList(html, ctx = {}) {
  const rows = html.match(/<tr[^>]*class="[^"]*dataTr[^"]*"[\s\S]{0,6000}?<\/tr>/gi) || [];
  const out = [];
  for (const row of rows) {
    const label = (name) => {
      const m = row.match(new RegExp('aria-label="' + name + ':\\s*([^"]*)"'));
      return m ? collapse(m[1]) : '';
    };
    const go = row.match(/go\(\s*'([^']+)'/);
    const transfer = go ? go[1] : '';
    const refer = decodeTwice(param('refer', transfer));
    const examId = param('examId', refer) || (row.match(/examId%3D(\d+)/) || [])[1] || '';
    const courseId = param('courseId', refer) || ctx.courseId || '';
    const classId = param('classId', refer) || ctx.classId || '';
    const qbanksystem = param('qbanksystem', refer) || '0';
    const title = label('考试名称') || collapse((row.match(/<td[^>]*>([^<]{2,80})<\/td>/) || [])[1]);
    if (!examId || !title) continue;
    out.push({
      kind: 'exam',
      examId, courseId, classId, qbanksystem,
      cpi: ctx.cpi || '',
      courseTitle: ctx.courseTitle || '',
      title,
      timeText: label('考试时间'),
      duration: label('考试时长'),
      state: label('考试状态'),          // 进行中 / 未开始 / 已结束
      answerState: label('作答状态'),     // 未交 / 已交
      score: (row.match(/<td[^>]*>\s*(-?\d+(?:\.\d+)?|---)\s*<\/td>/) || [])[1] || '',
      transferUrl: transfer ? (transfer.startsWith('http') ? transfer : MOOC1 + transfer) : '',
      noticeUrl: NOTICE_URL + '?courseId=' + courseId + '&classId=' + classId +
        '&examId=' + examId + '&cpi=' + (ctx.cpi || '') + '&ut=s' +
        (qbanksystem && qbanksystem !== '0' ? '&qbanksystem=' + qbanksystem : '')
    });
  }
  return out;
}

function dedupe(list) {
  const seen = new Map();
  for (const e of list) {
    const key = e.examId + '|' + e.classId;
    const old = seen.get(key);
    if (!old) { seen.set(key, e); continue; }
    // 同一场考试：优先保留 未交 / 进行中 的那条
    const score = (x) => (/未交/.test(x.answerState) ? 2 : 0) + (/进行中/.test(x.state) ? 1 : 0);
    if (score(e) > score(old)) seen.set(key, e);
  }
  return [...seen.values()];
}

// 扫描一个账号名下所有课程的考试
async function scanAccount(cookies, courses, opts = {}) {
  const list = [];
  const errors = [];
  const targets = (courses || []).slice(0, opts.maxCourses || 10);
  for (const c of targets) {
    const url = LIST_URL + '?courseId=' + c.courseId + '&classId=' + c.clazzId +
      '&cpi=' + (c.cpi || '') + '&ut=s';
    try {
      const r = await cx.cxFetch(cookies, url, {
        headers: { Referer: 'https://mooc1.chaoxing.com/mooc-ans/mooc2/exam/exam-list' }
      });
      if (r.status !== 200) { errors.push(c.title + ': HTTP ' + r.status); continue; }
      const got = parseExamList(r.text, { courseId: c.courseId, classId: c.clazzId, cpi: c.cpi });
      if (got.length) list.push(...got);
    } catch (e) {
      errors.push(c.title + ': ' + e.message);
    }
  }
  // 全部课程都扫不到时，再试一次不带课程参数（超星有时会返回该生全部考试）
  let merged = dedupe(list);
  if (!merged.length) {
    try {
      const r = await cx.cxFetch(cookies, LIST_URL + '?edition=0&nohead=0&ut=s&status=-1');
      merged = dedupe(parseExamList(r.text, {}));
    } catch (e) { errors.push('全量扫描: ' + e.message); }
  }
  // 关键：examlist 会跨课程返回，cpi/classId 必须按"这条考试自己的 courseId"回填，
  // 否则用别的课的 cpi 拼链接，超星会报「用户不在此班级」。
  const meta = new Map((courses || []).map((c) => [String(c.courseId), c]));
  merged.forEach((e) => {
    const c = meta.get(String(e.courseId));
    if (c) {
      e.classId = c.clazzId || e.classId;
      e.cpi = c.cpi || e.cpi;
      e.courseTitle = c.title || e.courseTitle || '';
      e.accessible = true;
      e.note = '';
    } else {
      // 账号课程列表里没有这门课 → 大概率不属于该班/已退课，点进去就会报错
      e.accessible = false;
      e.courseTitle = e.courseTitle || ('未知课程 ' + e.courseId);
      e.note = '该课程不在当前账号的课程列表里，可能不是你所在班级';
    }
    e.noticeUrl = NOTICE_URL + '?courseId=' + e.courseId + '&classId=' + e.classId +
      '&examId=' + e.examId + '&cpi=' + (e.cpi || '') + '&ut=s' +
      (e.qbanksystem && String(e.qbanksystem) !== '0' ? '&qbanksystem=' + e.qbanksystem : '');
  });
  // 能进班的排前面
  merged.sort((a, b) => (b.accessible === true) - (a.accessible === true));
  merged.sort((a, b) => (/未交/.test(b.answerState) ? 1 : 0) - (/未交/.test(a.answerState) ? 1 : 0));
  return { exams: merged, errors, scannedCourses: targets.length };
}


// ---------- 深度扫描：打开课程任务中心，从页面里挖考试入口 ----------
// 为什么需要它：examlist 只覆盖「题库系统」类考试，课程考试（含老师挂的考试）不一定在里面。
async function scanByBrowser(opts = {}) {
  const { CDP, sleep } = require('../cdp');
  const { cookies, courses, maxCourses = 4, onLog = () => {}, debug = false } = opts;
  const base = process.env.CX_MOOC2_BASE || 'https://mooc2-ans.chaoxing.com';
  const mooc1 = process.env.CX_MOOC1_BASE || 'https://mooc1.chaoxing.com';
  const cdp = new CDP({ headless: true });
  const found = new Map();
  const raw = [];
  await cdp.launch('about:blank');
  try {
    await cdp.setCookies(cookies);
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');

    let currentCourse = null;

    function collect(text, from, ctxCourse) {
      const re = /examId(?:%3D|=)(\d{3,12})/gi;
      let m;
      while ((m = re.exec(String(text)))) {
        const examId = m[1];
        if (found.has(examId)) continue;
        const c = ctxCourse || currentCourse;
        found.set(examId, {
          examId,
          from,
          courseId: c ? c.courseId : '',
          classId: c ? c.clazzId : '',
          cpi: c ? c.cpi : '',
          courseTitle: c ? c.title : ''
        });
      }
    }

    // 网络里出现的含 examId 的响应（JSON/HTML 都看）
    cdp.on(async (msg) => {
      if (msg.method !== 'Network.responseReceived') return;
      const r = msg.params.response;
      if (!/json|html/.test(r.mimeType)) return;
      const reqCourse = currentCourse;
      try {
        const body = await cdp.send('Network.getResponseBody', { requestId: msg.params.requestId }, 8000);
        const text = String((body && body.body) || '');
        if (text.indexOf('examId') >= 0) {
          raw.push({ src: 'network', url: r.url, sample: text.slice(0, 400) });
          collect(text, r.url, reqCourse);
        }
      } catch (e) {}
    });

    for (const c of (courses || []).slice(0, maxCourses)) {
      currentCourse = c;
      const url = base + '/mooc2-ans-vue/fanyav3/stu?courseId=' + c.courseId +
        '&clazzId=' + (c.clazzId || '') + '&cpi=' + (c.cpi || '') + '&v=6&pageHeader=1&ut=s';
      onLog('深度扫描：' + c.title + ' 的任务中心');
      try {
        await cdp.send('Page.navigate', { url }, 45000);
        await sleep(6500);
      } catch (e) { raw.push({ src: 'nav-error', url, sample: e.message }); continue; }

      const dump = await cdp.eval(`(function(){
        var out = {url: location.href, text: '', links: [], html: '', frames: []};
        try { out.text = (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 1200); } catch (e) {}
        var push = function (v, src) { if (v && /exam/i.test(v)) out.links.push({ v: String(v).slice(0, 500), src: src }); };
        document.querySelectorAll('a,iframe,button,[onclick],[data-url]').forEach(function (el) {
          push(el.getAttribute('href'), 'a');
          push(el.getAttribute('src'), 'iframe');
          push(el.getAttribute('onclick'), 'onclick');
          push(el.getAttribute('data-url'), 'data-url');
        });
        out.html = document.documentElement.innerHTML.slice(0, 400000);
        document.querySelectorAll('iframe').forEach(function (f) {
          try {
            var d = f.contentDocument;
            if (d) {
              out.frames.push((d.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 600));
              d.querySelectorAll('a,[onclick]').forEach(function (el) {
                push(el.getAttribute('href'), 'frame-a');
                push(el.getAttribute('onclick'), 'frame-onclick');
              });
              out.html += '\\n' + d.documentElement.innerHTML.slice(0, 200000);
            }
          } catch (e) {}
        });
        return JSON.stringify(out);
      })()`);

      let info = {};
      try { info = JSON.parse(dump || '{}'); } catch (e) {}
      const hasExamText = /考试/.test(info.text || '');
      raw.push({
        src: 'dom', course: c.title, url: info.url, hasExamText,
        text: String(info.text || '').slice(0, 300),
        links: (info.links || []).slice(0, 8)
      });
      collect(info.html || '', 'dom:' + c.courseId, c);
      collect(info.text || '', 'text:' + c.courseId, c);
      (info.links || []).forEach((l) => collect(l.v, l.src, c));
    }
  } finally {
    try { await cdp.close(); } catch (e) {}
  }

  const exams = [...found.values()].map((x) => ({
    kind: 'exam', examId: x.examId,
    courseId: x.courseId || '', classId: x.classId || '', cpi: x.cpi || '',
    courseTitle: x.courseTitle || '',
    title: '课程考试 ' + x.examId,
    state: '', answerState: '', timeText: '', duration: '', qbanksystem: '0',
    noticeUrl: mooc1 + '/exam-ans/exam/test/examcode/examnotes?courseId=' + (x.courseId || '') +
      '&classId=' + (x.classId || '') + '&examId=' + x.examId + '&cpi=' + (x.cpi || '') + '&ut=s',
    transferUrl: '',
    from: x.from
  }));
  return debug ? { exams, raw } : { exams, raw: [] };
}

module.exports = { scanAccount, scanByBrowser, parseExamList, LIST_URL, NOTICE_URL };