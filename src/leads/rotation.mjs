/**
 * 城市队列自动轮换
 * ------------------------------------------------------------------
 * 客户一直待在同一个城市也可以轮换采集目标（不是切 IP，也不是切账号）。
 * 队列可以来自：
 *   - 显式城市列表：config.rotation.cities 或 --rotate-cities "成都,重庆,西安"（支持 "四川:成都"）
 *   - 按省展开：config.rotation.provinces 或 --rotate-provinces "四川,云南"（"全国" = 全国城市）
 *   - 都没有时：沿用默认省份的全部城市
 * 状态持久化在 <dataDir>/rotation/state.json，后台守护重启后会从上次的城市继续。
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadAreaData, resolveScope } from './areas.mjs';
import { cleanText, normalizeCity } from './normalize.mjs';

const NATIONAL_RE = /^(全国|全部|all)$/i;

function splitList(value) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.flatMap((x) => splitList(x));
  return String(value)
    .split(/[\n,，;；]+/)
    .map((s) => cleanText(s))
    .filter(Boolean);
}

function firstNonEmpty(...values) {
  for (const v of values) {
    const list = splitList(v);
    if (list.length) return list;
  }
  return [];
}

function itemOfScope(scope) {
  return {
    province: scope.province || '',
    city: scope.name || scope.city || '',
  };
}

/** 解析单个城市描述：支持 "成都"、"成都市"、"四川:成都"、"四川/成都"、"四川省成都市" */
export function resolveCityToken(token) {
  const raw = cleanText(token);
  if (!raw) return null;

  let provRaw = '';
  let cityRaw = raw;
  const delim = raw.match(/^(.+?)\s*[:：/·|]\s*(.+)$/);
  if (delim) {
    provRaw = delim[1].trim();
    cityRaw = delim[2].trim();
  } else {
    outer:
    for (const p of loadAreaData().provinces) {
      for (const prefix of [p.fullName, p.name]) {
        if (!prefix || !raw.startsWith(prefix)) continue;
        const rest = raw.slice(prefix.length)
          .replace(/^(省|市|壮族自治区|回族自治区|维吾尔自治区|自治区)/, '')
          .trim();
        if (rest) {
          provRaw = p.name;
          cityRaw = rest;
          break outer;
        }
      }
    }
  }

  const scope = provRaw
    ? resolveScope({ province: provRaw, city: cityRaw })
    : resolveScope({ city: cityRaw });
  if (!scope || scope.kind !== 'city') {
    throw new Error(`无法识别城市：${raw}（可写成 “四川:成都” 或只写城市名）`);
  }
  return itemOfScope(scope);
}

function expandProvince(provinceRaw) {
  const name = cleanText(provinceRaw);
  if (!name) return [];
  if (NATIONAL_RE.test(name)) {
    return loadAreaData().cities.map((c) => ({ province: c.province || '', city: c.name }));
  }
  const scope = resolveScope({ province: name });
  if (!scope || scope.kind !== 'province') {
    throw new Error(`无法识别省份：${name}（可用省份名见 config/cn_areas.json）`);
  }
  return scope.cities.map((c) => ({ province: scope.province, city: c.name }));
}

function dedupeQueue(items) {
  const out = [];
  const seen = new Set();
  for (const it of items || []) {
    const province = cleanText(it.province || '');
    const city = cleanText(it.city || '');
    if (!city) continue;
    const key = `${normalizeCity(province)}|${normalizeCity(city)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ province, city });
  }
  return out;
}

/** 根据 CLI 参数 + 配置生成轮换城市队列 */
export function buildCityQueue(opts = {}, cfg = {}) {
  const rot = (cfg && cfg.rotation) || {};
  const cities = firstNonEmpty(opts['rotate-cities'], opts.rotateCities, rot.cities);
  let queue = [];
  if (cities.length) {
    queue = cities.map((token) => {
      const it = resolveCityToken(token);
      if (!it) throw new Error(`无法识别城市：${token}`);
      return it;
    });
    return dedupeQueue(queue);
  }

  const provinces = firstNonEmpty(opts['rotate-provinces'], opts.rotateProvinces, rot.provinces);
  if (provinces.length) {
    for (const p of provinces) queue.push(...expandProvince(p));
    return dedupeQueue(queue);
  }

  // 没有显式队列时的回退顺序：
  // 1) --all / 全国；2) CLI --city 单城；3) CLI --province 全省；4) 配置默认省全省；5) 配置默认城市单城
  const provRaw = cleanText(opts.province || '');
  const cityRaw = cleanText(opts.city || '');
  if (opts.all === true || NATIONAL_RE.test(provRaw) || NATIONAL_RE.test(cityRaw)) {
    return dedupeQueue(expandProvince('全国'));
  }
  if (cityRaw) {
    const scope = resolveScope({ province: provRaw, city: cityRaw });
    if (scope && scope.kind === 'city') return dedupeQueue([itemOfScope(scope)]);
  }
  if (provRaw) return dedupeQueue(expandProvince(provRaw));

  const dProv = cleanText(cfg.defaultProvince || '');
  const dCity = cleanText(cfg.defaultCity || '');
  if (dProv) return dedupeQueue(expandProvince(dProv));
  if (dCity) {
    const scope = resolveScope({ city: dCity });
    if (scope && scope.kind === 'city') return dedupeQueue([itemOfScope(scope)]);
  }
  return [];
}

export function rotationStatePath(dataDir) {
  return path.join(dataDir, 'rotation', 'state.json');
}

export function readRotationState(dataDir) {
  try {
    const obj = JSON.parse(fs.readFileSync(rotationStatePath(dataDir), 'utf8'));
    return obj && typeof obj === 'object' && Array.isArray(obj.queue) ? obj : null;
  } catch {
    return null;
  }
}

export function saveRotationState(dataDir, state) {
  const file = rotationStatePath(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return state;
}

function sameQueue(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (normalizeCity(a[i].province || '') !== normalizeCity(b[i].province || '') ||
        normalizeCity(a[i].city || '') !== normalizeCity(b[i].city || '')) return false;
  }
  return true;
}

/** 读取并初始化（或沿用）轮换状态；队列变化时尽量保留当前城市的位置 */
export function ensureRotationState(dataDir, queue, {
  now = new Date(), dwellMinutes = 120, maxRoundsPerCity = 0, doneWhenNoNew = true,
} = {}) {
  const cleanQueue = dedupeQueue(queue);
  if (!cleanQueue.length) throw new Error('轮换城市队列为空');
  const nowIso = new Date(now).toISOString();
  const prev = readRotationState(dataDir);
  let state;
  if (prev && sameQueue(prev.queue, cleanQueue)) {
    state = prev;
    if (!Number.isInteger(state.index) || state.index < 0 || state.index >= cleanQueue.length) state.index = 0;
    if (!state.cityStartedAt) state.cityStartedAt = nowIso;
    state.queue = cleanQueue;
  } else {
    let index = 0;
    let startedAt = nowIso;
    if (prev && Array.isArray(prev.queue) && prev.queue.length) {
      const cur = prev.queue[prev.index] || prev.queue[0];
      const pos = cur ? cleanQueue.findIndex((c) =>
        normalizeCity(c.province) === normalizeCity(cur.province) &&
        normalizeCity(c.city) === normalizeCity(cur.city)) : -1;
      if (pos >= 0) {
        index = pos;
        startedAt = prev.cityStartedAt || nowIso;
      }
    }
    state = {
      version: 1,
      queue: cleanQueue,
      index,
      cityStartedAt: startedAt,
      roundsAtCity: 0,
      lastRunAt: '',
      lastRun: null,
      lastSwitch: null,
      lastAdvance: '',
      createdAt: nowIso,
    };
  }
  state.version = state.version || 1;
  state.dwellMinutes = dwellMinutes;
  state.maxRoundsPerCity = maxRoundsPerCity;
  state.doneWhenNoNew = Boolean(doneWhenNoNew);
  state.updatedAt = nowIso;
  return saveRotationState(dataDir, state);
}

/** 当前轮换城市 */
export function currentRotationCity(state) {
  if (!state || !Array.isArray(state.queue) || !state.queue.length) return null;
  return state.queue[state.index] || state.queue[0];
}

/**
 * 一轮采集完成后推进轮换状态。
 * 切换条件（任一满足）：
 *  1) 本城市已停留 >= dwellMinutes（可为 0：每轮切一个）
 *  2) 本城市已跑满 maxRoundsPerCity 轮
 *  3) doneWhenNoNew 且本轮有观察数据、但没有新增线索（“这个城市差不多了”）
 * 纯函数：不读写磁盘，返回新的状态对象。
 */
export function updateRotationState(state, result = {}, {
  now = new Date(), dwellMinutes, maxRoundsPerCity, doneWhenNoNew,
} = {}) {
  const next = JSON.parse(JSON.stringify(state));
  if (!Array.isArray(next.queue) || !next.queue.length) return next;
  if (!Number.isInteger(next.index) || next.index < 0 || next.index >= next.queue.length) next.index = 0;
  const nowDate = new Date(now);
  const nowIso = nowDate.toISOString();
  const dwell = Number(dwellMinutes ?? next.dwellMinutes ?? 120);
  const maxRounds = Number(maxRoundsPerCity ?? next.maxRoundsPerCity ?? 0) || 0;
  const allowNoNew = doneWhenNoNew === undefined
    ? (next.doneWhenNoNew !== false)
    : Boolean(doneWhenNoNew);

  next.roundsAtCity = Number(next.roundsAtCity || 0) + 1;
  next.lastRunAt = nowIso;
  next.lastRun = {
    runId: result.runId || '',
    status: result.status || '',
    created: Number(result.created || 0),
    observations: Number(result.observations || 0),
    errors: Array.isArray(result.errors) ? result.errors.length : Number(result.errors || 0),
  };
  const startedMs = Date.parse(next.cityStartedAt || nowIso);
  const elapsedMin = Number.isFinite(startedMs) ? (nowDate.getTime() - startedMs) / 60000 : 0;

  let reason = '';
  if (Number.isFinite(dwell) && dwell >= 0 && elapsedMin >= dwell) {
    reason = `已停留 ${Math.max(0, Math.floor(elapsedMin))} 分钟（达到 ${dwell} 分钟）`;
  } else if (maxRounds > 0 && next.roundsAtCity >= maxRounds) {
    reason = `本城市已跑 ${next.roundsAtCity} 轮`;
  } else if (allowNoNew && result.status !== 'failed' &&
             next.lastRun.observations > 0 && next.lastRun.created === 0) {
    reason = '本轮有数据但无新增线索（本城市差不多了）';
  }

  next.lastAdvance = '';
  if (reason) {
    const from = next.queue[next.index];
    next.index = (next.index + 1) % next.queue.length;
    const to = next.queue[next.index];
    next.cityStartedAt = nowIso;
    next.roundsAtCity = 0;
    next.lastAdvance = reason;
    next.lastSwitch = {
      from: from.city,
      fromProvince: from.province,
      to: to.city,
      toProvince: to.province,
      reason,
      at: nowIso,
    };
  }
  next.updatedAt = nowIso;
  return next;
}

export default {
  buildCityQueue, resolveCityToken, rotationStatePath, readRotationState, saveRotationState,
  ensureRotationState, currentRotationCity, updateRotationState,
};
