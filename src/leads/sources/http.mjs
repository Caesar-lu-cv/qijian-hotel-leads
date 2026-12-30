/**
 * 来源适配器公共工具：带 Cookie 的请求、登录墙识别、页面内嵌 JSON 提取。
 * 目标不是绕过登录，而是把「需要登录/验证码」显式报告出来，避免把空页当成 0 条正常结果。
 */

export class SourceAuthError extends Error {
  constructor(message, { code = 'AUTH_REQUIRED', status = 0, url = '' } = {}) {
    super(message);
    this.name = 'SourceAuthError';
    this.code = code;
    this.status = status;
    this.url = url;
  }
}

export function cookieHeader(cookie) {
  if (!cookie) return '';
  if (Array.isArray(cookie)) {
    return cookie.map((c) => (typeof c === 'string' ? c : `${c.name}=${c.value}`)).join('; ');
  }
  const s = String(cookie).trim();
  if (s.startsWith('[')) {
    try {
      return cookieHeader(JSON.parse(s));
    } catch { /* 不是 JSON 就按字符串处理 */ }
  }
  return s.replace(/^cookie:\s*/i, '');
}

const SOURCE_NAMES = {
  boss: 'BOSS 直聘', fliggy: '飞猪', dianping: '大众点评', news: '新闻', osm: 'OSM', amap: '高德', ctrip: '携程',
};
export function sourceDisplayName(source) {
  return SOURCE_NAMES[String(source || '').toLowerCase()] || String(source || '来源');
}

export function looksLikeLoginWall({ url = '', status = 0, text = '' } = {}) {
  const u = String(url).toLowerCase();
  const t = String(text).slice(0, 12000);
  if (status === 401 || status === 403 || status === 429) return { wall: true, kind: 'blocked', reason: `HTTP ${status}` };
  if (/(login|passport|signin|sign-in|account\/security|verify|captcha|punish)/.test(u) &&
      !/hotels?\/(list|search|city)/.test(u)) {
    return { wall: true, kind: 'login', reason: '跳转到登录/验证页面' };
  }
  if (/app-m-user-growth|noshop|download\/|\/app\/app-/.test(u)) {
    return { wall: true, kind: 'blocked', reason: '页面被重定向到下载页或异常页面' };
  }
  if (/(请登录|登录后查看|扫码登录|手机号登录|账号登录|请先登录|安全验证|滑块验证|人机验证|验证码|访问受限|访问异常|环境存在异常|客户端官方下载|扫码下载|下载客户端|APP最新版|打开APP查看)/.test(t)) {
    return { wall: true, kind: 'captcha', reason: '页面要求登录或验证' };
  }
  return { wall: false, kind: '', reason: '' };
}

export function assertNotWall({ url = '', status = 200, text = '', source = '来源' } = {}) {
  const hit = looksLikeLoginWall({ url, status, text });
  if (hit.wall) {
    const env = source === 'boss' ? 'BOSS_COOKIE' : source === 'fliggy' ? 'FLIGGY_COOKIE' : source === 'dianping' ? 'DIANPING_COOKIE' : 'COOKIE';
    throw new SourceAuthError(
      `${sourceDisplayName(source)} ${hit.reason}（${text ? String(text).slice(0, 120).replace(/\s+/g, ' ') : 'HTTP ' + status}）；` +
      `请在面板点「打开官网登录」完成人工登录后再试（命令行可配置 ${env}），或改用 --${source}-url 提供可访问的页面`,
      { code: hit.kind === 'captcha' ? 'CAPTCHA_REQUIRED' : 'AUTH_REQUIRED', status, url },
    );
  }
}

export async function fetchText(url, {
  fetchImpl = fetch, cookie = '', headers = {}, timeoutMs = 0, source = '来源', wallCheck = true,
} = {}) {
  const h = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
    'Accept': 'text/html,application/xhtml+xml,application/json,text/plain,*/*',
    ...headers,
  };
  const c = cookieHeader(cookie);
  if (c) h.Cookie = c;
  let r;
  try {
    const init = { headers: h, redirect: 'follow' };
    if (timeoutMs > 0) init.signal = AbortSignal.timeout(timeoutMs);
    r = await fetchImpl(url, init);
  } catch (e) {
    const msg = String((e && e.message) || e || '');
    if ((e && (e.name === 'TimeoutError' || e.name === 'AbortError')) || /aborted|timeout|timed out/i.test(msg)) {
      const limit = timeoutMs > 0 ? `（${Math.round(timeoutMs / 1000)} 秒）` : '';
      throw new Error(`${sourceDisplayName(source)} 请求超时${limit}，请检查网络/代理或稍后重试`);
    }
    throw e;
  }
  const text = await r.text();
  if (wallCheck !== false) assertNotWall({ url: r.url || url, status: r.status, text, source });
  if (!r.ok) {
    throw new Error(`${source} HTTP ${r.status}：${text.slice(0, 120).replace(/\s+/g, ' ')}`);
  }
  const setCookies = typeof r.headers?.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
  return { text, status: r.status, url: r.url || url, setCookies };
}

export async function fetchJson(url, opts = {}) {
  const wallCheck = opts.wallCheck !== false;
  const res = await fetchText(url, { ...opts, wallCheck, headers: { Accept: 'application/json,text/plain,*/*', ...(opts.headers || {}) } });
  try { return { ...res, json: JSON.parse(res.text) }; } catch (e) {
    if (!wallCheck) assertNotWall({ url: res.url || url, status: res.status, text: res.text, source: opts.source || '来源' });
    throw new Error(`${opts.source || '来源'} 返回非 JSON 内容：${e.message}`);
  }
}

/** 从 script 中提取 JSON 赋值：window.__INITIAL_STATE__ = {...}; */
export function extractAssignedJson(html) {
  const out = [];
  const re = /(?:window\.)?(?:__INITIAL_STATE__|__INITIAL_DATA__|__NEXT_DATA__|__NUXT__|__DATA__)\s*=\s*/g;
  let m;
  while ((m = re.exec(html))) {
    const start = html.indexOf('{', m.index + m[0].length);
    if (start < 0) continue;
    const end = findBalancedObject(html, start);
    if (end < 0) continue;
    const text = html.slice(start, end + 1)
      .replace(/undefined/g, 'null')
      .replace(/,\s*([}\]])/g, '$1');
    try { out.push(JSON.parse(text)); } catch { /* 忽略无法解析的脚本 */ }
  }
  return out;
}

function findBalancedObject(text, start) {
  const open = text[start];
  const close = open === '{' ? '}' : open === '[' ? ']' : '';
  if (!close) return -1;
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 提取页面里所有可能承载数据的 JSON：ld+json、application/json、JS 赋值。 */
export function extractPageJson(html) {
  const out = [...extractAssignedJson(html)];
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = scriptRe.exec(html))) {
    const attrs = m[1] || '';
    const body = (m[2] || '').trim();
    if (!body) continue;
    if (!/type\s*=\s*["']?(application\/(ld\+json|json)|application\/json)/i.test(attrs) &&
        !/^\s*[\[{]/.test(body)) continue;
    try { out.push(JSON.parse(body)); } catch { /* 忽略 */ }
  }
  return out;
}

/** 深度遍历对象，收集满足条件的对象（防止循环和超大页面拖慢）。 */
export function walkObjects(value, predicate, { max = 2000, maxDepth = 8 } = {}) {
  const out = [];
  const seen = new Set();
  let visited = 0;
  const walk = (v, depth) => {
    if (!v || typeof v !== 'object' || depth > maxDepth || visited > 50000 || out.length >= max) return;
    if (seen.has(v)) return;
    seen.add(v);
    visited++;
    if (!Array.isArray(v) && predicate(v)) out.push(v);
    const values = Array.isArray(v) ? v : Object.values(v);
    for (const x of values) walk(x, depth + 1);
  };
  walk(value, 0);
  return out;
}

export function stripTags(s) {
  return String(s == null ? '' : s)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

export default {
  SourceAuthError, cookieHeader, looksLikeLoginWall, assertNotWall, fetchText, fetchJson,
  extractAssignedJson, extractPageJson, walkObjects, stripTags,
};
