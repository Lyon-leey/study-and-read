// 在线题库检索：URL 里可用 {q} 占位（未写就追加 ?q=）
// 兼容三种返回：JSON 数组 / {data:[...]} / 纯文本（按行）
function decodeUrl(raw, q, token) {
  const url = String(raw || '').trim();
  if (!url) return '';
  const enc = encodeURIComponent(q || '');
  const tk = encodeURIComponent(token || '');
  let out = url;
  // 题干占位：{q} / {question} / {stem} / {keyword}
  out = out.replace(/\{(q|question|stem|keyword|kw)\}/g, enc);
  // token 占位：{token} / {key}
  out = out.replace(/\{(token|key)\}/g, tk);
  // 没写题干占位符就自动追加 ?question= 或 &question=（如果已经以 question=/q= 结尾就直接拼值）
  if (!/\{(q|question|stem|keyword|kw)\}/.test(url)) {
    if (/(question|q)=$/.test(out)) {
      out += enc;
    } else {
      const key = /question=/.test(url) ? 'question' : 'q';
      out += (out.indexOf('?') >= 0 ? '&' : '?') + key + '=' + enc;
    }
  }
  // token 占位留空时删掉该参数，同时保持 ? 和 & 分隔符正确
  if (tk === '') {
    out = out.replace(/([?&])(token|key)=(&|$)/g, (m, lead, p, tail) => {
      if (lead === '?' && tail === '&') return '?';
      if (lead === '&' && tail === '&') return '&';
      return '';
    });
    out = out.replace(/[?&]$/, '');
  }
  return out;
}

// 兼容 {code, message, data} 的接口：code!=0 视为失败并带回原因
function parseEnvelope(text) {
  try {
    const j = JSON.parse(text);
    if (!j || typeof j !== 'object') return null;
    const code = j.code != null ? Number(j.code) : null;
    if (code !== null && code !== 0 && code !== 200) {
      return { ok: false, message: j.message || j.msg || ('接口返回 code=' + code) };
    }
    let items = [];
    const d = j.data != null ? j.data : j.result;
    if (Array.isArray(d)) items = d;
    else if (d && typeof d === 'object') {
      if (Array.isArray(d.list)) items = d.list;
      else if (Array.isArray(d.records)) items = d.records;
      else if (Array.isArray(d.rows)) items = d.rows;
      else if (Array.isArray(d.items)) items = d.items;
      else items = [d];
    } else if (Array.isArray(j.list)) items = j.list;
    else if (Array.isArray(j.results)) items = j.results;
    else if (Array.isArray(j)) items = j;
    return { ok: true, items: normalize(items), message: j.message || j.msg || '' };
  } catch (e) { return null; }
}

function normalize(items) {
  const out = [];
  for (const it of items) {
    if (it == null) continue;
    if (typeof it === 'string') { if (it.trim()) out.push({ stem: it.trim().slice(0, 200), answer: '', type: '' }); continue; }
    const stem = it.stem || it.question || it.title || it.q || it.name || '';
    const answer = it.answer || it.answers || it.correct || it.result || '';
    const type = it.type || it.qtype || '';
    if (stem) out.push({ stem: String(stem).slice(0, 300), answer: Array.isArray(answer) ? answer.join('') : String(answer), type: String(type) });
  }
  return out;
}

async function search(rawUrl, q, token, timeout = 12000) {
  const url = decodeUrl(rawUrl, q, token);
  if (!url) return { ok: false, error: '没有配置题库地址', items: [] };
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(timeout) });
    const text = await r.text();
    if (!r.ok) return { ok: false, error: 'HTTP ' + r.status, items: [] };

    // 先按 {code,message,data} 解析（hive-net 这类接口都是这个结构）
    const env = parseEnvelope(text);
    if (env) {
      if (!env.ok) return { ok: false, error: env.message, url, items: [] };
      return { ok: true, url, count: env.items.length, items: env.items.slice(0, 30), message: env.message };
    }

    const items = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 50).map((l) => {
      const parts = l.split(/[\t|,]{1,}/);
      return { stem: (parts[0] || '').slice(0, 200), answer: (parts[1] || '').trim(), type: (parts[2] || '').trim() };
    });
    return { ok: true, url, count: items.length, items: items.slice(0, 30) };
  } catch (e) {
    return { ok: false, error: e.message, url, items: [] };
  }
}

module.exports = { search, decodeUrl };
