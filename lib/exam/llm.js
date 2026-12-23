// LLM 答案源：任何 OpenAI 兼容端点。千问两条路都支持：
//   1) 阿里云百炼 DashScope 兼容模式（云端，qwen-plus / qwen-max / qwen3-*）
//   2) 本地 ollama 跑 qwen2.5 / qwen3（默认，不花钱、不联网）
// 配置优先级：环境变量 > data/exam/config.json > 预设默认值
const fs = require('fs');
const path = require('path');

const CONFIG_FILE = path.join(__dirname, '..', '..', 'data', 'exam', 'config.json');

// 预设：选一个 provider 就自动带出 base / model / key 来源
const PRESETS = {
  'qwen-dashscope': {
    label: '千问 · 阿里云百炼（云端）',
    base: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    keyEnv: ['DASHSCOPE_API_KEY', 'CX_LLM_KEY'],
    jsonMode: true,
    note: 'key 用 DashScope 的 sk-xxx；qwen-max / qwen-plus / qwen3-max 都能填'
  },
  'qwen-ollama': {
    label: '千问 · 本地 ollama',
    base: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:14b',
    key: 'ollama',
    jsonMode: true,
    note: '先 ollama serve，再 ollama pull qwen2.5:14b；不花钱、不联网'
  },
  openai: {
    label: 'OpenAI 兼容（gpt / deepseek / glm 等）',
    base: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    keyEnv: ['OPENAI_API_KEY', 'CX_LLM_KEY'],
    jsonMode: true,
    note: '任何 OpenAI 协议的网关都能用，改 base 即可'
  },
  custom: { label: '自定义', base: '', model: '', keyEnv: ['CX_LLM_KEY'], jsonMode: false, note: '手填 base / model / key' }
};

const TYPE_NAME = {
  single: '单选题', multi: '多选题', judge: '判断题',
  fill: '填空题', essay: '简答题/论述题', other: '排序/连线类（不支持）', unknown: '未知题型'
};

// 配置缓存：resolveConfig 被高频轮询调用，文件没变就不重复读盘/解析
let cfgCache = null;
let cfgMtime = -1;
function readFileConfig() {
  let mtime = -1;
  try { mtime = fs.statSync(CONFIG_FILE).mtimeMs; } catch (e) {}
  if (cfgCache && mtime === cfgMtime) return cfgCache;
  try { cfgCache = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '')); }
  catch (e) { cfgCache = {}; }
  cfgMtime = mtime;
  return cfgCache;
}

// 解析出最终生效的配置（含 provider 预设合并）
function resolveConfig() {
  const file = readFileConfig();
  const provider = String(process.env.CX_LLM_PROVIDER || file.provider || 'qwen-dashscope');
  const preset = PRESETS[provider] || PRESETS.custom;
  const over = file.llm || {};

  const llm = {
    provider,
    base: over.base || preset.base,
    model: over.model || preset.model,
    temperature: over.temperature != null ? over.temperature : 0,
    timeout: over.timeout || 90000,
    jsonMode: over.jsonMode != null ? !!over.jsonMode : !!preset.jsonMode
  };

  // key：环境变量优先，其次配置文件，最后预设内置（ollama 用占位串）
  let key = '';
  for (const env of (preset.keyEnv || [])) { if (process.env[env]) { key = process.env[env]; break; } }
  if (!key) key = over.key || process.env.CX_LLM_KEY || preset.key || '';
  llm.key = key;

  if (process.env.CX_LLM_BASE) llm.base = process.env.CX_LLM_BASE;
  if (process.env.CX_LLM_MODEL) llm.model = process.env.CX_LLM_MODEL;

  return {
    llm,
    course: file.course || {},
    solve: file.solve || {},
    onlineBank: file.onlineBank || { url: '', token: '' },
    provider,
    preset
  };
}

function saveConfig(patch = {}) {
  const file = readFileConfig();
  const providerChanged = patch.provider != null && String(patch.provider) !== String(file.provider || '');
  if (patch.provider != null) file.provider = String(patch.provider);
  file.llm = Object.assign({}, file.llm || {});
  // 换 preset 又没显式给 base/model 时，清掉旧覆盖值，让预设默认值生效（避免 base 还是上一家的）
  if (providerChanged && !patch.base) delete file.llm.base;
  if (providerChanged && !patch.model) delete file.llm.model;
  for (const k of ['base', 'model', 'key', 'temperature', 'timeout', 'jsonMode']) {
    if (patch[k] != null && patch[k] !== '') file.llm[k] = patch[k];
  }
  if (patch.onlineBank != null && typeof patch.onlineBank === 'object') {
    file.onlineBank = {
      url: String(patch.onlineBank.url || '').trim(),
      token: String(patch.onlineBank.token || '').trim()
    };
  }
  if (patch.course != null) file.course = patch.course;
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(file, null, 2), 'utf8');
  cfgCache = null; cfgMtime = -1;
  return resolveConfig();
}

const SYSTEM = [
  '你是中国高校课程考试的答题引擎。',
  '你只会看到题目文本，没有任何外部工具。',
  '必须严格输出 JSON，不要输出 markdown、不要解释、不要多余文字。',
  '不确定时给出你认为最可能的答案，并把 confidence 调低，绝不留空。'
].join('\n');

function buildUserPrompt(q, ctx) {
  const lines = [];
  if (ctx.course) lines.push('课程：' + ctx.course);
  if (q.typeText) lines.push('题面标注：' + q.typeText);
  lines.push('题型：' + (TYPE_NAME[q.type] || q.type));
  lines.push('题干：' + q.stem);
  if (q.options && q.options.length) {
    lines.push('选项：');
    q.options.forEach((o, i) => lines.push('  ' + (o.key || String.fromCharCode(65 + i)) + '. ' + o.text));
  }
  if (q.type === 'fill' && q.blanks) {
    lines.push('共 ' + q.blanks + ' 个空，请按顺序给出，用 || 分隔。');
  }
  lines.push('');
  lines.push('输出格式（严格）：');
  if (q.type === 'single' || q.type === 'multi' || q.type === 'judge') {
    lines.push('{"answer":["A"],"confidence":0.92,"reason":"不超过20字"}');
    if (q.type === 'multi') lines.push('多选题 answer 必须列出全部正确选项，例如 ["A","C","D"]；至少两项。');
    lines.push('遇到「以上都对 / 以上均正确 / 全部正确」这类选项时，请先把其它每个选项逐条判断真假：');
    lines.push('  · 如果其余选项里有且只有一个正确 → 直接选那一个具体的选项，不要选「以上都对」；');
    lines.push('  · 如果其余选项全部都正确 → 才选「以上都对」；');
    lines.push('  · 如果其余选项全部都不正确 → 不要选「以上都对」。');
    if (q.type === 'judge') lines.push('判断题 answer 只能是一个元素：["A"] 表示正确/对，["B"] 表示错误/错。');
  } else if (q.type === 'fill') {
    lines.push('{"answer":"第一空||第二空","confidence":0.8,"reason":"不超过20字"}');
  } else {
    lines.push('{"answer":"完整作答文本","confidence":0.7,"reason":"不超过20字"}');
  }
  return lines.join('\n');
}

function extractJSON(text) {
  if (!text) return null;
  const cleaned = String(text).replace(/```(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(cleaned.slice(start, end + 1)); } catch (e) { return null; }
}

// 按 provider 决定要不要附加 json 模式 / 关思考链
function buildBody(cfg, messages) {
  const body = {
    model: cfg.model,
    temperature: cfg.temperature != null ? cfg.temperature : 0,
    stream: false,
    messages
  };
  if (cfg.jsonMode) {
    if (cfg.provider === 'qwen-ollama') body.format = 'json';        // ollama 原生字段
    else body.response_format = { type: 'json_object' };             // OpenAI / DashScope 兼容字段
  }
  // qwen3 系列默认会先输出一长段思考，关掉省 token 也稳 JSON
  if (cfg.provider === 'qwen-dashscope' && /^qwen3/i.test(String(cfg.model))) body.enable_thinking = false;
  return body;
}

async function chat(messages, cfg, timeoutOverride) {
  const url = String(cfg.base).replace(/\/$/, '') + '/chat/completions';
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + (cfg.key || 'none')
    },
    body: JSON.stringify(buildBody(cfg, messages)),
    signal: AbortSignal.timeout(timeoutOverride || cfg.timeout || 90000)
  });
  if (!res.ok) throw new Error('LLM HTTP ' + res.status + ' ' + (await res.text()).slice(0, 300));
  const data = await res.json();
  if (data.error) throw new Error('LLM 返回错误：' + JSON.stringify(data.error).slice(0, 200));
  return (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
}

// 连通性自检：给网页「测试连接」用
async function check() {
  const { llm, provider, preset } = resolveConfig();
  const t0 = Date.now();
  const info = { provider, label: preset.label, base: llm.base, model: llm.model, keySet: !!llm.key && llm.key !== 'none' };
  if (!llm.base) return Object.assign(info, { ok: false, error: '没有配置 base' });
  try {
    const content = await chat([
      { role: 'system', content: '只输出 JSON。' },
      { role: 'user', content: '输出 {"ok":true,"say":"你好"}' }
    ], llm, 20000);
    info.latencyMs = Date.now() - t0;
    info.sample = String(content).replace(/\s+/g, ' ').slice(0, 120);
    info.ok = true;
    return info;
  } catch (e) {
    info.latencyMs = Date.now() - t0;
    info.ok = false;
    info.error = e.message;
    if (/401|403|invalid.*api.*key|Unauthorized/i.test(e.message)) {
      info.hint = 'key 不对或没权限：DashScope 的 key 要填 sk-xxx，并确认百炼控制台已开通该模型';
    } else if (/ECONNREFUSED|fetch failed/i.test(e.message)) {
      if (/127\.0\.0\.1:11434|localhost:11434/.test(String(llm.base))) {
        info.hint = '本机没有 ollama 在跑：要么 ollama serve，要么改用云端千问（选「千问·阿里云百炼」再填 sk- key）';
      } else {
        info.hint = '连不上端点：确认 base 写法（结尾带 /v1）、能否出网；国内直连 openai 通常需要代理';
      }
    } else if (/timeout|aborted|ETIMEDOUT/i.test(e.message)) {
      info.hint = '请求超时：该域名从本机大概率不可达（例如 openai），换 千问/DeepSeek，或配代理';
    } else if (/404/.test(e.message)) {
      info.hint = '路径或模型名不对：base 结尾不要漏 /v1，model 填控制台里的模型名';
    }
    return info;
  }
}

// 单题
async function ask(q, ctx = {}) {
  const { llm } = resolveConfig();
  const content = await chat([
    { role: 'system', content: SYSTEM },
    { role: 'user', content: buildUserPrompt(q, ctx) }
  ], llm);
  const obj = extractJSON(content);
  if (!obj) throw new Error('LLM 输出无法解析: ' + String(content).slice(0, 160));
  return {
    answer: obj.answer,
    confidence: typeof obj.confidence === 'number' ? obj.confidence : 0.5,
    reason: String(obj.reason || '').slice(0, 60)
  };
}

// 批量：一次 10~12 题，省 token；单题失败由 Solver 再补一次单题调用
async function askBatch(questions, ctx = {}) {
  const { llm } = resolveConfig();
  const payload = questions.map((q, i) => ({
    i,
    type: TYPE_NAME[q.type] || q.type,
    stem: q.stem,
    options: (q.options || []).map((o, k) => (o.key || String.fromCharCode(65 + k)) + '. ' + o.text),
    blanks: q.type === 'fill' ? (q.blanks || (q.inputs || []).length || 0) : 0
  }));
  const content = await chat([
    { role: 'system', content: SYSTEM },
    {
      role: 'user',
      content: (ctx.course ? '课程：' + ctx.course + '\n' : '') +
        '一次回答下列全部题目，严格输出 JSON 对象，且只输出该对象：\n' +
        '{"items":[{"i":0,"answer":["A"],"confidence":0.9}, ...]}\n' +
        '选择/判断题 answer 是选项字母数组；填空题 answer 是 "空1||空2" 字符串；简答题 answer 是文本。\n' +
        '多选题至少给两项。\n\n' +
        JSON.stringify(payload, null, 1)
    }
  ], llm);
  let arr = null;
  const obj = extractJSON(content);
  if (obj) {
    if (Array.isArray(obj.items)) arr = obj.items;
    else if (Array.isArray(obj.answers)) arr = obj.answers;
    else if (Array.isArray(obj.results)) arr = obj.results;
  }
  if (!arr) {
    const text = String(content).replace(/```(?:json)?/gi, '').trim();
    const s = text.indexOf('['), e = text.lastIndexOf(']');
    if (s >= 0 && e > s) arr = JSON.parse(text.slice(s, e + 1));
  }
  if (!arr) throw new Error('批量输出无法解析');
  const map = new Map(arr.map((x) => [Number(x.i), x]));
  return questions.map((q, i) => {
    const hit = map.get(i);
    if (!hit) return null;
    return { answer: hit.answer, confidence: Number(hit.confidence) || 0.5, reason: String(hit.reason || '') };
  });
}


// 逐项判定：用于「以上都对」类选项的二次校验
async function askJudgeOptions(question, cfgIn) {
  const cfg = cfgIn || resolveConfig();
  const opts = (question.options || []).map((o, i) => (o.key || String.fromCharCode(65 + i)) + '. ' + (o.text || ''));
  const prompt = [
    '请逐项判断下面每个选项本身是否正确（不要考虑「以上都对」这类选项）。',
    '题目：' + (question.stem || ''),
    opts.join('\n'),
    '只输出 JSON，形如 {"results":[{"key":"A","correct":true},{"key":"B","correct":false}],"reason":"简要依据"}',
    '要求：每个选项都要给出 correct 布尔值，不要遗漏。'
  ].join('\n');

  const body = {
    model: cfg.llm.model,
    temperature: 0,
    messages: [
      { role: 'system', content: '你是严谨的阅卷老师，逐项核对选项真伪，只输出 JSON。' },
      { role: 'user', content: prompt }
    ]
  };
  if (cfg.llm.jsonMode) {
    if (cfg.provider === 'qwen-ollama') body.format = 'json';
    else body.response_format = { type: 'json_object' };
  }
  if (/^qwen3/i.test(cfg.llm.model || '')) body.enable_thinking = false;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.llm.timeout || 60000);
  try {
    const res = await fetch(cfg.llm.base.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(cfg.llm.key ? { Authorization: 'Bearer ' + cfg.llm.key } : {})
      },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    const text = await res.text();
    if (!res.ok) return null;
    const json = JSON.parse(text);
    const content = json.choices && json.choices[0] && json.choices[0].message
      ? json.choices[0].message.content : '';
    const parsed = extractJSON(String(content).replace(/^\uFEFF/, ''));
    const list = parsed && Array.isArray(parsed.results) ? parsed.results : [];
    if (!list.length) return null;
    return list.map((r) => ({ key: String(r.key || '').toUpperCase(), correct: !!r.correct }));
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { ask, askBatch, askJudgeOptions, resolveConfig, saveConfig, check, buildUserPrompt, TYPE_NAME, PRESETS, CONFIG_FILE };
