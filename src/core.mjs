import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildZip, buildStoreZip } from './zip.mjs';

export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 运行时从 package.json 取版本号（不再写死）
export const VERSION = (() => {
  for (const p of [path.join(APP_ROOT, 'package.json'), path.join(APP_ROOT, '..', 'app.asar', 'package.json')]) {
    try {
      const v = JSON.parse(fs.readFileSync(p, 'utf8')).version;
      if (v) return String(v);
    } catch { /* 试下一个位置 */ }
  }
  return '0.0.0';
})();
export const SCHEMA_VERSION = 1;
export const DEFAULT_UNIT_SIZE = 100;
export const XLSX_MAX_DATA_ROWS = 1048575;
export const OUTPUT_COLUMNS = [
  '序号', '酒店名称', '城市', '地址', '电话', '星级', '评分', '点评数',
  '开业时间', '装修时间', '客房数', '房态', '位置', '采集批次',
  '命中次数', '备注', '酒店ID', '详情链接',
];

export class AppError extends Error {
  constructor(message, code = 'ERROR', exitCode = 1, details = null) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nowIso = () => new Date().toISOString();
const pad2 = (n) => String(n).padStart(2, '0');

export function stamp(date = new Date()) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}_` +
    `${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}_${String(date.getMilliseconds()).padStart(3, '0')}`;
}

export function resolvePaths(dataDir) {
  const root = path.resolve(dataDir);
  return {
    root,
    raw: path.join(root, 'raw'),
    batches: path.join(root, 'raw', 'batches'),
    imports: path.join(root, 'raw', 'imports'),
    state: path.join(root, 'state'),
    tasks: path.join(root, 'state', 'tasks'),
    out: path.join(root, 'out'),
    logs: path.join(root, 'out', 'logs'),
    logFile: path.join(root, 'out', 'logs', 'app.log'),
    tmp: path.join(root, 'out', 'tmp'),
  };
}

function toText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'object') return '';
  return String(v)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\r\n\t]+/g, ' ')
    .replace(/^\uFEFF/, '')
    .trim();
}

function firstVal(o, keys) {
  if (!isObj(o)) return '';
  for (const k of keys) {
    const v = o[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return '';
}

function pickWithKey(o, keys) {
  if (!isObj(o)) return { key: null, value: '' };
  for (const k of keys) {
    const v = o[k];
    if (v !== undefined && v !== null && v !== '') return { key: k, value: v };
  }
  return { key: null, value: '' };
}

const ID_KEYS = ['hotelId', 'hotel_id', 'hotelIdStr', 'hotelID', 'HotelId', 'hotelid', 'id', 'ID', 'hid'];
const DETAIL_MARKER_KEYS = [
  'phone', 'tel', 'telephone', 'realTel', 'realPhone', 'Phone',
  'openTime', 'openDate', 'open_time', 'openingTime',
  'decorateTime', 'renovateTime', 'decorate_time', 'renovationTime',
  'roomCount', 'roomNum', 'rooms', 'room_count',
];

function flattenLegacy(raw) {
  const s = { ...raw };
  const hi = isObj(raw.hotelInfo) ? raw.hotelInfo : null;
  const assign = (k, v) => {
    if ((s[k] === undefined || s[k] === null || s[k] === '') && v !== undefined && v !== null && v !== '') s[k] = v;
  };
  if (hi) {
    const summary = isObj(hi.summary) ? hi.summary : {};
    const nameInfo = isObj(hi.nameInfo) ? hi.nameInfo : {};
    const pos = isObj(hi.positionInfo) ? hi.positionInfo : {};
    const starInfo = isObj(hi.hotelStarInfo) ? hi.hotelStarInfo : (isObj(hi.hotelStar) ? hi.hotelStar : {});
    const comment = isObj(hi.commentInfo) ? hi.commentInfo : {};
    const price = isObj(hi.priceInfo) ? hi.priceInfo : {};
    assign('hotelId', summary.hotelId ?? hi.hotelId);
    assign('name', nameInfo.name ?? nameInfo.hotelName ?? summary.name);
    assign('cityId', pos.cityId ?? hi.cityId);
    assign('cityName', pos.cityName ?? hi.cityName);
    assign('address', pos.address ?? hi.address);
    assign('position', pos.positionDesc ?? pos.districtName ?? pos.position ?? hi.position);
    assign('star', starInfo.star ?? starInfo.starLevel ?? hi.hotelStar);
    assign('score', comment.commentScore ?? hi.score);
    assign('comments', comment.commentCount ?? comment.commentNum ?? hi.comments);
    assign('price', price.price ?? hi.price);
    assign('status', hi.status);
    assign('url', hi.url);
  }
  const contact = isObj(raw.contact) ? raw.contact : null;
  if (contact) {
    assign('phone', contact.phone ?? contact.tel ?? contact.telephone ?? contact.realTel);
    assign('address', contact.address);
  }
  return s;
}

function looksLikeDetail(raw) {
  if (isObj(raw.contact) && Object.keys(raw.contact).length) return true;
  const s = flattenLegacy(raw);
  return DETAIL_MARKER_KEYS.some((k) => toText(s[k]) !== '');
}

function detectType(raw, forcedKind, fileHint) {
  if (forcedKind === 'list' || forcedKind === 'detail') return forcedKind;
  if (/detail|详情|(^|[_-])det([_.-]|$)/i.test(fileHint)) return 'detail';
  if (/(^|[_-])(list|rows)([_.-]|$)|hn_v2_rows|hn_api_all|名单/i.test(fileHint)) return 'list';
  return looksLikeDetail(raw) ? 'detail' : 'list';
}

function normalizeRecord(raw, type, task, meta) {
  if (isObj(raw) && typeof raw.__invalid === 'string') {
    return { bad: true, code: raw.__invalid, message: raw.__invalid === 'EMPTY_ARRAY' ? '空数组没有记录' : '非对象记录' };
  }
  if (!isObj(raw)) return { bad: true, code: 'BAD_RECORD', message: '记录不是 JSON 对象' };
  const s = flattenLegacy(raw);
  const idPick = pickWithKey(s, ID_KEYS);
  if (idPick.key === null) return { bad: true, code: 'MISSING_ID', message: '缺少酒店 ID' };
  if (typeof idPick.value === 'number' && !Number.isSafeInteger(idPick.value)) {
    return { bad: true, code: 'UNSAFE_NUMERIC_ID', message: '酒店 ID 为超出安全整数范围的数字，可能已丢失精度' };
  }
  const id = toText(idPick.value);
  if (!id) return { bad: true, code: 'MISSING_ID', message: '酒店 ID 为空' };
  if (type === 'detail') {
    const phone = firstVal(s, ['phone', 'tel', 'telephone', 'realTel', 'realPhone', 'Phone']);
    const url = firstVal(s, ['url', 'detailUrl']);
    const rec = {
      schemaVersion: SCHEMA_VERSION,
      type: 'detail',
      id,
      name: toText(firstVal(s, ['name', 'hotelName', 'hotel_name', 'title', 'Name'])),
      cityName: toText(firstVal(s, ['cityName', 'city', 'city_name', 'CityName'])),
      cityId: toText(firstVal(s, ['cityId', 'city_id', 'cityid', 'CityId'])),
      address: toText(firstVal(s, ['address', 'addr', 'addrDesc', 'addressDesc', 'Address'])),
      position: toText(firstVal(s, ['position', 'positionDesc', 'location', 'districtName'])),
      star: toText(firstVal(s, ['star', 'starLevel', 'hotelStar', 'HotelStar'])),
      score: toText(firstVal(s, ['score', 'commentScore', 'rating', 'Rating'])),
      comments: toText(firstVal(s, ['comments', 'commentCount', 'commenterNumber', 'commentNum'])),
      price: toText(firstVal(s, ['price', 'Price'])),
      status: toText(firstVal(s, ['status', 'Status'])),
      phone: toText(phone),
      openTime: toText(firstVal(s, ['openTime', 'openDate', 'open_time', 'openingTime'])),
      decorateTime: toText(firstVal(s, ['decorateTime', 'renovateTime', 'decorate_time', 'renovationTime'])),
      roomCount: toText(firstVal(s, ['roomCount', 'roomNum', 'rooms', 'room_count'])),
      url: toText(url) || `https://hotels.ctrip.com/hotels/detail/?hotelId=${encodeURIComponent(id)}`,
      collectedAt: toText(firstVal(s, ['collectedAt', 'ts', 'recordedAt', 'recordTime', 'collectTime'])),
      meta: {
        ...meta,
        sourceBatch: toText(firstVal(s, ['batch', 'srcType', 'sourceBatch'])),
        sliceLabel: toText(firstVal(s, ['sliceLabel', 'sliceKey', 'slice'])),
      },
      raw,
    };
    return { type: 'detail', record: rec };
  }
  const priceText = toText(firstVal(s, ['price', 'Price']));
  const statusRaw = toText(firstVal(s, ['status', 'Status']));
  const url = firstVal(s, ['url', 'detailUrl']);
  const rec = {
    schemaVersion: SCHEMA_VERSION,
    type: 'list',
    id,
    name: toText(firstVal(s, ['name', 'hotelName', 'hotel_name', 'title', 'Name'])),
    cityName: toText(firstVal(s, ['cityName', 'city', 'city_name', 'CityName'])),
    cityId: toText(firstVal(s, ['cityId', 'city_id', 'cityid', 'CityId'])),
    address: toText(firstVal(s, ['address', 'addr', 'addrDesc', 'addressDesc', 'Address'])),
    position: toText(firstVal(s, ['position', 'positionDesc', 'location', 'districtName'])),
    star: toText(firstVal(s, ['star', 'starLevel', 'hotelStar', 'HotelStar'])),
    score: toText(firstVal(s, ['score', 'commentScore', 'rating', 'Rating'])),
    comments: toText(firstVal(s, ['comments', 'commentCount', 'commenterNumber', 'commentNum'])),
    price: priceText,
    status: statusRaw || (priceText !== '' ? '有报价' : '未报价'),
    phone: toText(firstVal(s, ['phone', 'tel', 'telephone', 'realTel', 'realPhone'])),
    openTime: toText(firstVal(s, ['openTime', 'openDate', 'open_time', 'openingTime'])),
    decorateTime: toText(firstVal(s, ['decorateTime', 'renovateTime', 'decorate_time', 'renovationTime'])),
    roomCount: toText(firstVal(s, ['roomCount', 'roomNum', 'rooms', 'room_count'])),
    url: toText(url) || `https://hotels.ctrip.com/hotels/detail/?hotelId=${encodeURIComponent(id)}`,
    collectedAt: toText(firstVal(s, ['collectedAt', 'ts', 'recordedAt', 'recordTime', 'collectTime'])),
    meta: {
      ...meta,
      sourceBatch: toText(firstVal(s, ['batch', 'srcType', 'sourceBatch'])),
      sliceLabel: toText(firstVal(s, ['sliceLabel', 'sliceKey', 'slice'])),
    },
    raw,
  };
  return { type: 'list', record: rec };
}

function normCityName(v) {
  return toText(v).replace(/市$/, '');
}

export function loadCities() {
  const file = path.join(APP_ROOT, 'config', 'hn_cities.json');
  try {
    const arr = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(arr)) throw new Error('not array');
    return arr.map((x) => ({ cityId: String(x.cityId ?? ''), name: toText(x.name) })).filter((x) => x.name);
  } catch {
    throw new AppError('城市配置读取失败：config/hn_cities.json', 'CITY_CONFIG');
  }
}

export function resolveCity(input) {
  const name = toText(input);
  if (!name) return '';
  const cities = loadCities();
  const target = normCityName(name);
  const found = cities.find((c) => normCityName(c.name) === target);
  if (!found) throw new AppError(`未知城市：${name}。请使用配置中列出的城市名称。`, 'UNKNOWN_CITY', 2);
  return found.name;
}

function writeAtomic(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeSync(fd, buf, 0, buf.length, 0);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function writeTempFsync(file, buf) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'w');
  try {
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function logEvent(paths, event) {
  try {
    fs.mkdirSync(paths.logs, { recursive: true });
    const entry = {
      ts: nowIso(),
      taskId: event.taskId ?? null,
      stage: event.stage ?? '',
      level: event.level ?? 'info',
      code: event.code ?? '',
      ...(event.counts ? { counts: event.counts } : {}),
    };
    fs.appendFileSync(paths.logFile, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // Logging must not mask the primary result.
  }
}

function safeReadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new AppError(`状态文件损坏或读取失败：${path.basename(file)}`, 'STATE_CORRUPT', 1);
  }
}

export function summarizeTask(task) {
  return {
    taskId: task.taskId,
    status: task.status,
    city: task.city || '',
    inputType: task.inputType,
    inputFile: task.inputFile,
    unitsCommitted: task.doneUnits?.length ?? 0,
    totalUnits: task.totalUnits ?? null,
    counts: { ...task.counts },
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    completedAt: task.completedAt ?? null,
    lastErrorCode: task.lastErrorCode ?? null,
  };
}

export function loadTasks(paths) {
  if (!fs.existsSync(paths.tasks)) return [];
  const files = fs.readdirSync(paths.tasks).filter((f) => f.endsWith('.json'));
  const tasks = [];
  for (const f of files) {
    const t = safeReadJson(path.join(paths.tasks, f));
    if (!t || t.schemaVersion !== SCHEMA_VERSION) throw new AppError(`任务状态版本不受支持：${f}`, 'STATE_VERSION', 1);
    tasks.push(t);
  }
  return tasks.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.taskId.localeCompare(b.taskId));
}

function taskFile(paths, taskId) {
  return path.join(paths.tasks, `${taskId}.json`);
}

function recountTask(task) {
  const counts = { listRows: 0, detailRows: 0, badRows: 0, skippedRows: 0 };
  for (const u of task.doneUnits) {
    const c = task.unitSummaries[String(u)] || {};
    counts.listRows += c.list || 0;
    counts.detailRows += c.detail || 0;
    counts.badRows += c.bad || 0;
    counts.skippedRows += c.skipped || 0;
  }
  task.counts = counts;
  return counts;
}

function readMarkers(paths, task) {
  const dir = path.join(paths.batches, task.batchId);
  const markers = new Map();
  if (!fs.existsSync(dir)) return markers;
  const files = fs.readdirSync(dir).filter((f) => /^unit_\d+\.json$/.test(f));
  for (const f of files) {
    const m = safeReadJson(path.join(dir, f));
    if (!m || m.schemaVersion !== SCHEMA_VERSION || !Number.isInteger(m.unit)) {
      throw new AppError(`单元标记损坏：${f}`, 'MARKER_CORRUPT', 1);
    }
    markers.set(m.unit, m);
  }
  return markers;
}

function reconcileTask(paths, task) {
  const markers = readMarkers(paths, task);
  const units = [...markers.keys()].sort((a, b) => a - b);
  task.doneUnits = units;
  task.unitSummaries = {};
  for (const u of units) {
    const c = markers.get(u).counts || {};
    task.unitSummaries[String(u)] = {
      list: c.list || 0, detail: c.detail || 0, bad: c.bad || 0, skipped: c.skipped || 0,
      committedAt: markers.get(u).committedAt || null,
    };
  }
  recountTask(task);
  return markers;
}

function extractItems(parsed) {
  if (Array.isArray(parsed)) return parsed.length ? parsed : [{ __invalid: 'EMPTY_ARRAY' }];
  if (!isObj(parsed)) return [{ __invalid: 'BAD_RECORD' }];
  for (const k of ['rows', 'rowsData', 'hotelList', 'list', 'items']) {
    if (Array.isArray(parsed[k])) return parsed[k].length ? parsed[k] : [{ __invalid: 'EMPTY_ARRAY' }];
  }
  if (isObj(parsed.data)) {
    for (const k of ['hotelList', 'rows', 'rowsData', 'list', 'items']) {
      if (Array.isArray(parsed.data[k])) return parsed.data[k].length ? parsed.data[k] : [{ __invalid: 'EMPTY_ARRAY' }];
    }
  }
  return [parsed];
}

function useCityScope(rec, city) {
  if (!city) return true;
  return normCityName(rec.cityName) === normCityName(city);
}

function processTask(paths, task, inputPath, { unitSize = DEFAULT_UNIT_SIZE, maxUnits = Infinity } = {}) {
  const runtime = { committedThisCall: 0, stop: false, markers: reconcileTask(paths, task) };
  const batchDir = path.join(paths.batches, task.batchId);
  let content;
  try {
    content = fs.readFileSync(inputPath, 'utf8');
  } catch (err) {
    throw new AppError(`任务源文件读取失败：${path.basename(inputPath)}`, 'SOURCE_READ', 1);
  }
  const lines = content.split(/\r?\n/);
  const fileHint = path.basename(inputPath).toLowerCase();
  let recordSeq = 0;
  let currentUnit = 0;
  let buffers = { list: [], detail: [], bad: [], skipped: 0 };
  let firstLine = true;

  const markerPath = (u) => path.join(batchDir, `unit_${String(u).padStart(6, '0')}.json`);
  const hasBuffered = () => buffers.list.length || buffers.detail.length || buffers.bad.length || buffers.skipped;

  const flush = (u) => {
    if (runtime.markers.has(u)) {
      buffers = { list: [], detail: [], bad: [], skipped: 0 };
      return;
    }
    if (!hasBuffered()) {
      buffers = { list: [], detail: [], bad: [], skipped: 0 };
      return;
    }
    const base = `unit_${String(u).padStart(6, '0')}`;
    const files = {
      list: `${base}.list.jsonl`,
      detail: `${base}.detail.jsonl`,
      bad: `${base}.bad.jsonl`,
    };
    const serialized = {
      list: buffers.list.map((r) => `${JSON.stringify(r)}\n`).join(''),
      detail: buffers.detail.map((r) => `${JSON.stringify(r)}\n`).join(''),
      bad: buffers.bad.map((r) => `${JSON.stringify(r)}\n`).join(''),
    };
    try {
      writeAtomic(path.join(batchDir, files.list), serialized.list);
      writeAtomic(path.join(batchDir, files.detail), serialized.detail);
      writeAtomic(path.join(batchDir, files.bad), serialized.bad);
      const now = nowIso();
      const marker = {
        schemaVersion: SCHEMA_VERSION,
        unit: u,
        counts: {
          list: buffers.list.length,
          detail: buffers.detail.length,
          bad: buffers.bad.length,
          skipped: buffers.skipped,
        },
        files,
        committedAt: now,
      };
      writeAtomic(markerPath(u), JSON.stringify(marker, null, 2));
      runtime.markers.set(u, marker);
      task.doneUnits = [...runtime.markers.keys()].sort((a, b) => a - b);
      task.unitSummaries[String(u)] = { ...marker.counts, committedAt: now };
      recountTask(task);
      task.updatedAt = now;
      writeAtomic(taskFile(paths, task.taskId), JSON.stringify(task, null, 2));
      runtime.committedThisCall++;
      logEvent(paths, {
        taskId: task.taskId, stage: 'import', code: 'unit_committed',
        counts: { ...marker.counts, unitsCommitted: task.doneUnits.length },
      });
      if (runtime.committedThisCall >= maxUnits) runtime.stop = true;
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(`写入任务数据失败：${err.code || 'WRITE_ERROR'}`, 'DATA_WRITE', 1);
    } finally {
      buffers = { list: [], detail: [], bad: [], skipped: 0 };
    }
  };

  try {
    outer: for (let li = 0; li < lines.length; li++) {
      if (runtime.stop) break;
      let line = lines[li];
      if (firstLine) {
        line = line.replace(/^\uFEFF/, '');
        firstLine = false;
      }
      if (!line.trim()) continue;
      const lineNo = li + 1;
      let parsed;
      let parseError = null;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        parseError = err;
      }
      let items;
      if (parseError) {
        items = null;
      } else {
        items = extractItems(parsed);
      }
      if (items === null || !Array.isArray(items) || items.length === 0) {
        const u = Math.floor(recordSeq / unitSize);
        if (u !== currentUnit) {
          flush(currentUnit);
          if (runtime.stop) break outer;
          currentUnit = u;
        }
        recordSeq++;
        if (!runtime.markers.has(u)) {
          buffers.bad.push({
            schemaVersion: SCHEMA_VERSION,
            lineNo,
            indexInLine: 0,
            code: 'BAD_JSON',
            message: '该行不是合法 JSON',
            linePreview: line.slice(0, 500),
            recordedAt: nowIso(),
          });
        }
        continue;
      }
      for (let ii = 0; ii < items.length; ii++) {
        if (runtime.stop) break outer;
        const item = items[ii];
        const u = Math.floor(recordSeq / unitSize);
        if (u !== currentUnit) {
          flush(currentUnit);
          if (runtime.stop) break outer;
          currentUnit = u;
        }
        recordSeq++;
        if (runtime.markers.has(u)) continue;
        const raw = item;
        const type = isObj(raw) && typeof raw.__invalid !== 'string'
          ? detectType(raw, task.inputType, fileHint)
          : 'list';
        const meta = {
          batchId: task.batchId,
          taskId: task.taskId,
          unit: u,
          lineNo,
          indexInLine: ii,
          sourceFile: task.inputFile,
          cityScope: task.city || '',
          importedAt: nowIso(),
        };
        const result = normalizeRecord(raw, type, task, meta);
        if (result.bad) {
          buffers.bad.push({
            schemaVersion: SCHEMA_VERSION,
            lineNo,
            indexInLine: ii,
            code: result.code,
            message: result.message,
            raw: isObj(raw) || Array.isArray(raw) ? raw : null,
            linePreview: line.slice(0, 500),
            recordedAt: nowIso(),
          });
        } else if (result.type === 'list' && task.city && !useCityScope(result.record, task.city)) {
          buffers.skipped++;
        } else if (result.type === 'detail') {
          buffers.detail.push(result.record);
        } else {
          buffers.list.push(result.record);
        }
      }
    }
    if (!runtime.stop && hasBuffered()) flush(currentUnit);
  } catch (err) {
    if (!(err instanceof AppError)) {
      throw new AppError(`导入处理失败：${err.code || 'IMPORT_ERROR'}`, 'IMPORT_ERROR', 1);
    }
    throw err;
  }

  task.updatedAt = nowIso();
  if (!runtime.stop) {
    task.status = 'completed';
    task.completedAt = task.updatedAt;
    task.totalUnits = task.doneUnits.length;
    task.lastErrorCode = null;
    writeAtomic(taskFile(paths, task.taskId), JSON.stringify(task, null, 2));
    logEvent(paths, {
      taskId: task.taskId, stage: 'import', code: 'import_completed',
      counts: { ...task.counts, unitsCommitted: task.doneUnits.length },
    });
  } else {
    writeAtomic(taskFile(paths, task.taskId), JSON.stringify(task, null, 2));
    logEvent(paths, {
      taskId: task.taskId, stage: 'import', code: 'import_interrupted',
      counts: { ...task.counts, unitsCommitted: task.doneUnits.length },
    });
  }
  return task;
}

function validInputExt(file) {
  return /\.(jsonl|ndjson|json)$/i.test(file);
}

export function importFile(inputFile, options = {}) {
  const dataDir = options.dataDir;
  const paths = resolvePaths(dataDir);
  const kind = options.type || 'auto';
  if (!['auto', 'list', 'detail'].includes(kind)) {
    throw new AppError(`导入类型无效：${kind}`, 'BAD_TYPE', 2);
  }
  const city = resolveCity(options.city || '');
  const srcPath = path.resolve(inputFile);
  let st;
  try { st = fs.statSync(srcPath); } catch { throw new AppError(`输入文件不存在：${srcPath}`, 'INPUT_MISSING', 2); }
  if (!st.isFile()) throw new AppError(`输入路径不是文件：${srcPath}`, 'INPUT_NOT_FILE', 2);
  if (!validInputExt(srcPath)) {
    throw new AppError('仅支持本地 .jsonl / .ndjson / .json 文本数据。', 'UNSUPPORTED_INPUT', 2);
  }
  let bytes;
  try { bytes = fs.readFileSync(srcPath); } catch { throw new AppError('输入文件读取失败。', 'INPUT_READ', 2); }
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const tasks = loadTasks(paths);
  const existing = tasks.find((t) => t.inputSha256 === sha && (t.city || '') === city);
  if (existing) {
    if (existing.status === 'completed') {
      return { task: existing, duplicate: true, resumed: false };
    }
    existing.status = 'in_progress';
    existing.lastErrorCode = null;
    writeAtomic(taskFile(paths, existing.taskId), JSON.stringify(existing, null, 2));
    const input = path.join(paths.imports, existing.batchId, existing.sourceCopy);
    const result = processTask(paths, existing, input, options);
    return { task: result, duplicate: true, resumed: true };
  }

  let batchId = `import_${stamp()}_${sha.slice(0, 8)}`;
  if (fs.existsSync(path.join(paths.batches, batchId))) batchId += `_${crypto.randomBytes(2).toString('hex')}`;
  const batchDir = path.join(paths.batches, batchId);
  const ext = path.extname(srcPath).toLowerCase() || '.jsonl';
  const sourceCopy = `source${ext}`;
  const importedAt = nowIso();
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    batchId,
    taskId: batchId,
    inputType: kind,
    inputFile: path.basename(srcPath),
    inputSha256: sha,
    city,
    createdAt: importedAt,
  };
  const task = {
    schemaVersion: SCHEMA_VERSION,
    taskId: batchId,
    batchId,
    inputType: kind,
    inputFile: path.basename(srcPath),
    sourceCopy,
    inputSha256: sha,
    city,
    status: 'in_progress',
    doneUnits: [],
    unitSummaries: {},
    totalUnits: null,
    counts: { listRows: 0, detailRows: 0, badRows: 0, skippedRows: 0 },
    createdAt: importedAt,
    updatedAt: importedAt,
    completedAt: null,
    lastErrorCode: null,
  };
  try {
    writeAtomic(path.join(batchDir, 'batch.json'), JSON.stringify(manifest, null, 2));
    writeAtomic(path.join(paths.imports, batchId, sourceCopy), bytes);
    writeAtomic(taskFile(paths, batchId), JSON.stringify(task, null, 2));
    logEvent(paths, { taskId: batchId, stage: 'import', code: 'task_created', counts: { city: city ? 1 : 0 } });
  } catch (err) {
    throw new AppError(`任务初始化写入失败：${err.code || 'WRITE_ERROR'}`, 'TASK_CREATE', 1);
  }
  const input = path.join(paths.imports, batchId, sourceCopy);
  try {
    const result = processTask(paths, task, input, options);
    return { task: result, duplicate: false, resumed: false };
  } catch (err) {
    task.status = 'failed';
    task.lastErrorCode = err.code || 'IMPORT_ERROR';
    task.updatedAt = nowIso();
    try { writeAtomic(taskFile(paths, task.taskId), JSON.stringify(task, null, 2)); } catch {}
    logEvent(paths, {
      taskId: task.taskId, stage: 'import', level: 'error', code: task.lastErrorCode,
      counts: { ...task.counts, unitsCommitted: task.doneUnits.length },
    });
    throw err;
  }
}

export function resumeTask(taskId, options = {}) {
  const paths = resolvePaths(options.dataDir);
  const tasks = loadTasks(paths);
  const task = tasks.find((t) => t.taskId === taskId);
  if (!task) throw new AppError(`任务不存在：${taskId}`, 'TASK_NOT_FOUND', 2);
  if (task.status === 'completed') return { task, duplicate: false, resumed: false, alreadyCompleted: true };
  task.status = 'in_progress';
  task.lastErrorCode = null;
  writeAtomic(taskFile(paths, task.taskId), JSON.stringify(task, null, 2));
  const input = path.join(paths.imports, task.batchId, task.sourceCopy);
  try {
    const result = processTask(paths, task, input, options);
    return { task: result, duplicate: false, resumed: true };
  } catch (err) {
    task.status = 'failed';
    task.lastErrorCode = err.code || 'IMPORT_ERROR';
    task.updatedAt = nowIso();
    try { writeAtomic(taskFile(paths, task.taskId), JSON.stringify(task, null, 2)); } catch {}
    logEvent(paths, {
      taskId: task.taskId, stage: 'resume', level: 'error', code: task.lastErrorCode,
      counts: { ...task.counts, unitsCommitted: task.doneUnits.length },
    });
    throw err;
  }
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8');
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      throw new AppError(`内部数据文件损坏：${path.basename(file)}`, 'DATA_CORRUPT', 1);
    }
  }
  return out;
}

export function loadLibrary(paths) {
  const batches = [];
  const list = [];
  const details = [];
  const bad = [];
  let skippedRows = 0;
  if (fs.existsSync(paths.batches)) {
    const dirs = fs.readdirSync(paths.batches, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    for (const dirName of dirs) {
      const dir = path.join(paths.batches, dirName);
      const manifestPath = path.join(dir, 'batch.json');
      const manifest = fs.existsSync(manifestPath) ? safeReadJson(manifestPath) : { batchId: dirName };
      const markerFiles = fs.readdirSync(dir)
        .filter((f) => /^unit_\d+\.json$/.test(f))
        .sort();
      const markers = [];
      for (const mf of markerFiles) {
        const marker = safeReadJson(path.join(dir, mf));
        markers.push(marker);
        const unitList = readJsonl(path.join(dir, marker.files?.list || ''));
        const unitDetail = readJsonl(path.join(dir, marker.files?.detail || ''));
        const unitBad = readJsonl(path.join(dir, marker.files?.bad || ''));
        list.push(...unitList);
        details.push(...unitDetail);
        bad.push(...unitBad);
        skippedRows += marker.counts?.skipped || 0;
      }
      batches.push({ manifest, markers });
    }
  }
  const uniqueListIds = new Set(list.map((r) => r.id));
  const uniqueDetailIds = new Set(details.map((r) => r.id));
  const detailValueFields = ['phone', 'openTime', 'decorateTime', 'roomCount', 'address', 'star', 'score', 'comments', 'cityName', 'name', 'position'];
  const detailWithValues = new Set();
  const detailWithPhone = new Set();
  for (const d of details) {
    if (detailValueFields.some((k) => toText(d[k]) !== '')) detailWithValues.add(d.id);
    if (toText(d.phone) !== '') detailWithPhone.add(d.id);
  }
  return {
    batches, list, details, bad,
    stats: {
      listRows: list.length,
      detailRows: details.length,
      uniqueHotels: uniqueListIds.size,
      uniqueDetailHotels: uniqueDetailIds.size,
      detailWithValues: detailWithValues.size,
      detailWithPhone: detailWithPhone.size,
      badRows: bad.length,
      skippedRows,
      batches: batches.length,
    },
  };
}

export function getStats(dataDir) {
  const paths = resolvePaths(dataDir);
  const lib = loadLibrary(paths);
  const tasks = loadTasks(paths);
  return {
    ...lib.stats,
    tasks: tasks.length,
    completedTasks: tasks.filter((t) => t.status === 'completed').length,
    interruptedTasks: tasks.filter((t) => t.status !== 'completed').length,
    library: lib,
  };
}

function parseYear(v) {
  const s = String(v || '').replace(/[^\d]/g, '');
  if (s.length < 4) return 0;
  const y = Number(s.slice(0, 4));
  return y >= 1900 && y <= 2100 ? y : 0;
}

function toYM(v) {
  const s = String(v || '').replace(/[^\d]/g, '');
  if (s.length >= 6) return Number(s.slice(0, 4)) * 12 + (Number(s.slice(4, 6)) - 1);
  if (s.length === 4) return Number(s) * 12 + 6;
  return null;
}

function fitMinId(details, now) {
  const nowY = now.getFullYear();
  const byYear = new Map();
  for (const d of details) {
    const y = parseYear(d.openTime);
    const n = Number(d.id);
    if (!Number.isFinite(n) || !y) continue;
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y).push(n);
  }
  for (const y of [nowY, nowY - 1, nowY - 2]) {
    const arr = (byYear.get(y) || []).sort((a, b) => a - b);
    if (arr.length >= 30) return { threshold: Math.floor(arr[Math.floor(arr.length * 0.05)]), basedOn: y, sample: arr.length };
  }
  return { threshold: 0, basedOn: 0, sample: 0 };
}

function withinWindow(openTime, decorateTime, months, now) {
  if (!months) return { hit: true, by: '' };
  const o = toYM(openTime);
  const d = toYM(decorateTime);
  const nowYM = now.getFullYear() * 12 + now.getMonth();
  const lo = nowYM - months;
  if (o !== null && o >= lo && o <= nowYM) return { hit: true, by: '新开业' };
  if (d !== null && d >= lo && d <= nowYM) return { hit: true, by: '新装修' };
  return { hit: false, by: '' };
}

export function buildExportRows(lib, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const onlyNew = Math.max(0, Number(options.onlyNew) || 0);
  let minId = Number(options.minId) || 0;
  let fitInfo = null;
  if (options.fitId) {
    fitInfo = fitMinId(lib.details, now);
    if (!fitInfo.threshold) {
      throw new AppError('近期上架样本不足：当前年或前两年至少需要 30 条开业时间详情，请补充详情数据或改用 --min-id 指定阈值。', 'FIT_INSUFFICIENT', 2);
    }
    minId = fitInfo.threshold;
  }
  const detailMap = new Map();
  for (const d of lib.details) {
    const cur = detailMap.get(d.id) || {};
    for (const [k, v] of Object.entries(d)) {
      if (k === 'meta' || k === 'raw' || k === 'type' || k === 'schemaVersion' || k === 'id') continue;
      if (toText(v) !== '') cur[k] = v;
    }
    detailMap.set(d.id, cur);
  }
  const nowY = now.getFullYear();
  const selected = [];
  for (const r of lib.list) {
    const d = detailMap.get(r.id) || null;
    const dd = d || {};
    const win = withinWindow(dd.openTime, dd.decorateTime, onlyNew, now);
    if (!win.hit) continue;
    if (minId > 0) {
      const n = Number(r.id);
      if (!Number.isFinite(n) || n < minId) continue;
    }
    selected.push({ r, d, dd, win });
  }
  const hitCounts = new Map();
  for (const { r } of selected) hitCounts.set(r.id, (hitCounts.get(r.id) || 0) + 1);
  const rows = [];
  for (const { r, d, dd, win } of selected) {
    const notes = [];
    if (!d) notes.push('无详情记录');
    if (!toText(dd.phone)) notes.push('电话未公开');
    if (!(toText(dd.star) || toText(r.star))) notes.push('星级未标注');
    if (!(toText(dd.comments) || toText(r.comments))) notes.push('暂无点评');
    if (!toText(dd.openTime)) notes.push('开业时间未标注');
    if (minId > 0) {
      const y = parseYear(dd.openTime);
      if (y === nowY || y === nowY - 1) notes.unshift('新开业');
      else if (y) notes.unshift('老店新上架');
      else notes.unshift('近期上架（开业时间未标注）');
    }
    let batch = r.meta?.batchId || r.meta?.batch || '';
    const extra = [r.meta?.sourceBatch, r.meta?.sliceLabel].filter((x) => toText(x));
    if (extra.length) batch += ` [${extra.join(' / ')}]`;
    rows.push({
      id: r.id,
      values: [
        rows.length + 1,
        toText(r.name) || toText(dd.name) || '(无名称)',
        toText(r.cityName) || toText(dd.cityName) || '',
        toText(dd.address) || toText(r.address) || '',
        toText(dd.phone) || '未公开',
        toText(dd.star) || toText(r.star) || '',
        toText(dd.score) || toText(r.score) || '',
        toText(dd.comments) || toText(r.comments) || '',
        toText(dd.openTime) || '',
        toText(dd.decorateTime) || '',
        toText(dd.roomCount) || '',
        toText(r.status) || '未报价',
        toText(r.position) || '',
        batch,
        hitCounts.get(r.id) || 1,
        notes.join('；'),
        r.id,
        toText(r.url) || `https://hotels.ctrip.com/hotels/detail/?hotelId=${encodeURIComponent(r.id)}`,
      ],
    });
  }
  return { rows, totalRows: lib.list.length, uniqueHotelsInExport: new Set(rows.map((r) => r.id)).size, fitInfo, minId, onlyNew };
}

function xmlEsc(s) {
  return String(s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colName(n) {
  let s = '';
  let x = n;
  while (x > 0) {
    const r = (x - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    x = Math.floor((x - 1) / 26);
  }
  return s;
}

export function buildXlsx(rows, columns = OUTPUT_COLUMNS, title = '酒店数据') {
  const allRows = [columns, ...rows.map((r) => (Array.isArray(r) ? r : (r.values || r)))];
  const lastCol = colName(columns.length);
  const lastRow = allRows.length;
  const widths = [6, 34, 12, 44, 18, 8, 8, 10, 14, 14, 8, 10, 30, 34, 8, 46, 22, 52];
  const colXml = widths.slice(0, columns.length).map((w, i) =>
    `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  const sheetRows = allRows.map((row, ri) => {
    const r = ri + 1;
    const cells = row.map((val, ci) => {
      const ref = `${colName(ci + 1)}${r}`;
      if (ri === 0) {
        return `<c r="${ref}" s="1" t="inlineStr"><is><t>${xmlEsc(toText(val))}</t></is></c>`;
      }
      if (typeof val === 'number' && Number.isFinite(val)) {
        return `<c r="${ref}" s="0"><v>${val}</v></c>`;
      }
      return `<c r="${ref}" s="2" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(toText(val))}</t></is></c>`;
    }).join('');
    return `<row r="${r}">${cells}</row>`;
  }).join('');
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<dimension ref="A1:${lastCol}${lastRow}"/>
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="18"/>
<cols>${colXml}</cols>
<sheetData>${sheetRows}</sheetData>
<autoFilter ref="A1:${lastCol}${lastRow}"/>
</worksheet>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="1"><numFmt numFmtId="164" formatCode="@"/></numFmts>
<fonts count="2"><font><sz val="11"/><name val="Microsoft YaHei"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Microsoft YaHei"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F4E79"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFD9E2F3"/></left><right style="thin"><color rgb="FFD9E2F3"/></right><top style="thin"><color rgb="FFD9E2F3"/></top><bottom style="thin"><color rgb="FFD9E2F3"/></bottom><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="${xmlEsc(title.slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;
  return {
    entries: [
      { name: '[Content_Types].xml', data: contentTypes },
      { name: '_rels/.rels', data: rootRels },
      { name: 'xl/workbook.xml', data: workbook },
      { name: 'xl/_rels/workbook.xml.rels', data: workbookRels },
      { name: 'xl/styles.xml', data: styles },
      { name: 'xl/worksheets/sheet1.xml', data: sheet },
    ],
    lastRow, lastCol,
  };
}

function csvCell(v) {
  let s = toText(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function buildCsv(rows, columns = OUTPUT_COLUMNS) {
  const lines = [columns.map(csvCell).join(',')];
  for (const r of rows) lines.push((Array.isArray(r) ? r : (r.values || r)).map(csvCell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function chooseBase(outDir, stem) {
  let base = path.join(outDir, stem);
  let n = 1;
  while (fs.existsSync(`${base}.csv`) || fs.existsSync(`${base}.xlsx`) || fs.existsSync(`${base}_仅CSV_超出Excel行数.csv`)) {
    n++;
    base = path.join(outDir, `${stem}_${n}`);
  }
  return base;
}

export function exportReport(options = {}) {
  const paths = resolvePaths(options.dataDir);
  const lib = loadLibrary(paths);
  if (!lib.list.length) {
    throw new AppError('尚未导入任何名单数据，请先使用“新建任务”或“导入已有结果”。', 'NO_DATA', 2);
  }
  const fitId = Boolean(options.fitId);
  const onlyNew = Math.max(0, Number(options.onlyNew) || 0);
  const built = buildExportRows(lib, { fitId, onlyNew, minId: options.minId, now: options.now });
  if (!built.rows.length) {
    throw new AppError('当前筛选条件下没有可导出的记录。', 'NO_ROWS', 2);
  }
  let stem;
  if (fitId && onlyNew) stem = `近期上架_近${onlyNew}个月新开业`;
  else if (fitId) stem = '近期上架';
  else if (onlyNew) stem = `近${onlyNew}个月新开业`;
  else stem = '携程酒店全量';
  try {
    fs.mkdirSync(paths.out, { recursive: true });
    if (!fs.statSync(paths.out).isDirectory()) throw new Error('not dir');
  } catch {
    throw new AppError(`输出目录不可用：${paths.out}`, 'OUTPUT_DIR_UNAVAILABLE', 1);
  }
  const maxXlsxRows = Number.isFinite(options.maxXlsxRows) ? options.maxXlsxRows : XLSX_MAX_DATA_ROWS;
  const xlsxSkipped = built.rows.length > maxXlsxRows;
  let base;
  if (options.outBase) {
    base = path.resolve(options.outBase);
    let n = 1;
    const original = base;
    while (fs.existsSync(`${base}.csv`) || fs.existsSync(`${base}.xlsx`) || fs.existsSync(`${base}_仅CSV_超出Excel行数.csv`)) {
      n++;
      base = `${original}_${n}`;
    }
  } else {
    base = chooseBase(paths.out, `${stem}_${stamp()}`);
  }
  const finalCsv = xlsxSkipped ? `${base}_仅CSV_超出Excel行数.csv` : `${base}.csv`;
  const finalXlsx = `${base}.xlsx`;
  const tmpCsv = path.join(paths.tmp, `${crypto.randomUUID()}.csv.tmp`);
  const tmpXlsx = path.join(paths.tmp, `${crypto.randomUUID()}.xlsx.tmp`);
  const files = [];
  try {
    fs.mkdirSync(path.dirname(finalCsv), { recursive: true });
    fs.mkdirSync(paths.tmp, { recursive: true });
    const csvBuf = Buffer.from(buildCsv(built.rows), 'utf8');
    writeTempFsync(tmpCsv, csvBuf);
    if (!xlsxSkipped) {
      const xlsx = buildXlsx(built.rows, OUTPUT_COLUMNS, stem.slice(0, 31));
      const xlsxBuf = buildZip(xlsx.entries, { level: 6 });
      writeTempFsync(tmpXlsx, xlsxBuf);
    }
    if (typeof options.beforeCommit === 'function') options.beforeCommit({ finalCsv, finalXlsx, xlsxSkipped });
    fs.renameSync(tmpCsv, finalCsv);
    files.push(finalCsv);
    if (!xlsxSkipped) {
      fs.renameSync(tmpXlsx, finalXlsx);
      files.push(finalXlsx);
    }
  } catch (err) {
    for (const f of [tmpCsv, tmpXlsx, ...files]) {
      try { fs.unlinkSync(f); } catch {}
    }
    logEvent(paths, { stage: 'export', level: 'error', code: 'EXPORT_WRITE', counts: { rows: built.rows.length } });
    if (err instanceof AppError) throw err;
    throw new AppError(`导出文件写入失败：${err.code || 'WRITE_ERROR'}`, 'EXPORT_WRITE', 1);
  }
  const result = {
    files,
    xlsxSkipped,
    rows: built.rows.length,
    totalRows: built.totalRows,
    uniqueHotelsInExport: built.uniqueHotelsInExport,
    fitInfo: built.fitInfo,
    minId: built.minId,
    onlyNew: built.onlyNew,
    warning: xlsxSkipped ? `数据超过 Excel 行数上限（${maxXlsxRows} 条），已只生成独立标注的 CSV 回退文件。` : null,
  };
  logEvent(paths, {
    stage: 'export', code: 'export_completed',
    counts: { rows: result.rows, uniqueHotels: result.uniqueHotelsInExport, xlsxSkipped: xlsxSkipped ? 1 : 0 },
  });
  return result;
}

export function createDiagnostic(dataDir) {
  const paths = resolvePaths(dataDir);
  const stats = getStats(dataDir);
  delete stats.library;
  const tasks = loadTasks(paths).map(summarizeTask);
  const diag = {
    schemaVersion: SCHEMA_VERSION,
    appVersion: VERSION,
    generatedAt: nowIso(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    dataDir: paths.root,
    liveDataAuthorized: false,
    stats,
    tasks,
  };
  try {
    fs.mkdirSync(paths.out, { recursive: true });
    const log = fs.existsSync(paths.logFile) ? fs.readFileSync(paths.logFile) : '';
    const zip = buildStoreZip([
      { name: 'diagnostic.json', data: JSON.stringify(diag, null, 2) },
      { name: 'app.log', data: log },
    ]);
    const zipPath = path.join(paths.out, `diag_${stamp()}.zip`);
    writeAtomic(zipPath, zip);
    logEvent(paths, { stage: 'diagnostic', code: 'diag_created' });
    return { zipPath, diag };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(`诊断包生成失败：${err.code || 'DIAG_WRITE'}`, 'DIAG_WRITE', 1);
  }
}
