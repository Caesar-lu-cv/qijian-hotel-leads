import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cleanText, normalizeCity, idOf, extractPhones, detectOpeningEvidence, stripHtml,
} from '../normalize.mjs';
import {
  SourceAuthError, fetchText, extractPageJson, walkObjects, looksLikeLoginWall,
} from './http.mjs';
import { refreshDianpingCookie, fetchDianpingHtmlWithBrowser } from '../dianping-session.mjs';
import { cursorPage, pageAdvance, attachCursor, stuckCheck } from '../cursor.mjs';

const HOTELISH = /酒店|宾馆|民宿|客栈|旅馆|旅社|招待所|度假村|公寓/;
const WALL_RE = /请登录|登录后查看|扫码登录|手机号登录|账号登录|请先登录|安全验证|滑块验证|人机验证|验证码|访问受限|访问异常|环境存在异常/;
/** 大众点评 PC 网页登录入口（支持 App 扫码 / 账号登录），不要用城市酒店页（会跳客户端下载页）。 */
export const DIANPING_LOGIN_URL = 'https://account.dianping.com/pclogin';
const DIANPING_OLD_HOTEL_URL_RE = /^https?:\/\/(?:www\.)?dianping\.com\/[a-z0-9-]+\/hotel\/?(?:[?#].*)?$/i;
const DIANPING_SEARCH_RE = /^https?:\/\/(?:www\.)?dianping\.com\/search\/keyword\/\d+\//i;

let cityPinyinCache = null;
/** 城市名 → 拼音路径（config/cn_city_pinyin.json，由省市表生成）。 */
export function dianpingCityPinyin(city) {
  const key = normalizeCity(city);
  if (!key) return '';
  if (!cityPinyinCache) {
    cityPinyinCache = new Map();
    try {
      const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'config', 'cn_city_pinyin.json');
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const [k, v] of Object.entries(raw.cities || raw)) cityPinyinCache.set(k, String(v));
    } catch { /* 缺映射表时回退到手填网址 */ }
  }
  return cityPinyinCache.get(key) || cityPinyinCache.get(cleanText(city)) || '';
}

/** 按城市自动生成大众点评城市酒店频道页，例如 郑州 → https://www.dianping.com/zhengzhou/hotel 。 */
export function buildDianpingCityUrl(city) {
  const py = dianpingCityPinyin(city);
  return py ? `https://www.dianping.com/${py}/hotel` : '';
}

export function buildDianpingSearchUrl({ cityId = '', keyword = '酒店', page = 1 } = {}) {
  const id = String(cityId || '').trim();
  if (!id) return '';
  const base = `https://www.dianping.com/search/keyword/${encodeURIComponent(id)}/0_${encodeURIComponent(cleanText(keyword) || '酒店')}`;
  return page > 1 ? `${base}/p${page}` : base;
}

export function parseDianpingCityId(html) {
  const m = String(html || '').match(/['"]?cityId['"]?\s*:\s*['"](\d{1,8})['"]/);
  return m ? m[1] : '';
}

function dianpingHeaders(referer = 'https://www.dianping.com/') {
  return {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
    Referer: referer,
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Dest': 'document',
  };
}

function mergeSetCookies(cookie, setCookies = []) {
  if (!Array.isArray(setCookies) || !setCookies.length) return cookie;
  const map = new Map();
  for (const part of String(cookie || '').split(';').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    if (i > 0) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  let changed = false;
  for (const header of setCookies) {
    const kv = String(header || '').split(';')[0];
    const i = kv.indexOf('=');
    if (i <= 0) continue;
    const k = kv.slice(0, i).trim(), v = kv.slice(i + 1).trim();
    if (!k) continue;
    if (map.get(k) !== v) { map.set(k, v); changed = true; }
  }
  return changed ? [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ') : cookie;
}

export async function resolveDianpingCityId({ city = '', cookie = '', fetchImpl = fetch, log = () => {}, browserFetch = null, chrome = '' } = {}) {
  const py = dianpingCityPinyin(city);
  if (!py) return '';
  const cityUrl = `https://www.dianping.com/${py}`;
  let text = '';
  let finalUrl = cityUrl;
  let httpErr = '';
  try {
    const res = await fetchText(cityUrl, {
      source: 'dianping', cookie, fetchImpl, headers: dianpingHeaders('https://www.dianping.com/'), wallCheck: false,
    });
    text = res.text; finalUrl = res.url || cityUrl;
  } catch (e) { httpErr = e.message; }
  let id = parseDianpingCityId(text);
  if (!id && typeof browserFetch === 'function') {
    log(`大众点评城市页 HTTP 未解析到 cityId，改用 Chrome 读取 ${cityUrl}…`);
    try {
      const b = await browserFetch({ url: cityUrl, cookie, city, chrome, log });
      text = String((b && b.html) || ''); finalUrl = (b && b.url) || cityUrl;
      id = parseDianpingCityId(text);
    } catch (e) { log(`Chrome 读取城市页失败：${e.message}`); }
  }
  if (id) return id;
  if (text && looksLikeLoginWall({ url: finalUrl, status: 200, text }).wall) {
    throw new SourceAuthError(
      '大众点评城市页要求登录或验证；请在面板点「打开官网登录」完成登录后再试',
      { code: 'AUTH_REQUIRED', url: finalUrl },
    );
  }
  log(`大众点评城市页未解析到 cityId（city=${city}，url=${finalUrl}，len=${text.length}${httpErr ? '，HTTP错误=' + httpErr : ''}）`);
  return '';
}

/** 配置了网址模板就替换 {city}，没配就按城市自动生成。 */
export function resolveDianpingUrl(template, city) {
  const tpl = cleanText(template || '');
  if (!tpl) return buildDianpingCityUrl(city);
  return tpl.split('{city}').join(encodeURIComponent(city || ''));
}

function resolveUrl(value, base = 'https://www.dianping.com/') {
  const s = cleanText(value);
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  try { return new URL(s, base).toString(); } catch { return ''; }
}

function textFrom(value) {
  if (Array.isArray(value)) return value.map(textFrom).filter(Boolean).join(' ');
  if (value && typeof value === 'object') return cleanText(value.name || value.value || value.title || '');
  return cleanText(value);
}

export function parseDianpingHtml(html, { city = '', province = '', now = new Date(), url = '' } = {}) {
  const text = String(html || '');
  const base = url || 'https://www.dianping.com/';
  const items = [];

  const scripts = extractPageJson(text);
  for (const json of scripts) {
    for (const o of walkObjects(json, (v) => {
      const name = v.shopName || v.shop_name || v.name || v.title;
      const id = v.shopId || v.shop_id || v.shopUuid || v.id || v.shopUrl || v.shopURL;
      return Boolean(name && id && (v.address || v.shopAddress || v.addressName || v.phone || v.tel || v.shopName));
    }, { max: 1000, maxDepth: 9 })) {
      const name = cleanText(o.shopName || o.shop_name || o.name || o.title || '');
      if (!name || name.length > 100 || !HOTELISH.test(name)) continue;
      const id = cleanText(o.shopId || o.shop_id || o.shopUuid || o.id || '');
      const addr = cleanText([
        o.cityName || o.city || '', o.districtName || o.regionName || o.areaName || '',
        o.address || o.shopAddress || o.addressName || o.shopAddr || '',
      ].filter(Boolean).join(' '));
      const itemUrl = resolveUrl(o.shopUrl || o.shopURL || o.url || o.detailUrl || '', base) ||
        (id ? `https://www.dianping.com/shop/${encodeURIComponent(id)}` : base);
      const snippet = cleanText([
        o.shopName || o.name, o.categoryName || o.category || o.mainCategoryName || '',
        o.reviewCount ? `${o.reviewCount}条评价` : '', o.avgPrice ? `人均${o.avgPrice}` : '',
        o.businessHours || '', o.recommend || o.description || '',
        Array.isArray(o.tags) ? o.tags.join(' ') : (o.tags || ''),
      ].filter(Boolean).join(' ')).slice(0, 400);
      items.push({
        name, id, city: cleanText(o.cityName || o.city || '') || city, province, address: addr,
        phones: extractPhones(o.phone, o.tel, o.telephone, o.shopPhone, o.address, snippet),
        url: itemUrl, snippet, now,
      });
    }
  }

  // HTML 卡片兜底：data-shop-id / data-shopuuid 或类名 shop-card。
  const cardRe = /<(?:div|li|section|article)\b([^>]*(?:data-(?:shop-id|shopid|shop-uuid)=["'][^"']+["']|class=["'][^"']*(?:shop-card|shop-item|shop-item-wrap)[^"']*["'])[^>]*)>([\s\S]{0,3000}?)<\/(?:div|li|section|article)>/gi;
  let m;
  while ((m = cardRe.exec(text))) {
    const attrs = m[1] || '';
    const block = m[2] || '';
    const idM = attrs.match(/data-(?:shop-id|shopid|shop-uuid)=["']([^"']+)["']/i);
    const nameM = attrs.match(/data-(?:shop-)?name=["']([^"']+)["']/i) ||
      block.match(/<(?:h[1-6]|a|span|div)\b[^>]*class=["'][^"']*(?:shop-name|shop-title|title|name)[^"']*["'][^>]*>([\s\S]*?)<\/(?:h[1-6]|a|span|div)>/i) ||
      block.match(/title=["']([^"']{2,80})["']/i);
    const name = cleanText(stripHtml(nameM ? nameM[1] : ''));
    if (!name || !HOTELISH.test(name)) continue;
    const addrM = block.match(/(?:地址|address)[^<]{0,8}[:：]?\s*([^<]{3,100})/i);
    const href = (block.match(/href=["']([^"']+)["']/) || [])[1] || '';
    const id = cleanText(idM ? idM[1] : '') || idOf('dianping', name);
    const link = resolveUrl(href, base) || `https://www.dianping.com/shop/${encodeURIComponent(id)}`;
    const plain = cleanText(stripHtml(block));
    items.push({
      name, id, city, province, address: cleanText(addrM ? addrM[1] : ''),
      phones: extractPhones(plain), url: link, snippet: plain.slice(0, 400), now,
    });
  }

  // 搜索关键词结果页卡片：<li><div class="pic"><a data-shopid=...><img title="酒店名"></a></div>
  // <div class="txt"><h4>名称</h4> ... <span class="tag">类型/商圈</span> ... 评价数/人均 ...
  const liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
  let lm;
  while ((lm = liRe.exec(text))) {
    const block = lm[1] || '';
    const idM = block.match(/data-shopid=["']([^"']+)["']/i);
    if (!idM) continue;
    const id = cleanText(idM[1]);
    const h4 = block.match(/<h4[^>]*>([\s\S]*?)<\/h4>/i);
    const imgTitle = block.match(/<img\b[^>]*title=["']([^"']+)["']/i);
    const name = cleanText(stripHtml((h4 && h4[1]) || (imgTitle && imgTitle[1]) || ''));
    if (!name || name.length > 120) continue;
    const tags = [...block.matchAll(/data-click-name="shop_tag_(?:cate|region)_click"[\s\S]{0,180}?<span class="tag[^"]*">([\s\S]*?)<\/span>/gi)]
      .map((x) => cleanText(stripHtml(x[1]))).filter(Boolean);
    const regionM = block.match(/data-click-name="shop_tag_region_click"[\s\S]{0,180}?<span class="tag[^"]*">([\s\S]*?)<\/span>/i);
    const region = cleanText(stripHtml(regionM ? regionM[1] : ''));
    const reviewM = block.match(/<b>(\d+)<\/b>\s*条评价/);
    const priceM = block.match(/人均\s*<b>\s*￥\s*([\d.]+)\s*<\/b>/);
    const starM = block.match(/\bstar_(\d+)\b/);
    const rating = starM && starM[1] ? `${Number(starM[1]) / 10}分` : '';
    const href = (block.match(/href=["']([^"']*\/shop\/[^"']+)["']/i) || [])[1] || '';
    const link = resolveUrl(href, base) || `https://www.dianping.com/shop/${encodeURIComponent(id)}`;
    const snippet = cleanText([
      name, ...tags, rating, reviewM ? `${reviewM[1]}条评价` : '',
      priceM ? `人均￥${priceM[1]}` : '', region,
    ].filter(Boolean).join(' ')).slice(0, 400);
    items.push({
      name, id, city, province,
      address: cleanText([city, region].filter(Boolean).join(' ')),
      phones: extractPhones(snippet), url: link, snippet, now,
    });
  }

  const seen = new Set();
  const obs = [];
  for (const it of items) {
    const key = `${it.name}|${it.address}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const snippet = it.snippet || '';
    obs.push({
      source: 'dianping',
      sourceItemId: `dianping:${it.id || idOf('dianping', it.name, it.address)}`,
      name: it.name.slice(0, 100),
      city: it.city || city,
      province,
      address: it.address.slice(0, 200),
      phones: it.phones || [],
      sourceUrl: it.url,
      publishedAt: '',
      observedAt: now.toISOString(),
      snippet,
      openingEvidence: detectOpeningEvidence(`${it.name} ${snippet}`, { now }),
      raw: { id: it.id },
    });
  }
  return obs;
}

export async function collectDianping({
  city = '', province = '', url = '', cookie = process.env.DIANPING_COOKIE || '',
  limit = 0, pages = 0, keyword = '酒店', keywords = null, fetchImpl = fetch, now = new Date(), log = () => {},
  pageDelayMs = 1000, refreshCookie = (fetchImpl === fetch ? refreshDianpingCookie : null),
  browserFetch = (fetchImpl === fetch ? fetchDianpingHtmlWithBrowser : null),
  onCookie = null, maxRefreshAttempts = 1, chrome = '',
  cursor = null, startPage = 0,
} = {}) {
  const initialCookie = cookie;
  let currentCookie = cookie;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let rawUrl = cleanText(url);
  // 兼容客户机旧配置里遗留的字符串：无协议头、// 开头、旧城市页（含 /{city}/hotel、/chengdu、/chengdu/hotel?x 等）。
  // 大众点评只有「关键词搜索页」是当前 PC 可用列表，其余旧地址都忽略并按所选城市自动搜索。
  if (rawUrl) {
    let s = rawUrl;
    if (s.startsWith('//')) s = `https:${s}`;
    else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && /^(?:[\w-]+\.)*dianping\.com(?:\/|$)/i.test(s)) s = `https://${s}`;
    let u = null;
    try { u = new URL(s.replace(/\{city\}/g, 'x')); } catch { /* */ }
    const isDianping = Boolean(u && /(^|\.)dianping\.com$/i.test(u.hostname));
    const isSearch = Boolean(u && /^\/search\/keyword\/\d+\/[^/]+\/?$/i.test(u.pathname));
    if (isDianping && isSearch && !/\{city\}/.test(s)) {
      rawUrl = s;
    } else {
      log(`检测到旧版/非搜索点评列表网址（${rawUrl}），已忽略并按所选城市自动搜索酒店列表`);
      rawUrl = '';
    }
  }
  let mode = 'search';
  let rawBaseUrl = rawUrl;
  let cityId = '';
  if (!rawUrl) {
    if (!city) {
      throw new Error('大众点评源需要城市名（自动搜索酒店列表）或 --dianping-url / DIANPING_URL（可粘贴目标城市搜索页地址）；可同时设置 DIANPING_COOKIE');
    }
    cityId = await resolveDianpingCityId({ city, cookie: currentCookie, fetchImpl, log, browserFetch, chrome });
    if (!cityId) {
      const py = dianpingCityPinyin(city);
      throw new Error(`大众点评未能获取「${city}」的城市编号（cityId）：已尝试打开城市页${py ? ' https://www.dianping.com/' + py : ''} 但未找到城市编号（可能被重定向验证/下载页或网络拦截）；请稍后重试，或在面板填写可访问的大众点评搜索页网址（--dianping-url）`);
    }
  } else {
    const m = rawUrl.match(/^(https?:\/\/(?:www\.)?dianping\.com\/search\/keyword\/(\d+)\/[^/?#]+)(?:\/p\d+)?(?:[?#].*)?$/i);
    rawBaseUrl = m ? m[1] : rawUrl.replace(/\/p\d+(?:[?#].*)?$/i, '');
    cityId = m ? m[2] : '';
  }
  // 关键词维度：一个关键词翻到底自动接着下一个（全部关键词跑完才回绕进入下一轮）；
  // 只传一个关键词时行为与旧版一致（页码型游标 page/round/exhausted/wrapped/stuckPage/skippedPage）。
  // 传了自定义列表网址时以该网址为准，不再轮换关键词。
  const rawKws = Array.isArray(keywords) && keywords.length ? keywords : [keyword || '酒店'];
  const kws = rawUrl ? [cleanText(rawKws[0]) || '酒店'] : [...new Set(rawKws.map((k) => cleanText(k) || '酒店'))];
  const multiKw = kws.length > 1;
  const cp = cursor && typeof cursor === 'object' ? cursor : {};
  const startKw = multiKw ? Math.min(Math.max(0, Math.floor(Number(cp.keywordIndex) || 0)), kws.length - 1) : 0;
  const { page: firstPage, round: startRound } = cursorPage(cursor, { page: startPage });
  const baseFor = (kw) => (rawUrl ? rawBaseUrl : buildDianpingSearchUrl({ cityId, keyword: kw, page: 1 }));
  log(`大众点评采集页：${baseFor(kws[startKw])}`);
  const all = [];
  const seen = new Set();
  let lastPage = firstPage - 1;
  let exhausted = false;
  let wrapped = false;
  let nextKw = startKw;
  let nextPage = firstPage;
  let nextRound = startRound;
  let blocked = null; // { k, page } 被拦截/请求失败的位置
  const buildCursor = () => {
    const nowIso = new Date().toISOString();
    if (blocked && !multiKw) {
      return pageAdvance({
        startPage: blocked.page, startRound, lastPage: blocked.page - 1, totalPage: 0, exhausted: false,
        blocked: blocked.page, prev: cp, now: nowIso,
      });
    }
    if (blocked) {
      const key = `k${blocked.k}:p${blocked.page}`;
      const st = stuckCheck(cp, key);
      const out = {
        version: 1, page: blocked.page, round: startRound, keywordIndex: blocked.k,
        lastPage, totalPage: 0, exhausted: false, wrapped: false, totalKeywords: kws.length, updatedAt: nowIso,
      };
      if (st.skip) { out.page = blocked.page + 1; out.skipped = true; out.skippedKey = key; }
      else { out.stuckKey = st.stuckKey; out.stuckCount = st.stuckCount; }
      return out;
    }
    const out = {
      version: 1, page: nextPage, round: nextRound, lastPage, totalPage: 0,
      exhausted: Boolean(exhausted), wrapped, updatedAt: nowIso,
    };
    if (multiKw) { out.keywordIndex = nextKw; out.totalKeywords = kws.length; }
    return out;
  };
  const finish = (arr, extra = {}) => {
    if (extra.blocked) blocked = extra.blocked;
    const out = limit > 0 ? arr.slice(0, limit) : arr;
    if (arr.partialFailure) out.partialFailure = arr.partialFailure;
    attachCursor(out, buildCursor());
    return out;
  };
  // pages = 单次最多翻多少页（0=不限 → 一次把所有关键词全部翻完 = 全城全量；>0 才会截断）
  let budgetLeft = pages > 0 ? pages : Infinity;
  let stopAll = false;
  outer:
  for (let idx = startKw; idx < kws.length; idx++) {
    const kw = kws[idx];
    const baseUrl = baseFor(kw);
    let page = idx === startKw ? firstPage : 1;
    for (;;) {
      const pageUrl = page > 1 ? `${baseUrl}/p${page}` : baseUrl;
      let res = null;
      let refreshTries = 0;
      let browserTries = 0;
      let lastErr = null;
      while (true) {
        lastErr = null;
        try {
          res = await fetchText(pageUrl, {
            source: 'dianping', cookie: currentCookie, fetchImpl,
            headers: dianpingHeaders(page > 1 ? baseUrl : 'https://www.dianping.com/'),
            wallCheck: true,
          });
          const merged = mergeSetCookies(currentCookie, res.setCookies);
          if (merged !== currentCookie) {
            currentCookie = merged;
            try { if (typeof onCookie === 'function') onCookie(merged); } catch { /* */ }
          }
          break;
        } catch (e) {
          lastErr = e;
          // HTTP 被拦截/重定向下载页时，先用真实 Chrome（带已保存 Cookie）读取页面兜底（适配客户机网络/反爬差异）
          if (typeof browserFetch === 'function' && browserTries < 1) {
            browserTries += 1;
            log(`大众点评第 ${page} 页 HTTP 被拦截（${e.message.slice(0, 80)}…），尝试用 Chrome 访问页面…`);
            try {
              const b = await browserFetch({ url: pageUrl, cookie: currentCookie || initialCookie, city, chrome, log });
              // b.cookie 是完整 Cookie 头，直接使用（若包含 dper 等登录字段）
              const fresh = b.cookie || currentCookie;
              if (fresh && fresh !== currentCookie) {
                currentCookie = fresh;
                try { if (typeof onCookie === 'function') onCookie(fresh); } catch { /* */ }
              }
              res = { text: String(b.html || ''), url: b.url || pageUrl, status: 200, setCookies: [] };
              lastErr = null;
              break;
            } catch (err) { log(`Chrome 读取第 ${page} 页失败：${err.message}`); }
          }
          if (e instanceof SourceAuthError && typeof refreshCookie === 'function' && refreshTries < maxRefreshAttempts) {
            refreshTries += 1;
            log(`大众点评第 ${page} 页被登录/验证/跳转拦截，正在刷新登录态后重试（${refreshTries}/${maxRefreshAttempts}）…`);
            try {
              const fresh = await refreshCookie({ cookie: currentCookie || initialCookie, city, log });
              if (fresh && fresh !== currentCookie) {
                currentCookie = fresh;
                try { if (typeof onCookie === 'function') onCookie(fresh); } catch { /* */ }
                continue;
              }
              log('大众点评登录态刷新未得到新的 Cookie');
            } catch (err) { log(`大众点评登录态刷新失败：${err.message}`); }
          }
          if (all.length) {
            all.partialFailure = `大众点评第 ${page} 页被登录/验证/跳转拦截（${(lastErr || e).message}），已保留前 ${all.length} 条已抓取酒店，稍后可重新启动继续采集`;
            log(all.partialFailure);
            return finish(all, { blocked: { k: idx, page } });
          }
          throw lastErr || e;
        }
      }
      let text = res.text;
      const finalUrl = res.url || pageUrl;
      let obs = parseDianpingHtml(text, { city, province, now, url: finalUrl });
      if (!obs.length && typeof browserFetch === 'function' && browserTries < 1) {
        browserTries += 1;
        log(`大众点评第 ${page} 页 HTTP 未解析到酒店，尝试用 Chrome 读取页面兜底…`);
        try {
          const b = await browserFetch({ url: pageUrl, cookie: currentCookie || initialCookie, city, chrome, log });
          if (b.cookie && b.cookie !== currentCookie) {
            currentCookie = b.cookie;
            try { if (typeof onCookie === 'function') onCookie(currentCookie); } catch { /* */ }
          }
          const html2 = String(b.html || '');
          const obs2 = parseDianpingHtml(html2, { city, province, now, url: b.url || finalUrl });
          if (obs2.length) { text = html2; obs = obs2; res.url = b.url || finalUrl; }
        } catch (err) { log(`Chrome 读取第 ${page} 页失败：${err.message}`); }
      }
      if (!obs.length) {
        const wall = looksLikeLoginWall({ url: finalUrl, status: res.status || 200, text });
        if (wall.wall || WALL_RE.test(text)) {
          const msg = '大众点评页面要求登录或验证码，或网址跳转到了下载/异常页面；请在面板点「打开官网登录」完成人工登录后再试（命令行可配置 DIANPING_COOKIE），或改用 --dianping-url 指向可访问的酒店搜索列表页';
          if (all.length) {
            all.partialFailure = `大众点评第 ${page} 页被登录/验证/跳转拦截（${msg}），已保留前 ${all.length} 条已抓取酒店，稍后可重新启动继续采集`;
            log(all.partialFailure);
            return finish(all, { blocked: { k: idx, page } });
          }
          throw new SourceAuthError(msg, { code: wall.kind === 'captcha' ? 'CAPTCHA_REQUIRED' : 'AUTH_REQUIRED', url: finalUrl });
        }
        if (page === 1) {
          const title = (String(text || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
          throw new Error(`大众点评页面未解析到酒店：请确认已完成登录（dper Cookie 有效）且页面能打开酒店列表；当前页面地址 ${finalUrl}，返回 ${String(text || '').length} 字节${title ? '，标题「' + cleanText(title).slice(0, 60) + '」' : ''}`);
        }
        // 翻到没有更多内容的页 → 当前关键词到底，接着下一个关键词
        budgetLeft -= 1;
        if (idx === kws.length - 1) {
          nextKw = 0; nextPage = 1; nextRound = startRound + 1; wrapped = true; exhausted = true; stopAll = true;
        } else { nextKw = idx + 1; nextPage = 1; }   // 当前关键词翻完接着下一个关键词（一次点击全部关键词跑全）
        break;
      }
      let added = 0;
      for (const o of obs) {
        if (seen.has(o.sourceItemId)) continue;
        seen.add(o.sourceItemId);
        all.push(o);
        added += 1;
      }
      lastPage = page;
      log(`大众点评「${city || ''}」${multiKw ? `「${kw}」` : ''}第 ${page} 页：返回 ${obs.length} 家，解析 ${obs.length} 家（累计 ${all.length}）`);
      const hasNext = mode === 'search' && (new RegExp(`/p${page + 1}(?=[\"'?#/]|$)`).test(text) || /class=["'][^"']*next[^"']*["'][^>]*>\s*下一页/.test(text));
      budgetLeft -= 1;
      const keywordEnd = added === 0 || !hasNext || page > 2000;
      if (keywordEnd) {
        // 当前关键词翻到底 → 推进到下一个关键词第 1 页；最后一个关键词翻完才回绕到第 1 个词、round+1
        if (idx === kws.length - 1) {
          nextKw = 0; nextPage = 1; nextRound = startRound + 1; wrapped = true; exhausted = true; stopAll = true;
          break;
        }
        nextKw = idx + 1; nextPage = 1;   // 当前关键词翻完接着下一个关键词（一次点击全部关键词跑全）
        break;
      }
      nextKw = idx; nextPage = page + 1;
      if (limit > 0 && all.length >= limit) { stopAll = true; break; }
      if (budgetLeft <= 0) { stopAll = true; break; }
      page += 1;
      if (pageDelayMs > 0) await sleep(pageDelayMs + Math.floor(Math.random() * Math.max(1, Math.round(pageDelayMs * 0.4))));
    }
    if (stopAll) break outer;
    if (budgetLeft <= 0) break;
  }
  return finish(all);
}

export default {
  DIANPING_LOGIN_URL, parseDianpingHtml, collectDianping, dianpingCityPinyin, buildDianpingCityUrl,
  resolveDianpingUrl, buildDianpingSearchUrl, parseDianpingCityId, resolveDianpingCityId,
};
