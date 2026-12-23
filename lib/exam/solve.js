// 答案引擎：题库 → LLM → 启发式，三层兜底，产出可直接喂给 dom.apply 的填空题计划
const { Bank } = require('./bank');
const llm = require('./llm');

const JUDGE_TRUE = /^(对|正确|是|√|true|t|yes|a)$/i;
const JUDGE_FALSE = /^(错|错误|否|×|false|f|no|b)$/i;

function cleanOptText(s) {
  return String(s || '')
    .trim()
    .replace(/^[A-H][\s.、．:：)）]+/i, '')
    .replace(/^[A-H](?=[\u4e00-\u9fa5√×])/i, '')
    .trim();
}

function lettersToPicks(q, answer) {
  const opts = q.options || [];
  let list = [];
  if (Array.isArray(answer)) list = answer;
  else list = String(answer || '').split(/[,，;；\s]+/).filter(Boolean);

  if (q.type === 'judge') {
    // 判断题：先把「对/错」翻译成选项位置，再退回字母
    const raw = String(list.join(' ')).trim();
    let wantTrue = null;
    if (JUDGE_TRUE.test(raw)) wantTrue = true;
    else if (JUDGE_FALSE.test(raw)) wantTrue = false;
    if (wantTrue !== null && opts.length >= 2) {
      const idx = opts.findIndex((o) => JUDGE_TRUE.test(cleanOptText(o.text)));
      if (idx >= 0) return [wantTrue ? idx : opts.findIndex((o) => JUDGE_FALSE.test(cleanOptText(o.text)))].filter((i) => i >= 0);
      return [wantTrue ? 0 : 1];
    }
  }

  const picks = [];
  for (const item of list) {
    const token = String(item).trim().toUpperCase();
    if (!token) continue;
    const byKey = opts.findIndex((o) => String(o.key || '').toUpperCase() === token);
    if (byKey >= 0) { picks.push(byKey); continue; }
    // 模型直接给了选项原文
    const byText = opts.findIndex((o) => o.text && (o.text === item || o.text.indexOf(String(item).trim()) >= 0));
    if (byText >= 0) { picks.push(byText); continue; }
    // 单个字母 A/B/C/D → 位置
    if (/^[A-H]$/.test(token)) {
      const pos = token.charCodeAt(0) - 65;
      if (pos < opts.length) picks.push(pos);
    }
  }
  return [...new Set(picks)];
}

function textsFor(q, answer) {
  // 空数取「输入框数 / 题干下划线数」的较大值，避免题干有 3 个空、页面只给 2 个框时把答案错位
  const blanks = Math.max(1, (q.inputs || []).length || 0, q.blanks || 0);
  let parts;
  if (Array.isArray(answer)) parts = answer.map(String);
  else parts = String(answer == null ? '' : answer).split(/\s*\|\|\s*|\n+/).map((s) => s.trim()).filter((s) => s !== '');
  if (!parts.length) return [];
  if (q.type === 'essay') return [[0, parts.join('\n')]];
  return parts.slice(0, blanks).map((t, i) => [i, t]);
}

// 兜底启发式：只在题库和 LLM 都拿不到时使用，置信度很低，必须人工复核
function heuristic(q) {
  const opts = q.options || [];
  if (!opts.length) return null;
  if (q.type === 'judge') {
    const neg = /(必须|一定|所有|都|绝不|完全|只能)/.test(q.stem);
    return { answer: [neg ? 'B' : 'A'], confidence: 0.25, reason: '启发式：绝对化表述倾向为错' };
  }
  if (q.type === 'single' || q.type === 'unknown') {
    let best = 0, len = -1;
    opts.forEach((o, i) => {
      const t = String(o.text || '');
      const score = t.length + (/以上|都对|全部/.test(t) ? 8 : 0);
      if (score > len) { len = score; best = i; }
    });
    return { answer: [opts[best].key || String.fromCharCode(65 + best)], confidence: 0.22, reason: '启发式：选信息量最大项' };
  }
  if (q.type === 'multi') {
    return { answer: opts.slice(0, Math.min(2, opts.length)).map((o, i) => o.key || String.fromCharCode(65 + i)), confidence: 0.15, reason: '启发式：全选前两项' };
  }
  return null;
}

class Solver {
  constructor(opts = {}) {
    this.bank = new Bank(opts.bankFile);
    this.course = opts.course || '';
    this.useLLM = opts.useLLM !== false;
    this.batchSize = opts.batchSize || 10;
    this.minConfidence = opts.minConfidence != null ? opts.minConfidence : 0.55;
    this.vote = opts.vote != null ? opts.vote : 1;
    // 题库写入默认关闭（界面已取消该选项）；仍然读取已有题库用于命中
    this.saveBank = opts.saveBank === true;
    this.records = [];
  }

  async solveAll(questions) {
    const results = new Array(questions.length).fill(null);

    // 第一层：题库
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const hit = this.bank.find(q.stem, q.type);
      if (hit) {
        results[i] = {
          answer: hit.row.answer, confidence: hit.how === 'exact' ? 0.99 : 0.9,
          source: 'bank' + (hit.how === 'fuzzy' ? '(fuzzy ' + hit.score.toFixed(2) + ')' : ''),
          reason: ''
        };
      }
    }

    // 第二层：LLM（批量）
    if (this.useLLM) {
      const todo = questions.map((q, i) => i).filter((i) => !results[i]);
      for (let s = 0; s < todo.length; s += this.batchSize) {
        const chunk = todo.slice(s, s + this.batchSize);
        let got = [];
        try {
          got = await llm.askBatch(chunk.map((i) => questions[i]), { course: this.course });
        } catch (e) {
          got = [];
        }
        for (let k = 0; k < chunk.length; k++) {
          const i = chunk[k];
          const r = got[k];
          if (r && r.answer != null && r.answer !== '') {
            results[i] = { answer: r.answer, confidence: r.confidence, source: 'llm', reason: r.reason };
            continue;
          }
          // 批量失败 → 单题重试一次
          try {
            const one = await llm.ask(questions[i], { course: this.course });
            results[i] = { answer: one.answer, confidence: one.confidence, source: 'llm', reason: one.reason };
          } catch (e) {
            results[i] = null;
          }
        }
      }
    }

    // 复核：单选/判断题置信 < 0.9 时再问一次，两次一致才提高置信（自一致性）
    // 并行复核（限并发 5，避免把模型端点打爆），比串行快数倍
    if (this.useLLM && this.vote > 0) {
      const targets = [];
      for (let i = 0; i < questions.length; i++) {
        const q = questions[i];
        const r = results[i];
        if (!r || r.source !== 'llm') continue;
        if (q.type !== 'single' && q.type !== 'judge') continue;
        if ((r.confidence || 0) >= 0.9) continue;
        targets.push(i);
      }
      let cursor = 0;
      const workers = [];
      const n = Math.min(5, targets.length);
      for (let w = 0; w < n; w++) {
        workers.push((async () => {
          for (;;) {
            const idx = cursor++;
            if (idx >= targets.length) return;
            const i = targets[idx];
            const q = questions[i];
            const r = results[i];
            try {
              const again = await llm.ask(q, { course: this.course });
              const first = lettersToPicks(q, r.answer).join('');
              const second = lettersToPicks(q, again.answer).join('');
              if (first && first === second) {
                results[i] = { answer: r.answer, confidence: Math.min(0.95, Math.max(r.confidence, again.confidence || 0) + 0.05), source: 'llm+vote', reason: '两次一致' };
              } else if (second && (again.confidence || 0) > (r.confidence || 0) + 0.1) {
                results[i] = { answer: again.answer, confidence: again.confidence, source: 'llm+vote', reason: '第二次更确定' };
              } else {
                results[i] = { answer: r.answer, confidence: Math.max(0.3, (r.confidence || 0.5) - 0.15), source: 'llm', reason: '两次不一致，降置信' };
              }
            } catch (e) {}
          }
        })());
      }
      await Promise.all(workers);
    }
    // 「以上都对」专项校验：先逐项判真假，再决定选具体项还是选全对项
    if (this.useLLM) {
      for (let i = 0; i < questions.length; i++) {
        const q = questions[i];
        const r = results[i];
        if (!r || !q.options || q.options.length < 3) continue;
        if (q.type !== 'single') continue;
        const allIdx = q.options.findIndex((o) => /^(以上(都|均)?(对|正确)|以上(说法|选项)?(都|均)?(正确|对)|全部正确|以上全对|均正确)$/.test(cleanOptText(o.text).replace(/\s/g, '')));
        if (allIdx < 0) continue;
        let verdicts = null;
        try { verdicts = await llm.askJudgeOptions(q); } catch (e) {}
        if (!verdicts || !verdicts.length) continue;
        const others = q.options
          .map((o, idx) => ({ idx, key: String(o.key || String.fromCharCode(65 + idx)).toUpperCase() }))
          .filter((x) => x.idx !== allIdx);
        const truth = others.map((x) => {
          const hit = verdicts.find((v) => v.key === x.key);
          return { idx: x.idx, key: x.key, correct: !!(hit && hit.correct) };
        });
        const trues = truth.filter((t) => t.correct);
        if (trues.length === others.length && others.length > 0) {
          const allKey = String(q.options[allIdx].key || String.fromCharCode(65 + allIdx)).toUpperCase();
          results[i] = { answer: [allKey], confidence: Math.max(r.confidence || 0, 0.9), source: 'llm+allof', reason: '其余选项全部正确' };
        } else if (trues.length === 1) {
          results[i] = { answer: [trues[0].key], confidence: 0.92, source: 'llm+allof', reason: '只有 ' + trues[0].key + ' 正确' };
        } else if (trues.length === 0) {
          results[i] = { answer: [], confidence: 0.3, source: 'llm+allof', reason: '没有正确选项，需人工判断' };
        }
      }
    }

    // 第三层：启发式
    for (let i = 0; i < questions.length; i++) {
      if (results[i]) continue;
      const h = heuristic(questions[i]);
      if (h) results[i] = Object.assign({ source: 'heuristic' }, h);
    }

    // 归一化成回填计划 + 复核表
    const plan = [];
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const qIdx = q.idx != null ? q.idx : i;
      const r = results[i];
      if (!r) {
        if (this.saveBank) this.bank.save(q.stem, q.type, q.options, null, 'none', 0, { status: 'pending', review: '未得出答案' });
        this.records.push({
          idx: qIdx, num: q.num, type: q.type, stem: q.stem.slice(0, 120),
          answer: null, source: 'none', confidence: 0, reason: '题库/LLM/启发式都没给出答案',
          needReview: true, plan: null
        });
        continue;
      }

      // 排序/连线/匹配类：DOM 层没法可靠作答，宁可空着也不乱点
      if (q.type === 'other') {
        if (this.saveBank) this.bank.save(q.stem, q.type, q.options, null, 'skip', 0, { status: 'unsupported', review: '排序/连线类' });
        this.records.push({
          idx: qIdx, num: q.num, type: q.type, stem: q.stem.slice(0, 120),
          answer: null, source: 'skip', confidence: 0, reason: '排序/连线类，不自动作答',
          needReview: true, plan: null
        });
        continue;
      }

      let item;
      if (q.type === 'fill' || q.type === 'essay') {
        item = { idx: qIdx, texts: textsFor(q, r.answer) };
      } else {
        item = { idx: qIdx, picks: lettersToPicks(q, r.answer) };
      }

      const notes = [];
      if ((r.confidence || 0) < this.minConfidence) notes.push('置信低');
      if (q.typeConf != null && q.typeConf < 0.6) notes.push('题型靠结构猜的');
      if (q.type === 'multi' && item.picks && item.picks.length === 1) notes.push('多选只给了 1 项');
      // 选择题一个都没选出（例如「以上都对」校验后判定其余选项都不对）→ 必须人工看
      if (!item.picks || !item.picks.length) {
        if (q.type === 'single' || q.type === 'multi' || q.type === 'judge') notes.push('没选出任何选项');
      }
      if (q.type === 'fill' && item.texts && q.blanks && item.texts.length < q.blanks) {
        notes.push('空位 ' + q.blanks + ' 个只填了 ' + item.texts.length + ' 个');
      }
      const empty = !(item.picks && item.picks.length) && !(item.texts && item.texts.length);
      const needReview = notes.length > 0 || empty;

      plan.push(item);
      this.records.push({
        idx: qIdx, num: q.num, type: q.type, stem: q.stem.slice(0, 120),
        answer: r.answer, source: r.source, confidence: r.confidence,
        reason: notes.length ? notes.join('、') : r.reason,
        needReview, plan: item
      });
      // 不论置信高低都入库：题型/题干/选项是长期资产，答案用 status 区分可用性
      if (this.saveBank) this.bank.save(q.stem, q.type, q.options, r.answer, r.source, r.confidence, {
        status: needReview ? 'pending' : 'ok',
        review: notes.join('、'),
        blanks: q.blanks || 0,
        typeConf: q.typeConf || null,
        source_kind: r.source
      });
    }
    return plan;
  }

  reviewTable() {
    return this.records.map((r) => ({
      no: r.num, type: r.type, stem: r.stem,
      answer: Array.isArray(r.answer) ? r.answer.join('') : r.answer,
      source: r.source, confidence: r.confidence, review: r.needReview ? '★' : ''
    }));
  }
}

module.exports = { Solver, lettersToPicks, textsFor, heuristic };
