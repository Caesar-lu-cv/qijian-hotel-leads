/**
 * 渠道续爬游标（跨轮次进度）
 * ------------------------------------------------------------------
 * 每个渠道把「上次跑到哪里」记在现有线索库（leads.sqlite / PostgreSQL）的
 * source_cursors 表里：key = 渠道 + 范围维度（城市 / 关键词 / URL 等）。
 * 下一次采集从这里继续，而不是每次从第 1 页 / 第 1 个分片重新开始；
 * 一个分片翻到底后回绕到第 1 页并 round+1（全量覆盖完再从头进入下一轮）。
 *
 * 游标字段（页码型渠道 fliggy / dianping / boss）：
 *   { page: 下一次起始页, round: 当前轮次, lastPage, totalPage, exhausted, wrapped, updatedAt }
 * 游标字段（关键词型 amap / news）：{ keywordIndex | queryIndex, page, round, ... }
 * 携程引擎的切片进度由 api_v2.mjs 自己持久化到 --state-out 指向的状态文件里。
 */
import { cleanText } from './normalize.mjs';

export const CURSOR_VERSION = 1;

/** 稳定的游标 key：渠道 + 排序后的范围维度（空值忽略）。 */
export function sourceCursorKey(source, scope = {}) {
  const s = cleanText(source).toLowerCase() || 'unknown';
  const parts = Object.entries(scope || {})
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
    .map(([k, v]) => `${cleanText(k)}=${String(v).trim()}`)
    .sort();
  return ['source', s, ...parts].join('|');
}

/** 页码/轮次归一化：容错旧数据或非法值。 */
export function cursorPage(cursor, { page = 0, round = 0 } = {}) {
  const src = cursor && typeof cursor === 'object' ? cursor : {};
  const p = Number(page) || Number(src.page) || 1;
  const r = Number(round) || Number(src.round) || 1;
  return {
    page: Math.max(1, Math.floor(p)),
    round: Math.max(1, Math.floor(r)),
  };
}

/**
 * 推进页码游标（纯函数）。
 * @param {object} o
 * @param {number} o.startPage   本轮起始页
 * @param {number} o.startRound  本轮轮次
 * @param {number} o.lastPage    本轮最后成功抓取的页（一页都没成功则为 startPage-1 或 0）
 * @param {number} o.totalPage   接口/页面声明的总页数（未知填 0）
 * @param {boolean} o.exhausted  本分片是否已翻到底（空页 / 无下一页 / 无新增）
 * @param {number} [o.blocked]   本页因风控/请求失败被拦（下一页要重试的页码，0=不是被拦）
 * @param {object} [o.prev]      上一次写入的游标（用于识别同一页连续被拦）
 * @param {number} [o.maxStuckRetries] 同一页最多重试几次，超过就跳过该页继续往后推进
 * @param {string} [o.now]       更新时间（测试可注入）
 * @returns {{version:number,page:number,round:number,lastPage:number,totalPage:number,exhausted:boolean,wrapped:boolean,updatedAt:string}}
 */
export function pageAdvance({
  startPage = 1, startRound = 1, lastPage = 0, totalPage = 0, exhausted = false,
  blocked = 0, prev = null, maxStuckRetries = 2, now = '',
} = {}) {
  const start = Math.max(1, Math.floor(Number(startPage) || 1));
  const startR = Math.max(1, Math.floor(Number(startRound) || 1));
  const last = Math.max(Number(lastPage) || 0, start - 1);
  const total = Math.max(0, Math.floor(Number(totalPage) || 0));
  const blockedPage = Math.max(0, Math.floor(Number(blocked) || 0));
  const maxRetries = Math.max(0, Math.floor(Number(maxStuckRetries) || 0));
  let page = last + 1;
  let round = startR;
  let wrapped = false;
  let stuckPage = 0;
  let stuckCount = 0;
  let skipped = false;
  if (exhausted) {
    page = 1;
    round = startR + 1;
    wrapped = true;
  } else if (total > 0 && page > total) {
    page = 1;
    round = startR + 1;
    wrapped = true;
  } else if (blockedPage > 0 && page === blockedPage) {
    // 同一页连续被拦/请求失败：重试 maxRetries 次后跳过该页，避免永远卡在同一页没有推进
    const prevStuck = prev && Number(prev.stuckPage) === blockedPage ? Number(prev.stuckCount) || 0 : 0;
    if (prevStuck >= maxRetries) {
      page = blockedPage + 1;
      skipped = true;
      if (total > 0 && page > total) {
        page = 1;
        round = startR + 1;
        wrapped = true;
      }
    } else {
      stuckPage = blockedPage;
      stuckCount = prevStuck + 1;
    }
  }
  const out = {
    version: CURSOR_VERSION,
    page,
    round,
    lastPage: last,
    totalPage: total,
    exhausted: Boolean(exhausted),
    wrapped,
    updatedAt: now || new Date().toISOString(),
  };
  if (stuckPage) { out.stuckPage = stuckPage; out.stuckCount = stuckCount; }
  if (skipped) { out.skipped = true; out.skippedPage = blockedPage; }
  return out;
}

/**
 * 每个渠道「每次最多推进多少」的默认值：全部 0 = 不限 → 客户点一次就把当前城市/范围的「全量列表」爬完落库
 * （不再按每轮推进量把一次点击截断成部分数据）：
 *   fliggy：整表全部页；dianping/boss/amap：全部关键词 × 每个关键词全部页；
 *   news：全部查询词；osm：全部片区/省份分片；ctrip：全部排序 × 全部类型 × 全部星级（每城 100 个切片）× 全部页。
 * 整城全量跑完后再点开始 → 游标回绕进入下一轮（round+1，重新核对新增），城市队列则切到下一个城市。
 * 可在 config/leads.json 的 cursorSteps 里按渠道覆盖，或命令行 --step-pages / --step-slices 等（>0 才按段截断）。
 */
export const DEFAULT_STEPS = {
  fliggy: 0,
  dianping: 0,
  boss: 0,
  amap: 0,
  news: 0,
  osm: 0,
  ctrip: 0,
};

const STEP_FLAGS = {
  fliggy: 'step-pages',
  dianping: 'step-pages',
  boss: 'step-pages',
  amap: 'step-pages',
  news: 'step-queries',
  osm: 'step-shards',
  ctrip: 'step-slices',
};

/** 解析某渠道的每轮推进量；0 = 不限（一次跑完整份列表，下次回绕）。 */
export function resolveStepBudget(source, { opts = {}, cfg = {} } = {}) {
  const key = String(source || '').toLowerCase();
  const flag = STEP_FLAGS[key];
  const candidates = [
    opts && opts.step !== undefined ? opts.step : undefined,
    flag && opts && opts[flag] !== undefined ? opts[flag] : undefined,
    cfg && cfg.cursorSteps && cfg.cursorSteps[key] !== undefined ? cfg.cursorSteps[key] : undefined,
  ];
  for (const v of candidates) {
    if (v === undefined || v === null || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return DEFAULT_STEPS[key] ?? 0;
}

/**
 * 本轮在起始位置就整轮失败（一条数据都没拿到，collector 直接抛错）时，也要让游标能继续推进：
 * 记录「同一位置连续失败次数」，超过 maxStuckRetries 后跳过该页/该分片，避免永久卡在同一个被拦页。
 * 返回新的游标对象（不改变传入的 prev）；没有可推进的游标时返回 null。
 */
export function advanceAfterFailure(prev, { maxStuckRetries = 2, now = '' } = {}) {
  if (!prev || typeof prev !== 'object' || Array.isArray(prev)) return null;
  const at = now || new Date().toISOString();
  const has = (k) => prev[k] !== undefined && prev[k] !== null && prev[k] !== '';
  const max = Math.max(0, Math.floor(Number(maxStuckRetries) || 0));
  const idxKeys = ['keywordIndex', 'queryIndex', 'shardIndex', 'tileIndex'];
  const idxKey = idxKeys.find(has);
  if (has('page') && !idxKey) {
    // 页码型：fliggy / dianping / boss
    const page = Math.max(1, Math.floor(Number(prev.page) || 1));
    const count = (Number(prev.stuckPage) === page ? Number(prev.stuckCount) || 0 : 0) + 1;
    if (count > max) {
      const total = Number(prev.totalPage) || 0;
      let nextPage = page + 1;
      let round = Number(prev.round) || 1;
      let wrapped = false;
      if (total > 0 && nextPage > total) { nextPage = 1; round += 1; wrapped = true; }
      const out = { ...prev, page: nextPage, round, wrapped, exhausted: false, skipped: true, skippedPage: page, updatedAt: at };
      delete out.stuckPage; delete out.stuckCount;
      return out;
    }
    return { ...prev, stuckPage: page, stuckCount: count, updatedAt: at };
  }
  if (idxKey) {
    // 索引型：amap(keywordIndex) / news(queryIndex) / osm(shardIndex|tileIndex)
    const idx = Math.max(0, Math.floor(Number(prev[idxKey]) || 0));
    const page = Math.max(1, Math.floor(Number(prev.page) || 1));
    const key = `${idxKey}:${idx}:${page}`;
    const count = (prev.stuckKey === key ? Number(prev.stuckCount) || 0 : 0) + 1;
    if (count > max) {
      const totalKey = { keywordIndex: 'totalKeywords', queryIndex: 'totalQueries', shardIndex: 'totalShards', tileIndex: 'totalTiles' }[idxKey];
      const total = Number(prev[totalKey]) || 0;
      const nextIdx = total > 0 ? (idx + 1) % total : idx + 1;
      const wrapped = total > 0 ? nextIdx === 0 || nextIdx <= idx : false;
      const round = (Number(prev.round) || 1) + (wrapped ? 1 : 0);
      const out = {
        ...prev, [idxKey]: nextIdx, page: 1, round, wrapped, skipped: true, skippedKey: key, updatedAt: at,
      };
      delete out.stuckKey; delete out.stuckCount;
      return out;
    }
    return { ...prev, stuckKey: key, stuckCount: count, updatedAt: at };
  }
  return null;
}

/**
 * 同一位置连续失败（风控/请求失败）计数：返回 { skip, stuckKey?, stuckCount? }。
 * prev 是上一次写入的游标；key 是「关键词/查询词/分片 + 页码」组成的稳定位置标识。
 * 超过 maxStuckRetries 次返回 skip=true → 调用方跳过该页/该分片继续往后推进。
 */
export function stuckCheck(prev, key, { maxStuckRetries = 2 } = {}) {
  const max = Math.max(0, Math.floor(Number(maxStuckRetries) || 0));
  const count = (prev && prev.stuckKey === key ? Number(prev.stuckCount) || 0 : 0) + 1;
  if (count > max) return { skip: true, stuckKey: '', stuckCount: 0 };
  return { skip: false, stuckKey: key, stuckCount: count };
}

/**
 * 各渠道的「稳定维度」游标 key + 旧 key 认领前缀。
 * 游标只跟渠道 + 城市/省份（+ 显式自定义的关键词/查询词）挂钩，
 * 绝不拼 Cookie、会话、登录窗口地址、列表网址等登录会改写的东西。
 * @param {string} source
 * @param {object} ctx { city, province, cityCode, keywords, customKeywords, queries, bbox, all }
 * @returns {{key:string, legacy:string[]}}
 */
export function sourceCursorKeys(source, ctx = {}) {
  const s = cleanText(source).toLowerCase();
  const city = cleanText(ctx.city || '');
  const province = cleanText(ctx.province || '');
  const mk = (scope) => sourceCursorKey(s, scope);
  if (s === 'fliggy' || s === 'dianping') {
    const legacy = city ? [`source|${s}|city=${city}|url=`] : [];
    return { key: mk({ city, province }), legacy };
  }
  if (s === 'boss') {
    const cityCode = cleanText(ctx.cityCode || '');
    const legacy = city ? [`source|boss|city=${city}|`] : [];
    return { key: mk({ city, province, cityCode }), legacy };
  }
  if (s === 'amap') {
    const kw = cleanText(ctx.keywords || '');
    if (ctx.customKeywords && kw) return { key: mk({ city, province, keywords: kw }), legacy: [] };
    const legacy = city
      ? [`source|amap|city=${city}|`]
      : [`source|amap|keywords=`, ...(province ? [`source|amap|province=${province}`] : [])];
    return { key: mk({ city, province }), legacy };
  }
  if (s === 'news') {
    // 新闻：默认查询词列表由程序内置轮换（游标里只记 queryIndex），key 只跟城市/省份走
    if (ctx.customQueries && cleanText(ctx.queries || '')) {
      return { key: mk({ city, province, queries: cleanText(ctx.queries) }), legacy: [] };
    }
    const legacy = city ? [`source|news|city=${city}|`] : [];
    return { key: mk({ city, province }), legacy };
  }
  if (s === 'osm') {
    return { key: mk({ city, province, bbox: cleanText(ctx.bbox || ''), all: ctx.all ? '1' : '0' }), legacy: [] };
  }
  return { key: mk({ city, province }), legacy: [] };
}

/** 给结果数组挂上游标（数组可正常展开/遍历，附加属性不会混进数据）。 */
export function attachCursor(arr, cursor) {
  try {
    Object.defineProperty(arr, 'nextCursor', { value: cursor, enumerable: false, configurable: true, writable: true });
  } catch { /* 冻结数组等极端情况忽略 */ }
  return arr;
}

/** 从线索库读取游标；没有或损坏时返回 null。 */
export async function readSourceCursor(store, key) {
  if (!store || typeof store.getCursor !== 'function' || !key) return null;
  try {
    const v = await store.getCursor(key);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

/** 写入游标（合并 version / updatedAt）。 */
export async function writeSourceCursor(store, key, state, { now = '' } = {}) {
  if (!store || typeof store.setCursor !== 'function' || !key || !state || typeof state !== 'object') return null;
  const value = {
    ...state,
    version: CURSOR_VERSION,
    updatedAt: now || state.updatedAt || new Date().toISOString(),
  };
  try { await store.setCursor(key, value); } catch { /* 游标写失败不影响本轮结果 */ }
  return value;
}

/**
 * 兼容旧版游标 key（1.8.14 及以前把列表网址拼进了 key，登录后网址一变就换了 key）：
 * 新 key 还没有记录时，从旧 key 里认领最近更新的那条进度并迁到新 key。
 * @param {object} store  线索库
 * @param {string} key    新 key
 * @param {string[]} legacyPrefixes 旧 key 前缀（如 source|fliggy|city=郑州|url=）
 */
export async function adoptLegacyCursor(store, key, legacyPrefixes = [], { now = '' } = {}) {
  if (!store || typeof store.listCursors !== 'function' || !key) return null;
  const prefixes = (Array.isArray(legacyPrefixes) ? legacyPrefixes : [legacyPrefixes]).filter(Boolean);
  if (!prefixes.length) return null;
  let rows = [];
  try { rows = await store.listCursors(); } catch { return null; }
  let best = null;
  for (const row of rows || []) {
    const k = String((row && row.key) || '');
    if (!k || k === key) continue;
    if (!prefixes.some((p) => k.startsWith(p))) continue;
    if (!row.state || typeof row.state !== 'object' || Array.isArray(row.state)) continue;
    if (!best || String(row.updatedAt || '') > String(best.updatedAt || '')) best = row;
  }
  if (!best) return null;
  const state = { ...best.state, migratedFrom: best.key };
  await writeSourceCursor(store, key, state, { now });
  return state;
}

/** 给日志用的一行进度说明。 */
export function describeCursor(cursor) {
  if (!cursor || typeof cursor !== 'object') return '';
  const bits = [];
  if (Number(cursor.round) > 1) bits.push(`第 ${cursor.round} 轮`);
  if (cursor.keywordIndex !== undefined || cursor.queryIndex !== undefined || cursor.shardIndex !== undefined || cursor.tileIndex !== undefined) {
    const idx = cursor.keywordIndex ?? cursor.queryIndex ?? cursor.shardIndex ?? cursor.tileIndex;
    bits.push(`分片 #${Number(idx) + 1}`);
  }
  if (Number(cursor.page) > 1) bits.push(`第 ${cursor.page} 页起`);
  else if (Number(cursor.round) > 1 || cursor.wrapped) bits.push('回到第 1 页');
  if (cursor.skipped) bits.push(`跳过被拦页`);
  return bits.join('，');
}

export default {
  CURSOR_VERSION, DEFAULT_STEPS, sourceCursorKey, sourceCursorKeys, cursorPage, pageAdvance, resolveStepBudget,
  advanceAfterFailure, stuckCheck, attachCursor, readSourceCursor, writeSourceCursor, adoptLegacyCursor, describeCursor,
};
