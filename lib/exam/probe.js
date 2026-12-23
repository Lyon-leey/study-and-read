// 探测卷面：进答题页 → 存 DOM 原件 + 探测结果 + 网络，给 adapter 生成建议
// CLI 的 --mode probe 和网页的「探测卷面」按钮共用这一份实现
const fs = require('fs');
const path = require('path');
const { sleep } = require('../cdp');
const dom = require('./dom');
const entry = require('./entry');

const EVID = path.join(__dirname, '..', '..', 'data', 'exam', 'evidence');

async function runProbe(opts = {}) {
  const { cookies, noticeUrl, headless = false, captchaMode = 'manual', onLog = () => {}, onCdp = () => {}, keepOpen = false } = opts;
  fs.mkdirSync(EVID, { recursive: true });
  const e = await entry.enter({ cookies, noticeUrl, headless, captchaMode, onLog });
  const cdp = e.cdp;
  onCdp(cdp);
  try {
    await sleep(4000);
    const html = await cdp.eval('document.documentElement.outerHTML');
    fs.writeFileSync(path.join(EVID, 'answer-page.html'), String(html || ''), 'utf8');

    const probeRaw = await cdp.eval(dom.probeScript({}), 60000);
    fs.writeFileSync(path.join(EVID, 'probe.json'), String(probeRaw || ''), 'utf8');
    fs.writeFileSync(path.join(EVID, 'net.json'), JSON.stringify(e.net || [], null, 2), 'utf8');

    let paper = {};
    try { paper = JSON.parse(probeRaw); } catch (x) { paper = {}; }

    if (paper.ok) {
      const suggested = {
        questionSelector: paper.questionSelector,
        optionSelector: paper.optionSelector
      };
      fs.writeFileSync(path.join(EVID, 'adapter.suggested.json'), JSON.stringify(suggested, null, 2), 'utf8');
    }

    onLog('探测完成：容器=' + (paper.questionSelector || '-') +
      '，选项=' + (paper.optionSelector || '-') +
      '，题数=' + (paper.rendered || 0) +
      '，答题卡=' + (paper.navTotal || '-') +
      '，计时=' + (paper.timerText || '-'));
    if (paper.navTotal && paper.rendered && paper.navTotal > paper.rendered) {
      onLog('注意：答题卡 ' + paper.navTotal + ' 题但只渲染了 ' + paper.rendered + ' 题，可能有分卷/懒加载');
    }
    if (paper.questions && paper.questions.length) {
      const q = paper.questions[0];
      onLog('首题：[' + q.type + '] ' + String(q.stem).slice(0, 60));
    }
    return { ok: true, paper, answerUrl: e.answerUrl, evidence: EVID };
  } finally {
    if (!keepOpen) { try { await cdp.close(); } catch (x) {} }
  }
}

module.exports = { runProbe, EVID };
