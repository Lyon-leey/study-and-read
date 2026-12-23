// 学习通接口封装（纯 HTTP + cookie，不依赖 Java 服务）
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36';

// 站点基址可用环境变量覆盖（离线联调/自检时指到本地假站）
const BASE = {
  mooc1: process.env.CX_MOOC1_BASE || 'https://mooc1.chaoxing.com',
  mooc2: process.env.CX_MOOC2_BASE || 'https://mooc2-ans.chaoxing.com'
};

function cookieHeader(cookies) {
  return cookies
    .filter(c => (c.domain || '').includes('chaoxing'))
    .map(c => `${c.name}=${c.value}`)
    .join('; ');
}

async function cxFetch(cookies, url, options = {}) {
  const headers = Object.assign({
    'User-Agent': UA,
    'Cookie': cookieHeader(cookies, url),
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9'
  }, options.headers || {});
  const res = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body: options.body,
    signal: AbortSignal.timeout(options.timeout || 30000),
    redirect: 'follow'
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const ctype = res.headers.get('content-type') || '';
  let text;
  // 学习通部分页面是 GBK（gb2312/gbk）编码，需要按 charset 解码，否则中文会乱码
  if (/gbk|gb2312|gb18030/i.test(ctype)) {
    try { text = new TextDecoder('gbk').decode(buf); } catch (e) { text = buf.toString('utf8'); }
  } else {
    text = buf.toString('utf8');
    if (text.includes('\uFFFD')) {
      try { text = new TextDecoder('gbk').decode(buf); } catch (e) {}
    }
  }
  return { status: res.status, text };
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
}

function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

// 课程列表
async function getCourseList(cookies) {
  const body = new URLSearchParams({ courseType: '1', courseFolderId: '0', Query: '', superstarClass: '0' });
  const r = await cxFetch(cookies, BASE.mooc2 + '/mooc2-ans/visit/courselistdata', {
    method: 'POST',
    body: body.toString(),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Referer': BASE.mooc2 + '/mooc2-ans/visit/interaction'
    }
  });
  const html = r.text;
  const courses = [];

  // 新结构：<div class="course ..." info="clazzId_cpi" id="c_<courseId>"> ... <span class="course-name" title="课程名">
  const blocks = html.split(/<div\s+class="course\s/).slice(1);
  for (const b of blocks) {
    const courseId = (b.match(/id="c_(\d+)"/) || b.match(/class="courseId"[^>]*value="(\d+)"/) || [])[1];
    const clazzId = (b.match(/class="clazzId"[^>]*value="(\d+)"/) || b.match(/info="(\d+)_\d+"/) || [])[1];
    const cpi = (b.match(/class="curPersonId"[^>]*value="(\d+)"/) || b.match(/info="\d+_(\d+)"/) || [])[1];
    const title = decodeEntities(((b.match(/class="course-name[^"]*"[^>]*title="([^"]+)"/) || [])[1]
      || (b.match(/course-name[^>]*title="([^"]+)"/) || [])[1] || '')).trim();
    if (courseId && clazzId && cpi && !courses.some(c => c.courseId === courseId)) {
      courses.push({ title: title || ('课程 ' + courseId), courseId, clazzId, cpi });
    }
  }

  // 兼容旧结构：studentcourse?courseid=..&clazzid=..&cpi=..
  if (!courses.length) {
    const re = /studentcourse\?courseid=(\d+)&(?:amp;)?clazzid=(\d+)&(?:amp;)?cpi=(\d+)/g;
    let m;
    while ((m = re.exec(html))) {
      const before = html.slice(Math.max(0, m.index - 3000), m.index);
      const titles = [...before.matchAll(/title="([^"]+)"/g)];
      const title = titles.length ? decodeEntities(titles[titles.length - 1][1]).trim() : '';
      const courseId = m[1], clazzId = m[2], cpi = m[3];
      if (!courses.some(c => c.courseId === courseId && c.clazzId === clazzId)) {
        courses.push({ title: title || ('课程 ' + courseId), courseId, clazzId, cpi });
      }
    }
  }
  return courses;
}

// 章节列表
async function getChapters(cookies, course) {
  const url = `${BASE.mooc2}/mooc2-ans/mycourse/studentcourse?courseid=${course.courseId}&clazzid=${course.clazzId}&cpi=${course.cpi}&ut=s`;
  const r = await cxFetch(cookies, url);
  const html = r.text;
  const chapters = [];
  const re = /id="cur(\d+)"/g;
  let m;
  while ((m = re.exec(html))) {
    const id = m[1];
    const seg = html.slice(m.index, m.index + 1200);
    const tm = seg.match(/class="clicktitle"[^>]*>([\s\S]*?)<\/a>/);
    const title = tm ? stripTags(tm[1]) : ('章节 ' + id);
    if (!chapters.some(c => c.chapterId === id)) chapters.push({ chapterId: id, title });
  }
  chapters.forEach((c, i) => { c.index = i + 1; });
  return chapters;
}

// 解析某章的卡片（含任务点与通过状态）
function parseCards(html) {
  const src = String(html || '');
  const out = [];
  const marker = /mArg\s*=\s*/g;
  let m;
  while ((m = marker.exec(src))) {
    let i = m.index + m[0].length;
    while (i < src.length && /\s/.test(src[i])) i++;
    if (src[i] !== '{') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let j = i; j < src.length; j++) {
      const ch = src[j];
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { end = j; break; }
      }
    }
    if (end > i) {
      try {
        const root = JSON.parse(src.slice(i, end + 1));
        if (root && root.attachments) out.push(root);
      } catch (e) {}
    }
  }
  if (out.length) return out;

  // 兜底：部分老页面 JSON 换行/空白不规范，退回旧的去空白正则
  const cleaned = src.replace(/[ \t\r\n]/g, '');
  const re = /mArg=\{([\s\S]*?)\};/g;
  while ((m = re.exec(cleaned))) {
    try {
      const root = JSON.parse('{' + m[1] + '}');
      if (root.attachments) out.push(root);
    } catch (e) {}
  }
  return out;
}

async function getChapterInfo(cookies, course, chapterId) {
  const jobs = [];
  let defaults = null;
  let fetched = 0;
  let lastErr = null;
  for (const num of ['0', '1', '2', '3', '4']) {
    const url = `${BASE.mooc1}/mooc-ans/knowledge/cards?clazzid=${course.clazzId}&courseid=${course.courseId}&knowledgeid=${chapterId}&num=${num}&ut=s&cpi=${course.cpi}&v=20160407-3&mooc2=1`;
    let r;
    try { r = await cxFetch(cookies, url); } catch (e) { lastErr = e.message; continue; }
    // 被踢回登录页 = cookie 失效，不能当成“这章没视频”
    if (r.text.length < 800 || r.text.indexOf('用户登录') >= 0 || r.text.indexOf('请输入手机号') >= 0) {
      lastErr = '登录已失效';
      break;
    }
    fetched++;
    const cards = parseCards(r.text);
    if (!cards.length) {
      if (Number(num) >= 2) break;
      continue;
    }
    for (const card of cards) {
      if (!defaults && card.defaults) defaults = card.defaults;
      for (const a of card.attachments) {
        if (a.type !== 'video') continue;
        if (jobs.some(j => j.jobId === a.jobid)) continue;
        jobs.push({
          jobId: a.jobid,
          objectId: a.objectId || (a.property && a.property.objectid),
          otherInfo: a.otherInfo,
          mid: a.mid,
          attDuration: a.attDuration,
          attDurationEnc: a.attDurationEnc,
          videoFaceCaptureEnc: a.videoFaceCaptureEnc,
          isPassed: a.isPassed === true,
          playTime: a.playTime || 0,
          name: (a.property && a.property.name) || a.jobid,
          duration: Number(a.attDuration || 0),
          cardNum: Number(num)
        });
      }
    }
  }
  // err 非空 = 登录失效或请求本身失败（网络/被限流），不能当成“没有视频任务点”
  return { jobs, defaults, fetched, err: (lastErr === '登录已失效' || fetched === 0) ? (lastErr || '请求失败') : null };
}

async function getVideoStatus(cookies, objectId, fid) {
  const url = `${BASE.mooc1}/ananas/status/${objectId}?k=${fid || '2025'}&flag=normal&ro=0&_dc=${Date.now()}`;
  const r = await cxFetch(cookies, url, { headers: { Referer: BASE.mooc1 + '/ananas/modules/video/index.html' } });
  try { return JSON.parse(r.text); } catch (e) { return null; }
}

module.exports = { cookieHeader, cxFetch, getCourseList, getChapters, getChapterInfo, getVideoStatus, stripTags, BASE };
