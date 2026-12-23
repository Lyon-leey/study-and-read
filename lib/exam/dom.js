// 答题页 DOM 适配层
// 关键设计：所有页面内逻辑都写成「自包含函数」，用 Function.prototype.toString 注入到页面执行，
// 不在页面里依赖任何外部变量，方便 CDP Runtime.evaluate 直接跑。
//
// 打点（stamp）：探测时给题目容器打 data-cxq="<序号>"、给选项打 data-cxopt="<序号>"，
// 回填时只按这两个属性定位，绝不依赖易变的 class 结构，页面局部刷新也不会串题。

const CANDIDATE_Q = [
  '.questionLi',
  'div.TiMu',
  '.examPaper .questionLi',
  '#examPaper .questionLi',
  '.mark_item',
  '.question-item',
  '[class*="questionLi"]',
  '[class*="TiMu"]'
];

const CANDIDATE_OPT = [
  '.stem_answer .answerBg',
  '.answerBg',
  '.stem_answer li',
  '.option',
  'label.option',
  '.answerList li'
];

const DEFAULT_ADAPTER = {
  questionSelector: null, // null = 自动探测
  optionSelector: null,
  stemSelector: ['.mark_name', '.Zy_TItle', '.stem_answer .stem', '.timu', 'h3'],
  typeSelector: ['.mark_name', '.colorShallow', '.questionType', '.type'],
  inputSelector: 'textarea, input[type="text"], input[type="number"], div[contenteditable="true"], .edui-body-container'
};

// ---------- 页面内执行的小工具（同样是被 toString 注入的） ----------
function probe(cfg) {
  const CAND_Q = cfg.candidateQ;
  const CAND_OPT = cfg.candidateOpt;
  const collapse = (s) => String(s || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();

  function visible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05;
  }

  function pickQuestionSelector() {
    if (cfg.questionSelector) {
      const n = document.querySelectorAll(cfg.questionSelector).length;
      if (n) return { sel: cfg.questionSelector, n };
    }
    let best = null;
    for (const sel of CAND_Q) {
      const nodes = [...document.querySelectorAll(sel)];
      if (!nodes.length) continue;
      // 只统计「看起来像一道题」的容器：有选项或有输入框，或者文本够长
      const usable = nodes.filter((el) => el.querySelector('textarea, input[type="text"], [contenteditable="true"]') ||
        el.querySelectorAll(CAND_OPT.join(',')).length >= 2 ||
        collapse(el.innerText).length > 30);
      if (!usable.length) continue;
      if (!best || usable.length > best.n) best = { sel, n: usable.length };
    }
    return best;
  }

  function pickOptionSelector(q, sel) {
    if (sel) {
      const nodes = [...q.querySelectorAll(sel)];
      if (nodes.length) return { sel, nodes };
    }
    for (const cand of CAND_OPT) {
      const nodes = [...q.querySelectorAll(cand)];
      if (nodes.length >= 2) return { sel: cand, nodes };
    }
    // 兜底：form 控件
    const inputs = [...q.querySelectorAll('input[type="radio"], input[type="checkbox"]')];
    if (inputs.length >= 2) {
      return { sel: 'input[type="radio"], input[type="checkbox"]', nodes: inputs.map((i) => i.closest('label, li, div') || i) };
    }
    return { sel: null, nodes: [] };
  }

  // 选项形态兜底：只有「对/错」「正确/错误」「T/F」这类两项才是判断
  function judgeLike(optTexts) {
    if (!optTexts || optTexts.length !== 2) return false;
    const norm = (s) => String(s || '').replace(/[\s、。.,，:：]/g, '');
    const has = (re) => optTexts.some((t) => re.test(norm(t)));
    return has(/^(对|正确|是|√|true|t|yes|y)$/i) && has(/^(错|错误|否|×|false|f|no|n)$/i);
  }

  // 题型判定：先看题面标注，再用选项/输入框形态兜底；返回 {type, conf, why}
  function guessType(text, optTexts, inputs) {
    const t = String(text || '');
    const optCount = (optTexts || []).length;
    const inp = inputs || [];
    if (/判断/.test(t)) return { type: 'judge', conf: 0.98, why: '题面标注判断题' };
    if (/(不定项|多\s*项|多\s*选)/.test(t)) return { type: 'multi', conf: 0.98, why: '题面标注多选/不定项' };
    if (/(单\s*项|单\s*选)/.test(t)) {
      // 超星很多卷子把「对/错」两个选项的判断题也标成单选题
      if (judgeLike(optTexts)) return { type: 'judge', conf: 0.82, why: '标注单选但选项是对/错' };
      return { type: 'single', conf: 0.98, why: '题面标注单选' };
    }
    if (/填空/.test(t)) return { type: 'fill', conf: 0.95, why: '题面标注填空' };
    if (/(简答|名词解释|论述|计算|分析|案例|问答|综合|作文|其他)/.test(t)) return { type: 'essay', conf: 0.95, why: '题面标注主观题' };
    if (/(排序|连线|匹配|归类|拖拽)/.test(t)) return { type: 'other', conf: 0.6, why: '题面标注排序/连线类（不自动作答）' };
    // 结构兜底
    if (judgeLike(optTexts)) return { type: 'judge', conf: 0.75, why: '两个选项且是 对/错' };
    if (optCount >= 2) return { type: 'single', conf: 0.5, why: '有选项但没有题型标注（可能是多选，已降置信）' };
    if (inp.some((i) => i.kind === 'textarea' || i.kind === 'richtext')) return { type: 'essay', conf: 0.55, why: '只有文本域' };
    if (inp.length) return { type: 'fill', conf: 0.6, why: '只有单行输入框' };
    return { type: 'unknown', conf: 0.2, why: '既无标注也无结构特征' };
  }

  // 题干里数空位：____ 或者（ ）或者【 】，用来校正填空框数量
  function countBlanks(stem) {
    const s = String(stem || '');
    const a = (s.match(/_{2,}|＿{2,}/g) || []).length;
    const b = (s.match(/[（(]\s*[)）]/g) || []).length;
    const c = (s.match(/【\s*】|\[\s*\]/g) || []).length;
    return Math.max(a, b + c);
  }

  function stripStemPrefix(s) {
    return collapse(s)
      .replace(/^[\s（(【\[]*/,'')
      .replace(/^\d+\s*[.、．)）]\s*/, '')
      .replace(/^[（(【\[]?\s*(单选题|多选题|判断题|填空题|简答题|名词解释|论述题|计算题|分析题|其他)\s*[)）】\]]?\s*[,，:：]?\s*/,'')
      .replace(/[,，]?\s*\d+(\.\d+)?\s*分\s*[)）】\]]?\s*/, '')
      .trim();
  }

  function stemOf(q, optNodes) {
    // 1) 优先用专用题干节点
    for (const sel of cfg.stemSelector) {
      const el = q.querySelector(sel);
      if (el && collapse(el.innerText).length > 4) {
        const txt = stripStemPrefix(el.innerText);
        // 有些模板 .mark_name 只放「1.（单选题, 2分）」，真正的题干在兄弟节点
        if (txt.length > 4) return txt;
      }
    }
    // 2) 克隆整题，剔掉选项/输入/按钮后取纯文本
    const clone = q.cloneNode(true);
    clone.querySelectorAll('[data-cxopt], textarea, input, [contenteditable="true"], button, script, style, .num_option')
      .forEach((e) => e.remove());
    let txt = stripStemPrefix(clone.innerText || '');
    if (txt.length > 4000) txt = txt.slice(0, 4000);
    return txt;
  }

  function inputInfo(q) {
    return [...q.querySelectorAll(cfg.inputSelector)].filter(visible).map((el) => {
      const tag = el.tagName.toLowerCase();
      let kind = 'text';
      if (tag === 'textarea') kind = 'textarea';
      else if (el.isContentEditable) kind = 'richtext';
      else if (el.className && String(el.className).indexOf('edui') >= 0) kind = 'richtext';
      return {
        kind,
        placeholder: el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || '',
        current: (el.value != null ? el.value : el.innerText || '').slice(0, 200)
      };
    });
  }

  const qsel = pickQuestionSelector();
  if (!qsel) {
    return { ok: false, reason: '没有匹配到题目容器，请人工确认答题页是否已加载（或把 questionSelector 写进 adapter.json）', url: location.href, title: document.title };
  }
  // 只认"当前可见"的题：逐题分页的考场会把答过的题留在 DOM 里（display:none），
  // 不过滤的话第 13 题之后会重新命中第 1 题的节点，把答案重复填回前 12 题。
  const qNodes = [...document.querySelectorAll(qsel.sel)].filter((el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 5 || r.height < 5) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) < 0.05) return false;
    return el.querySelectorAll(CAND_OPT.join(',')).length || el.querySelector('textarea, input, [contenteditable="true"]') || collapse(el.innerText).length > 30;
  });

  // 先清掉上一轮的打点，避免重跑时错位
  document.querySelectorAll('[data-cxq]').forEach((e) => e.removeAttribute('data-cxq'));
  document.querySelectorAll('[data-cxopt]').forEach((e) => e.removeAttribute('data-cxopt'));

  const questions = [];
  let usedOptSel = cfg.optionSelector || null;

  qNodes.forEach((q, i) => {
    q.setAttribute('data-cxq', String(i));
    const qText = collapse(q.innerText);
    const opt = pickOptionSelector(q, cfg.optionSelector);
    if (opt.sel) usedOptSel = opt.sel;
    const options = [];
    if (opt.nodes.length >= 2) {
      opt.nodes.forEach((node, oi) => {
        node.setAttribute('data-cxopt', String(oi));
        const labelEl = node.querySelector('.num_option, .num, i, span');
        const labelRaw = labelEl ? collapse(labelEl.innerText) : '';
        const label = /^[A-Za-z]$/.test(labelRaw) ? labelRaw.toUpperCase() : String.fromCharCode(65 + oi);
        let text = collapse(node.innerText);
        if (labelRaw && text.indexOf(labelRaw) === 0) text = collapse(text.slice(labelRaw.length));
        options.push({ key: label, text, selected: isSelected(node) });
      });
    }
    const inputs = inputInfo(q);
    const typeText = (() => {
      // 超星考试页会把题型写进隐藏域 input#typeName<qid>，比读标题文字可靠
      const hidden = q.querySelector('input[id^="typeName"], input[name^="typeName"]');
      if (hidden && collapse(hidden.value)) return collapse(hidden.value);
      for (const sel of cfg.typeSelector) { const el = q.querySelector(sel); if (el) return collapse(el.innerText); }
      return '';
    })();
    const numMatch = qText.match(/^[\s（(【\[]*(\d+)\s*[.、．)）]/);
    const stem = stemOf(q, opt.nodes);
    const guessed = guessType(typeText || qText.slice(0, 40), options.map((o) => o.text), inputs);
    questions.push({
      idx: i,
      num: numMatch ? Number(numMatch[1]) : i + 1,
      type: guessed.type,
      typeConf: guessed.conf,
      typeWhy: guessed.why,
      typeText: typeText.slice(0, 60),
      stem,
      blanks: guessed.type === 'fill' ? Math.max(countBlanks(stem), inputs.length || 0) : 0,
      options,
      inputs,
      score: (function () {
        const m = typeText.match(/(\d+(?:\.\d+)?)\s*分/);
        return m ? Number(m[1]) : null;
      })()
    });
  });

  function isSelected(node) {
    if (!node) return false;
    const cands = [node, ...node.querySelectorAll('input, i, span, label')];
    for (const el of cands) {
      const cls = String(el.className || '');
      if (/(selected|checked|active|cur_|_cur|choose)/i.test(cls)) return true;
      if (el.getAttribute && (el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true')) return true;
      if (el.tagName === 'INPUT' && (el.type === 'radio' || el.type === 'checkbox') && el.checked) return true;
    }
    return false;
  }

  // 右侧答题卡：判断总题数 + 当前题号（逐题分页的考场靠它）
  const cardSel = '[class*="ansNum"], [class*="answerCard"] li, .ansList li, .answerList li, .subNav li, .numList li, .card li';
  const cardNodes = [...document.querySelectorAll(cardSel)];
  const navNums = cardNodes.map((el) => collapse(el.innerText)).filter((t) => /^\d+$/.test(t));
  const curNode = cardNodes.find((el) => /(^|\s)(cur|current|active|on|now)(\s|$)/.test(String(el.className || '')));
  const curFromCard = curNode && /^\d+$/.test(collapse(curNode.innerText)) ? Number(collapse(curNode.innerText)) : null;
  // 没有答题卡时，从左侧信息栏「题量: 50」拿总题数
  const totalFromText = (function () {
    const m = collapse(document.body.innerText || '').match(/题量[:：]\s*(\d{1,3})/);
    return m ? Number(m[1]) : null;
  })();

  // 逐题分页的考场：一屏一题 + 「下一题」
  // 注意：不能用 offsetParent 判可见——考试页整体是 fixed 布局，offsetParent 恒为 null
  const isVisibleEl = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const btnByText = (re) => [...document.querySelectorAll('button,a,div,span')]
    .filter(isVisibleEl)
    .find((el) => re.test(collapse(el.innerText)));
  const nextBtn = btnByText(/^(下一题|下一页)$/);
  const prevBtn = btnByText(/^(上一题|上一页)$/);

  return {
    ok: true,
    url: location.href,
    title: document.title,
    questionSelector: qsel.sel,
    optionSelector: usedOptSel,
    rendered: questions.length,
    navTotal: navNums.length ? Math.max(...navNums.map(Number)) : totalFromText,
    paged: !!(nextBtn && questions.length <= 1),
    nextText: nextBtn ? collapse(nextBtn.innerText) : '',
    prevText: prevBtn ? collapse(prevBtn.innerText) : '',
    questionNo: curFromCard || (questions[0] ? questions[0].num : null),
    timerText: (function () {
      const el = document.querySelector('#timeLeft, .time, .examTime, .countdown, [class*="time"]');
      return el ? collapse(el.innerText).slice(0, 40) : '';
    })(),
    questions
  };
}

// ---------- 回填 ----------
function apply(plan) {
  const out = { done: [], failed: [], notes: [], trusted: [] };

  function isSel(node) {
    if (!node) return false;
    // 最权威的判据：超星把已选答案写进隐藏域 input#answer<qid>，值就是选项字母
    try {
      const q = node.closest('[data-cxq]') || node.parentElement;
      const hidden = q && q.querySelector('input[id^="answer"], input[name^="answer"]');
      if (hidden) {
        const want = (node.querySelector('span[data]') || {}).getAttribute
          ? node.querySelector('span[data]').getAttribute('data')
          : '';
        const letter = String(want || (node.querySelector('.num_option') || {}).innerText || '').trim().toUpperCase();
        if (hidden.value && letter && String(hidden.value).toUpperCase().indexOf(letter) >= 0) return true;
      }
    } catch (e) {}
    const cands = [node, ...node.querySelectorAll('input, i, span, label')];
    for (const el of cands) {
      const cls = String(el.className || '');
      if (/(selected|checked|active|cur_|_cur|choose)/i.test(cls)) return true;
      if (el.getAttribute && (el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true')) return true;
      if (el.tagName === 'INPUT' && (el.type === 'radio' || el.type === 'checkbox') && el.checked) return true;
    }
    // 只保留可靠信号：不再用"样式看起来不同"去猜，否则会误报成功、实际没选上
    try { if (node.querySelector('input:checked')) return true; } catch (e) {}
    return false;
  }

  // 真鼠标点击：先点外层容器，没生效再点内部真正的 span[data]（超星把 addChoice 绑在这层），最后再试原生 click
  function clickThrough(el) {
    el.scrollIntoView({ block: 'center' });
    const rect = el.getBoundingClientRect();
    const opt = { bubbles: true, cancelable: true, clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2, view: window };
    ['pointerover', 'pointerenter', 'mouseover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach((t) => {
      const Ev = t.startsWith('pointer') && window.PointerEvent ? PointerEvent : MouseEvent;
      try { el.dispatchEvent(new Ev(t, opt)); } catch (e) {}
    });
    if (isSel(el)) return true;

    // 第二招：点内部带 data 的那个 span（真站的 onclick 在 .answerBg，但内层也可能绑了）
    const inner = el.querySelector('span[data], span[class*="addChoice"], input, label');
    if (inner) {
      try { inner.click(); } catch (e) {}
      if (isSel(el)) return true;
    }

    // 第三招：原生 click（会触发内联 onclick="addChoice(this);"）
    try { el.click(); } catch (e) {}
    return isSel(el);
  }

  // React/Vue 受控组件：必须绕过 value 的 setter，再派发 input/change
  function setNativeValue(el, text) {
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype
      : el.tagName === 'INPUT' ? window.HTMLInputElement.prototype : null;
    if (proto) {
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      el.focus();
      setter.call(el, text);
    } else if (el.isContentEditable || /edui/.test(String(el.className || ''))) {
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel.removeAllRanges(); sel.addRange(range);
      document.execCommand('insertText', false, text);
    } else {
      el.value = text;
    }
    ['keydown', 'keypress', 'input', 'keyup', 'change', 'blur'].forEach((t) => {
      try { el.dispatchEvent(new Event(t, { bubbles: true })); } catch (e) {}
    });
    const now = el.value != null ? el.value : el.innerText;
    return String(now || '').trim() === String(text).trim();
  }

  for (const item of plan) {
    const q = document.querySelector('[data-cxq="' + item.idx + '"]');
    if (!q) { out.failed.push({ idx: item.idx, picks: item.picks || [], texts: item.texts || [], why: '题目节点丢失' }); continue; }
    const picked = [];
    const texted = [];
    let ok = true;

    (item.picks || []).forEach((oi) => {
      const optEl = q.querySelector('[data-cxopt="' + oi + '"]');
      if (!optEl) { ok = false; out.notes.push('第' + (item.idx + 1) + '题选项 ' + oi + ' 丢失'); return; }
      // 已经选中就别再点：多选的点击是「切换」，重复点会把答案点掉（断点重跑必踩）
      if (isSel(optEl)) { picked.push(oi); return; }
      if (!clickThrough(optEl)) {
        ok = false;
        const rr = optEl.getBoundingClientRect();
        out.trusted.push({ idx: item.idx, opt: oi, cx: Math.round(rr.x + rr.width / 2), cy: Math.round(rr.y + rr.height / 2) });
        out.notes.push('第' + (item.idx + 1) + '题选项 ' + oi + ' 需真实鼠标补点');
        return;
      }
      picked.push(oi);
    });

    (item.texts || []).forEach((pair) => {
      const fields = [...q.querySelectorAll('textarea, input[type="text"], input[type="number"], div[contenteditable="true"], .edui-body-container')];
      const el = fields[pair[0]];
      if (!el) { ok = false; out.notes.push('第' + (item.idx + 1) + '题第 ' + (pair[0] + 1) + ' 个输入框丢失'); return; }
      const now = String(el.value != null ? el.value : el.innerText || '').trim();
      if (now === String(pair[1]).trim()) { texted.push(pair); return; }  // 已经是这个值，不重复写
      if (!setNativeValue(el, pair[1])) { ok = false; out.notes.push('第' + (item.idx + 1) + '题第 ' + (pair[0] + 1) + ' 空写入校验失败'); return; }
      texted.push(pair);
    });

    if (ok) {
      out.done.push({ idx: item.idx, picked, texted });
      // 让用户看得见"这一题刚被填了"：闪一下轮廓，1.2 秒后自动撤掉
      try {
        q.setAttribute('data-cx-filled', '1');
        const prev = q.style.outline;
        q.style.transition = 'outline-color .4s';
        q.style.outline = '2px solid #2f6f4f';
        q.style.outlineOffset = '2px';
        setTimeout(function () {
          q.style.outline = prev || '2px solid transparent';
          q.removeAttribute('data-cx-filled');
        }, 1200);
      } catch (e) {}
    } else {
      out.failed.push({ idx: item.idx, picks: item.picks || [], texts: item.texts || [], picked, texted });
    }
  }
  return out;
}

// ---------- 懒加载：滚到底，把没渲染的题刷出来 ----------
function scrollLoad() {
  const scrollers = [document.scrollingElement, ...document.querySelectorAll('.examPaper, .questionList, .content, #examPaper')];
  let moved = 0;
  scrollers.forEach((el) => {
    if (!el) return;
    const before = el.scrollTop;
    el.scrollTop = el.scrollHeight;
    if (el.scrollTop !== before) moved++;
  });
  window.scrollTo(0, document.body.scrollHeight);
  return { moved, height: document.body.scrollHeight };
}

// ---------- 交卷 ----------
function submitExam(opts) {
  const norm = (s) => String(s || '').replace(/\s+/g, '');
  const hit = [];
  const buttons = [...document.querySelectorAll('button, a, div, span, input[type="button"]')];
  for (const el of buttons) {
    const t = norm(el.innerText || el.value || '');
    if (!t || t.length > 12) continue;
    if (/^(交卷|提交试卷|提交|确认交卷|提交答案)$/.test(t)) {
      hit.push(el);
    }
  }
  if (!hit.length) return { ok: false, why: '没找到交卷按钮' };
  const btn = hit[hit.length - 1];
  btn.scrollIntoView({ block: 'center' });
  const r = btn.getBoundingClientRect();
  ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach((t) => {
    const Ev = t.startsWith('pointer') && window.PointerEvent ? PointerEvent : MouseEvent;
    try { btn.dispatchEvent(new Ev(t, { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, view: window })); } catch (e) {}
  });
  // 二次确认弹层
  setTimeout(() => {
    const conf = [...document.querySelectorAll('.confirm, .jb_btn.confirm, .popDiv button, .popDiv a')]
      .find((el) => /^(确定|确认|确认交卷|确定交卷|继续交卷)$/.test(norm(el.innerText)));
    if (conf) conf.click();
  }, Number(opts && opts.confirmDelay || 800));
  return { ok: true, clicked: norm(btn.innerText) };
}

// ---------- 状态巡检：题目作答进度 / 弹窗 ----------
function sweep() {
  const out = { answered: 0, total: 0, dialogs: [], timer: '' };
  document.querySelectorAll('[data-cxq]').forEach((q) => {
    out.total++;
    const texts = [...q.querySelectorAll('textarea, input[type="text"], [contenteditable="true"]')];
    const filled = texts.some((el) => String(el.value != null ? el.value : el.innerText || '').trim().length > 0);
    const picked = [...q.querySelectorAll('[data-cxopt]')].some((el) => {
      const cls = String(el.className || '') + [...el.querySelectorAll('i,span,input')].map((x) => String(x.className || '') + (x.checked ? ' checked' : '')).join(' ');
      return /(selected|checked|active)/i.test(cls);
    });
    if (filled || picked) out.answered++;
  });
  document.querySelectorAll('.maskDiv, .popDiv, .layui-layer, .ui-dialog').forEach((el) => {
    const st = getComputedStyle(el);
    if (st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) > 0.05) {
      const t = String(el.innerText || '').replace(/\s+/g, ' ').slice(0, 80);
      if (t) out.dialogs.push(t);
    }
  });
  const timerEl = document.querySelector('#timeLeft, .time, .examTime, .countdown, [class*="time"]');
  out.timer = timerEl ? String(timerEl.innerText || '').trim() : '';
  return out;
}

// 统一用 JSON 字符串回传：CDP 的 returnByValue 对复杂对象容易丢字段，字符串最稳

// ============ V2：以"题号(qid) + 选项字母"为唯一身份的最小原语 ============
// 为什么重写：V1 用「DOM 里第几个 .questionLi」定位，逐题分页时旧题只隐藏不删除，
// 下标会整体错位 → 答案被填回前面的题（实测 1-4 选上、再变 13-20）。
// V2 不认下标：读当前可见题 → 拿它的 qid 和选项字母 → 点字母 → 回读 input#answer<qid>。

function readCurrent() {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 5 && r.height > 5 && st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) > 0.05;
  };
  const qs = [...document.querySelectorAll('.questionLi')].filter(vis);
  if (!qs.length) return { ok: false, why: '没有可见题目' };
  qs.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
  const q = qs[0];
  const ansInput = q.querySelector('input[id^="answer"]');
  const qid = ansInput ? (String(ansInput.id).match(/(\d+)/) || [])[1] || '' : '';
  const typeInput = q.querySelector('input[id^="typeName"], input[name^="typeName"]');
  const stemEl = q.querySelector('.Zy_TItle') || q;
  const options = [...q.querySelectorAll('.answerBg')].filter(vis).map((el, i) => {
    const span = el.querySelector('span[data]');
    const data = span ? String(span.getAttribute('data') || '').toUpperCase() : '';
    const numEl = el.querySelector('.num_option');
    const raw = numEl ? String(numEl.innerText || '').trim() : '';
    const display = /^[A-Za-z]$/.test(raw) ? raw.toUpperCase() : String.fromCharCode(65 + i);
    let text = (el.innerText || '').replace(/\s+/g, ' ').trim();
    if (raw && text.indexOf(raw) === 0) {
      text = text.slice(raw.length).replace(/^[\s.、．:：)）]+/, '').trim();
    }
    return { letter: display, data: data || display, text: text.slice(0, 240) };
  });
  const blanks = [...q.querySelectorAll('textarea, input[type="text"], input.fill_in')].filter(vis);
  return {
    ok: true,
    qid,
    typeText: typeInput ? String(typeInput.value || '') : '',
    stem: (stemEl.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 400),
    options,
    answers: ansInput ? String(ansInput.value || '') : '',
    blanks: blanks.length,
    blankValues: blanks.map((e) => e.value || ''),
    visibleQuestions: qs.length
  };
}

function locateOption(letter) {
  const want = String(letter || '').toUpperCase();
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 5 && r.height > 5;
  };
  const boxes = [...document.querySelectorAll('.answerBg')].filter(vis);
  const meta = boxes.map((el, k) => {
    const span = el.querySelector('span[data]');
    const numEl = el.querySelector('.num_option');
    const raw = numEl ? String(numEl.innerText || '').trim() : '';
    return {
      el,
      display: /^[A-Za-z]$/.test(raw) ? raw.toUpperCase() : String.fromCharCode(65 + k),
      data: span ? String(span.getAttribute('data') || '').toUpperCase() : String.fromCharCode(65 + k)
    };
  });
  const hit = meta.find((m) => m.display === want) || meta.find((m) => m.data === want);
  if (!hit) return null;
  hit.el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = hit.el.getBoundingClientRect();
  const vh = window.innerHeight || 800;
  return {
    cx: Math.round(r.x + r.width / 2),
    cy: Math.round(Math.min(Math.max(r.y + r.height / 2, 60), vh - 60)),
    display: hit.display,
    data: hit.data
  };
}

function fillBlank(index, text) {
  const qs = [...document.querySelectorAll('.questionLi')].filter((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 5 && r.height > 5;
  });
  if (!qs.length) return false;
  qs.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
  const fields = [...qs[0].querySelectorAll('textarea, input[type="text"], input.fill_in')];
  const el = fields[index];
  if (!el) return false;
  const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  el.focus();
  setter.call(el, text);
  ['input', 'change', 'blur'].forEach((t) => { try { el.dispatchEvent(new Event(t, { bubbles: true })); } catch (e) {} });
  return String(el.value).trim() === String(text).trim();
}

function advanceNext() {
  if (typeof window.getTheNextQuestion === 'function') {
    try { window.getTheNextQuestion(1); return 'fn'; } catch (e) {}
  }
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 5 && r.height > 5;
  };
  const btn = [...document.querySelectorAll('button,a,div,span')].filter(vis)
    .find((el) => /^(下一题|下一页)$/.test((el.innerText || '').trim()));
  if (!btn) return '';
  btn.click();
  return 'click';
}

// 整卷模式（所有题同时渲染）：按 qid 逐题读取
function readVisibleQuestions() {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 5 && r.height > 5 && st.display !== 'none' && Number(st.opacity) > 0.05;
  };
  const optOf = (el, k) => {
    const span = el.querySelector('span[data]');
    const data = span ? String(span.getAttribute('data') || '').toUpperCase() : '';
    const numEl = el.querySelector('.num_option');
    const raw = numEl ? String(numEl.innerText || '').trim() : '';
    const display = /^[A-Za-z]$/.test(raw) ? raw.toUpperCase() : String.fromCharCode(65 + k);
    let text = (el.innerText || '').replace(/\s+/g, ' ').trim();
    if (raw && text.indexOf(raw) === 0) {
      text = text.slice(raw.length).replace(/^[\s.、．:：)）]+/, '').trim();
    }
    return {
      letter: display,
      data: data || display,
      text: text.slice(0, 240)
    };
  };
  return [...document.querySelectorAll('.questionLi')].filter(vis).map((q, i) => {
    const ansInput = q.querySelector('input[id^="answer"]');
    const qid = ansInput ? (String(ansInput.id).match(/(\d+)/) || [])[1] || '' : '';
    const typeInput = q.querySelector('input[id^="typeName"], input[name^="typeName"]');
    const stemEl = q.querySelector('.Zy_TItle') || q;
    const blanks = [...q.querySelectorAll('textarea, input[type="text"], input.fill_in')];
    return {
      idx: i,
      qid,
      typeText: typeInput ? String(typeInput.value || '') : '',
      stem: (stemEl.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 400),
      options: [...q.querySelectorAll('.answerBg')].map(optOf),
      answers: ansInput ? String(ansInput.value || '') : '',
      blanks: blanks.length,
      blankValues: blanks.map((e) => e.value || '')
    };
  });
}

function locateInQuestion(qid, letter) {
  if (!qid) return null;
  const want = String(letter || '').toUpperCase();
  const wantId = 'answer' + String(qid);
  const q = [...document.querySelectorAll('.questionLi')].find((el) => {
    const inp = el.querySelector('input[id^="answer"]');
    return inp && (inp.id === wantId || (String(inp.id).match(/(\d+)/) || [])[1] === String(qid));
  });
  if (!q) return null;
  const boxes = [...q.querySelectorAll('.answerBg')];
  const meta = boxes.map((el, k) => {
    const span = el.querySelector('span[data]');
    const numEl = el.querySelector('.num_option');
    const raw = numEl ? String(numEl.innerText || '').trim() : '';
    return {
      el,
      display: /^[A-Za-z]$/.test(raw) ? raw.toUpperCase() : String.fromCharCode(65 + k),
      data: span ? String(span.getAttribute('data') || '').toUpperCase() : String.fromCharCode(65 + k)
    };
  });
  const hit = meta.find((m) => m.display === want) || meta.find((m) => m.data === want);
  if (!hit) return null;
  hit.el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = hit.el.getBoundingClientRect();
  if (r.width < 5 || r.height < 5) return null;
  const vh = window.innerHeight || 800;
  return {
    cx: Math.round(r.x + r.width / 2),
    cy: Math.round(Math.min(Math.max(r.y + r.height / 2, 60), vh - 60)),
    display: hit.display,
    data: hit.data
  };
}

function setBlankInQuestion(qid, index, text) {
  if (!qid) return false;
  const wantId = 'answer' + String(qid);
  const q = [...document.querySelectorAll('.questionLi')].find((el) => {
    const inp = el.querySelector('input[id^="answer"]');
    return inp && (inp.id === wantId || (String(inp.id).match(/(\d+)/) || [])[1] === String(qid));
  });
  if (!q) return false;
  const fields = [...q.querySelectorAll('textarea, input[type="text"], input.fill_in')];
  const el = fields[index];
  if (!el) return false;
  const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  el.focus();
  setter.call(el, text);
  ['input', 'change', 'blur'].forEach((t) => { try { el.dispatchEvent(new Event(t, { bubbles: true })); } catch (e) {} });
  return String(el.value).trim() === String(text).trim();
}

// 滚动一遍页面，把懒渲染的题"逼"出来（答题页只渲染视口附近的题，不滚就永远读不到）
function sweepScroll() {
  var done = 0;
  var h = Math.max(document.body.scrollHeight, document.documentElement.scrollHeight);
  var step = Math.max(300, Math.floor((window.innerHeight || 700) * 0.8));
  var y = 0;
  while (y < h + step && done < 60) {
    window.scrollTo(0, y);
    y += step;
    done++;
  }
  window.scrollTo(0, 0);
  return { steps: done, height: h };
}
// 打开整卷预览：只按文字匹配，绝不点「交卷」（真站的 .completeBtn 就是交卷按钮）
function previewEntry() {
  const BLOCK = /交卷|提交|退出|放弃|返回|上一题/;
  const WANT = /^(整卷预览|试卷预览|查看整卷|全卷预览)$/;
  const vis = (e) => {
    const r = e.getBoundingClientRect();
    const st = getComputedStyle(e);
    return r.width > 2 && r.height > 2 && st.display !== 'none' && st.visibility !== 'hidden';
  };
  const pickClickable = (el) => {
    if (!el) return null;
    if (el.tagName === 'A' || el.tagName === 'BUTTON') return el;
    // 命中的是容器：找里面真正的可点元素
    const inner = [...el.querySelectorAll('a,button')].filter(vis)[0];
    return inner || el;
  };
  const tryClick = (label) => {
    const tiers = [
      [...document.querySelectorAll('a,button')],
      [...document.querySelectorAll('span,div,i,li')]
    ];
    for (const list of tiers) {
      for (const el of list) {
        if (!vis(el)) continue;
        const t = (el.innerText || '').trim();
        if (!t || t.length > 8) continue;
        if (BLOCK.test(t)) continue;
        if (!WANT.test(t)) continue;
        const target = pickClickable(el);
        if (!target) continue;
        try { target.click(); return label + t; } catch (e) {}
      }
    }
    return '';
  };
  const hit = tryClick('click:');
  if (hit) return hit;
  if (typeof window.topreview === 'function') {
    try { window.topreview(); return 'fn:topreview'; } catch (e) {}
  }
  return '';
}

const inject = (fn, ...args) => 'JSON.stringify((' + fn.toString() + ')(' + args.map((a) => JSON.stringify(a)).join(',') + '))';

module.exports = {
  DEFAULT_ADAPTER,
  CANDIDATE_Q,
  CANDIDATE_OPT,
  probeScript: (adapter) => inject(probe, {
    candidateQ: CANDIDATE_Q,
    candidateOpt: CANDIDATE_OPT,
    questionSelector: adapter.questionSelector || null,
    optionSelector: adapter.optionSelector || null,
    stemSelector: adapter.stemSelector || DEFAULT_ADAPTER.stemSelector,
    typeSelector: adapter.typeSelector || DEFAULT_ADAPTER.typeSelector,
    inputSelector: adapter.inputSelector || DEFAULT_ADAPTER.inputSelector
  }),
  applyScript: (plan) => inject(apply, plan),
  scrollScript: () => inject(scrollLoad),
  submitScript: (opts) => inject(submitExam, opts || {}),
  sweepScript: () => inject(sweep),
  readCurrentScript: () => inject(readCurrent),
  locateScript: (letter) => inject(locateOption, letter),
  fillBlankScript: (i, t) => inject(fillBlank, i, t),
  advanceScript: () => inject(advanceNext),
  readVisibleQuestionsScript: () => inject(readVisibleQuestions),
  sweepScrollScript: () => inject(sweepScroll),
  previewEntryScript: () => inject(previewEntry),
  locateInQuestionScript: (qid, letter) => inject(locateInQuestion, qid, letter),
  setBlankInQuestionScript: (qid, i, t) => inject(setBlankInQuestion, qid, i, t)
};
