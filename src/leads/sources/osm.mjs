import {
  cleanText, extractPhones, detectOpeningEvidence, openingCandidateFromDate, classifyOpening,
} from '../normalize.mjs';
import { loadAreaData } from '../areas.mjs';
import { attachCursor, CURSOR_VERSION } from '../cursor.mjs';

const OVERPASS_ENDPOINTS = [
  'https://overpass.openstreetmap.fr/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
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

export function buildOverpassQuery(bbox, limit = 0) {
  const { south, west, north, east } = bbox;
  const count = Number(limit) > 0 ? ` ${Math.max(1, Math.floor(limit))}` : '';
  return `[out:json];nwr["tourism"~"^(hotel|guest_house|apartment|hostel|motel)$"](${south},${west},${north},${east});out tags center${count};`;
}

export function buildOverpassAreaQuery(limit = 0, countryCode = 'CN') {
  const count = Number(limit) > 0 ? ` ${Math.max(1, Math.floor(limit))}` : '';
  return `[out:json];area["ISO3166-1"="${countryCode}"][admin_level=2]->.a;nwr["tourism"~"^(hotel|guest_house|apartment|hostel|motel)$"](area.a);out tags center${count};`;
}

async function queryOverpass(query, { fetchImpl = fetch, log = () => {} } = {}) {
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

/** 把边界框切成 3×3 片区（按纬度从南到北、经度从西到东编号），用于城市级 OSM 采集的跨轮次推进。 */
export function splitBboxTiles(box, grid = 3) {
  const { south, west, north, east } = box || {};
  const n = Math.max(1, Math.floor(Number(grid) || 3));
  const s = Number(south), w = Number(west), no = Number(north), e = Number(east);
  const latStep = (no - s) / n;
  const lonStep = (e - w) / n;
  const tiles = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      tiles.push({
        south: s + latStep * r,
        west: w + lonStep * c,
        north: s + latStep * (r + 1),
        east: w + lonStep * (c + 1),
      });
    }
  }
  return tiles;
}

export async function collectOsm({
  city = '', province = '', bbox = null, limit = 0, all = false,
  maxProvinces = 0, maxTiles = 0, shardDelayMs = 1100,
  fetchImpl = fetch, now = new Date(), log = () => {},
  cursor = null,
} = {}) {
  const cp = cursor && typeof cursor === 'object' ? cursor : {};
  const startRound = Math.max(1, Math.floor(Number(cp.round) || 1));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const finish = (arr, state) => {
    attachCursor(arr, {
      version: CURSOR_VERSION,
      round: startRound,
      wrapped: false,
      ...state,
      shardIndex: state.shardIndex || 0,
      updatedAt: new Date().toISOString(),
    });
    return arr;
  };
  const national = all || /^(全国|全部|all)$/i.test(String(province || '').trim());
  if (national && !bbox) {
    const provinces = loadAreaData().provinces;
    // maxProvinces>0 表示每轮只推进若干个省份分片（不再一次查全国）；<=0 时保留原「先试全国 area 查询」逻辑
    if (maxProvinces <= 0 || maxProvinces >= provinces.length) {
      try {
        log('OSM 全国查询：尝试 area 查询');
        const data = await queryOverpass(buildOverpassAreaQuery(limit > 0 ? limit * 2 : 0), { fetchImpl, log });
        const obs = parseOsmElements(data.elements || [], { now });
        if (obs.length) {
          log(`OSM 全国 area 查询返回 ${data.elements?.length || 0} 个元素，解析 ${obs.length} 条`);
          return finish(limit > 0 ? obs.slice(0, limit) : obs, {
            shardIndex: 0, round: startRound + 1, wrapped: true, totalShards: provinces.length,
          });
        }
      } catch (e) {
        log(`OSM 全国 area 查询失败，改用省级分片：${e.message}`);
      }
    }
    const out = [];
    const seen = new Set();
    let done = 0;
    // 续爬游标：shardIndex = 本轮从第几个省份分片开始（按省份循环推进，全部跑完回绕到第 1 个）
    const startIdx = provinces.length ? Math.min(Math.max(0, Math.floor(Number(cp.shardIndex) || 0)), provinces.length - 1) : 0;
    const perRun = maxProvinces > 0 ? Math.min(maxProvinces, provinces.length) : provinces.length;
    let failedIdx = -1;
    let wrapped = false;
    for (let k = 0; k < perRun; k++) {
      const idx = (startIdx + k) % provinces.length;
      const p = provinces[idx];
      done++;
      try {
        if (done > 1 && shardDelayMs > 0) await sleep(shardDelayMs);
        const geo = await geocodeCity({ city: '', province: p.fullName || p.name, fetchImpl });
        const q = buildOverpassQuery({ south: geo.south, west: geo.west, north: geo.north, east: geo.east }, limit > 0 ? limit * 2 : 0);
        const data = await queryOverpass(q, { fetchImpl, log });
        const part = parseOsmElements(data.elements || [], { province: p.name, now });
        for (const o of part) {
          if (seen.has(o.sourceItemId)) continue;
          seen.add(o.sourceItemId);
          out.push(o);
        }
        log(`OSM 分片 ${done}/${perRun} ${p.name}：${part.length} 条`);
      } catch (e) {
        if (failedIdx < 0) failedIdx = idx;
        log(`OSM 分片失败 ${p.name}：${e.message}`);
      }
    }
    const result = limit > 0 ? out.slice(0, limit) : out;
    // 有省份分片失败 → 下次从失败的那个省份重试（同一省份连续失败超过 2 次则跳过它）
    if (failedIdx >= 0) {
      const failKey = `shardIndex:${failedIdx}:1`;
      const count = (cp.stuckKey === failKey ? Number(cp.stuckCount) || 0 : 0) + 1;
      if (count > 2) {
        const skipIdx = (failedIdx + 1) % provinces.length;
        return finish(result, {
          shardIndex: skipIdx, round: startRound + (skipIdx === 0 ? 1 : 0), wrapped: skipIdx === 0,
          skipped: true, skippedKey: failKey, totalShards: provinces.length,
        });
      }
      return finish(result, { shardIndex: failedIdx, round: startRound, wrapped: false, stuckKey: failKey, stuckCount: count, totalShards: provinces.length });
    }
    const completedAll = maxProvinces <= 0 || perRun >= provinces.length;
    if (completedAll) return finish(result, { shardIndex: 0, round: startRound + 1, wrapped: true, totalShards: provinces.length });
    const nextIdx = (startIdx + perRun) % Math.max(1, provinces.length);
    wrapped = nextIdx <= startIdx;
    return finish(result, { shardIndex: nextIdx, round: startRound + (wrapped ? 1 : 0), wrapped, totalShards: provinces.length });
  }
  let box = bbox;
  if (!box) {
    const geo = await geocodeCity({ city, province, fetchImpl });
    log(`OSM 定位：${geo.displayName} → bbox ${geo.south},${geo.west},${geo.north},${geo.east}`);
    box = { south: geo.south, west: geo.west, north: geo.north, east: geo.east };
  }
  // 城市/自定义边界框：切成 3×3 片区，一次把所有片区跑完（= 全城全量）；maxTiles>0 时才按轮次截断
    const tiles = splitBboxTiles(box);
    const startTile = tiles.length ? Math.min(Math.max(0, Math.floor(Number(cp.tileIndex) || 0)), tiles.length - 1) : 0;
    const perRun = maxTiles > 0 ? Math.min(maxTiles, tiles.length) : tiles.length;
    const out = [];
    const seen = new Set();
    let done = 0;
    let failedTile = -1;
    for (let k = 0; k < perRun; k++) {
      const idx = (startTile + k) % tiles.length;
      try {
        if (k > 0 && shardDelayMs > 0) await sleep(shardDelayMs);
        const q = buildOverpassQuery(tiles[idx], limit > 0 ? limit * 2 : 0);
        const data = await queryOverpass(q, { fetchImpl, log });
        const part = parseOsmElements(data.elements || [], { city, province, now });
        for (const o of part) {
          if (seen.has(o.sourceItemId)) continue;
          seen.add(o.sourceItemId);
          out.push(o);
        }
        done++;
        log(`OSM 片区 ${idx + 1}/${tiles.length}：${part.length} 条`);
      } catch (e) {
        if (failedTile < 0) failedTile = idx;
        log(`OSM 片区失败 ${idx + 1}/${tiles.length}：${e.message}`);
      }
    }
    const result = limit > 0 ? out.slice(0, limit) : out;
    if (failedTile >= 0) {
      const failKey = `tileIndex:${failedTile}:1`;
      const count = (cp.stuckKey === failKey ? Number(cp.stuckCount) || 0 : 0) + 1;
      if (count > 2) {
        const skipIdx = (failedTile + 1) % tiles.length;
        return finish(result, {
          tileIndex: skipIdx, round: startRound + (skipIdx === 0 ? 1 : 0), wrapped: skipIdx === 0,
          skipped: true, skippedKey: failKey, totalTiles: tiles.length,
        });
      }
      return finish(result, { tileIndex: failedTile, round: startRound, wrapped: false, stuckKey: failKey, stuckCount: count, totalTiles: tiles.length });
    }
    if (perRun >= tiles.length) return finish(result, { tileIndex: 0, round: startRound + 1, wrapped: true, totalTiles: tiles.length });
  const nextTile = (startTile + perRun) % tiles.length;
  const wrapped = nextTile <= startTile;
  return finish(result, { tileIndex: nextTile, round: startRound + (wrapped ? 1 : 0), wrapped, totalTiles: tiles.length });
}
