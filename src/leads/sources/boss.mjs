import fs from 'node:fs';
import {
  cleanText, idOf, extractPhones, detectOpeningEvidence,
} from '../normalize.mjs';
import {
  SourceAuthError, fetchJson, walkObjects,
} from './http.mjs';
import { refreshBossCookie } from '../boss-session.mjs';
import { cursorPage, pageAdvance, attachCursor, stuckCheck } from '../cursor.mjs';

export const BOSS_CITIES_URL = 'https://www.zhipin.com/wapi/zpCommon/data/city.json';
const BOSS_CITIES_FILE = new URL('../../../config/boss_cities.json', import.meta.url);
const HOTELISH = /酒店|宾馆|民宿|客栈|旅馆|旅社|招待所|度假村|公寓|文旅|旅游|餐饮|物业|置业|地产|前台|客房|厨师|服务员/;

/** 解析 BOSS 城市元数据（zpData.{hotCityList,cityList}）。 */
export function parseBossCities(json) {
  const map = new Map();
  const raw = walkObjects(json, (o) => o && o.name && o.code &&
    (o.url || o.name.length <= 12), { max: 5000, maxDepth: 10 });
  for (const o of raw) {
    const name = cleanText(o.name).replace(/(?:市|特别行政区)$/g, '');
    const code = String(o.code);
    if (!name || !/^\d{6,12}$/.test(code)) continue;
    // 同名的省/市层级会同时存在；优先选择地市级编码（如 101010100 而非 101010000）。
    const cityish = code.endsWith('00') && !code.endsWith('0000');
    const prev = map.get(name);
    if (!prev || (cityish && !prev.cityish)) map.set(name, { name, code, cityish });
  }
  return map;
}

export async function loadBossCities({ fetchImpl = fetch } = {}) {
  if (fs.existsSync(BOSS_CITIES_FILE)) {
    try {
      const cached = JSON.parse(fs.readFileSync(BOSS_CITIES_FILE, 'utf8'));
      if (cached && cached.cities && Object.keys(cached.cities).length) {
        return new Map(Object.entries(cached.cities).map(([k, v]) => [k, { name: k, ...v }]));
      }
    } catch { /* 缓存失效则重新拉取 */ }
  }
  const { json } = await fetchJson(BOSS_CITIES_URL, { source: 'boss', fetchImpl });
  return parseBossCities(json);
}

export function buildBossUrl({ cityCode, query = '酒店', page = 1, pageSize = 30, scene = 1 } = {}) {
  const q = new URLSearchParams({
    scene: String(scene), query: cleanText(query) || '酒店', city: String(cityCode || ''),
    page: String(page), pageSize: String(pageSize),
  });
  return `https://www.zhipin.com/wapi/zpgeek/search/joblist.json?${q.toString()}`;
}

export function assertBossResponse(json, { url = '' } = {}) {
  const code = Number(json && json.code);
  const message = cleanText(json && (json.message || json.msg || json.errMsg || ''));
  if (code === 0) return;
  if (code === 37 || code === 38 || code === 1 || /环境存在异常|存在异常|请登录|登录后|安全验证|验证码|访问受限|异常/.test(message)) {
    throw new SourceAuthError(
      `BOSS 平台安全校验未通过（code=${json && json.code}，${message || '无消息'}）；` +
      '已自动尝试刷新登录态仍失败，请稍等片刻重试，或在面板点「打开官网登录」重新登录（命令行可配置 BOSS_COOKIE）',
      { code: 'AUTH_REQUIRED', url },
    );
  }
  throw new Error(`BOSS 接口返回错误 code=${json && json.code}：${message || 'unknown'}`);
}

function jobHit(job) {
  const text = [
    job.jobName, job.brandName, job.brandIndustry, job.jobLabels, job.skills, job.jobDescription,
  ].flat().join(' ');
  return HOTELISH.test(text);
}

export function parseBossJobs(json, { city = '', province = '', now = new Date(), url = '' } = {}) {
  assertBossResponse(json, { url });
  const jobs = (json && json.zpData && (json.zpData.jobList || json.zpData.list || json.zpData.jobs)) || [];
  const out = [];
  for (const job of jobs) {
    if (!job || !jobHit(job)) continue;
    const jid = job.encryptJobId || job.lid || job.jobId || '';
    const jobLabels = Array.isArray(job.jobLabels) ? job.jobLabels : (job.jobLabels ? [job.jobLabels] : []);
    const company = cleanText(job.brandName || job.companyName || job.shopName || '');
    const name = company || cleanText(job.jobName || '');
    if (!name) continue;
    const cityName = cleanText(job.cityName || city);
    const district = cleanText([job.areaDistrict, job.businessDistrict].filter(Boolean).join(' '));
    const address = cleanText([cityName, district].filter(Boolean).join(' '));
    const title = cleanText([job.jobName, job.salaryDesc].filter(Boolean).join(' '));
    const snippet = cleanText([
      job.jobName, job.salaryDesc, job.brandStageName, job.brandIndustry, job.brandScaleName,
      ...jobLabels.map((x) => (typeof x === 'string' ? x : x && (x.label || x.name || x.content || ''))),
      job.jobExperience, job.jobDegree, district,
    ].filter(Boolean).join(' ')).slice(0, 400);
    const sourceUrl = job.encryptJobId
      ? `https://www.zhipin.com/job_detail/${encodeURIComponent(job.encryptJobId)}.html`
      : (url || 'https://www.zhipin.com/web/geek/job');
    out.push({
      source: 'boss',
      sourceItemId: `boss:${jid || idOf('boss', name, title, address)}`,
      name: name.slice(0, 120),
      city: cityName || city,
      province,
      address: address.slice(0, 200),
      phones: extractPhones(job.phone, job.tel, job.mobile, job.contactPhone, snippet),
      sourceUrl,
      publishedAt: job.jobPubTime || job.encryptTime || '',
      observedAt: now.toISOString(),
      snippet,
      openingEvidence: detectOpeningEvidence(`${title} ${snippet}`, { now }),
      raw: job,
    });
  }
  return out;
}

export async function collectBoss({
  city = '', province = '', cityCode = '', query = '酒店', queries = null, pages = 0, limit = 0,
  cookie = process.env.BOSS_COOKIE || '', fetchImpl = fetch, now = new Date(), log = () => {}, url = '',
  pageDelayMs = 1200, refreshCookie = (fetchImpl === fetch ? refreshBossCookie : null),
  onCookie = null, maxRefreshAttempts = 2,
  cursor = null, startPage = 0,
} = {}) {
  let cityCodeResolved = String(cityCode || '').trim();
  if (!cityCodeResolved) {
    let cities;
    try {
      cities = await loadBossCities({ fetchImpl });
    } catch (e) {
      throw new Error(`无法加载 BOSS 城市列表：${e.message}`);
    }
    const key = cleanText(city).replace(/(?:市|特别行政区)$/g, '');
    const hit = cities.get(key);
    if (!hit) {
      throw new Error(`BOSS 城市列表里找不到「${city || '(未填城市)'}」；请用 --boss-city-code 指定 BOSS 城市编码`);
    }
    cityCodeResolved = hit.code;
  }
  let currentCookie = cookie;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 关键词维度：一个关键词翻到底自动接着下一个（全部关键词都翻到底才回绕到第一个、round+1）；
  // 只传一个关键词时行为与旧版一致（页码型游标 page/round/exhausted/wrapped/stuckPage/skippedPage）。
  const rawQs = Array.isArray(queries) && queries.length ? queries : [query || '酒店'];
  const qs = [...new Set(rawQs.map((q) => cleanText(q) || '酒店'))];
  const multiQuery = qs.length > 1;
  const cp = cursor && typeof cursor === 'object' ? cursor : {};
  const startQ = multiQuery ? Math.min(Math.max(0, Math.floor(Number(cp.queryIndex) || 0)), qs.length - 1) : 0;
  const { page: firstPage, round: startRound } = cursorPage(cursor, { page: startPage });
  const headers = (q) => ({
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Referer: `https://www.zhipin.com/web/geek/job?query=${encodeURIComponent(cleanText(q) || '酒店')}&city=${encodeURIComponent(cityCodeResolved)}`,
    'x-requested-with': 'XMLHttpRequest',
    Origin: 'https://www.zhipin.com',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
  });
  const all = [];
  const seen = new Set();
  let lastPage = firstPage - 1;
  let exhausted = false;
  let wrapped = false;
  let nextQ = startQ;
  let nextPage = firstPage;
  let nextRound = startRound;
  let blocked = null; // { q, page } = 被拦/请求失败的位置
  const buildCursor = () => {
    const nowIso = new Date().toISOString();
    if (blocked && !multiQuery) {
      // 单关键词：沿用 pageAdvance 的游标格式（stuckPage/stuckCount/skipped/skippedPage）
      return pageAdvance({
        startPage: blocked.page, startRound, lastPage: blocked.page - 1, totalPage: 0, exhausted: false,
        blocked: blocked.page, prev: cp, now: nowIso,
      });
    }
    if (blocked) {
      const key = `q${blocked.q}:p${blocked.page}`;
      const st = stuckCheck(cp, key);
      const out = {
        version: 1, page: blocked.page, round: startRound, queryIndex: blocked.q,
        lastPage, totalPage: 0, exhausted: false, wrapped: false, totalQueries: qs.length, updatedAt: nowIso,
      };
      if (st.skip) { out.page = blocked.page + 1; out.skipped = true; out.skippedKey = key; }
      else { out.stuckKey = st.stuckKey; out.stuckCount = st.stuckCount; }
      return out;
    }
    const out = {
      version: 1, page: nextPage, round: nextRound, lastPage, totalPage: 0,
      exhausted: Boolean(exhausted), wrapped, updatedAt: nowIso,
    };
    if (multiQuery) { out.queryIndex = nextQ; out.totalQueries = qs.length; }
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
  for (let idx = startQ; idx < qs.length; idx++) {
    const q = qs[idx];
    let page = idx === startQ ? firstPage : 1;
    for (;;) {
      const target = url || buildBossUrl({ cityCode: cityCodeResolved, query: q, page, pageSize: 30 });
      let json = null;
      let refreshTries = 0;
      while (true) {
        try {
          ({ json } = await fetchJson(target, { source: 'boss', cookie: currentCookie, fetchImpl, headers: headers(q), wallCheck: false }));
        } catch (e) {
          if (all.length) {
            all.partialFailure = `BOSS 第 ${page} 页请求失败（${e.message}），已保留前 ${all.length} 条已抓取数据，稍后可重新启动继续采集`;
            log(all.partialFailure);
            return finish(all, { blocked: { q: idx, page } });
          }
          throw e;
        }
        const respCode = Number(json && json.code);
        if ((respCode === 37 || respCode === 38) && typeof refreshCookie === 'function' && refreshTries < maxRefreshAttempts) {
          refreshTries += 1;
          log(`BOSS 第 ${page} 页触发安全校验（code=${respCode}，${cleanText(json.message || '')}），正在刷新登录态/__zp_stoken__ 后重试（${refreshTries}/${maxRefreshAttempts}）…`);
          try {
            const fresh = await refreshCookie({ cookie: currentCookie, cityCode: cityCodeResolved, query: q, log });
            if (fresh && fresh !== currentCookie) {
              currentCookie = fresh;
              try { if (typeof onCookie === 'function') onCookie(fresh); } catch { /* */ }
              continue;
            }
            log('BOSS 安全令牌刷新未得到新的登录 Cookie');
          } catch (e) {
            log(`BOSS 安全令牌刷新失败：${e.message}`);
          }
        }
        break;
      }
      let obs = [];
      let total = 0;
      try {
        obs = parseBossJobs(json, { city, province, now, url: target });
        total = (json.zpData && (json.zpData.jobList || json.zpData.list) || []).length;
      } catch (e) {
        if (all.length) {
          all.partialFailure = `BOSS 第 ${page} 页被平台安全校验拦截（${e.message}），已保留前 ${all.length} 条已抓取数据，稍后可重新登录或等待风控解除后继续采集`;
          log(all.partialFailure);
          return finish(all, { blocked: { q: idx, page } });
        }
        throw e;
      }
      log(`BOSS「${city || cityCodeResolved}」${multiQuery ? `「${q}」` : ''}第 ${page} 页：返回 ${total} 个岗位，酒店相关 ${obs.length} 个`);
      lastPage = page;
      let added = 0;
      for (const o of obs) {
        if (seen.has(o.sourceItemId)) continue;
        seen.add(o.sourceItemId);
        all.push(o);
        added++;
      }
      budgetLeft -= 1;
      const keywordEnd = total < 30 || added === 0 || !!url;
      if (keywordEnd) {
        // 当前关键词翻到底 → 推进到下一个关键词第 1 页；最后一个关键词翻完才回绕到第 1 个词、round+1
        if (idx === qs.length - 1) {
          nextQ = 0; nextPage = 1; nextRound = startRound + 1; wrapped = true; exhausted = true;
          stopAll = true;
          break;
        }
        // 当前关键词翻到底 → 接着把下一个关键词也跑完（一次点击把全部关键词跑全；全部关键词跑完才回绕 round+1）
        nextQ = idx + 1; nextPage = 1;
        break;
      }
      nextQ = idx; nextPage = page + 1;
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

export default { parseBossCities, loadBossCities, buildBossUrl, assertBossResponse, parseBossJobs, collectBoss };
