import fs from 'node:fs';
import {
  cleanText, idOf, extractPhones, detectOpeningEvidence, stripHtml,
} from '../normalize.mjs';
import {
  SourceAuthError, fetchText, extractPageJson, walkObjects, looksLikeLoginWall, assertNotWall,
} from './http.mjs';
import { refreshFliggyCookie } from '../fliggy-session.mjs';
import { cursorPage, pageAdvance, attachCursor } from '../cursor.mjs';

// 飞猪酒店频道入口（旧地址 https://www.fliggy.com/hotels/ 已超时，这里用实际可访问的频道页）
export const FLIGGY_DEFAULT_URL = 'https://www.fliggy.com/jiudian/';
export const FLIGGY_LIST_URL = 'https://hotel.fliggy.com/hotel_list3.htm';
export const FLIGGY_AJAX_URL = 'https://hotel.fliggy.com/ajax/hotelList.htm';
const FLIGGY_ADCODE_FILE = new URL('../../../config/cn_adcodes.json', import.meta.url);
const HOTELISH = /酒店|宾馆|民宿|客栈|旅馆|旅社|招待所|度假村|公寓|度假|hotel|inn|resort/i;
const WALL_RE = /login\.taobao\.com|login\.m\.taobao\.com|passport\.taobao\.com|_____tmd_____|punish|x5sec|请登录|扫码登录|账号登录|安全验证|人机验证|验证码|访问受限|访问异常/i;

let adcodeCache = null;
export function loadFliggyAdcodes() {
  if (adcodeCache) return adcodeCache;
  const map = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(FLIGGY_ADCODE_FILE, 'utf8'));
    for (const [name, info] of Object.entries((raw && raw.cities) || {})) {
      const code = cleanText(info && (info.code || info));
      if (/^\d{4,9}$/.test(code)) map.set(name, code);
    }
  } catch { /* 文件损坏时返回空表，由调用方给出显式错误 */ }
  adcodeCache = map;
  return map;
}

/** 城市名 → 飞猪酒店列表 city 参数（中国行政区划 adcode，如 郑州 → 410100）。 */
export function fliggyCityCode(city = '') {
  const key = cleanText(city).replace(/(?:市|特别行政区)$/g, '');
  if (!key) return '';
  return loadFliggyAdcodes().get(key) || '';
}

export function buildFliggyListUrl({ city = '', cityCode = '' } = {}) {
  const code = cleanText(cityCode) || fliggyCityCode(city);
  return code ? `${FLIGGY_LIST_URL}?city=${encodeURIComponent(code)}` : '';
}

export function isFliggyGenericUrl(value = '') {
  try {
    const s = cleanText(value);
    if (!s) return true;
    const u = new URL(s.replace(/\{city\}/g, 'x'));
    if (!/(^|\.)fliggy\.com$/i.test(u.hostname)) return false;
    return /^\/(?:jiudian|hotels?)?\/?$/i.test(u.pathname) || u.pathname === '';
  } catch { return false; }
}

function resolveFliggyUrl(value, base = 'https://www.fliggy.com/') {
  const s = cleanText(value);
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  try { return new URL(s, base).toString(); } catch { return ''; }
}

/**
 * 把面板保存的列表网址解析成实际抓取目标：
 * - 默认/通用频道页（含旧配置里保存的 /jiudian/）→ hotel.fliggy.com/ajax/hotelList.htm，按城市 adcode 取数
 * - hotel_list3.htm 或 ajax/hotelList.htm → 同上（city 用当前所选城市 adcode 覆盖，避免串城市）
 * - 其他自定义 fliggy.com 页面 → 保留 HTML 解析路径
 */
export function resolveFliggyTarget({ url = '', city = '', cityCode = '', page = 1 } = {}) {
  const raw = cleanText(url) || FLIGGY_DEFAULT_URL;
  const adcode = cleanText(cityCode) || fliggyCityCode(city);
  const replaced = raw.replace(/\{city\}/g, encodeURIComponent(adcode || city || ''));
  let parsed;
  try { parsed = new URL(replaced); } catch { throw new Error('飞猪列表网址格式不正确：' + raw); }
  const generic = isFliggyGenericUrl(replaced);
  const canonical = /(^|\.)hotel\.fliggy\.com$/i.test(parsed.hostname) &&
    /^\/(?:hotel_list3\.htm|ajax\/hotelList\.htm)$/i.test(parsed.pathname);
  if (!generic && !canonical) {
    return { mode: 'html', url: parsed.toString(), cityCode: adcode || parsed.searchParams.get('city') || '' };
  }
  const code = adcode || (/^\d{4,9}$/.test(String(parsed.searchParams.get('city') || '')) ? parsed.searchParams.get('city') : '');
  if (!code) {
    throw new Error(`飞猪酒店列表需要城市编码：找不到「${city || '(未填城市)'}」的 adcode；请检查城市名，或改用 --fliggy-url 填写带 city 参数的酒店列表网址`);
  }
  const api = new URL(FLIGGY_AJAX_URL);
  // 保留用户 URL 里的日期/筛选参数，去掉分页和 JSONP 回调后由循环统一控制
  for (const [k, v] of parsed.searchParams.entries()) {
    if (['city', 'page', 'currentPage', 'offset', 'pageSize', 'callback', '_'].includes(k)) continue;
    if (v) api.searchParams.set(k, v);
  }
  api.searchParams.set('city', code);
  // 飞猪 ajax/hotelList.htm 的分页参数是 currentPage（page 会被忽略，永远返回第 1 页）
  api.searchParams.set('currentPage', String(page));
  return {
    mode: 'api', apiUrl: api.toString(), cityCode: code,
    listUrl: `${FLIGGY_LIST_URL}?city=${encodeURIComponent(code)}`, rawUrl: parsed.toString(),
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

function parseJsonp(text) {
  const s = String(text || '').trim();
  try { return JSON.parse(s); } catch { /* 尝试剥 JSONP */ }
  const m = s.match(/^[\w$.]+\s*\(([\s\S]*)\)\s*;?$/);
  if (m) return JSON.parse(m[1]);
  return null;
}

/** 解析飞猪 ajax/hotelList.htm 的 JSON 响应。 */
export function parseFliggyJson(json, { city = '', province = '', now = new Date(), url = '' } = {}) {
  const code = Number(json && json.code);
  if (!json || (code !== 200 && code !== 0)) {
    const message = cleanText(json && (json.msg || json.message || json.errorMsg || ''));
    if (code === 401 || code === 302 || /登录|验证|punish|异常|受限/i.test(message)) {
      throw new SourceAuthError(
        `飞猪酒店接口要求登录或验证（code=${json && json.code}，${message || '无消息'}）；请在面板点「打开官网登录」完成登录后再试`,
        { code: 'AUTH_REQUIRED', url },
      );
    }
    throw new Error(`飞猪酒店接口返回错误 code=${json && json.code}：${message || 'unknown'}`);
  }
  const hotels = Array.isArray(json.hotelList) ? json.hotelList : [];
  const out = [];
  for (const h of hotels) {
    if (!h || typeof h !== 'object') continue;
    const name = cleanText(h.name || h.hotelName || h.hotel_name || '');
    const id = cleanText(h.shid || h.hotelId || h.hotel_id || h.id || '');
    if (!name || !id) continue;
    const level = h.level && typeof h.level === 'object' ? h.level : {};
    const areas = Array.isArray(h.businessAreaList) ? h.businessAreaList.map((a) => a && a.name).filter(Boolean) : [];
    const services = Array.isArray(h.service) ? h.service.map((s) => s && s.text).filter(Boolean) : [];
    const price = cleanText(h.priceDesp || (h.priceWithoutTax && h.priceWithoutTax.amount) || '');
    const rating = cleanText([h.rateScore ? `${h.rateScore}分` : '', h.rateNum ? `${h.rateNum}条评价` : ''].filter(Boolean).join(' '));
    const snippet = cleanText([
      name, level.star ? `${level.star}星` : level.desc || '', rating,
      ...areas, price ? `参考价¥${price}` : '', ...services,
    ].filter(Boolean).join(' ')).slice(0, 400);
    const cityName = cleanText(h.cityName || city).replace(/(?:市|特别行政区)$/g, '') || city;
    out.push({
      source: 'fliggy',
      sourceItemId: `fliggy:${id}`,
      name: name.slice(0, 100),
      city: cityName,
      province,
      address: cleanText(h.address || '').slice(0, 200),
      phones: extractPhones(h.phone, h.tel, h.telephone, h.contactPhone, snippet),
      sourceUrl: `https://hotel.fliggy.com/hotel_detail.htm?hotelId=${encodeURIComponent(id)}`,
      publishedAt: '',
      observedAt: now.toISOString(),
      snippet,
      openingEvidence: detectOpeningEvidence(`${name} ${snippet}`, { now }),
      raw: {
        id, shid: h.shid, level, priceDesp: h.priceDesp, rateScore: h.rateScore,
        businessAreas: areas,
      },
    });
  }
  return out;
}

export function fliggyPageMeta(json) {
  const q = (json && json.query) || {};
  const hotels = Array.isArray(json && json.hotelList) ? json.hotelList : [];
  const total = Number(json && json.total) || 0;
  const pageSize = Number(q.pageSize) || hotels.length || 10;
  const totalPage = Number(q.totalPage) || (total && pageSize ? Math.ceil(total / pageSize) : 0);
  return { total, pageSize, totalPage, currentPage: Number(q.currentPage) || 0, count: hotels.length };
}

function extractLdItems(json, { city, province, now, baseUrl }) {
  const out = [];
  const visit = (value) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(visit); return; }
    const type = Array.isArray(value['@type']) ? value['@type'].join(' ') : String(value['@type'] || '');
    if (/Hotel|LodgingBusiness|ItemList|LocalBusiness/i.test(type)) {
      if (Array.isArray(value.itemListElement)) {
        for (const el of value.itemListElement) visit(el && (el.item || el));
      }
      const name = cleanText(value.name || value.hotelName || '');
      if (name && HOTELISH.test(`${name} ${type} ${cleanText(value.description || '')}`)) {
        const addr = typeof value.address === 'string'
          ? value.address
          : cleanText([value.address && value.address.streetAddress, value.address && value.address.addressLocality,
            value.address && value.address.addressRegion].filter(Boolean).join(' '));
        const id = cleanText(value.hotelId || value.shid || value.identifier || value.url || '');
        out.push({
          name, id, city: cleanText(value.address && value.address.addressLocality) || city, province,
          address: cleanText(addr), phones: extractPhones(value.telephone, value.phone),
          url: resolveFliggyUrl(value.url, baseUrl), snippet: cleanText(value.description || '').slice(0, 400),
          now,
        });
      }
    }
    for (const [k, v] of Object.entries(value)) {
      if (k === 'itemListElement') continue;
      if (v && typeof v === 'object') visit(v);
    }
  };
  visit(json);
  return out;
}

export function parseFliggyHtml(html, { city = '', province = '', now = new Date(), url = FLIGGY_DEFAULT_URL } = {}) {
  const text = String(html || '');
  const baseUrl = url || FLIGGY_DEFAULT_URL;
  const items = [];
  const scripts = extractPageJson(text);
  for (const json of scripts) {
    // JSON-LD 与普通内嵌 JSON 都走统一遍历；先用更宽松的 predicate，再用酒店关键词过滤。
    for (const o of walkObjects(json, (v) => {
      const name = v.hotelName || v.hotel_name || v.name || v.cnName || v.title;
      const id = v.shid || v.hotelId || v.hotel_id || v.id || v.shopId || v.hotelSeq || v.sellerId || v.detailUrl || v.hotelUrl;
      const address = v.address || v.hotelAddress || v.addressName || v.detailAddress;
      return Boolean(name && id && (address || v.star || v.level || v.phone || v.tel || v.detailUrl || v.hotelUrl));
    }, { max: 1000, maxDepth: 9 })) {
      const name = cleanText(o.hotelName || o.hotel_name || o.name || o.cnName || o.title || '');
      if (!name || name.length > 80 || !HOTELISH.test(name)) continue;
      const id = cleanText(o.shid || o.hotelId || o.hotel_id || o.id || o.shopId || o.hotelSeq || o.sellerId || '');
      const addr = cleanText([
        o.cityName || o.city || '', o.districtName || o.areaName || o.businessDistrictName || '',
        o.address || o.hotelAddress || o.addressName || o.detailAddress || '',
      ].filter(Boolean).join(' '));
      const itemUrl = resolveFliggyUrl(o.detailUrl || o.hotelUrl || o.url || '', baseUrl) ||
        (id ? `https://hotel.fliggy.com/hotel_detail.htm?hotelId=${encodeURIComponent(id)}` : baseUrl);
      const snippet = cleanText([
        o.hotelName || o.name, o.star ? `${o.star}星` : '', o.level, o.brandName, o.businessDistrictName,
        o.description || o.snippet || o.recommendReason || '',
        Array.isArray(o.tags) ? o.tags.join(' ') : (o.tags || ''),
      ].filter(Boolean).join(' ')).slice(0, 400);
      items.push({
        name, id: id || itemUrl, city: cleanText(o.cityName || o.city || '') || city, province,
        address: addr, phones: extractPhones(o.phone, o.tel, o.telephone, o.contactPhone, o.phoneList, snippet),
        url: itemUrl, snippet, now,
      });
    }
    for (const it of extractLdItems(json, { city, province, now, baseUrl })) items.push(it);
  }
  // 纯 HTML 卡片兜底：data-hotel-id 或常见酒店卡片标题。
  const cardRe = /<(?:div|li|section|article)\b[^>]*(?:data-(?:hotel-id|hotelid|shop-id)=["']([^"']+)["']|class=["'][^"']*(?:hotel-card|hotel-item|list-item)[^"']*["'])[^>]*>([\s\S]{0,3000}?)<\/(?:div|li|section|article)>/gi;
  let m;
  while ((m = cardRe.exec(text))) {
    const block = m[2] || '';
    const nameMatch = block.match(/<(?:h[1-6]|a|span|div)\b[^>]*(?:class=["'][^"']*(?:title|name|hotel)[^"']*["']|data-name=["']([^"']+)["'])[^>]*>([\s\S]*?)<\/(?:h[1-6]|a|span|div)>/i);
    const name = cleanText(nameMatch ? (nameMatch[2] || '') : '');
    if (!name || !HOTELISH.test(name)) continue;
    const addrMatch = block.match(/(?:地址|address)[^<]{0,6}[:：]?\s*([^<]{3,80})/i);
    const href = (block.match(/href=["']([^"']+)["']/) || [])[1] || '';
    const id = cleanText(m[1] || '') || idOf('fliggy', name);
    const link = resolveFliggyUrl(href, baseUrl) || `https://hotel.fliggy.com/hotel_detail.htm?hotelId=${encodeURIComponent(id)}`;
    items.push({
      name, id, city, province, address: cleanText(addrMatch ? addrMatch[1] : ''),
      phones: extractPhones(stripHtml(block)), url: link, snippet: cleanText(stripHtml(block)).slice(0, 400), now,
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
      source: 'fliggy',
      sourceItemId: `fliggy:${it.id || idOf('fliggy', it.name, it.address)}`,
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

export async function collectFliggy({
  city = '', province = '', url = '', cookie = process.env.FLIGGY_COOKIE || '',
  limit = 0, pages = 0, fetchImpl = fetch, now = new Date(), log = () => {},
  pageDelayMs = 1000, refreshCookie = (fetchImpl === fetch ? refreshFliggyCookie : null),
  onCookie = null, maxRefreshAttempts = 1,
  blockRetryDelays = (fetchImpl === fetch ? [4000, 12000] : []),
  cursor = null, startPage = 0,
} = {}) {
  const initialCookie = cookie;
  let currentCookie = cookie;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 续爬起点：上一轮游标里的 page（兼容显式 startPage 覆盖）
  const { page: firstPage, round: startRound } = cursorPage(cursor, { page: startPage });
  let lastPage = firstPage - 1;
  let totalPageSeen = 0;
  let exhausted = false;
  const finish = (arr, extra = {}) => {
    const out = limit > 0 ? arr.slice(0, limit) : arr;
    if (arr.partialFailure) out.partialFailure = arr.partialFailure;
    const next = pageAdvance({
      startPage: firstPage, startRound, lastPage, totalPage: totalPageSeen, exhausted,
      blocked: Number(extra.blocked) || 0, prev: cursor,
    });
    attachCursor(out, next);
    return out;
  };
  let target;
  try { target = resolveFliggyTarget({ url, city, page: 1 }); } catch (e) {
    if (!url || isFliggyGenericUrl(url)) throw new Error(e.message);
    target = { mode: 'html', url: resolveFliggyUrl(url) || url };
  }

  if (target.mode === 'html') {
    const { text, url: finalUrl, setCookies } = await fetchText(target.url, {
      source: 'fliggy', cookie: currentCookie, fetchImpl,
      headers: { Accept: 'text/html,application/xhtml+xml,application/json,text/plain,*/*', 'Accept-Language': 'zh-CN,zh;q=0.9' },
    });
    const merged = mergeSetCookies(currentCookie, setCookies);
    if (merged !== currentCookie && typeof onCookie === 'function') { try { onCookie(merged); } catch { /* */ } currentCookie = merged; }
    const obs = parseFliggyHtml(text, { city, province, now, url: finalUrl });
    if (!obs.length && WALL_RE.test(text)) {
      throw new SourceAuthError(
        '飞猪页面要求登录或人机验证；请在面板点「打开官网登录」完成人工登录并打开酒店列表页，或改用 --fliggy-url 提供可访问的酒店列表页',
        { code: 'AUTH_REQUIRED', url: finalUrl },
      );
    }
    if (!obs.length) {
      throw new Error('飞猪页面未解析到酒店：请确认列表网址是目标城市的酒店列表页（首页或动态页面可能识别不到），或先在面板完成登录并保存网址');
    }
    log(`飞猪：解析到 ${obs.length} 条酒店`);
    // 自定义 HTML 页只有一页：本轮结束即回绕，下一轮从头开始
    lastPage = firstPage;
    exhausted = true;
    return finish(obs);
  }

  const all = [];
  const seen = new Set();
  const referer = target.listUrl || target.rawUrl || FLIGGY_LIST_URL;
  const apiHeaders = (code) => ({
    Accept: 'application/json, text/javascript, */*; q=0.01',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'X-Requested-With': 'XMLHttpRequest',
    Referer: referer,
    Origin: 'https://hotel.fliggy.com',
  });
  const lastAllowedPage = pages > 0 ? firstPage + pages - 1 : Infinity;
  for (let page = firstPage; page <= lastAllowedPage; page++) {
    const currentTarget = resolveFliggyTarget({ url, city, page });
    const targetUrl = currentTarget.mode === 'api' ? currentTarget.apiUrl : target.apiUrl;
    let json = null;
    let refreshTries = 0;
    let blockTries = 0;
    let lastText = '';
    let lastUrl = targetUrl;
    let lastStatus = 0;
    while (true) {
      let res = null;
      let fetchError = null;
      try {
        res = await fetchText(targetUrl, {
          source: 'fliggy', cookie: currentCookie, fetchImpl,
          headers: apiHeaders(currentTarget.cityCode), wallCheck: false,
        });
        lastText = res.text; lastUrl = res.url || targetUrl; lastStatus = res.status;
        const merged = mergeSetCookies(currentCookie, res.setCookies);
        if (merged !== currentCookie) {
          currentCookie = merged;
          try { if (typeof onCookie === 'function') onCookie(merged); } catch { /* */ }
        }
        json = parseJsonp(res.text);
      } catch (e) { fetchError = e; lastText = ''; }
      const respCode = json ? Number(json.code) : NaN;
      const punish = Boolean(json && (json.rgv587_flag || /_____tmd_____|punish|x5sec/i.test(String(json.url || ''))));
      let blocked = punish || !json || (respCode !== 200 && respCode !== 0) || WALL_RE.test(String(lastText).slice(0, 4000));
      // 飞猪酒店列表本身是公开数据：已登录 Cookie 被平台风控标记（punish）或失效时，先降级用无 Cookie 的公开列表继续，
      // 避免整轮失败；公开列表也不可用时再进入等待/刷新/保留部分数据流程。
      if (blocked && currentCookie) {
        const why = punish ? '触发平台风控（punish）' : '登录态失效或需要验证';
        log(`飞猪第 ${page} 页${why}，尝试改用飞猪公开列表继续采集…`);
        try {
          const pub = await fetchText(targetUrl, {
            source: 'fliggy', cookie: '', fetchImpl,
            headers: apiHeaders(currentTarget.cityCode), wallCheck: false,
          });
          const pj = parseJsonp(pub.text);
          if (pj && (Number(pj.code) === 200 || Number(pj.code) === 0)) {
            json = pj;
            lastText = pub.text;
            lastUrl = pub.url || targetUrl;
            lastStatus = pub.status;
            currentCookie = '';
            fetchError = null;
            blocked = false;
            log('飞猪公开酒店列表可用，已切换为公开列表继续采集');
          }
        } catch { /* 公开列表失败则继续原有等待/刷新流程 */ }
      }
      if (blocked) {
        const msg = json ? cleanText(json.msg || json.message || '') : '';
        if (punish && blockTries < blockRetryDelays.length) {
          const wait = Number(blockRetryDelays[blockTries]) || 4000;
          blockTries += 1;
          log(`飞猪第 ${page} 页触发平台风控（ajax 返回 punish），等待 ${Math.round(wait / 1000)} 秒后重试（${blockTries}/${blockRetryDelays.length}）…`);
          await sleep(wait);
          continue;
        }
        if (!punish && typeof refreshCookie === 'function' && refreshTries < maxRefreshAttempts) {
          refreshTries += 1;
          log(`飞猪第 ${page} 页被登录/安全校验拦截${respCode || msg ? `（code=${respCode || '-'}，${msg || '页面验证'}）` : ''}，正在刷新飞猪登录态后重试（${refreshTries}/${maxRefreshAttempts}）…`);
          try {
            const fresh = await refreshCookie({ cookie: currentCookie || initialCookie, city, cityCode: currentTarget.cityCode || target.cityCode || '', log });
            if (fresh && fresh !== currentCookie) {
              currentCookie = fresh;
              try { if (typeof onCookie === 'function') onCookie(fresh); } catch { /* */ }
              continue;
            }
            log('飞猪登录态刷新未得到新的 Cookie');
          } catch (e) { log(`飞猪登录态刷新失败：${e.message}`); }
        }
        const reason = punish
          ? '平台触发访问频繁/人机验证（punish）'
          : (fetchError ? fetchError.message : (json ? `接口返回 code=${respCode}${msg ? '，' + msg : ''}` : '接口返回了验证/非 JSON 页面'));
        if (all.length) {
          all.partialFailure = `飞猪第 ${page} 页被${punish ? '平台风控' : '登录/安全校验'}拦截（${reason}），已保留前 ${all.length} 条已抓取酒店，稍后可重新启动继续采集`;
          log(all.partialFailure);
          // 被拦的是第 page 页：游标停在这里重试；同一页连续被拦多次后自动跳过该页（见 pageAdvance）
          return finish(all, { blocked: page });
        }
        if (punish) {
          throw new SourceAuthError(
            `飞猪平台触发访问频繁/人机验证（${reason}）；请稍等几分钟再试，或在面板点「打开官网登录」完成验证后重新开始（命令行可配置 FLIGGY_COOKIE）`,
            { code: 'CAPTCHA_REQUIRED', url: lastUrl },
          );
        }
        if (fetchError) throw fetchError;
        if (!json) {
          try { assertNotWall({ url: lastUrl, status: lastStatus || 200, text: lastText, source: 'fliggy' }); } catch (e) { throw e; }
          throw new Error(`飞猪酒店接口返回非 JSON 内容（HTTP ${lastStatus}）：${String(lastText).slice(0, 160).replace(/\s+/g, ' ')}`);
        }
        throw new SourceAuthError(
          `飞猪酒店接口要求登录或验证（code=${respCode}，${msg || '无消息'}）；请在面板点「打开官网登录」完成登录后再试`,
          { code: 'AUTH_REQUIRED', url: lastUrl },
        );
      }
      break;
    }
    const obs = parseFliggyJson(json, { city, province, now, url: targetUrl });
    const meta = fliggyPageMeta(json);
    lastPage = page;
    if (meta.totalPage) totalPageSeen = meta.totalPage;
    let added = 0;
    for (const o of obs) {
      if (seen.has(o.sourceItemId)) continue;
      seen.add(o.sourceItemId);
      all.push(o);
      added += 1;
    }
    log(`飞猪「${city || target.cityCode || ''}」第 ${page} 页：返回 ${meta.count} 家，解析 ${obs.length} 家（累计 ${all.length}/${meta.total || '?'}）`);
    if (!meta.count || added === 0) { exhausted = true; break; }
    if (meta.totalPage && page >= meta.totalPage) { exhausted = true; break; }
    if (meta.total && meta.count && (page * meta.pageSize) >= meta.total) { exhausted = true; break; }
    if (limit > 0 && all.length >= limit) break;
    if (pageDelayMs > 0) await sleep(pageDelayMs + Math.floor(Math.random() * Math.max(1, Math.round(pageDelayMs * 0.4))));
  }
  return finish(all);
}

export default {
  FLIGGY_DEFAULT_URL, FLIGGY_LIST_URL, FLIGGY_AJAX_URL,
  loadFliggyAdcodes, fliggyCityCode, buildFliggyListUrl, isFliggyGenericUrl, resolveFliggyTarget,
  parseFliggyHtml, parseFliggyJson, fliggyPageMeta, collectFliggy, looksLikeLoginWall,
};
