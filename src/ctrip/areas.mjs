/**
 * 地名字典：中文地名 → 携程 cityId / provinceId
 * ------------------------------------------------------------------
 * 为什么需要字典：实测携程的列表接口**不支持按关键词搜索**（destination.keyword 被忽略，
 * 永远返回默认城市），所以必须把地名翻译成 id。
 *
 * 字典来源有两条：
 *   1) 内置：河南 120 个城市（我们已用真实数据核对过 cityId）
 *   2) 自动学习：用网址/城市ID 采集过一次后，把数据里出现的「cityName → cityId」写回字典
 *      —— 这样客户第一次用网址，以后就能直接用名字
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const AREAS_FILE = path.join(ROOT, 'config', 'areas.json');
const NATIONAL_AREAS_FILE = path.join(ROOT, 'config', 'cn_areas.json');

/** 常见省级行政区 → provinceId（已核实的写实数；未核实的不写，避免猜错） */
const PROVINCE_PRESET = {
  河南: 9,
  湖北: 23,
};

/** 去掉常见行政区后缀，便于「洛阳」和「洛阳市」都能匹配 */
export function normalizeName(s) {
  return String(s || '')
    .replace(/\s+/g, '')
    .replace(/特别行政区$|(?:壮族|回族|维吾尔)?自治区$|自治州$|地区$|省$|市$|县$|区$|盟$|旗$/g, '')
    .trim();
}

function nationalData() {
  const out = { provinces: {}, cities: {} };
  try {
    const j = JSON.parse(fs.readFileSync(NATIONAL_AREAS_FILE, 'utf8'));
    for (const p of j.provinces || []) {
      const nm = normalizeName(p.name || p.fullName || '');
      if (!nm) continue;
      const entries = Array.isArray(p.cities) ? p.cities : [];
      const cityIds = [];
      for (const c of entries) {
        const id = Number(c.cityId);
        const cn = normalizeName(c.name);
        if (!id || !cn) continue;
        if (out.cities[cn] === undefined) out.cities[cn] = id;
        if (!cityIds.includes(id)) cityIds.push(id);
      }
      out.provinces[nm] = cityIds;
    }
  } catch { /* 全国清单缺失时只靠旧字典 */ }
  return out;
}

function loadFile() {
  let db;
  try {
    const j = JSON.parse(fs.readFileSync(AREAS_FILE, 'utf8'));
    db = {
      provinces: j.provinces || {},
      cities: j.cities || {},
    };
  } catch {
    // 首次运行（还没有 config/areas.json）时从内置城市清单装载。
    db = { provinces: Object.assign({}, PROVINCE_PRESET), cities: {} };
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'hn_cities.json'), 'utf8'));
      const arr = Array.isArray(cfg) ? cfg : (cfg.cities || []);
      for (const c of arr) {
        const id = Number(c.cityId);
        const nm = normalizeName(c.name);
        if (id && nm) db.cities[nm] = id;
      }
    } catch { /* 没有城市清单就只保留省级预置 */ }
  }
  // 全国清单：只补缺失的城市别名；省级 ID 仍以已核实的内置/学习值为准
  const nat = nationalData();
  for (const [k, v] of Object.entries(nat.cities)) {
    if (db.cities[k] === undefined) db.cities[k] = v;
  }
  db.provinceCityIds = nat.provinces;
  return db;
}

function saveFile(db) {
  try {
    fs.mkdirSync(path.dirname(AREAS_FILE), { recursive: true });
    fs.writeFileSync(AREAS_FILE, JSON.stringify(db, null, 1), 'utf8');
    return true;
  } catch { return false; }
}

/** 首次运行时把内置河南城市清单灌进字典（只补缺失的，不覆盖学习的） */
export function seedFromCitiesConfig() {
  const db = loadFile();
  let added = 0;
  // 省级预置
  for (const [k, v] of Object.entries(PROVINCE_PRESET)) {
    if (!db.provinces[k]) { db.provinces[k] = v; added++; }
  }
  // 河南城市清单
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'hn_cities.json'), 'utf8'));
    const arr = Array.isArray(cfg) ? cfg : (cfg.cities || []);
    for (const c of arr) {
      const id = Number(c.cityId);
      const nm = normalizeName(c.name);
      if (!id || !nm) continue;
      if (!db.cities[nm]) { db.cities[nm] = id; added++; }
    }
  } catch { /* 没有城市清单就跳过 */ }
  if (added) saveFile(db);
  return added;
}

/**
 * 解析一个地名
 * @returns {{ok:true, kind:'province'|'city', id:number, name:string} | {ok:false, name:string, hint:string}}
 */
export function resolveArea(name) {
  const db = loadFile();
  const nm = normalizeName(name);
  if (!nm) return { ok: false, name, hint: '地名为空' };
  const raw = String(name || '').trim();
  const looksProvince = /(省|自治区|特别行政区)$/.test(raw);

  const provinceHit = db.provinces[nm] !== undefined ? Number(db.provinces[nm]) : 0;
  const provinceCityIds = db.provinceCityIds && db.provinceCityIds[nm] ? db.provinceCityIds[nm] : [];
  const resolveProvince = () => {
    if (provinceHit > 0 || provinceCityIds.length) {
      return {
        ok: true, kind: 'province', id: provinceHit,
        cityIds: provinceCityIds.length ? provinceCityIds : undefined,
        name: nm,
      };
    }
    return null;
  };

  // 带“省/自治区”后缀时优先省份（例如“吉林省”不要误当成吉林市）
  if (looksProvince) {
    const p = resolveProvince();
    if (p) return p;
  }

  // 1) 精确命中城市（最精确）
  if (db.cities[nm] !== undefined) return { ok: true, kind: 'city', id: Number(db.cities[nm]), name };

  // 2) 精确命中省份（必须在模糊匹配之前，否则「测试省」会被「测试新城」抢走）
  const p = resolveProvince();
  if (p) return p;

  // 3) 模糊匹配城市：例如「郑州金水区」→ 命中「郑州」
  let fuzzy = null;
  for (const [k, v] of Object.entries(db.cities)) {
    if (!k) continue;
    if (!(nm.startsWith(k) || k.startsWith(nm))) continue;
    const diff = Math.abs(nm.length - k.length);
    if (diff > 3) continue;
    if (!fuzzy || k.length > fuzzy.name.length) fuzzy = { name: k, id: Number(v), diff };
  }
  if (fuzzy) return { ok: true, kind: 'city', id: fuzzy.id, name: fuzzy.name };

  return {
    ok: false,
    name,
    hint: `字典里没有「${name}」。两种解决办法：\n` +
      `   ① 先用携程采集一次（run_leads.bat 选 2，粘贴该城市/省份的网址），跑完程序会自动把这个地名记进 config\\areas.json，之后就能直接用名字；\n` +
      `   ② 或者在该行直接写 city=城市ID / provinceId=省份ID（ID 可以从携程网址里看到）`,
  };
}

/** 从采集到的数据里学习 cityName → cityId（准确的成对关系） */
export function learnFromRows(rows) {
  const db = loadFile();
  let added = 0;
  for (const r of rows) {
    const id = Number(r && r.cityId);
    const nm = normalizeName(r && r.cityName);
    if (!id || id <= 0 || !nm) continue;
    if (db.cities[nm] === undefined) { db.cities[nm] = id; added++; }
  }
  if (added) saveFile(db);
  return added;
}

/** 记录一个省级映射（省份名 → provinceId） */
export function learnProvince(name, provinceId) {
  const nm = normalizeName(name);
  const id = Number(provinceId);
  if (!nm || !id) return false;
  const db = loadFile();
  if (db.provinces[nm] === id) return false;
  db.provinces[nm] = id;
  return saveFile(db);
}

export function stats() {
  const db = loadFile();
  return {
    provinces: Object.keys(db.provinces).length,
    nationalProvinces: Object.keys(db.provinceCityIds || {}).length,
    cities: Object.keys(db.cities).length,
    file: AREAS_FILE,
  };
}

export default { resolveArea, learnFromRows, learnProvince, seedFromCitiesConfig, normalizeName, stats };
