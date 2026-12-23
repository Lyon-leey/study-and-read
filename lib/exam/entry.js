// 进入考试：须知页 → 勾同意 → (签名) → (验证码) → examcheck → 跳到答题页
// 全部复用页面自身的 JS 逻辑（preEnterExam / jumpExam），不手工拼 enc、openc、answerId，
// 这样签名、captcha 校验、examcheck 的 cxcid/signt 都由官方脚本产生，服务端看起来完全正常。
const { CDP, sleep } = require('../cdp');
const fs = require('fs');
const path = require('path');

const EVIDENCE_DIR = path.join(__dirname, '..', '..', 'data', 'exam', 'evidence');

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); return p; }

// 页面正在跳转时 Runtime.evaluate 会报「执行上下文已销毁」，轮询里一律吞掉当"还没结果"
async function safeEval(cdp, expr, timeout) {
  try { return await cdp.eval(expr, timeout); } catch (e) { return null; }
}

// 记录页面上的 XHR/fetch：用来确认「答案保存」到底打到哪个接口
function attachNet(cdp) {
  const net = [];
  cdp.on((msg) => {
    if (msg.method === 'Network.requestWillBeSent') {
      const r = msg.params.request;
      if (!/\.(js|css|png|jpg|jpeg|gif|svg|woff2?|ico)(\?|$)/i.test(r.url)) {
        net.push({ ts: Date.now(), method: r.method, url: r.url, postData: (r.postData || '').slice(0, 800) });
      }
    }
  });
  return net;
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error((label || '操作') + ' 超时 ' + ms + 'ms')), ms))
  ]);
}

async function openExamNotice(cdp, noticeUrl, onLog = () => {}, isStopped = () => false) {
  await withTimeout(cdp.goto(noticeUrl, 2500), 30000, '打开须知页');
  try {
    const land = await withTimeout(cdp.eval('JSON.stringify({url: location.href, title: document.title})'), 10000, '读取落地页');
    const L = JSON.parse(land || 'null');
    if (L) {
      onLog('须知页落地: ' + String(L.url || '').slice(0, 110) + ' | 标题: ' + (L.title || ''));
      if (/passport|login/i.test(L.url || '')) {
        throw new Error('超星直接把考试页重定向到登录页（' + String(L.url).slice(0, 80) + '），说明 cookie 对这个域名无效');
      }
    }
  } catch (e) {
    if (/重定向到登录页/.test(e.message)) throw e;
  }
  // 最多等 30 秒：慢加载、二次进入的「继续考试」弹层都在这段时间出现
  for (let i = 0; i < 30; i++) {
    if (isStopped()) return false;
    let state = null;
    try {
      const raw = await withTimeout(safeEval(cdp, [
        "(function(){",
        "  var btn = document.querySelector(\"#startBtn\");",
        "  var vis = function(e){ var r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; };",
        "  var texts = [].slice.call(document.querySelectorAll(\"a,button,span,div\")).filter(vis)",
        "    .map(function(e){ return (e.innerText || \"\").trim(); }).filter(function(t){ return t && t.length <= 8; });",
        "  var body = (document.body ? document.body.innerText : \"\") || \"\";",
        "  return JSON.stringify({ hasStart: !!btn, title: document.title, url: location.href,",
        "    buttons: texts.slice(0, 24),",
        "    ended: /已交卷|已提交|考试已结束|成绩|已阅卷|强制收卷/.test(body),",
        "    cont: /继续考试/.test(body) });",
        "})()"
      ].join("\n")), 15000, '读取须知页');
      state = JSON.parse(raw || "null");
    } catch (e) {}

    if (i % 5 === 0) {
      console.log('[notice] 第 ' + (i + 1) + ' 次: hasStart=' + (state && state.hasStart) + ' url=' + ((state && state.url) || '').slice(0, 90));
    }
    if (state && state.hasStart) return true;

    // 二次进入：页面上有「继续考试」就点它
    if (state && state.cont) {
      try {
        await safeEval(cdp, [
          "(function(){",
          "  var vis = function(e){ var r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; };",
          "  var hit = [].slice.call(document.querySelectorAll(\"a,button,div,span\")).filter(vis)",
          "    .find(function(e){ return (e.innerText || \"\").trim() === \"继续考试\"; });",
          "  if (hit) { hit.click(); return true; }",
          "  return false;",
          "})()"
        ].join("\n"));
      } catch (e) {}
    }

    // 明确已交卷 / 已结束：不要傻等
    if (state && state.ended && !state.hasStart) {
      const tip = (state.buttons || []).slice(0, 3).join(" / ");
      throw new Error("这场考试已交卷或已结束（页面显示：" + tip + "），请在扫描结果里选状态为未交的那一场");
    }

    await sleep(1000);
  }
  return false;
}

// 勾选「我已阅读并同意」，并按页面逻辑需要补一个手写签名
async function acceptTerms(cdp) {
  const report = await cdp.eval(`(function(){
    var out = {agree:false, sign:null, btnState:''};
    var ag = document.querySelector('.face_agreement');
    if (ag) {
      var chk = ag.querySelector('.agree_check');
      if (!chk || !/agree_checked/.test(chk.className)) { ag.click(); }
      out.agree = !!(ag.querySelector('.agree_check') && /agree_checked/.test(ag.querySelector('.agree_check').className));
    }
    var btn = document.querySelector('#startBtn');
    out.btnState = btn ? btn.className : 'no-btn';
    var canvas = document.querySelector('#signCanvas, canvas.sign, .sign-box canvas, .hand-sign canvas');
    out.sign = canvas ? 'canvas' : (document.querySelector('.add-sign, .sign_btn, [onclick*="sign"]') ? 'button' : 'none');
    return JSON.stringify(out);
  })()`);
  let info = {};
  try { info = JSON.parse(report || '{}'); } catch (e) {}
  return info;
}

// 手写签名：在 canvas 上画一段折线（真鼠标事件，走 CDP Input，页面拿得到坐标轨迹）
async function drawSignature(cdp) {
  const box = await cdp.eval(`(function(){
    var c = document.querySelector('#signCanvas, canvas.sign, .sign-box canvas, .hand-sign canvas');
    if (!c) return '';
    c.scrollIntoView({block:'center'});
    var r = c.getBoundingClientRect();
    return JSON.stringify({x:r.x,y:r.y,w:r.width,h:r.height});
  })()`);
  if (!box) return false;
  let r;
  try { r = JSON.parse(box); } catch (e) { return false; }
  if (!r.w || !r.h) return false;
  const x0 = r.x + r.w * 0.18, y0 = r.y + r.h * 0.62;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x0, y: y0, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 22; i++) {
    const x = x0 + (r.w * 0.62) * (i / 22);
    const y = y0 + Math.sin(i / 2.6) * (r.h * 0.16);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
    await sleep(12);
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x0 + r.w * 0.62, y: y0, button: 'left', clickCount: 1 });
  await sleep(400);
  return true;
}

// 验证码闸门：captcha.chaoxing.com 的 iframe。默认交人工 8~90 秒内点过；不可见时直接放行
async function passCaptcha(cdp, opts = {}) {
  const { manualTimeout = 90000, mode = 'manual' } = opts;
  const has = await safeEval(cdp, `(function(){
    var f = document.querySelector('#captcha iframe, iframe[src*="captcha.chaoxing.com"], .cx-captcha iframe');
    return !!f;
  })()`);
  if (!has) return { needed: false };

  if (mode === 'slider') {
    const dragged = await dragSlider(cdp);
    if (dragged) return { needed: true, solved: 'slider' };
  }

  // 人工兜底：把窗口拉到前台，等用户点过验证码；期间轮询 captcha iframe 是否消失
  console.log('[验证码] 需要在弹出的窗口里手动完成验证（最多 ' + Math.round(manualTimeout / 1000) + ' 秒）…');
  try { await cdp.send('Page.bringToFront'); } catch (e) {}
  const deadline = Date.now() + manualTimeout;
  while (Date.now() < deadline) {
    await sleep(1500);
    const still = await safeEval(cdp, `(function(){
      var f = document.querySelector('#captcha iframe, iframe[src*="captcha.chaoxing.com"], .cx-captcha iframe');
      if (!f) return false;
      var r = f.getBoundingClientRect();
      return r.width > 2 && r.height > 2;
    })()`);
    if (!still) return { needed: true, solved: 'manual' };
  }
  return { needed: true, solved: null };
}

// 滑块：找 iframe 里的滑块柄，用缓动轨迹拖到轨道末端（仅对「拖到最右即通过」的样式有效）
async function dragSlider(cdp) {
  const geo = await cdp.eval(`(function(){
    var f = document.querySelector('#captcha iframe, iframe[src*="captcha.chaoxing.com"]');
    if (!f) return '';
    var d = null;
    try { d = f.contentDocument; } catch (e) { return ''; }
    if (!d) return '';
    var h = d.querySelector('.nc_iconfont.btn_slide, .slider, .slide-btn, .verify-move-block');
    var t = d.querySelector('.nc_scale, .slider-track, .verify-bar-area');
    if (!h || !t) return '';
    var hr = h.getBoundingClientRect(), tr = t.getBoundingClientRect();
    var fr = f.getBoundingClientRect();
    return JSON.stringify({x: fr.x + hr.x + hr.width/2, y: fr.y + hr.y + hr.height/2, dist: tr.width - hr.width});
  })()`);
  if (!geo) return false;
  let g;
  try { g = JSON.parse(geo); } catch (e) { return false; }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: g.x, y: g.y, button: 'left', clickCount: 1 });
  const steps = 26;
  for (let i = 1; i <= steps; i++) {
    const p = i / steps;
    const ease = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2; // 先慢后快再慢，接近人手
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: g.x + g.dist * ease, y: g.y + Math.sin(p * 6) * 1.5, button: 'left', buttons: 1 });
    await sleep(16 + Math.random() * 22);
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: g.x + g.dist, y: g.y, button: 'left', clickCount: 1 });
  await sleep(1500);
  return true;
}

// 点「进入考试」：走页面自己的 preEnterExam()，它内部完成 captcha → examcheck → location.href
// 这里是「点击 → 边等跳转边处理验证码」的并发循环，因为 captcha 弹层会把跳转卡住
async function clickEnter(cdp, opts = {}) {
  const { captchaMode = 'manual', captchaTimeout = 90000, onLog = () => {}, isStopped = () => false } = opts;
  const before = await cdp.eval('location.href');
  await cdp.eval(`(function(){
    var btn = document.querySelector('#startBtn');
    if (btn) { btn.classList.remove('opa40'); btn.click(); }
    return true;
  })()`);

  let captchaHandled = false;
  const deadline = Date.now() + (captchaTimeout + 90000);
  while (Date.now() < deadline) {
    if (isStopped()) return null;
    await sleep(900);
    const href = await safeEval(cdp, 'location.href');
    if (href && href !== before && /reVersionTestStartNew/.test(href)) return href;

    if (!captchaHandled) {
      const vis = await safeEval(cdp, `(function(){
        var f = document.querySelector('#captcha iframe, iframe[src*="captcha.chaoxing.com"], .cx-captcha iframe');
        if (!f) return false;
        var r = f.getBoundingClientRect();
        return r.width > 2 && r.height > 2;
      })()`);
      if (vis) {
        captchaHandled = true;
        onLog('检测到验证码，进入验证流程');
        const r = await passCaptcha(cdp, { mode: captchaMode, manualTimeout: captchaTimeout });
        onLog('验证码结果：' + JSON.stringify(r));
        // 验证码过了以后页面自己会继续 examcheck → 跳转
      }
    }
  }
  return null;
}

async function enter(opts) {
  const {
    cookies, noticeUrl, headless = false, mobile = false, captchaMode = 'manual',
    onLog = () => {}, onCdp = () => {}, isStopped = () => false
  } = opts;
  ensureDir(EVIDENCE_DIR);
  const mooc1Base = (process.env.CX_MOOC1_BASE || 'https://mooc1.chaoxing.com').replace(/\/$/, '');
  const cdp = new CDP({ headless });
  await cdp.launch('about:blank');
  onCdp(cdp);
  try {
    if (mobile) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 414, height: 896, deviceScaleFactor: 2, mobile: true });
    }
    const okCookie = await cdp.setCookies(cookies);
    onLog('注入 cookie ' + okCookie + ' 条');
    const net = attachNet(cdp);

    // 先探一下 mooc1 是否已登录：cookie 不全会直接落到登录页，须提前报清楚
    try {
      await cdp.goto(mooc1Base + '/', 2500);
      const probe = await safeEval(cdp, [
        "(function(){",
        "  var body = (document.body ? document.body.innerText : \"\") || \"\";",
        "  var hasLoginForm = !!document.querySelector(\"#phone, input[name=phone], input[type=tel]\");",
        "  var looksLogin = /请登录|登录后|扫码登录|手机号登录/.test(body) || hasLoginForm || /passport/.test(location.href);",
        "  return JSON.stringify({ looksLogin: looksLogin, url: location.href, title: document.title });",
        "})()"
      ].join("\n"));
      const st = JSON.parse(probe || "null");
      if (st && st.looksLogin) {
        throw new Error("登录态无效：注入 cookie 后 mooc1 仍显示登录页（" + (st.url || "") + "），请在页面里重新登录一次再启动");
      }
      onLog("登录态确认：mooc1 已登录");
    } catch (e) {
      if (/登录态无效/.test(e.message)) throw e;
      onLog("登录态预检跳过：" + e.message);
    }

    if (isStopped()) throw new Error('已停止');

    onLog('打开考试须知页');
    const ready = await openExamNotice(cdp, noticeUrl, onLog, isStopped);
    if (isStopped()) throw new Error('已停止');
    if (!ready) {
      await cdp.eval('1'); // 保活
      try {
        const html = await cdp.eval('document.documentElement.outerHTML');
        fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
        fs.writeFileSync(path.join(EVIDENCE_DIR, 'notice-fail.html'), String(html || ''), 'utf8');
        const info = await safeEval(cdp, `(function(){
          var texts = [].slice.call(document.querySelectorAll('a,button')).map(function(e){ return (e.innerText||'').trim(); }).filter(Boolean).slice(0, 10);
          return JSON.stringify({ title: document.title, url: location.href, buttons: texts });
        })()`);
        onLog('须知页实际状态：' + info);
      } catch (e) {}
      throw new Error('须知页没有「开始考试」按钮：可能已交卷 / 已结束 / cookie 过期（页面已存 evidence/notice-fail.html）');
    }

    const answerUrl = await cdp.eval(`document.querySelector('#startBtn').getAttribute('data')`);
    onLog('答题页 URL: ' + answerUrl);

    const terms = await acceptTerms(cdp);
    onLog('同意勾选=' + terms.agree + '，签名入口=' + terms.sign);
    if (terms.sign === 'canvas' || terms.sign === 'button') {
      await drawSignature(cdp);
    }

    onLog('点击进入考试');
    const entered = await clickEnter(cdp, { captchaMode, onLog, isStopped });
    if (isStopped()) throw new Error('已停止');

    let finalUrl = entered;
    if (!finalUrl) {
      // captcha 可能推迟了跳转，再等一轮
      for (let i = 0; i < 60; i++) {
        if (isStopped()) throw new Error('已停止');
        await sleep(1000);
        const href = await safeEval(cdp, 'location.href');
        if (href && /reVersionTestStartNew/.test(href)) { finalUrl = href; break; }
      }
    }
    if (!finalUrl) {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }).catch(() => null);
      if (shot && shot.data) fs.writeFileSync(path.join(EVIDENCE_DIR, 'entry-fail.png'), Buffer.from(shot.data, 'base64'));
      throw new Error('没有跳进答题页，截图已存 evidence/entry-fail.png');
    }

    onLog('已进入答题页');
    return { cdp, answerUrl: finalUrl, net, saveCookie: async () => cdp.getAllCookies() };
  } catch (e) {
    try { await cdp.close(); } catch (x) {}
    throw e;
  }
}

// 「跟着点」进场：打开任务中心/课程页，用户自己点进考试，脚本轮询 URL 抓到答题页后接管。
// 这样不需要用户复制任何链接，也能覆盖任意入口（首页/任务中心/作业考试 tab/学习通 App 分享）。
async function capture(opts) {
  const { cookies, startUrl, headless = false, timeoutMs = 300000, onLog = () => {} } = opts;
  ensureDir(EVIDENCE_DIR);
  const cdp = new CDP({ headless });
  await cdp.launch('about:blank');
  const okCookie = await cdp.setCookies(cookies);
  onLog('注入 cookie ' + okCookie + ' 条');
  const net = attachNet(cdp);

  onLog('打开任务中心：' + startUrl);
  await cdp.send('Page.navigate', { url: startUrl }, 45000);
  try { await cdp.send('Page.bringToFront'); } catch (e) {}
  await sleep(2500);

  // 注意：不能用 exam\/test 宽匹配 —— examlist 也在这条路径下，会被误判成答题页
  const isExamPage = (u) => /reVersionTestStartNew/i.test(u) || (/examnotes/i.test(u) && !/examlist/i.test(u));
  let answerUrl = '';
  const started = Date.now();
  const deadline = started + timeoutMs;
  let lastBeat = 0;
  while (Date.now() < deadline) {
    await sleep(1200);
    const waited = Math.round((Date.now() - started) / 1000);
    if (waited - lastBeat >= 30) { lastBeat = waited; onLog('等待你点进考试…已 ' + waited + ' 秒（最多 ' + Math.round(timeoutMs / 1000) + ' 秒）'); }
    const href = await safeEval(cdp, 'location.href');
    if (href && isExamPage(href)) { answerUrl = href; break; }
  }
  if (!answerUrl) {
    try { await cdp.close(); } catch (e) {}
    throw new Error('等待超时：没检测到你点进考试页（请在弹出的窗口里点到「进入考试/开始考试」）');
  }
  onLog('已抓到答题页：' + answerUrl.slice(0, 120));
  // 若抓到的是须知页，继续等它跳到真正的答题页
  if (/examnotes/i.test(answerUrl)) {
    for (let i = 0; i < 40; i++) {
      await sleep(1000);
      const href = await safeEval(cdp, 'location.href');
      if (href && /reVersionTestStartNew/i.test(href) && !/examlist/i.test(href)) { answerUrl = href; break; }
    }
  }
  return { cdp, answerUrl, net };
}

module.exports = { enter, capture, attachNet, __testOpenNotice: openExamNotice, drawSignature, passCaptcha, dragSlider, EVIDENCE_DIR };
