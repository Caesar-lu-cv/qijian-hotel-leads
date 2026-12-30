import {
  cleanText, extractPhones, detectOpeningEvidence, idOf,
} from '../normalize.mjs';
import { attachCursor, CURSOR_VERSION } from '../cursor.mjs';

const AMAP_ERROR_HINTS = {
  INVALID_USER_KEY: 'Key 无效或复制不完整，请到高德开放平台重新复制完整 Key',
  USERKEY_PLAT_NOMATCH: '这个 Key 不是「Web服务」类型，请在高德控制台新建一个「Web服务」Key',
  INVALID_USER_SCODE: 'Key 校验失败，请确认复制完整并粘贴正确',
  DAILY_QUERY_OVER_LIMIT: '今日调用量已用完，请明天再试或在高德控制台查看配额',
  ACCESS_TOO_FREQUENT: '请求太频繁，请稍等片刻再试',
  SERVICE_NOT_AVAILABLE: '高德服务暂不可用，请稍后再试',
  INVALID_USER_IP: '当前网络 IP 不在 Key 的白名单内，请在高德控制台调整 IP 白名单',
  INVALID_PARAMS: '请求参数有误，请检查城市名是否正确',
};

/** 把高德接口的英文错误码转成用户能看懂、能处理的中文提示。 */
export function explainAmapError(info = '', infocode = '') {
  const key = String(info || '').trim().toUpperCase();
  if (AMAP_ERROR_HINTS[key]) return AMAP_ERROR_HINTS[key];
  const raw = String(info || '').trim();
  return raw ? `高德返回错误：${raw}${infocode ? `（${infocode}）` : ''}` : `高德返回错误（${infocode || '未知'}）`;
}

/** 面板「测试 Key」：用 1 条最小请求验证 Key 是否可用，返回可直接展示的中文结果。 */
export async function verifyAmapKey({ key = '', city = '', province = '', fetchImpl = fetch } = {}) {
  const k = String(key || '').trim();
  if (!k) return { ok: false, info: 'MISSING_KEY', infocode: '', message: '请先填写高德 Web 服务 Key' };
  try {
    const url = buildAmapUrl({ key: k, keywords: '酒店', city, province, page: 1, offset: 1 });
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return { ok: false, info: `HTTP_${r.status}`, infocode: '', message: `高德服务暂时不可用（HTTP ${r.status}），请稍后再试` };
    const data = await r.json();
    if (String(data.status) === '1') {
      return { ok: true, info: 'OK', infocode: String(data.infocode || '10000'), message: 'Key 可用，已连接高德地图' };
    }
    const info = String(data.info || 'UNKNOWN');
    const infocode = String(data.infocode || '');
    return { ok: false, info, infocode, message: explainAmapError(info, infocode) };
  } catch (e) {
    const timeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    return { ok: false, info: 'NETWORK', infocode: '', message: `连接高德失败：${timeout ? '请求超时' : '网络异常'}，请检查网络后重试` };
  }
}

export function buildAmapUrl({ key, keywords = '酒店', city = '', province = '', page = 1, citylimit = true, offset = 25 } = {}) {
  const q = new URLSearchParams({
    key: key || '',
    keywords,
    types: '100000',
    city: city || province || '',
    citylimit: String(Boolean(citylimit)),
    offset: String(offset),
    page: String(page),
    extensions: 'all',
  });
  return `https://restapi.amap.com/v3/place/text?${q.toString()}`;
}

export function parseAmapPois(pois, { city = '', province = '', now = new Date() } = {}) {
  const out = [];
  for (const poi of pois || []) {
    const name = cleanText(poi.name || '');
    if (!name) continue;
    const loc = String(poi.location || '');
    const [lng, lat] = loc.split(',').map(Number);
    const c = cleanText(poi.cityname || city);
    const p = cleanText(poi.pname || province);
    const address = cleanText([poi.pname, poi.cityname, poi.adname, poi.address].filter(Boolean).join(' '));
    const tel = Array.isArray(poi.tel) ? poi.tel.join(';') : poi.tel;
    const evidence = detectOpeningEvidence(`${name} ${poi.type || ''}`, { now });
    out.push({
      source: 'amap',
      sourceItemId: `amap:${poi.id || idOf('amap', name, address)}`,
      name,
      city: c,
      province: p,
      address,
      phones: extractPhones(tel, name),
      sourceUrl: poi.id ? `https://www.amap.com/place/${poi.id}` : '',
      publishedAt: '',
      observedAt: now.toISOString(),
      snippet: cleanText(`AMap POI ${poi.type || ''} ${address}`).slice(0, 300),
      openingEvidence: evidence,
      lat: Number.isFinite(lat) ? lat : null,
      lng: Number.isFinite(lng) ? lng : null,
      raw: poi,
    });
  }
  return out;
}

export async function collectAmap({
  city = '', province = '', keywords = ['酒店'], key = process.env.AMAP_KEY || '',
  pages = 0, limit = 0, fetchImpl = fetch, now = new Date(), log = () => {},
  cursor = null,
} = {}) {
  if (!key) throw new Error('高德地图源需要 AMAP_KEY（环境变量）');
  const kws = Array.isArray(keywords) ? keywords : [keywords];
  const obs = [], failures=[];
  let valid=0;
  const seen = new Set();
  // 续爬游标：keywordIndex = 第几个关键词，page = 该关键词的起始页，round = 第几轮
  const cp = cursor && typeof cursor === 'object' ? cursor : {};
  const startIdx = kws.length ? Math.min(Math.max(0, Math.floor(Number(cp.keywordIndex) || 0)), kws.length - 1) : 0;
  const startPg = Math.max(1, Math.floor(Number(cp.page) || 1));
  const startRound = Math.max(1, Math.floor(Number(cp.round) || 1));
  // 默认游标停在起始关键词/页（请求失败或本轮页预算用完时下次从这里继续）
  let nextIdx = startIdx, nextPg = startPg, nextRound = startRound, wrapped = false;
  // 记录当前请求失败时停在哪一页（失败页下次重试）
  let failIdx = -1, failPg = 0;
  outer:
  for (let idx = startIdx; idx < kws.length; idx++) {
    const kw = kws[idx];
    const firstPg = idx === startIdx ? startPg : 1;
    const lastPg = pages > 0 ? firstPg + pages - 1 : Infinity;
    for (let page = firstPg; page <= lastPg; page++) {
      const url = buildAmapUrl({ key, keywords: kw, city, province, page });
      let data;
      let requestOk = false;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const r = await fetchImpl(url);
          if (!r.ok) { failures.push("HTTP "+r.status); log(`高德 HTTP ${r.status}`); if (attempt < 2) continue; break; }
          data = await r.json();
          requestOk = true;
          break;
        } catch (e) {
          failures.push(e.message);
          log(`高德请求失败：${e.message}`);
          if (attempt < 2) continue;
        }
      }
      if (!requestOk) { if (failIdx < 0) { failIdx = idx; failPg = page; } break outer; }
      if (String(data.status) !== '1') {
        const hint = explainAmapError(data.info, data.infocode);
        failures.push(hint);
        log(`高德接口返回错误：${data.info || 'unknown'}（${data.infocode || ''}）`);
        if (!valid) log(`高德 Key 提示：${hint}；可在采集中心点「测试 Key」检查`);
        if (failIdx < 0) { failIdx = idx; failPg = page; }
        break outer;
      }
      valid++;
      const pois = data.pois || [];
      const parsed = parseAmapPois(pois, { city, province, now });
      let added = 0;
      for (const o of parsed) {
        if (seen.has(o.sourceItemId)) continue;
        seen.add(o.sourceItemId);
        obs.push(o);
        added++;
      }
      log(`高德关键词「${kw}」第 ${page} 页：${pois.length} 个 POI`);
      const keywordDone = pois.length < 25 || added === 0;
      if (keywordDone) {
        // 当前关键词翻到底 → 游标推进到下一个关键词第 1 页；最后一个关键词翻完 → 回绕到第 1 个词、round+1
        if (idx === kws.length - 1) { nextIdx = 0; nextPg = 1; nextRound = startRound + 1; wrapped = true; break outer; }
        // 当前关键词翻到底 → 接着把下一个关键词也跑完（一次点击把全部关键词跑全；全部关键词跑完才回绕 round+1）
        nextIdx = idx + 1; nextPg = 1;
        break;
      }
      // 当前页还有下一页：游标停在下一页
      nextIdx = idx; nextPg = page + 1;
      if (limit > 0 && obs.length >= limit) break outer;
      if (pages > 0 && page >= lastPg) break outer;
    }
  }
  if(!valid&&failures.length)throw Error('高德请求失败，'+failures[0]);
  const results=limit > 0 ? obs.slice(0,limit) : obs;
  if(failures.length)results.partialFailure=failures[0];
  // 请求失败时优先停在失败页重试；同一页连续失败超过 2 次则跳过该页继续往后推进；
  // 否则用推进后的游标（翻到底/到下一个关键词）
  const nowIso = new Date().toISOString();
  const base = { version: CURSOR_VERSION, totalKeywords: kws.length, updatedAt: nowIso };
  let cursorState;
  if (failIdx >= 0) {
    const failKey = `keywordIndex:${failIdx}:${failPg}`;
    const count = (cp.stuckKey === failKey ? Number(cp.stuckCount) || 0 : 0) + 1;
    cursorState = count > 2
      ? { ...base, keywordIndex: failIdx, page: failPg + 1, round: startRound, wrapped: false, skipped: true, skippedKey: failKey }
      : { ...base, keywordIndex: failIdx, page: failPg, round: startRound, wrapped: false, stuckKey: failKey, stuckCount: count };
  } else {
    cursorState = { ...base, keywordIndex: nextIdx, page: nextPg, round: nextRound, wrapped };
  }
  attachCursor(results, cursorState);
  return results;
}

export default { buildAmapUrl, parseAmapPois, collectAmap, explainAmapError, verifyAmapKey };
