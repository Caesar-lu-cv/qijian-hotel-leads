import {
  cleanText, extractPhones, detectOpeningEvidence, openingCandidateFromDate, classifyOpening,
} from '../normalize.mjs';
import { loadAreaData } from '../areas.mjs';

const OVERPASS_ENDPOINTS = [
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass-api.de/api/interpreter',

];

export function parseOsmElements(elements, { city = '', province = '', now = new Date() } = {}) {
  const out = [];
  for (const el of elements || []) {
    const tags = el.tags || {};
    const name = cleanText(tags.name || tags['name:zh'] || tags['name:zh-Hans'] || tags['name:en'] || '');
    if (!name) continue;
    const type = tags.tourism || '';
    if (!/^(hotel|guest_house|apartment|hostel|motel)$/.test(type)) continue;
    const c = cleanText(tags['addr:city'] || city);
    const p = cleanText(tags['addr:province'] || province);
    const address = cleanText(tags.address || [
      tags['addr:province'], tags['addr:city'], tags['addr:district'],
      tags['addr:street'], tags['addr:housenumber'],
    ].filter(Boolean).join(' '));
    const phones = extractPhones(
      tags.phone, tags['contact:phone'], tags['contact:mobile'], tags.mobile, tags['phone:CN'],
    );
    const dateText = cleanText(tags.opening_date || tags.start_date || tags['opening:date'] || '');
    const info = classifyOpening(tags.description || '', { now, explicitDate: dateText });
    let evidence = dateText ? (info.status === 'unknown' ? '' : info.evidence) : '';
    if (!evidence && tags.description && info.status !== 'unknown') evidence = info.evidence;
    let openingStatus = info.status;
    if (!evidence && tags.description) openingStatus = 'unknown';
    const snippet = cleanText([
      `tourism=${type}`,
      tags.opening_date ? `opening_date=${tags.opening_date}` : '',
      tags.brand ? `brand=${tags.brand}` : '',
      tags.operator ? `operator=${tags.operator}` : '',
      tags.description || '',
    ].filter(Boolean).join(' | ')).slice(0, 400);
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    out.push({
      source: 'osm',
      sourceItemId: `osm:${el.type || 'node'}/${el.id}`,
      name,
      city: c,
      province: p,
      address,
      phones,
      sourceUrl: `https://www.openstreetmap.org/${el.type || 'node'}/${el.id}`,
      publishedAt: '',
      observedAt: now.toISOString(),
      snippet,
      openingEvidence: evidence,
      openingStatus,
      lat: lat ?? null,
      lng: lon ?? null,
      raw: el,
    });
  }
  return out;
}

export async function geocodeCity({ city = '', province = '', fetchImpl = fetch } = {}) {
  const q = [city, province, '中国'].filter(Boolean).join(', ');
  if (!q) throw new Error('OSM 需要城市或名称才能定位');
  const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=cn&q=${encodeURIComponent(q)}`;
  const r = await fetchImpl(url, {
    headers: { 'User-Agent': 'HotelLeadCollector/1.1 (local lead research)' },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`Nominatim HTTP ${r.status}`);
  const arr = await r.json();
  if (!Array.isArray(arr) || !arr.length) throw new Error(`OSM 找不到地名：${q}`);
  const it = arr[0];
  const bb = (it.boundingbox || []).map(Number);
  if (bb.length !== 4 || bb.some((n) => !Number.isFinite(n))) throw new Error(`地名缺少边界框：${q}`);
  return {
    displayName: it.display_name, lat: Number(it.lat), lon: Number(it.lon),
    south: bb[0], north: bb[1], west: bb[2], east: bb[3],
  };
}

export function buildOverpassQuery(bbox, limit = 200) {
  const { south, west, north, east } = bbox;
  return `[out:json][timeout:25];nwr["tourism"~"^(hotel|guest_house|apartment|hostel|motel)$"](${south},${west},${north},${east});out tags center ${Math.max(1, limit)};`;
}

export function buildOverpassAreaQuery(limit = 200, countryCode = 'CN') {
  return `[out:json][timeout:60];area["ISO3166-1"="${countryCode}"][admin_level=2]->.a;nwr["tourism"~"^(hotel|guest_house|apartment|hostel|motel)$"](area.a);out tags center ${Math.max(1, limit)};`;
}

async function queryOverpass(query, { fetchImpl = fetch, log = () => {}, timeoutMs = 60000 } = {}) {
  let lastErr = null;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const r = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'Accept': 'application/json',
          'User-Agent': 'HotelLeadCollector/1.3 (local lead research)',
        },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!r.ok) {
        lastErr = new Error(`Overpass HTTP ${r.status}`);
        log(`OSM 端点失败 ${endpoint}：HTTP ${r.status}，尝试下一个`);
        continue;
      }
      const text = await r.text();
      try {
        const data=JSON.parse(text);
        if(!Array.isArray(data.elements)||data.remark){lastErr=Error('OSM 服务没有返回完整结果');continue}
        return data;
      } catch {
        lastErr = new Error(`Overpass 返回非 JSON 内容（${endpoint}）`);
        log(`OSM 端点返回非 JSON ${endpoint}，尝试下一个`);
      }
    } catch (e) {
      lastErr = e;
      log(`OSM 端点请求失败 ${endpoint}：${e.message}`);
    }
  }
  throw lastErr || new Error('OSM 查询失败');
}

export async function collectOsm({
  city = '', province = '', bbox = null, limit = 200, all = false,
  maxProvinces = 0, shardDelayMs = 1100,
  fetchImpl = fetch, now = new Date(), log = () => {},
} = {}) {
  const national = all || /^(全国|全部|all)$/i.test(String(province || '').trim());
  if (national && !bbox) {
    // 先试一次全国 area 查询；超时/被限流就退回省级分片。
    try {
      log('OSM 全国查询：尝试 area 查询');
      const data = await queryOverpass(buildOverpassAreaQuery(Math.max(1, limit) * 2), { fetchImpl, log });
      const obs = parseOsmElements(data.elements || [], { now });
      if (obs.length) {
        log(`OSM 全国 area 查询返回 ${data.elements?.length || 0} 个元素，解析 ${obs.length} 条`);
        return obs.slice(0, Math.max(1, limit));
      }
    } catch (e) {
      log(`OSM 全国 area 查询失败，改用省级分片：${e.message}`);
    }
    const provinces = loadAreaData().provinces;
    const out = [];
    const seen = new Set();
    let done = 0;
    for (const p of provinces) {
      if (maxProvinces > 0 && done >= maxProvinces) break;
      done++;
      try {
        if (done > 1 && shardDelayMs > 0) await new Promise((r) => setTimeout(r, shardDelayMs));
        const geo = await geocodeCity({ city: '', province: p.fullName || p.name, fetchImpl });
        const q = buildOverpassQuery({ south: geo.south, west: geo.west, north: geo.north, east: geo.east }, Math.max(1, limit) * 2);
        const data = await queryOverpass(q, { fetchImpl, log, timeoutMs: 40000 });
        const part = parseOsmElements(data.elements || [], { province: p.name, now });
        for (const o of part) {
          if (seen.has(o.sourceItemId)) continue;
          seen.add(o.sourceItemId);
          out.push(o);
        }
        log(`OSM 分片 ${done}/${maxProvinces > 0 ? Math.min(maxProvinces, provinces.length) : provinces.length} ${p.name}：${part.length} 条`);
      } catch (e) {
        log(`OSM 分片失败 ${p.name}：${e.message}`);
      }
    }
    return out;
  }
  let box = bbox;
  if (!box) {
    const geo = await geocodeCity({ city, province, fetchImpl });
    log(`OSM 定位：${geo.displayName} → bbox ${geo.south},${geo.west},${geo.north},${geo.east}`);
    box = { south: geo.south, west: geo.west, north: geo.north, east: geo.east };
  }
  const query = buildOverpassQuery(box, limit * 2);
  const data = await queryOverpass(query, { fetchImpl, log, timeoutMs: 40000 });
  const obs = parseOsmElements(data.elements || [], { city, province, now });
  return obs.slice(0, limit);
}
