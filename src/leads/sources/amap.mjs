import {
  cleanText, extractPhones, detectOpeningEvidence, idOf,
} from '../normalize.mjs';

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
  pages = 1, limit = 100, fetchImpl = fetch, now = new Date(), log = () => {},
} = {}) {
  if (!key) throw new Error('高德地图源需要 AMAP_KEY（环境变量）');
  const kws = Array.isArray(keywords) ? keywords : [keywords];
  const obs = [], failures=[];
  let valid=0;
  for (const kw of kws) {
    for (let page = 1; page <= Math.max(1, pages); page++) {
      const url = buildAmapUrl({ key, keywords: kw, city, province, page });
      let data;
      try {
        const r = await fetchImpl(url, { signal: AbortSignal.timeout(20000) });
        if (!r.ok) { failures.push("HTTP "+r.status); log(`高德 HTTP ${r.status}`); continue; }
        data = await r.json();
      } catch (e) {
        failures.push(e.message);
        log(`高德请求失败：${e.message}`);
        continue;
      }
      if (String(data.status) !== '1') {
        failures.push(String(data.info||'密钥或接口异常'));
        log(`高德接口返回错误：${data.info || 'unknown'}（${data.infocode || ''}）`);
        continue;
      }
      valid++;
      const pois = data.pois || [];
      obs.push(...parseAmapPois(pois, { city, province, now }));
      log(`高德关键词「${kw}」第 ${page} 页：${pois.length} 个 POI`);
      if (pois.length < 25 || obs.length >= limit) break;
    }
    if (obs.length >= limit) break;
  }
  if(!valid&&failures.length)throw Error('高德请求失败，'+failures[0]);
  const results=obs.slice(0,limit);
  if(failures.length)results.partialFailure=failures[0];
  return results;
}
