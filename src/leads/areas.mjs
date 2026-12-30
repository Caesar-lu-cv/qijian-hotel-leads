/**
 * 全国省市范围解析
 * ------------------------------------------------------------------
 * 数据来自 config/cn_areas.json（31 个省级行政区 + 2241 个携程城市/区县 ID）。
 * 所有界面都先让用户选「省 / 市」，再由这里统一解析成城市 ID 列表，
 * 这样新闻、OSM、高德、携程、BOSS/飞猪/点评几个来源用的都是同一套范围。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanText, normalizeCity, normalizeProvince } from './normalize.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..');
const AREAS_FILE = path.join(ROOT, 'config', 'cn_areas.json');
const CITIES_FILE = path.join(ROOT, 'config', 'cn_cities.json');

let cache = null;

export function loadAreaData(force = false) {
  if (cache && !force) return cache;
  let raw = { provinces: [] };
  try {
    raw = JSON.parse(fs.readFileSync(AREAS_FILE, 'utf8'));
  } catch {
    raw = { provinces: [] };
  }
  const provinces = [];
  const cities = [];
  for (const p of raw.provinces || []) {
    const provinceName = normalizeProvince(p.name || p.fullName || '');
    if (!provinceName) continue;
    const pCities = [];
    for (const c of p.cities || []) {
      const name = cleanText(c.name || '');
      const cityId = Number(c.cityId);
      if (!name || !cityId) continue;
      const item = { name, cityId, province: provinceName, provinceFullName: p.fullName || p.name || '' };
      pCities.push(item);
      cities.push(item);
    }
    provinces.push({
      name: provinceName,
      fullName: cleanText(p.fullName || p.name || ''),
      cities: pCities,
      cityIds: [...new Set(pCities.map((c) => c.cityId))],
    });
  }
  // 兼容：cn_cities.json 里有、cn_areas.json 没归到省里的记录也保留（标记省份为空）
  try {
    const flat = JSON.parse(fs.readFileSync(CITIES_FILE, 'utf8'));
    if (Array.isArray(flat)) {
      const known = new Set(cities.map((c) => c.cityId));
      for (const c of flat) {
        const cityId = Number(c.cityId);
        if (!cityId || known.has(cityId)) continue;
        cities.push({
          name: cleanText(c.name || ''),
          cityId,
          province: normalizeProvince(c.province || ''),
          provinceFullName: cleanText(c.province || ''),
        });
      }
    }
  } catch { /* 全国清单缺失时仍可用省份数据 */ }
  cache = {
    provinces,
    cities,
    meta: raw.meta || {},
    byProvince: new Map(provinces.map((p) => [p.name, p])),
  };
  return cache;
}

export function listProvinces() {
  return loadAreaData().provinces.map((p) => ({
    name: p.name,
    fullName: p.fullName,
    cityCount: p.cities.length,
  }));
}

export function findProvince(name) {
  const key = normalizeProvince(name);
  if (!key) return null;
  return loadAreaData().byProvince.get(key) || null;
}

export function listCities(province = '') {
  const data = loadAreaData();
  if (!province || /^(全国|全部|all)$/i.test(String(province).trim())) return data.cities;
  const p = findProvince(province);
  return p ? p.cities : [];
}

/** 按城市名查携程 cityId；同名城市优先用 province 限定 */
export function lookupCityId(cityName, province = '') {
  const key = normalizeCity(cityName);
  if (!key) return '';
  const pKey = normalizeProvince(province);
  const matches = loadAreaData().cities.filter((c) =>
    normalizeCity(c.name) === key && (!pKey || c.province === pKey));
  if (matches.length) return String(matches[0].cityId);
  // 兼容旧配置：hn_cities.json 中可能有全国清单没收录的别名
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'hn_cities.json'), 'utf8'));
    const arr = Array.isArray(cfg) ? cfg : (cfg.cities || []);
    const hit = arr.find((c) => normalizeCity(c.name) === key);
    if (hit && Number(hit.cityId)) return String(hit.cityId);
  } catch { /* 忽略 */ }
  return '';
}

/**
 * 把省/市输入解析成采集范围
 * @param {{province?:string, city?:string, all?:boolean}} q
 * @returns {null | {
 *   kind:'city'|'province'|'national', province:string, city:string,
 *   name:string, cities:Array<{name:string,cityId:number,province:string}>,
 *   cityIds:number[], ambiguous?:boolean
 * }}
 */
export function resolveScope(q = {}) {
  const provinceRaw = cleanText(q.province || '');
  const cityRaw = cleanText(q.city || '');
  const data = loadAreaData();
  const all = q.all === true || /^(全国|全部|all)$/i.test(provinceRaw) || /^(全国|全部|all)$/i.test(cityRaw);
  if (all) {
    const cityIds = [...new Set(data.cities.map((c) => c.cityId))];
    return {
      kind: 'national', province: '全国', city: '全国', name: '全国',
      cities: data.cities, cityIds,
    };
  }
  const p = provinceRaw ? findProvince(provinceRaw) : null;
  if (provinceRaw && !p) {
    return null;
  }
  if (cityRaw) {
    const ck = normalizeCity(cityRaw);
    const matches = data.cities.filter((c) =>
      normalizeCity(c.name) === ck && (!p || c.province === p.name));
    if (matches.length) {
      const cityIds = [...new Set(matches.map((c) => c.cityId))];
      return {
        kind: 'city',
        province: p ? p.name : (matches[0].province || ''),
        city: normalizeCity(matches[0].name) || ck,
        name: matches[0].name,
        cities: matches,
        cityIds,
        ambiguous: matches.length > 1,
      };
    }
    // 兼容旧地名或直接传了不在全国清单的别名
    const id = lookupCityId(cityRaw, provinceRaw);
    if (id) {
      const item = { name: cleanText(cityRaw), cityId: Number(id), province: p ? p.name : normalizeProvince(provinceRaw) };
      return { kind: 'city', province: item.province, city: normalizeCity(cityRaw), name: item.name, cities: [item], cityIds: [item.cityId] };
    }
    return null;
  }
  if (p) {
    const cityIds = [...new Set(p.cities.map((c) => c.cityId))];
    return {
      kind: 'province', province: p.name, city: '', name: p.name,
      fullName: p.fullName,
      cities: p.cities, cityIds,
    };
  }
  return null;
}

export function scopeSummary(scope) {
  if (!scope) return '未设置范围';
  if (scope.kind === 'national') return `全国（${loadAreaData().provinces.length} 省 / ${scope.cityIds.length} 个城市）`;
  if (scope.kind === 'province') return `${scope.province}（全省 ${scope.cityIds.length} 个城市）`;
  return scope.province ? `${scope.province} · ${scope.city}` : scope.city;
}

export default {
  loadAreaData, listProvinces, findProvince, listCities, lookupCityId, resolveScope, scopeSummary,
};
