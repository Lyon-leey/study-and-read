// 本地题库：JSONL 落盘，题干归一化 + 精确键 + 二元组 Jaccard 近似匹配
// 一条记录：{key, stem, type, options:[要点的文本], answer, source, hits, ts}
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = path.join(__dirname, '..', '..', 'data', 'exam', 'bank.jsonl');

function normalize(s) {
  return String(s || '')
    .replace(/\s+/g, '')
    .replace(/[，。、；：？！“”‘’（）()【】\[\]<>《》,.;:?!"']/g, '')
    .replace(/^\d+[.、]/, '')
    .toLowerCase();
}

function keyOf(stem) {
  return crypto.createHash('sha1').update(normalize(stem)).digest('hex').slice(0, 20);
}

function bigrams(s) {
  const n = normalize(s);
  const set = new Set();
  for (let i = 0; i < n.length - 1; i++) set.add(n.slice(i, i + 2));
  if (n.length === 1) set.add(n);
  return set;
}

function jaccard(a, b) {
  const A = bigrams(a), B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

class Bank {
  constructor(file = FILE) {
    this.file = file;
    this.rows = [];
    this.index = new Map();
    this.lenIndex = new Map(); // 归一化长度 → 行（模糊匹配预筛，避免全表扫描）
    this.load();
  }

  load() {
    if (!fs.existsSync(this.file)) return;
    const text = fs.readFileSync(this.file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        this.rows.push(row);
        this.index.set(row.key, row);
        this._addLen(row);
      } catch (e) {}
    }
  }

  _addLen(row) {
    const n = normalize(String(row.stem || '')).length;
    row._nl = n;
    if (!this.lenIndex.has(n)) this.lenIndex.set(n, []);
    this.lenIndex.get(n).push(row);
  }

  append(row) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify(row) + '\n', 'utf8');
    this.rows.push(row);
    this.index.set(row.key, row);
    this._addLen(row);
  }

  // 查：先精确，再近似（阈值可调，题库大时可换成向量检索）
  find(stem, type, threshold = 0.86) {
    const key = keyOf(stem);
    const usable = (row) => row && (row.source === 'manual' || (row.confidence || 0) >= 0.7);
    const exact = this.index.get(key);
    if (usable(exact) && (!type || exact.type === type || !exact.type)) return { row: exact, score: 1, how: 'exact' };
    let best = null;
    // 长度预筛：二元组 Jaccard ≥ threshold 要求两条归一化文本长度比 ≥ threshold，超出 ±20% 根本不可能命中
    const qn = normalize(stem).length;
    const lo = Math.max(1, Math.floor(qn * 0.8));
    const hi = Math.ceil(qn * 1.2);
    for (const [len, rows] of this.lenIndex) {
      if (len < lo || len > hi) continue;
      for (const row of rows) {
        if (!usable(row)) continue;
        if (type && row.type && row.type !== type) continue;
        const s = jaccard(stem, row.stem);
        if (!best || s > best.score) best = { row, score: s, how: 'fuzzy' };
      }
    }
    if (best && best.score >= threshold) return best;
    return null;
  }

  save(stem, type, options, answer, source, confidence, extra) {
    const key = keyOf(stem);
    const exist = this.index.get(key);
    if (exist) {
      // 同一题重复入库：命中次数+1，答案以高置信来源覆盖
      exist.hits = (exist.hits || 1) + 1;
      if (source === 'manual' || (confidence || 0) > (exist.confidence || 0)) {
        exist.answer = answer;
        exist.source = source;
        exist.confidence = confidence;
      }
      this.rewrite();
      return exist;
    }
    const row = Object.assign({
      key, stem, type,
      options: (options || []).map((o) => o.text),
      answer, source, confidence: confidence || 0,
      hits: 1, ts: new Date().toISOString()
    }, extra || {});
    this.append(row);
    return row;
  }

  rewrite() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    const content = this.rows.map((r) => {
      const { _nl, ...clean } = r;
      return JSON.stringify(clean);
    }).join('\n');
    fs.writeFileSync(tmp, content ? content + '\n' : '', 'utf8');
    fs.renameSync(tmp, this.file);
  }

  get size() { return this.rows.length; }
}

module.exports = { Bank, normalize, keyOf, jaccard };
