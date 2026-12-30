import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function nfkc(v) {
  return String(v == null ? '' : v).normalize('NFKC');
}

export function cleanText(v) {
  return nfkc(v).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

export function normalizeCity(v) {
  return cleanText(v).replace(/(?:特别行政区|自治州|地区|市)$/g, '').trim();
}

export function normalizeProvince(v) {
  return cleanText(v).replace(/(?:壮族自治区|回族自治区|维吾尔自治区|自治区|特别行政区|省|市)$/g, '').trim();
}

let CITY_PROVINCE_MAP = null;
function cityProvinceMap() {
  if (CITY_PROVINCE_MAP) return CITY_PROVINCE_MAP;
  const map = new Map();
  try {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'config', 'cn_cities.json');
    const arr = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const it of arr) {
      const c = normalizeCity(it.name);
      const p = normalizeProvince(it.province);
      if (c && p && !map.has(c)) map.set(c, p);
    }
  } catch { /* 缺少城市表时不做省份推断 */ }
  CITY_PROVINCE_MAP = map;
  return map;
}

/** 观察数据缺省省份时，按城市名回退到所属省份（用于跨轮次/名单缺城市比对）。 */
export function inferProvince(city) {
  return cityProvinceMap().get(normalizeCity(city)) || '';
}

const LEGAL_SUFFIXES = [
  '有限责任公司', '股份有限公司', '分公司', '有限公司', '公司',
];

/**
 * 归一化酒店/项目名，用于跨来源查重。
 * 门店级口径：保留分店名（括号内外统一写法），去除城市前缀/分店里的城市名，
 * 归一品牌英文别名、连锁字样、有限公司后缀与标点，避免同城不同分店互相折叠。
 */
export function normalizeNameKey(name, city = '') {
  let s = cleanText(name).toLowerCase();
  if (!s) return '';
  for (let i = 0; i < 3; i++) {
    const before = s;
    for (const suffix of LEGAL_SUFFIXES) {
      if (s.endsWith(suffix) && s.length > suffix.length) s = s.slice(0, -suffix.length);
    }
    if (s === before) break;
  }
  // 亚朵酒店管理有限公司 → 亚朵酒店（保留“酒店”，只去掉“管理”）
  if (s.length > 2 && s.endsWith('管理')) s = s.slice(0, -2);
  // 连锁字样归一：7天连锁酒店 → 7天酒店
  s = s.replace(new RegExp(`连锁(${HOTEL_WORDS})`, 'g'), '$1');
  // 括号统一为分店内容：纯英文/数字别名（如 ATOUR、Holiday Inn）忽略；
  // 含分店/城市信息的括号内容保留下来（如 (郑州东站店) → 郑州东站店）
  s = s.replace(/[（(]([^）)]*)[）)]/g, (m, inner) => {
    const t = cleanText(inner).toLowerCase();
    if (!t) return '';
    if (/^[a-z0-9\s.&'\-·]+$/.test(t)) return '';
    return t;
  });
  const c = normalizeCity(city).toLowerCase();
  // 整体前导城市名：仅当去掉城市后仍保留品牌主体才剥离，避免“郑州大酒店”→“大酒店”
  if (c && s.startsWith(c)) {
    const rest = s.slice(c.length).replace(/^市/, '');
    if (hasBrandCore(rest) || (rest && !HOTEL_WORD_RE.test(rest))) s = rest;
  }
  // 分出品牌主体与其后的分店名（括号已在上面展开成同样的后缀写法）
  const m = s.match(new RegExp(`^(.*?)(${HOTEL_WORDS})(.*)$`));
  let brandPart = s;
  let branch = '';
  if (m) {
    brandPart = m[1] + m[2];
    branch = m[3] || '';
  }
  branch = branch.replace(LEADING_SEP_RE, '');
  if (c && branch.startsWith(c)) branch = branch.slice(c.length).replace(/^市/, '');
  return (brandPart + branch).replace(PUNCT_RE, '');
}

const PUNCT_RE = /[\s·・•\-—_/\\|,，.。:：;；'"“”‘’`~!！?？&＆()（）【】\[\]{}<>《》「」『』]+/g;
const LEADING_SEP_RE = /^[\s·・•\-—_/\\|,，.。:：;；'"“”‘’`~!！?？&＆()（）【】\[\]{}<>《》「」『』]+/;

function hasBrandCore(s) {
  const m = String(s).match(new RegExp(`^(.*?)(${HOTEL_WORDS})`));
  if (!m) return false;
  return m[1].replace(PUNCT_RE, '').length >= 2;
}

const HOTEL_WORDS = '酒店管理|酒店|宾馆|饭店|民宿|客栈|公寓|旅社|招待所|度假村';
const HOTEL_WORD_RE = new RegExp(HOTEL_WORDS);

export function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function cityKey(city, province) {
  return `${normalizeProvince(province)}|${normalizeCity(city)}`;
}

export function dedupeKey(name, city, province) {
  const place = normalizeCity(city) || normalizeProvince(province);
  return `${place}|${normalizeNameKey(name, city)}`;
}

/**
 * 检索比对用的候选键（按优先级）：
 * 1) 城市+门店级名称（或省份/空范围回退）；
 * 2) 有城市时追加省级回退，兼容名单只填省、城市留空的旧线索（同时尝试带/不带城市前缀的名称归一）。
 */
export function dedupeKeys(name, city, province) {
  const cityN = normalizeCity(city);
  const provN = normalizeProvince(province) || inferProvince(cityN);
  const out = [];
  const add = (k) => { if (k && !out.includes(k)) out.push(k); };
  if (cityN) {
    add(`${cityN}|${normalizeNameKey(name, cityN)}`);
    if (provN) {
      add(`${provN}|${normalizeNameKey(name, cityN)}`);
      add(`${provN}|${normalizeNameKey(name, '')}`);
    }
  } else if (provN) {
    add(`${provN}|${normalizeNameKey(name, '')}`);
  } else {
    add(`|${normalizeNameKey(name, '')}`);
  }
  return out;
}

export function idOf(prefix, ...parts) {
  const h = crypto.createHash('sha1').update(parts.map((x) => String(x ?? '')).join('\u0001')).digest('hex');
  return `${prefix}_${h.slice(0, 20)}`;
}

export function uniqueStrings(arr) {
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const v = cleanText(item);
    if (!v) continue;
    const k = v.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out;
}

export function phonesFrom(value) {
  if(value==null)return []
  if(Array.isArray(value))return uniqueStrings(value.flatMap(phonesFrom))
  const text=cleanText(value).replace(/[‐‑‒–—−]/g,'-')
  const result=[]
  const re=/(?<!\d)(?:(?:(?:\+86|0086)[ -]*(?:\(0\)[ -]*)?\(?0?|(?:\(0|0))(?:10|2[0-57-9]|[3-9]\d{2})\)?[ -]*\d{3,4}[ -]?\d{4}|(?:(?:\+86|0086)[ -]*)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}|[48]00[ -]?\d{3}[ -]?\d{4})(?!\d)/g
  for(const m of text.matchAll(re)){
    const d=m[0].replace(/^(?:\+86|0086)/,'').replace(/\D/g,'')
    if(/^1[3-9]\d{9}$/.test(d)){result.push(d);continue}
    if(/^[48]00\d{7}$/.test(d)){result.push(d.slice(0,3)+'-'+d.slice(3,6)+'-'+d.slice(6));continue}
    const n=d.replace(/^0/,'')
    const area=/^(10|2[0-57-9])/.test(n)?2:3
    if([7,8].includes(n.length-area))result.push('0'+n.slice(0,area)+'-'+n.slice(area))
  }
  return uniqueStrings(result)
}
export function extractPhones(...texts) {
  return uniqueStrings(texts.flatMap((t) => phonesFrom(t)));
}

const HOTEL_WORD = '(?:酒店|宾馆|饭店|民宿|度假村|公寓|客栈|旅社|招待所|酒店管理)';
const OPENING_RE = /(新开业|新店开业|盛大开业|正式开业|正式营业|试营业|开业筹备|开业准备|开业在即|即将开业|开门迎客|新店启幕|焕新开业|投入运营|开业)/;
const STRONG_OPEN_RE = /(新开业|新店开业|盛大开业|正式开业|正式营业|开门迎客|新店启幕|焕新开业|投入运营)/;
const UPCOMING_RE = /(预计|即将|将于|拟于|计划|筹备|在建|待开业|试营业|开业在即|即将开业)/;

export function currentYear(now = new Date()) {
  return Number(now.getFullYear ? now.getFullYear() : String(now).slice(0, 4));
}

export function parseOpeningDate(text) {
  const s = cleanText(text);
  const m = s.match(/(20\d{2})\s*(?:年|[./-])\s*(?:(1[0-2]|0?[1-9])(?:\s*(?:月|[./-]))?)?/);
  if (!m) return null;
  return { year: Number(m[1]), month: m[2] ? Number(m[2]) : 0, raw: m[0] };
}

/**
 * 把“开业证据”拆成可区分的阶段，避免把未来日期或筹备/试营业误当成已开业。
 * status: opened（近 13 个月内/当月已开业）| upcoming（未来或筹备/试营业）| signal（无日期的泛开业信号）| unknown
 */
export function classifyOpening(text = '', { now = new Date(), explicitDate = '' } = {}) {
  const s = cleanText(text);
  const d = cleanText(explicitDate);
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowY = nowDate.getFullYear();
  const nowM = nowDate.getMonth() + 1;
  const dateSource = d || s;
  const date = parseOpeningDate(dateSource);
  const cue = OPENING_RE.test(s) || /开业|营业|启幕|迎客/.test(s) || Boolean(d);
  if (date) {
    // 文本里出现年份但没有任何开业语义时，不当成开业证据。
    if (!d && !cue) return { status: 'unknown', evidence: '', score: 0, date };
    const diff = (nowY - date.year) * 12 + (nowM - (date.month || nowM));
    const inWindow = date.month ? diff >= 0 && diff <= 13 : date.year >= nowY - 1 && date.year <= nowY;
    if (diff < 0) {
      return { status: 'upcoming', evidence: `开业时间：${cleanText(dateSource).slice(0, 120)}`, score: 40, date };
    }
    if (inWindow) {
      return { status: 'opened', evidence: d ? `开业时间：${d.slice(0, 120)}` : s.slice(0, 120), score: 100, date };
    }
    return { status: 'unknown', evidence: '', score: 0, date };
  }
  const m = s.match(OPENING_RE);
  if (!m) return { status: 'unknown', evidence: '', score: 0, date: null };
  const start = Math.max(0, (m.index || 0) - 16);
  const snippet = s.slice(start, Math.min(s.length, (m.index || 0) + 48));
  if (UPCOMING_RE.test(s) && !STRONG_OPEN_RE.test(s)) {
    return { status: 'upcoming', evidence: snippet, score: 40, date: null };
  }
  if (STRONG_OPEN_RE.test(s)) {
    return { status: 'opened', evidence: snippet, score: 75, date: null };
  }
  // “即将开业/开业筹备”等已被上方识别；剩下的泛“开业”没有时间也没有强语义，只当信号。
  if (UPCOMING_RE.test(s)) return { status: 'upcoming', evidence: snippet, score: 40, date: null };
  return { status: 'signal', evidence: snippet, score: 50, date: null };
}

export function detectOpeningEvidence(text, { now = new Date(), explicitDate = '' } = {}) {
  const r = classifyOpening(text, { now, explicitDate });
  return r.status === 'unknown' ? '' : r.evidence;
}

export function openingCandidateFromDate(dateText, now = new Date()) {
  const r = classifyOpening('', { now, explicitDate: dateText });
  return r.status === 'opened' ? r.evidence : '';
}

export function extractHotelName(title, city = '') {
  let s = cleanText(title)
    .replace(/^[\s【\[]*(?:独家|重磅|快讯|突发|最新|刚刚|官宣|喜讯|热烈祝贺|祝贺)[\s】\]]*/g, '')
    .replace(/\s[-–—_|]\s?[^-–—_|]{2,24}$/g, '')
    .trim();
  if (!s) return '';
  const segments = s.split(/[，。！？；：、「」《》|｜\n]/).map((x) => x.trim()).filter(Boolean);
  const candidates = [];
  for (const seg of segments) {
    const cleaned = seg
      .replace(/^(?:位于|落户|落地|扎根|入驻|在|由|随着|近日|日前|据悉|记者获悉|记者了解到|据报道)[^，。]{0,6}/g, '')
      .replace(/^(?:全国|华中|河南|郑州|首家|首个|又一|一家|全新|高端|国际|五星级|四星级|连锁)[^，。]{0,4}/g, (m) => m)
      .trim();
    for (const m of cleaned.matchAll(new RegExp(`[\\u4e00-\\u9fa5A-Za-z0-9·&]{2,26}${HOTEL_WORD}(?:[（(][^）)]{1,14}[）)])?`, 'gu'))) {
      let name = m[0];
      name = name.replace(/^(?:记者获悉|据悉|据报道|近日|日前|位于|落户|落地|在|由|随着)/, '');
      if (name.length >= 4) candidates.push(name);
    }
  }
  if (candidates.length) {
    candidates.sort((a, b) => b.length - a.length);
    return candidates[0].slice(0, 60);
  }
  const fallback = s
    .replace(/(?:盛大开业|正式开业|新开业|试营业|即将开业|开业筹备|开业在即|正式营业|开门迎客|全新启幕|焕新开业|开业)/g, '')
    .replace(/[【】\[\]“”"']/g, '')
    .trim();
  return (fallback || s).slice(0, 60);
}

export function stripHtml(v) {
  return cleanText(nfkc(v)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

export function todayIso(now = new Date()) {
  return now.toISOString();
}
