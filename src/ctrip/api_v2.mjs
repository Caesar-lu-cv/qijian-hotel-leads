#!/usr/bin/env node
/**
 * src/api_v2.mjs —— 携程酒店采集 v2（新采集模式回写版）
 * ============================================================================
 * 与旧脚本（api_crawler / api_run / ctrip_hotel_scraper）的区别：
 *   1) 列表切片矩阵改成 住宿类型 × 城市 × 星级（4 × 120 × 5 = 2,400 个切片）
 *      —— 这是浏览器里那轮跑到 21,207 行 / 10,558 家有电话的扩量关键
 *   2) 采集阶段完全不做去重：同一个酒店被多个切片命中就追加多条记录
 *      （客户要求“抓到的全进表”），另存一份去重视图 out\api\hn_v2_unique_view.jsonl 供统计
 *   3) 详情补采按 并发 3 + 每请求后 250ms 处理，非 200 指数退避 800ms→8s，
 *      每 500 条合并落盘到 raw\details_all.jsonl（按 id 合并，只保留有电话的）
 *   4) 每 60 秒把内存记录追加到 raw\hn_v2_rows.jsonl，支持 --resume 断点续采
 *
 * 依赖：Node 20+（内置 fetch / WebSocket），零 npm 依赖。
 * 复用：./cdp_lite.mjs（CDP 客户端）与 ./ctrip_hotel_scraper.mjs 的 launchChrome。
 *
 * 常用：
 *   node src/api_v2.mjs --help
 *   node src/api_v2.mjs --plan
 *   node src/api_v2.mjs --checkin 2026-12-01 --checkout 2026-12-02
 *   node src/api_v2.mjs --types TAG_510,TAG_495 --stars 54321 --concurrency 3 --resume
 *   node src/api_v2.mjs --self-test fixtures/fixture_512928.html
 * ============================================================================
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { sleep } from './cdp_lite.mjs';
import { adaptCdp } from './cdp_adapter.mjs';
import * as areas from './areas.mjs';
import { createCtripPageAccumulator } from './list_business.mjs';
import { launchChrome, findChromeList } from './ctrip_hotel_scraper.mjs';

const ROOT = process.cwd();
const argv = process.argv.slice(2);
const arg = (k, d = '') => {
  const i = argv.indexOf(k);
  if (i < 0 || i + 1 >= argv.length) return d;
  const v = argv[i + 1];
  return v.startsWith('--') ? d : v;
};
const has = (k) => argv.includes(k);

/* --------------------------------------------------------------- 常量/工具 */
const ENDPOINT = '//m.ctrip.com/restapi/soa2/34951/fetchHotelList';
const DETAIL_PATH = '/hotels/detail/?hotelId=';

/** 住宿类型切片：'' = 全部（不带 type=75 过滤器）。TAG 清单来自携程列表页「住宿类型」筛选项（type=75） */
const TYPE_TAGS = [
  { tag: '', label: '全部' },
  { tag: 'TAG_495', label: '酒店' },
  { tag: 'TAG_510', label: '民宿' },
  { tag: 'TAG_513', label: '公寓' },
  { tag: 'TAG_506', label: '客栈' },
  { tag: 'TAG_499', label: '旅馆' },
  { tag: 'TAG_519', label: '青年旅馆' },
  { tag: 'TAG_505', label: '酒店公寓' },
  { tag: 'TAG_521', label: '特色住宿' },
  { tag: 'TAG_509', label: '农家乐' },
  { tag: 'TAG_507', label: '别墅' },
];
const TYPE_LABEL = new Map(TYPE_TAGS.map((t) => [t.tag, t.label]));
// 撞到服务端翻页上限时用来细分深尾的住宿类型（除「全部」外的全部 TAG）
const SUB_TYPE_TAGS = TYPE_TAGS.map((t) => t.tag).filter(Boolean);
// 撞到 250 条上限后的第二层细分：价格档（携程列表页「价格」筛选 type=15 的 8 个档，value = "最低|最高"）；
// 粗档还撞上限时再用更细的价格区间（15|Range + 自定义 value "最低|最高"）继续拆
const PRICE_BANDS = [
  { id: '1', title: '¥150以下', value: '0|150', subs: [['0|70', '¥70以下'], ['70|90', '¥70-90'], ['90|110', '¥90-110'], ['110|130', '¥110-130'], ['130|150', '¥130-150']] },
  { id: '2', title: '¥150-200', value: '150|200', subs: [['150|175', '¥150-175'], ['175|200', '¥175-200']] },
  { id: '3', title: '¥200-250', value: '200|250', subs: [['200|225', '¥200-225'], ['225|250', '¥225-250']] },
  { id: '4', title: '¥250-300', value: '250|300', subs: [['250|275', '¥250-275'], ['275|300', '¥275-300']] },
  { id: '5', title: '¥300-350', value: '300|350', subs: [['300|325', '¥300-325'], ['325|350', '¥325-350']] },
  { id: '6', title: '¥350-400', value: '350|400', subs: [['350|375', '¥350-375'], ['375|400', '¥375-400']] },
  { id: '7', title: '¥400-450', value: '400|450', subs: [['400|425', '¥400-425'], ['425|450', '¥425-450']] },
  { id: '8', title: '¥450以上', value: '450|max', subs: [['450|600', '¥450-600'], ['600|max', '¥600以上']] },
].map((b) => ({
  ...b, coarse: true, filterId: '15|' + b.id,
  subBands: (b.subs || []).map(([value, title], i) => ({ id: `${b.id}${String.fromCharCode(97 + i)}`, title, value, filterId: '15|Range', coarse: false })),
}));

/** 价格区间还能不能再对半拆（"a|b" 且 b-a > 10 元；"a|max" 不拆） */
function priceRange(price) {
  const m = String((price && price.value) || '').match(/^(\d+)\|(\d+|max)$/);
  if (!m) return null;
  const lo = Number(m[1]);
  const hi = m[2] === 'max' ? Infinity : Number(m[2]);
  return { lo, hi };
}
function halvePrice(price) {
  const r = priceRange(price);
  if (!r || !Number.isFinite(r.hi)) return [];
  const mid = Math.floor((r.lo + r.hi) / 2);
  if (r.hi - r.lo <= 10 || mid <= r.lo || mid >= r.hi) return [];
  return [
    { id: price.id + 'a', title: `¥${r.lo}-${mid}`, value: `${r.lo}|${mid}`, filterId: '15|Range', coarse: false },
    { id: price.id + 'b', title: `¥${mid}-${r.hi}`, value: `${mid}|${r.hi}`, filterId: '15|Range', coarse: false },
  ];
}

const SESSION_ID = '0000000000000000000000000000000a';
const NOMINAL_CN = 27189; // 携程页面标称的河南酒店总量（用于覆盖率）

function tsStamp(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
const nf = (n) => Number(n || 0).toLocaleString('en-US');
const dt = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + '秒';
  const m = Math.floor(s / 60), r = s % 60;
  if (m < 60) return m + '分' + r + '秒';
  return Math.floor(m / 60) + '时' + (m % 60) + '分';
};
const ymd = (s) => String(s || '').replace(/[-/]/g, '');

/* ------------------------------------------------------------------- 参数 */
function defaultDates() {
  const a = new Date(Date.now() + 86400000);
  const b = new Date(Date.now() + 2 * 86400000);
  const iso = (d) => d.toISOString().slice(0, 10);
  return { checkIn: iso(a), checkOut: iso(b) };
}
const DEF_DATES = defaultDates();

function parseStars(s) {
  const raw = String(s == null ? '54321' : s);
  const out = [];
  // all / 不限 / 0 = 不限星级（不加 16 星级筛选，把没挂星级的民宿/客栈/公寓等也带上）
  if (/(^|[,，|\s])(all|不限|\*|0)([,，|\s]|$)/i.test(raw)) out.push('');
  for (const ch of raw.replace(/all|不限|\*/gi, '')) {
    const n = Number(ch);
    if (n >= 1 && n <= 5 && !out.includes(n)) out.push(n);
  }
  return out.length ? out : [5, 4, 3, 2, 1];
}

function parseTypes(s) {
  // 默认只跑「全部」一列（类型 × 星级 × 排序的最小矩阵）；撞到服务端翻页上限的切片会自动按住宿类型细分继续挖，
  // 这样小城市不用为 10 种类型 × 5 星 × 5 排序白跑几百片，大城市/大桶也不会被 250 条上限截断
  const raw = String(s == null || s === '' ? 'all' : s);
  const out = [];
  for (const part of raw.split(',')) {
    const t = part.trim();
    if (!t) continue;
    const key = /^(all|全部|)$/i.test(t) ? '' : t.toUpperCase();
    if (!TYPE_LABEL.has(key)) continue;
    if (!out.includes(key)) out.push(key);
  }
  return out.length ? out : [''];
}

const OPT = {
  cityConfig: arg('--city-config', path.join(ROOT, 'config', 'hn_cities.json')),
  cityIds: arg('--city-ids', ''),
  provinceId: arg('--province-id', ''),
  provinceUrl: arg('--province-url', ''),
  url: arg('--url', ''),
  area: arg('--area', ''),
  autoCities: !has('--no-auto-cities'),
  checkIn: arg('--checkin', DEF_DATES.checkIn),
  checkOut: arg('--checkout', DEF_DATES.checkOut),
  types: parseTypes(arg('--types', 'all')),
  stars: parseStars(arg('--stars', '54321')),
  // 默认多排序切片：1=欢迎度 3=低价 4=高价 6=好评 9=评分（换排序能翻到默认排序看不到的深尾/满房酒店，
  // 也让切片矩阵每城从 20 个扩到 100 个，跨轮次推进能持续吃新空间，而不是几轮就把整城翻完回绕）
  sorts: (arg('--sorts', '1,3,4,6,9') || '1,3,4,6,9').split(',').map((x) => x.trim()).filter(Boolean),
  concurrency: Math.max(1, Number(arg('--concurrency', '3')) || 3),   // 详情并发，默认 3（8 并发会被 432 拦）
  pageSize: Math.min(25, Math.max(1, Number(arg('--page-size', '25')) || 25)),
  maxPages: Math.max(0, Number(arg('--max-pages', '0')) || 0),   // 0=不限，一直翻到空页/无进展
  pageDelay: Math.max(0, Number(arg('--page-delay', '250'))),
  detailGap: Math.max(0, Number(arg('--detail-gap', '250'))),
  sliceDelay: Math.max(0, Number(arg('--slice-delay', '400'))),
  maxSlices: Math.max(0, Number(arg('--max-slices', '0')) || 0),
  // 每轮最多推进多少个切片（0=不限）：一行只吃一段切片矩阵，下次运行时自动从断点继续，
  // 而不是一次跑完整份矩阵、下次又从第 1 个切片重来
  stepSlices: Math.max(0, Number(arg('--step-slices', '0')) || 0),
  maxHotels: Math.max(0, Number(arg('--max-hotels', '0')) || 0),
  flushMs: Math.max(5000, Number(arg('--flush-ms', '60000')) || 60000),
  rowsOut: arg('--rows-out', path.join(ROOT, 'raw', 'hn_v2_rows.jsonl')),
  detailsOut: arg('--details-out', path.join(ROOT, 'raw', 'details_all.jsonl')),
  uniqueOut: arg('--unique-out', path.join(ROOT, 'out', 'api', 'hn_v2_unique_view.jsonl')),
  stateOut: arg('--state-out', path.join(ROOT, 'out', 'api', 'hn_v2_state.json')),
  cdpUrl: arg('--cdp-url', ''),
  chrome: arg('--chrome', process.env.CHROME_PATH || ''),
  profileDir: arg('--profile', ''),
  // 面板「打开官网登录」保存的携程登录态：每个新会话开页前注入，后续采集自动复用
  cookie: arg('--cookie', process.env.CTRIP_COOKIE || ''),
  cookieOut: arg('--cookie-out', ''),
  // 断点续采默认开启（携程会封会话，跑到一半必须能接着跑）；--no-resume 强制从头
  resume: !has('--no-resume'),
  resumeMode: has('--no-resume') ? 'new' : (has('--resume') ? 'resume' : 'auto'),
  dryMode: has('--dry-mode'),   // 只打印「本次会怎么跑」然后退出，不启动浏览器（排障/测试用）
  newOnly: has('--new-only'),                       // 只采「开业/装修时间」在窗口内的酒店（携程筛选 88）
  newWindow: String(Math.min(3, Math.max(1, Number(arg('--new-window', '1')) || 1))),   // 1=6个月 2=1年 3=2年
  noDetails: has('--no-details') || has('--list-only'),
  plan: has('--plan'),
  help: has('--help') || has('-h'),
  selfTest: arg('--self-test', ''),
  detailBatch: Math.max(1, Math.min(60, Number(arg('--detail-batch', '30')) || 30)),
  // 会话轮换：连续 N 次非 200（432/429/403/超时）判定当前会话被封
  failThreshold: Math.max(2, Number(arg('--fail-threshold', '12')) || 12),
  maxRotations: Math.max(1, Number(arg('--max-rotations', '8')) || 8),
  closeTimeoutMs: Math.max(1000, Number(arg('--close-timeout', '5000')) || 5000),
  // 登录墙备用入口用的详情页 hotelId（任意一家即可，详情页不校验登录态）
  loginWallProbeId: arg('--login-wall-probe-id', '801134') || '801134',
  netEnv: !has('--no-net-env'),
  allowOverseas: has('--allow-overseas'),
  noStdFilters: has('--no-std-filters'),   // 调试：不加 80|2、29|1 两个标准过滤条件
};

/* ====================================================================== 日志 */
// 版本号运行时从 package.json 读取（开发目录 ../package.json；打包后 resources/app.asar/package.json）
const VERSION = (() => {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const p of [
      path.resolve(here, '..', '..', 'package.json'),
      path.resolve(here, '..', '..', '..', 'app.asar', 'package.json'),
    ]) {
      try {
        const v = JSON.parse(fs.readFileSync(p, 'utf8')).version;
        if (v) return String(v);
      } catch { /* 试下一个位置 */ }
    }
  } catch { /* 读不到用兜底 */ }
  return '0.0.0';
})();
const STAMP = tsStamp();
const DEFAULT_ROWS_OUT = OPT.rowsOut;   // 新一轮采集会改为带时间戳的独立文件
fs.mkdirSync(path.join(ROOT, 'out'), { recursive: true });

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const LEVEL_TAG = { debug: 'DEBUG', info: 'INFO ', warn: 'WARN ', error: 'ERROR' };
const LOG_DIR = path.join(ROOT, 'out', 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });
// 日志不覆盖：out\logs\api_v2_<YYYYMMDD_HHmmss>.log
const LOG_FILE = arg('--log', path.join(LOG_DIR, `api_v2_${STAMP}.log`));
const LOG_LEVEL = (arg('--log-level', 'info') || 'info').toLowerCase();
const CONSOLE_LEVEL = LEVELS[LOG_LEVEL] || LEVELS.info;
const FAIL_LOG = path.join(LOG_DIR, `failures_${STAMP}.jsonl`);

/** 保留最近 5 个日志文件，更早的自动清理 */
function pruneLogs() {
  try {
    const files = fs.readdirSync(LOG_DIR)
      .filter((f) => /^api_v2_\d{8}_\d{6}\.log$/.test(f))
      .map((f) => ({ f, t: fs.statSync(path.join(LOG_DIR, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const old of files.slice(5)) {
      try { fs.unlinkSync(path.join(LOG_DIR, old.f)); } catch { /* */ }
    }
  } catch { /* */ }
}

/** 带时区的 ISO 时间戳：2026-11-25T20:31:05.123+08:00 */
function isoLocal(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const oh = p(Math.floor(Math.abs(off) / 60));
  const om = p(Math.abs(off) % 60);
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}${sign}${oh}:${om}`;
}

/** URL / 令牌脱敏：日志与诊断包里不出现 w-payload-source / phantom-token / cticket 明文 */
function maskSecret(s) {
  return String(s == null ? '' : s)
    .replace(/(w-payload-source|phantom-token|cticket|cookie|authorization)\s*[:=]\s*["']?[^"'\s,;}]{6,}/gi, '$1=***')
    .replace(/("?(?:w-payload-source|phantom-token|cticket)"?\s*:\s*")[^"]{6,}"/gi, '$1***"');
}
function maskUrl(u) {
  return maskSecret(String(u || '')).replace(/([?&](?:token|ticket|cticket|sig|sign)=)[^&]*/gi, '$1***');
}

const log = {
  file: LOG_FILE,
  level: LOG_LEVEL,
  /** 核心写日志：文件永远拿全量；控制台按 CONSOLE_LEVEL 过滤 */
  write(level, module, msg, err) {
    const lv = LEVELS[level] || LEVELS.info;
    const ts = isoLocal();
    const head = `${ts} ${LEVEL_TAG[level] || 'INFO '} [${module}] `;
    const text = maskSecret(String(msg == null ? '' : msg)).replace(/\r?\n/g, ' ⏎ ');
    let line = head + text;
    if (err) {
      const stack = maskSecret(String((err && err.stack) || err));
      line += '\n' + stack.split('\n').map((l) => `    ${l}`).join('\n');
    }
    try { fs.appendFileSync(LOG_FILE, line + '\n', 'utf8'); } catch { /* 日志写不进不影响采集 */ }
    if (lv >= CONSOLE_LEVEL) {
      // 控制台：错误只打一行摘要（堆栈只进文件）
      const consoleMsg = err ? `${text} | ${String((err && err.message) || err).split('\n')[0].slice(0, 200)}` : text;
      const c = lv >= LEVELS.error ? '\x1b[31m' : lv >= LEVELS.warn ? '\x1b[33m' : lv >= LEVELS.debug ? '\x1b[90m' : '';
      console.log(`${c}${new Date().toLocaleTimeString('zh-CN', { hour12: false })} ${LEVEL_TAG[level]} [${module}] ${consoleMsg}${c ? '\x1b[0m' : ''}`);
    }
    return line;
  },
  debug(module, msg, err) { return this.write('debug', module, msg, err); },
  info(module, msg, err) { return this.write('info', module, msg, err); },
  warn(module, msg, err) { return this.write('warn', module, msg, err); },
  error(module, msg, err) { return this.write('error', module, msg, err); },
};

/** 兼容既有调用：默认 INFO + [main] */
function logLine(s) { return log.info('main', s); }

/** 失败请求明细（JSONL，一行一条，便于技术支持回溯） */
function recordFailure(rec) {
  try {
    fs.appendFileSync(FAIL_LOG, JSON.stringify({ t: isoLocal(), ...rec }) + '\n', 'utf8');
  } catch { /* */ }
  log.warn('net', `请求失败：HTTP ${rec.status} 重试 ${rec.attempt} 连续失败 ${rec.consecutiveFails} 会话 ${rec.session} pid ${rec.pid} url ${maskUrl(rec.url)}`);
}

/* ------------------------------------------------- 运行期状态 / 统一收尾 */
const RUNTIME = {
  startedAt: Date.now(),
  version: VERSION,
  logFile: LOG_FILE,
  failLog: FAIL_LOG,
  flush: null,                 // 由 main 注入：落盘函数
  finalizeFns: [],
  rows: 0,
  unique: 0,
  phones: 0,
  rotations: 0,
  loginWalls: 0,
  failures: 0,
  slicesDone: 0,
  slicesTotal: 0,
  exitCode: 0,
  finalized: false,
  completed: false,   // 本轮是否正常跑完（决定下次是新一轮还是续采）
};

/**
 * 统一退出：任何 process.exit 之前都走这里 —— 先落盘，再写摘要，再退出。
 * @param {number} code 退出码
 * @param {string} reason 退出原因
 */
function finalize(code, reason) {
  try {
    const n = areas.learnFromRows(rowsRef || []);
    if (provinceNameForLearn && OPT.provinceId) areas.learnProvince(provinceNameForLearn, OPT.provinceId);
    if (n) logLine(`📚 地名字典已学习 ${n} 个新地名 → config\\areas.json`);
  } catch { /* 学习失败不影响收尾 */ }
  if (RUNTIME.finalized) return;
  RUNTIME.finalized = true;
  RUNTIME.exitCode = code;
  // 1) 先把已采数据落盘
  try { if (typeof RUNTIME.flush === 'function') RUNTIME.flush(); }
  catch (e) { log.error('flush', '退出前落盘失败', e); }
  // 2) 业务收尾回调
  for (const fn of RUNTIME.finalizeFns) {
    try { fn(); } catch (e) { log.error('main', '收尾回调失败', e); }
  }
  // 3) 摘要（逐行写，日志文件里保持可读的多行结构）
  const ms = Date.now() - RUNTIME.startedAt;
  log.info('main', '=== 退出摘要 ===');
  log.info('main', `  退出码：${code}（${reason}）`);
  log.info('main', `  总耗时：${dt(ms)}`);
  log.info('main', `  切片：${nf(RUNTIME.slicesDone)}/${nf(RUNTIME.slicesTotal)} 完成`);
  log.info('main', `  列表条数：${nf(RUNTIME.rows)} 条｜唯一酒店：${nf(RUNTIME.unique)} 家｜有电话：${nf(RUNTIME.phones)} 家`);
  log.info('main', `  会话轮换：${nf(RUNTIME.rotations)} 次｜登录墙：${nf(RUNTIME.loginWalls)} 次｜失败请求：${nf(RUNTIME.failures)} 条`);
  log.info('main', `  日志：${LOG_FILE}`);
  log.info('main', `  失败明细：${FAIL_LOG}`);
  pruneLogs();
  log.info('main', '请把 out\\logs\\ 整个目录回传给技术支持（或双击 diag.bat 生成诊断包）');
  process.exit(code);
}

process.on('uncaughtException', (e) => {
  try { log.error('main', '未捕获异常 uncaughtException', e); } catch { /* */ }
  try { if (typeof RUNTIME.flush === 'function') RUNTIME.flush(); } catch { /* */ }
  finalize(1, 'uncaughtException');
});
process.on('unhandledRejection', (e) => {
  try { log.error('main', '未处理的 Promise 拒绝 unhandledRejection', e && e.stack ? e : new Error(String(e))); } catch { /* */ }
  try { if (typeof RUNTIME.flush === 'function') RUNTIME.flush(); } catch { /* */ }
  finalize(1, 'unhandledRejection');
});

/* ------------------------------------------------------------------ 帮助 */
function helpText() {
  return `携程酒店采集 v2 —— 住宿类型 × 城市 × 星级 全矩阵切片（不去重追加）

用法：
  node src/api_v2.mjs [选项]

选项：
  --city-config <文件>   城市清单，默认 config\\hn_cities.json（120 个 cityId）
  --city-ids 559,350     临时指定城市（覆盖 --city-config），逗号分隔
  --province-id 9        省级目的地模式（geo={cityId:-1,countryId:1,provinceId:9}），与城市二选一
  --area <地名>          ★最省事★ 直接写中文地名，可逗号分隔多个，例：
                           --area 洛阳           采一个城市
                           --area 洛阳,开封      采两个城市
                           --area 湖北省         采整个省（自动扩到该省所有城市）
  --url <网址>           与 --province-url 等价（更好记）：粘贴携程列表页网址，
                         自动识别是省份还是单个城市，并自动读取网址里的入住日期
  --province-url <URL>   ★推荐★ 直接粘贴携程「某省」酒店列表页的完整网址，
                         程序自动解析出省份 ID（无需手填 provinceId）
                         例：node src/api_v2.mjs --province-url "https://hotels.ctrip.com/hotels/list?...provinceId=17..."
  --allow-overseas       跳过「出口 IP 在非中国大陆」的启动检查（默认检测到非中国大陆直接退出）
  --no-auto-cities       关闭「省级跑完自动发现城市并追加城市级切片」的自动扩量（默认开启）
                         换省份采集时保持默认即可：先跑省级 20 个组合 → 自动发现该省所有城市
                         → 自动追加城市级切片把量做全（河南就是这么做到 2 万家的）
  --checkin  YYYY-MM-DD  入住日期，默认明天（也接受 YYYYMMDD）
  --checkout YYYY-MM-DD  退房日期，默认后天
  --types  <列表>        住宿类型切片，默认 all（只跑「全部」；某切片撞到服务端 250 条上限时自动按住宿类型细分继续挖）
                           TAG_495=酒店 TAG_510=民宿 TAG_513=公寓 TAG_506=客栈 TAG_499=旅馆 TAG_519=青年旅馆
                           TAG_505=酒店公寓 TAG_521=特色住宿 TAG_509=农家乐 TAG_507=别墅
  --stars  <数字串|all>  星级切片，默认 54321 → 5/4/3/2/1 星；加 all（或用 0）表示不限星级（不加星级筛选，含没挂星级的酒店）
  --sorts  <列表>        排序（翻深尾），默认 1,3,4,6,9；一次运行 = 全部排序 × 类型 × 星级（每城 100 片）一次跑完 = 全城全量
  --concurrency <n>      详情补采并发，默认 3（实测 8 并发会被携程 432 拦）
  --page-size <n>        列表分页大小，最大 25（服务端实际每页返回 30 条）
  --max-pages <n>        单切片最多翻几页，默认 25（实测单查询上限约 450~500 家）
  --page-delay <ms>      列表翻页间隔，默认 250
  --detail-gap <ms>      每个详情请求后休眠，默认 250
  --slice-delay <ms>     切片之间间隔，默认 400
  --detail-batch <n>     每次注入页面的详情批量，默认 30
  --max-slices <n>       只跑前 n 个切片（试跑用，0=全部）
  --step-slices <n>      每次最多跑 n 个切片（0=不限，默认 0：一次把全城 100 个切片全部跑完并落库）；
                         显式设了才会截断，未跑完的下次从断点继续
  --max-hotels <n>       记录数达到 n 就停（0=不限）
  --flush-ms <ms>        定时落盘间隔，默认 60000（每 60 秒）
  --rows-out <文件>      列表记录输出，默认 raw\\hn_v2_rows.jsonl（追加、不去重）
  --details-out <文件>   详情输出，默认 raw\\details_all.jsonl（按 id 合并，只保留有电话的）
  --unique-out <文件>    去重视图输出，默认 out\\api\\hn_v2_unique_view.jsonl
  --state-out <文件>     断点状态，默认 out\\api\\hn_v2_state.json
  --no-resume            强制从第 1 轮重新开始（默认全自动：正常跑完→下次开新一轮；中途中断→续采）
  --new-only             只采「开业/装修时间」近期的酒店（携程筛选 88；量少、跑得快）
  --new-window <1|2|3>   配合 --new-only：1=6个月（默认） 2=1年 3=2年
  --dry-mode             只打印「本次是新一轮还是续采」然后退出，不启动浏览器
  --fail-threshold <n>   连续非 200（432/429/403/超时）多少次才换会话，默认 12（放很宽）
  --max-rotations <n>    最多换几次会话，默认 8；用完仍失败才退出（退出码 3）
  --close-timeout <ms>   关浏览器等待上限，默认 5000（超时强杀）
  --log-level <级别>     日志级别 debug|info|warn|error，默认 info（debug 会记全部明细）
  --no-net-env           不联网探测出口 IP（离线/内网环境用）
  --no-details           只跑列表，不补详情
  --plan                 只打印切片计划并写 out\\api\\v2_plan_<时间>.txt，不启动浏览器
  --cdp-url <url>        接管已开的浏览器（外部浏览器/AdsPower 等），不自己起浏览器
  --chrome <路径>        指定浏览器可执行文件
  --profile <目录>       指定用户目录（默认每次在 %TEMP% 新建随机隔离目录：旧会话一启动就已被封）
  --cookie <Cookie>      已保存的携程登录 Cookie（默认读环境变量 CTRIP_COOKIE），每个会话开页前注入
  --cookie-out <文件>    把本次会话里平台刷新后的携程 Cookie 写回该文件
  --login-wall-probe-id <id>  登录墙备用入口用的详情页 hotelId，默认 801134（任意一家都行）
  --self-test <html>     离线自测：解析本地保存的详情页 HTML（可逗号分隔多个文件）
  --help                 显示本帮助，不启动浏览器

会话轮换（重要）：
  携程封的是「浏览器会话」（cookie + 指纹），不是 IP。同一 IP 换一个干净的 profile 立刻恢复 200。
  本程序连续 --fail-threshold 次非 200 就会：落盘 → 关浏览器 → 换新随机 profile → 重开 → 接着采。

登录墙（重要）：
  全新会话（干净 cookie）直接打开酒店列表页，可能被 302 到 passport.ctrip.com/user/login，
  页面上没有 window.signature、抓不到 w-payload-source；但同一个会话先打开任意详情页
  （/hotels/detail/?hotelId=<id>）就是 200 且有 signature。
  程序检测到登录墙会自动改用「详情页入口」取签名 + 复用本地缓存的 w-payload-source，
  登录墙不计入 --fail-threshold 的 432 计数（单独统计），日志打印「⚠ 检测到登录墙…」。

示例：
  node src/api_v2.mjs --plan
  node src/api_v2.mjs --checkin 2026-12-01 --checkout 2026-12-02 --concurrency 3
  node src/api_v2.mjs --types TAG_510 --stars 5432 --max-slices 20
  node src/api_v2.mjs --resume --no-details
  node src/api_v2.mjs --no-resume --fail-threshold 4 --max-rotations 5
`;
}

/* --------------------------------------------------------- 城市与切片计划 */
/**
 * 解析用户粘贴的携程网址，识别采集目标与日期。
 * 支持这些形态（客户从地址栏复制什么都要能认）：
 *   省份页： ...provinceId=23&optionId=23&optionType=Province
 *   省份页： ...optionId=9&optionType=Province            （没有 provinceId）
 *   城市页： ...city=559                                   （单个城市）
 *   城市页： ...city=559&checkin=2026-12-01&checkout=2026-12-02&crn=1&adult=1
 *   编码过： &amp; 分隔、%2C 之类
 * 返回 { provinceId, cityId, checkIn, checkOut, raw }
 */
export function parseCtripUrl(input) {
  const out = { provinceId: 0, cityId: 0, checkIn: '', checkOut: '', raw: String(input || '') };
  if (!input) return out;
  // 还原 HTML 实体与常见转义，去掉首尾引号/空格
  let u = String(input).trim().replace(/^["'<\s]+|["'>\s]+$/g, '');
  u = u.replace(/&amp;/gi, '&').replace(/\\u0026/gi, '&');
  const q = (key) => {
    const m = u.match(new RegExp('[?&]' + key + '=([^&#\\s]+)', 'i'));
    return m ? decodeURIComponent(m[1]) : '';
  };
  // 注意：city=-1 表示“全省”，必须保留负号，不能用“只留数字”的写法
  const num = (v) => { const s = String(v == null ? '' : v).trim(); if (!/^-?\d+$/.test(s)) return 0; const n = parseInt(s, 10); return Number.isFinite(n) ? n : 0; };

  const provinceRaw = num(q('provinceId'));
  const optionRaw = num(q('optionId'));
  const optionType = (q('optionType') || '').toLowerCase();
  const cityRaw = num(q('city'));

  // 省份：provinceId 优先；没有的话，optionType=Province 时 optionId 就是省份
  if (provinceRaw > 0) out.provinceId = provinceRaw;
  else if (optionRaw > 0 && (optionType === 'province' || (!optionType && cityRaw <= 0))) out.provinceId = optionRaw;

  // 城市：city= 有效值（-1 表示"全省"，不算城市）
  if (cityRaw > 0) {
    out.cityId = cityRaw;
    // 有明确城市时优先按城市采，避免误用省份
    if (!provinceRaw || provinceRaw <= 0) out.provinceId = 0;
  }

  // 日期：checkin=2026-11-27 / checkin=20261127 两种格式都认
  const normDate = (v) => {
    if (!v) return '';
    const digits = String(v).replace(/[^\d]/g, '');
    if (digits.length === 8) return digits.slice(0, 4) + '-' + digits.slice(4, 6) + '-' + digits.slice(6, 8);
    return '';
  };
  out.checkIn = normDate(q('checkin') || q('checkIn') || q('checkInDate'));
  out.checkOut = normDate(q('checkout') || q('checkOut') || q('checkOutDate'));
  return out;
}

let provinceNameForLearn = '';
let rowsRef = [];   // 供 finalize 里的地名字典学习用

function loadCities() {
  const list = [];
  // --area：直接写中文地名（可逗号分隔多个），从地名字典里查 ID
  if (OPT.area) {
    const names = String(OPT.area).split(/[,，、;；|\s]+/).map((s) => s.trim()).filter(Boolean);
    const cityIds = [];
    let provinceHit = 0;
    let expandedProvince = false;
    const unknowns = [];
    for (const nm of names) {
      const r = areas.resolveArea(nm);
      if (!r.ok) { unknowns.push(r); continue; }
      if (r.kind === 'city') cityIds.push(r.id);
      else if (r.kind === 'province') {
        if (r.id) { provinceHit = r.id; provinceNameForLearn = nm; }
        if (Array.isArray(r.cityIds) && r.cityIds.length) {
          for (const id of r.cityIds) if (id > 0) cityIds.push(Number(id));
          expandedProvince = true;
        }
      }
    }
    if (cityIds.length) {
      const uniq = [...new Set(cityIds)];
      const mode = expandedProvince ? `（全省已展开为 ${uniq.length} 个城市）` : '';
      logLine(`🔎 地名解析：${names.join('、')} → 城市 ${uniq.join(',')}${mode}`);
      OPT.cityIds = uniq.join(',');
      // 不设切片上限：全省/全国展开后按完整切片计划跑到本轮结束
    } else if (provinceHit) {
      logLine(`🔎 地名解析：${names.join('、')} → 整个省份 provinceId=${provinceHit}`);
      OPT.provinceId = String(provinceHit);
    } else if (unknowns.length) {
      throw new Error(unknowns.map((u) => u.hint).join('\n'));
    }
  }

  // --province-url / --url：从携程网址里识别「省份 或 城市」以及入住日期
  const url = OPT.provinceUrl || OPT.url;
  if (url) {
    const p = parseCtripUrl(url);
    logLine(`🔎 解析网址：省份=${p.provinceId || '(未识别)'} 城市=${p.cityId || '(未识别)'} ` +
      `日期=${p.checkIn || '(默认明天)'}→${p.checkOut || '(默认后天)'}`);
    if (p.checkIn) OPT.checkIn = p.checkIn;
    if (p.checkOut) OPT.checkOut = p.checkOut;
    if (p.cityId > 0) {
      OPT.cityIds = String(p.cityId);
      logLine(`  → 按【单个城市 cityId=${p.cityId}】采集`);
    } else if (p.provinceId > 0) {
      OPT.provinceId = String(p.provinceId);
      logLine(`  → 按【整个省份 provinceId=${p.provinceId}】采集（跑完省级会自动扩到该省所有城市）`);
    } else {
      throw new Error('网址里既没有 provinceId 也没有 city 参数，无法识别要采哪里。\n' +
        '  请在浏览器里先进入某个省/城市的酒店列表页，再复制地址栏那一整串网址（应包含 provinceId=数字 或 city=数字）');
    }
  }
  if (OPT.provinceId) return { mode: 'province', provinceId: Number(OPT.provinceId), cities: [] };
  if (OPT.cityIds) {
    for (const s of OPT.cityIds.split(',')) {
      const id = Number(s.trim());
      if (id > 0) list.push({ cityId: id, name: 'city' + id, n: 0 });
    }
    return { mode: 'city', cities: list };
  }
  if (!fs.existsSync(OPT.cityConfig)) throw new Error('找不到城市清单：' + OPT.cityConfig);
  const raw = JSON.parse(fs.readFileSync(OPT.cityConfig, 'utf8'));
  const arr = Array.isArray(raw) ? raw : (raw.cities || []);
  for (const c of arr) {
    const id = Number(c.cityId);
    if (!id) continue;
    list.push({ cityId: id, name: c.name || ('city' + id), n: Number(c.n) || 0 });
  }
  if (!list.length) throw new Error('城市清单为空：' + OPT.cityConfig);
  return { mode: 'city', cities: list };
}

/** 切片 key：类型|城市|星级（默认排序 1 保持旧 key 不变，兼容已有断点）；多排序时追加 |s<排序> */
export function sliceKeyFor(typeTag, cityId, star, sort, priceId = '') {
  const starTag = (star === '' || star === 0 || star === '0' || star === null || star === undefined) ? 'ALL' : String(star);
  return `${typeTag || 'ALL'}|${cityId}|${starTag}${sort && String(sort) !== '1' ? `|s${sort}` : ''}${priceId ? `|p${priceId}` : ''}`;
}

/** 该切片本轮是否算「跑完」：完整翻到底、服务端返回无进展（再翻也是同一批），或翻到服务端翻页上限。 */
export function sliceIsFinished(res) {
  if (!res || typeof res !== 'object') return false;
  return res.complete === true || res.termination === 'no-progress' || res.termination === 'server-cap';
}

function planSlices(dest) {
  const slices = [];
  // 断点续采的切片 key：类型|城市|星级（默认排序 1 保持旧 key 不变，兼容已有断点）；其它排序追加 |s<排序>
  // 切片顺序：排序在最外层（排序 1 主矩阵 → 排序 3/4/6/9 翻深尾），类型 × 星级在内层；一次运行全部跑完
  const mk = (geo, cityLabel, cityId, typeTag, star, sort, price = null) => ({
    key: sliceKeyFor(typeTag, cityId, star, sort, price ? price.id : ''),
    cityId,
    cityLabel,
    typeTag,
    typeLabel: TYPE_LABEL.get(typeTag) || typeTag || '全部',
    star,
    sort,
    price,
    geo,
    newOnly: OPT.newOnly,          // 只采近期开业/装修（筛选 88）
    newWindow: OPT.newWindow,
  });
  // 基础矩阵 = 类型 × 星级 × 排序 1（默认只跑「全部」类型、排序 1 = 每城 5 个切片）；
  // 撞到服务端翻页上限（250 条/查询）的切片会自动 ①按住宿类型 ②按价格档 ③换排序（3/4/6/9）逐层细分继续挖，
  // 只有真正被上限截断的大桶才多花切片，小城一次点击就能把全城挖完
  if (dest.mode === 'province') {
    const geo = { cityId: -1, countryId: 1, provinceId: dest.provinceId };
    for (const typeTag of OPT.types) for (const star of OPT.stars) {
      slices.push(mk(geo, 'province' + dest.provinceId, -1, typeTag, star, '1'));
    }
    return slices;
  }
  for (const c of dest.cities) {
    const geo = { cityId: c.cityId, countryId: 1 };
    for (const typeTag of OPT.types) for (const star of OPT.stars) {
      slices.push(mk(geo, c.name, c.cityId, typeTag, star, '1'));
    }
  }
  return slices;
}

function sliceText(s) {
  const starLabel = (s.star === '' || s.star === 0 || s.star === '0' || s.star === null || s.star === undefined) ? '不限星级' : `${s.star}星`;
  return `${s.cityLabel} / ${s.typeLabel}${s.typeTag ? '(' + s.typeTag + ')' : ''} / ${starLabel} / 排序${s.sort}${s.price ? ' / 价格' + s.price.title : ''}`;
}

/* ================================================================ 详情解析 */
/**
 * 解析详情页 SSR HTML —— 与浏览器控制台版 tools/harvest_v2_console.js 中的解析规则一字不差。
 * 该函数会被 toString() 注入页面执行，所以不能引用任何外部变量（自包含）。
 */
export function parseDetailHtml(rawHtml, id) {
  const html = String(rawHtml || '').replace(/\\"/g, '"');
  const strip = (s) => String(s == null ? '' : s)
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(Number(d)); } catch (e) { return ''; } })
    .replace(/\s+/g, ' ')
    .trim();
  const g = (re) => strip((html.match(re) || [])[1]);

  // 名称：详情页唯一 h1
  const name = g(/<h1[^>]*>([\s\S]{0,200}?)<\/h1>/);

  // 电话：三模态
  let phone = '';
  let phoneFrom = '';
  let m = html.match(/hotelContact_real-tel-text[^>]*>([^<]{5,32})</);
  if (m) { phone = strip(m[1]); phoneFrom = 'contact-block'; }
  if (!phone) {
    m = html.match(/descRealTel[^>]*>([^<]{5,32})</);
    if (m) { phone = strip(m[1]); phoneFrom = 'hover-tooltip'; }
  }
  if (!phone) {
    const loose = html.replace(/\\+/g, '');
    m = loose.match(/"type":"tel","value":"([^"]{5,32})"/);
    if (m) { phone = m[1].trim(); phoneFrom = 'ssr-payload'; }
  }

  // 地址
  let address = g(/hotelAddressBar_hotelOverview_addressDesc[^>]*>([\s\S]{0,300}?)</);
  if (!address) address = g(/hotelAddressBar_hotelOverview_addressText[^"]*"\s+aria-label="([^"]{4,300})"/);

  // 星级
  const star = g(/hotelStarLevel_hotelOverview_starLevel[^"]*" role="img" aria-label="(\d)"/);

  // 评分 + 点评数
  const aria = html.match(/aria-label="([\d.]+)\s+([^"]*?显示所有([\d,]+)条点评)"/) || [];
  const score = aria[1] || '';
  const scoreDesc = strip(aria[2] || '').replace(/显示所有[\d,]+条点评/, '').trim();
  const comments = aria[3] || g(/([\d,]+)条点评/);

  // 开业 / 装修 / 客房数：meta 标签（<span>开业：2018</span>）
  const metaList = Array.from(html.matchAll(/hotelOverview-label_item[^>]*>([\s\S]{0,60}?)</g)).map((x) => strip(x[1]));
  const metaOf = (k) => {
    const hit = metaList.find((x) => x.startsWith(k));
    return hit ? hit.split(/[：:]/).slice(1).join(':').trim() : '';
  };
  // 兜底：内联 JSON 的 detailDescPopTags（{"type":"openTime","value":"开业：2023"}）
  const loose2 = html.replace(/\\+/g, '');
  const tagOf = (keys) => {
    for (const k of keys) {
      const mm = loose2.match(new RegExp('"type":"' + k + '","value":"([^"]{0,40})"'));
      if (mm && mm[1]) return mm[1].replace(/^[^：:]{1,6}[：:]/, '').trim();
    }
    return '';
  };

  return {
    id: String(id),
    name,
    address,
    phone,
    phoneFrom,
    star,
    score,
    scoreDesc,
    comments,
    openTime: metaOf('开业') || tagOf(['openTime']),
    decorateTime: metaOf('装修') || tagOf(['renovateTime', 'decorateTime']),
    roomCount: metaOf('客房数') || tagOf(['roomNum']),
    meta: metaList.join(' | '),
    htmlLen: html.length,
    url: 'https://hotels.ctrip.com/hotels/detail/?hotelId=' + String(id),
  };
}

/* ============================================== 页面内函数（toString 注入） */

/** 抓 window.signature + 复用页面自己发出的 w-payload-source（170 字符令牌，抓到一次可用很久） */
function pageInit() {
  const done = (why) => ({ ok: !!(window.__wpay && window.__wpay.length > 20), why: why || '', wpayLen: (window.__wpay || '').length, hasSig: typeof window.signature === 'function' });
  if (typeof window.signature !== 'function') return { ok: false, why: '页面没有 window.signature（不是携程酒店列表页？）', wpayLen: 0, hasSig: false };
  if (window.__wpay && window.__wpay.length > 20) return done('cached');
  window.__wpay = '';
  const orig = window.fetch;
  window.fetch = async function (input, init) {
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (/fetchHotelList/i.test(url) && init && init.headers) {
        const h = init.headers;
        const w = (h['w-payload-source'] || h['W-Payload-Source'] || (typeof h.get === 'function' ? h.get('w-payload-source') : '')) || '';
        if (w) window.__wpay = String(w);
      }
    } catch (e) { /* 忽略钩子内部异常 */ }
    return orig.apply(window, arguments);
  };
  return done('hooked');
}

/** 单个切片：翻页到底，返回该切片全部记录（本函数内部不做任何跨切片去重） */
export function pageHarvestSlice(cfg) {
  const EP = '//m.ctrip.com/restapi/soa2/34951/fetchHotelList';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const mk = (pageIndex) => {
    const filters = [{ type: '17', value: String(cfg.sort), filterId: '17|' + cfg.sort }];
    if (cfg.typeTag) filters.push({ type: '75', value: cfg.typeTag, filterId: '75|' + cfg.typeTag });
    if (cfg.star) filters.push({ type: '16', title: cfg.star + '星级', value: String(cfg.star), filterId: '16|' + cfg.star });
    // 价格档（type 15）：撞到 250 条上限后按价格细分再挖深尾（value = "最低|最高"，filterId = 15|<档>）
    if (cfg.price && cfg.price.filterId) filters.push({ type: '15', title: cfg.price.title || '', value: cfg.price.value, filterId: cfg.price.filterId });
    // 只采近期开业/装修（携程筛选 88）：1=6个月 2=1年 3=2年
    if (cfg.newOnly) filters.push({ type: '88', title: 'newWindow', value: String(cfg.newWindow || '1'), filterId: '88|' + (cfg.newWindow || '1') });
    if (!cfg.noStdFilters) {
      filters.push({ type: '80', value: '2', filterId: '80|2' });
      filters.push({ filterId: '29|1', type: '29', value: '1|1' });
    }
    return {
      date: { dateType: 1, dateInfo: { checkInDate: cfg.checkIn, checkOutDate: cfg.checkOut } },
      extension: [{ name: 'EnableProductId', value: 'T' }],
      destination: { type: 1, geo: cfg.geo, keyword: { word: '' } },
      extraFilter: { childInfoItems: [], ctripMainLandBDCoordinate: true, sessionId: '0000000000000000000000000000000a', extendableParams: { tripWalkDriveSwitch: 'T' } },
      filters,
      roomQuantity: 1,
      marketInfo: {},
      paging: { pageIndex, pageSize: cfg.pageSize, pageCode: '' },
      head: { platform: 'PC', cver: '0', cid: '', bu: 'HBU', group: 'ctrip', aid: '', sid: '', ouid: '', locale: 'zh-CN', timezone: '8', currency: 'CNY', pageId: '', vid: '', guid: '', isSSR: false, region: 'CN', mode: 'main' },
    };
  };

  const accumulator = window.__createCtripPageAccumulator();
  let pages = 0;
  let errors = 0;
  let lastStatus = 0;
  let note = '';
  let resultId = '';
  let softEmpty = false;
  let backoff = 800;

  const fetchPage = async (pageIndex) => {
    const body = JSON.stringify(mk(pageIndex));
    let tok = '';
    try { tok = window.signature(body); } catch (e) { return { status: -1, list: null, why: 'signature 异常: ' + (e && e.message) }; }
    try {
      const r = await fetch(EP, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          cookieOrigin: 'https://hotels.ctrip.com',
          'x-ctx-Currency': 'CNY',
          'x-ctx-Locale': 'zh-CN',
          'x-ctx-Country': 'CN',
          'phantom-token': tok,
          // 实测：w-payload-source 不是必需头，缺了照样 200；有就带上（更接近浏览器真实请求）
          ...(window.__wpay ? { 'w-payload-source': window.__wpay } : {}),
        },
        body,
      });
      const status = r.status;
      const text = await r.text();
      if (status !== 200) return { status, list: null, why: text.slice(0, 120) };
      let j = null;
      try { j = JSON.parse(text); } catch (e) { return { status, list: null, why: 'JSON 解析失败: ' + text.slice(0, 80) }; }
      const list = Array.isArray(j?.data?.hotelList) ? j.data.hotelList : j?.data?.hotelInfoList;
      if (!Array.isArray(list)) {
        const ext = (j && j.ResponseStatus && Array.isArray(j.ResponseStatus.Extension)) ? j.ResponseStatus.Extension : [];
        const rid = String((ext.find((x) => String((x && (x.id || x.Id)) || '').toLowerCase() === 'resultid') || {}).value || '');
        // 携程风控/限流时的「软空」响应：HTTP 200、Ack=Success、ResultId=203，但完全没有 data 字段
        const soft = !!j && j.ResponseStatus && j.ResponseStatus.Ack === 'Success' && !j.data;
        return { status, list: null, why: '列表结构缺失或无效' + (rid ? `（ResultId=${rid}）` : ''), resultId: rid, softEmpty: soft };
      }
      return { status, list, payload: j, why: '' };
    } catch (e) {
      return { status: 0, list: null, why: String((e && e.message) || e) };
    }
  };

  return (async () => {
    const failures = [];
    // 续爬：startPage 由外层持久化的切片游标给出（默认从第 1 页开始）；
    // maxPages 表示「本轮最多再翻多少页」，不是总页数上限。
    const startPage = Math.max(1, Math.floor(Number(cfg.startPage) || 1));
    const maxPages = Math.max(0, Number(cfg.maxPages) || 0);
    const endPage = maxPages > 0 ? startPage + maxPages - 1 : Infinity;
    let lastPage = startPage - 1;
    let failedPage = 0;
    let capReached = false;   // 服务端翻页上限（深页返回 200 + ResultId=201 等）：按「翻到底」处理
    for (let p = startPage; p <= endPage; p++) {
      let r = null;
      let attempt = 0;
      while (attempt < 3) {
        attempt += 1;
        r = await fetchPage(p);
        lastStatus = r.status;
        if (r.status === 200 && r.list) break;
        if (r.status === 400) { note = 'HTTP 400：body 结构或 head.group 不对（必须小写 ctrip）'; break; }
        // 服务端翻页上限：第 2 页起返回 200 但没有列表（如 ResultId=201，注意不是 203 风控软空）——重试也没用，
        // 说明这一查询已到服务端能给的尽头，按「翻到底」处理（下次换排序/换切片继续深尾）
        if (r.status === 200 && !r.list && p > 1 && r.resultId && r.resultId !== '203') {
          capReached = true; note = '已到服务端翻页上限（' + r.why + '）'; break;
        }
        // 软空（登录态下 ResultId=203 且无 data）：重试没意义，交给外层降级为游客会话
        if (r.status === 200 && r.softEmpty) { softEmpty = true; resultId = r.resultId || ''; note = r.why; break; }
        if (r.status === 432 || r.status === 429) { note = '限流 ' + r.status; }
        else if (r.status === -1) { note = r.why; }
        else note = 'HTTP ' + r.status + ' ' + (r.why || '');
        errors += 1;
        // 失败明细回传宿主机（写 failures_<时间戳>.jsonl 供技术支持回溯）
        failures.push({ url: 'POST //m.ctrip.com/restapi/soa2/34951/fetchHotelList', status: r.status, attempt, page: p, why: String(r.why || '').slice(0, 160) });
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 8000);
      }
      if (capReached) break;
      if (!r || r.status !== 200 || !r.list) { failedPage = p; break; }
      backoff = 800;
      note = '';
      pages += 1;
      lastPage = p;
      const consumed = accumulator.consume(r.payload, p, cfg.geo);
      if (consumed.stop) break;
      await sleep(cfg.pageDelay);
    }
    const result = accumulator.result();
    if (capReached) {
      // 翻到服务端上限：这一查询能给的都给了 → 切片算跑完（下次换排序/换切片继续深尾），不要每次卡在同一页重来
      result.complete = true;
      result.termination = 'server-cap';
    } else if (lastStatus !== 200 || note) { result.complete = false; result.termination = 'request-failed'; }
    // 下一步从哪一页继续：
    //  · 切片翻到底（complete）→ 回到第 1 页（下一轮/重新覆盖）
    //  · 请求失败（含软空/400）→ 重试失败的这一页（下一轮接着补）
    //  · 本轮页预算 maxPages 用完 → 从下一页继续
    //  · 无进展/响应无效 → 回到第 1 页
    let nextPage = 1;
    if (capReached) nextPage = 1;
    else if (lastStatus !== 200 || note) nextPage = Math.max(startPage, failedPage || (lastPage + 1));
    else if (!result.complete && result.termination === 'page-limit') nextPage = lastPage + 1;
    return { ...result, pages, errors, lastStatus, note, failures, resultId, softEmpty, startPage, lastPage, nextPage };
  })();
}

/** 详情批量：并发 + 每请求后 250ms + 非 200 递增退避 800ms→8s */
function pageDetailBatch(cfg) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const parse = window.__parseDetailHtml;
  const one = async (id) => {
    const url = '/hotels/detail/?hotelId=' + encodeURIComponent(id) +
      '&checkIn=' + encodeURIComponent(cfg.checkIn) + '&checkOut=' + encodeURIComponent(cfg.checkOut);
    let backoff = 800;
    for (let attempt = 0; attempt < 5; attempt++) {
      let status = 0;
      try {
        const r = await fetch(url, { credentials: 'include', headers: { accept: 'text/html,application/xhtml+xml' } });
        status = r.status;
        if (status === 200) {
          const t = await r.text();
          if (t.length >= 20000) return parse(t, id);
          // 200 但页面过短：多半是空壳/访问限制页，退避再来
        }
      } catch (e) { status = 0; }
      if (status === 404) break;
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 8000);
    }
    return { id: String(id), error: 'fetch-failed' };
  };
  const out = new Array(cfg.ids.length);
  const failures = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < cfg.ids.length) {
      const i = cursor;
      cursor += 1;
      out[i] = await one(cfg.ids[i]);
      if (cfg.gapMs > 0) await sleep(cfg.gapMs);
    }
  };
  const pool = [];
  for (let k = 0; k < Math.max(1, cfg.concurrency); k++) pool.push(worker());
  // 返回 ok / fail 计数与失败明细：宿主机据此判断「整批全失败」= 会话已被封，需要轮换
  return Promise.all(pool).then(() => {
    let ok = 0;
    let fail = 0;
    for (const r of out) {
      if (r && r.id && !r.error) ok += 1;
      else { fail += 1; failures.push({ url: '/hotels/detail/?hotelId=' + String((r && r.id) || '?'), status: 0, attempt: 5, page: 0, why: (r && r.error) || 'fetch-failed' }); }
    }
    return { records: out, ok, fail, failures };
  });
}

/* ======================================================= 会话轮换（核心） */
/**
 * 携程封的是「浏览器会话」（cookie + 指纹），不是 IP：
 * 同一台机器同一 IP 跑到约 2 万请求会被 HTTP 432（页面 访问限制）拦死，
 * 立刻换一个全新隔离 profile 就能恢复 200。所以这里做「连续失败 → 换会话」。
 *
 * launch / close 由调用方注入，便于离线测试（tools/_test_rotation.mjs）。
 */
export class SessionGuard {
  constructor(cfg) {
    this.cfg = cfg;                     // { launch, close, log, failThreshold, maxRotations, onBeforeRotate }
    this.session = null;
    this.consecutiveFails = 0;
    this.rotations = 0;
    this.lastReason = '';
    this.history = [];                  // 每次轮换的结构化记录
    this.failThreshold = Math.max(1, Number(cfg.failThreshold) || 5);
    this.maxRotations = Math.max(1, Number(cfg.maxRotations) || 3);
  }

  async start() {
    this.session = await this.cfg.launch(this);
    this.consecutiveFails = 0;
    return this.session;
  }

  /** 一次成功（200）—— 连续失败计数归零 */
  ok() {
    if (this.consecutiveFails > 0) this.cfg.log(`  ✓ 会话恢复正常（连续失败计数 ${this.consecutiveFails} → 0）`);
    this.consecutiveFails = 0;
  }

  /**
   * 一次失败。达到阈值就换会话。
   * @returns {{rotated:boolean, exhausted:boolean, session:object|null}}
   */
  async fail(reason) {
    this.lastReason = String(reason || '');
    this.consecutiveFails += 1;
    if (this.consecutiveFails < this.failThreshold) {
      this.cfg.log(`  ⚠ 连续失败 ${this.consecutiveFails}/${this.failThreshold}（${this.lastReason}）`);
      return { rotated: false, exhausted: false, session: this.session };
    }
    if (this.rotations >= this.maxRotations) {
      return { rotated: false, exhausted: true, session: this.session };
    }
    this.rotations += 1;
    this.consecutiveFails = 0;
    const tRot = Date.now();
    this.cfg.log(`♻ 连续失败 ${this.failThreshold} 次（${this.lastReason}）→ 判定当前会话被封，切换会话 #${this.rotations}/${this.maxRotations}`);
    try { if (this.cfg.onBeforeRotate) await this.cfg.onBeforeRotate(); }
    catch (e) { this.cfg.log('  ⚠ 轮换前落盘失败：' + e.message); }
    const old = this.session;
    const oldProfile = (old && old.profile) || '(unknown)';
    this.session = null;
    try { await this.cfg.close(old); this.cfg.log('  ✓ 旧浏览器已关闭'); }
    catch (e) { this.cfg.log('  ⚠ 关闭旧浏览器出错（忽略）：' + e.message); }
    this.cfg.log('  … 用全新随机 profile 重开浏览器并重新获取 w-payload-source');

    const record = {
      index: this.rotations,
      reason: this.lastReason,
      consecutiveFails: this.failThreshold,
      oldProfile,
      oldSession: (old && old.tag) || '',
      ms: 0,
      launchOk: false,
      newProfile: '',
      ...(typeof this.cfg.liveStats === 'function' ? this.cfg.liveStats() : {}),
    };
    let result;
    try {
      this.session = await this.cfg.launch(this);
      this.cfg.log(`  ✓ 会话 #${this.rotations} 就绪`);
      result = { rotated: true, exhausted: false, session: this.session };
      record.launchOk = true;
      record.newProfile = (this.session && this.session.profile) || '';
    } catch (e) {
      // 新会话起不来（含登录墙仍然拿不到签名）：算这一轮轮换失败，交给下一次 attempt 继续判定
      this.cfg.log('  ✗ 新会话启动失败：' + (e && e.message ? String(e.message).slice(0, 160) : e));
      record.launchError = String((e && e.message) || e).slice(0, 300);
      result = { rotated: true, exhausted: this.rotations >= this.maxRotations, session: null, launchError: e };
    }
    record.ms = Date.now() - tRot;
    this.history.push(record);
    this.cfg.log(
      `  📋 轮换记录 #${record.index}：原因=${record.reason}｜旧 profile=${path.basename(oldProfile)} → 新=${record.newProfile ? path.basename(record.newProfile) : (record.launchOk ? '(未提供 profile)' : '(启动失败)')}` +
      `｜已采 ${nf(record.rows || 0)} 条 / 唯一 ${nf(record.unique || 0)} / 电话 ${nf(record.phones || 0)}｜耗时 ${record.ms}ms`
    );
    try { if (this.cfg.onRotated) this.cfg.onRotated(record); } catch { /* 记录失败不影响采集 */ }
    return result;
  }
}

/**
 * 在一个「可轮换会话」上执行 attempt(session)，失败就按 guard 的规则重试/轮换。
 * attempt 返回 { ok:boolean, reason?:string, data?:any }。
 * 轮换次数用尽仍失败 → 抛出 code='ROTATION_EXHAUSTED' 的错误。
 */
export async function runAttempts(guard, attempt, opts = {}) {
  // 最坏情况：每个会话都要连续失败 failThreshold 次才判定被封，轮换 maxRotations 次仍是失败
  const maxTries = opts.maxTries || (guard.failThreshold * (guard.maxRotations + 1) + 1);
  let lastReason = '';
  for (let t = 0; t < maxTries; t++) {
    let r = null;
    try {
      r = await attempt(guard.session);
    } catch (e) {
      r = { ok: false, reason: 'attempt 抛错：' + (e && e.message ? e.message : e) };
    }
    if (r && r.ok) { guard.ok(); return r; }
    lastReason = (r && r.reason) || lastReason;
    const f = await guard.fail(lastReason);
    if (f.exhausted) {
      const err = new Error(`ROTATION_EXHAUSTED：连续轮换 ${guard.rotations} 次仍失败（最后原因：${guard.lastReason}）`);
      err.code = 'ROTATION_EXHAUSTED';
      throw err;
    }
  }
  const err = new Error('尝试次数用尽（最后失败原因：' + lastReason + '）');
  err.code = 'RETRY_EXHAUSTED';
  throw err;
}

/* ============================================================ 落盘 / 合并 */
function appendJsonl(file, records) {
  if (!records.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.appendFileSync(file, text, 'utf8');
}

function writeJsonl(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function readJsonl(file) {
  const out = [];
  if (!fs.existsSync(file)) return out;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (r && r.id) out.push(r); } catch { /* 跳过坏行 */ }
  }
  return out;
}

/** 详情按 id 合并落盘：只保留有电话的，写临时文件再原子替换，避免写坏大文件 */
export function mergeDetailsInto(file, records) {
  const map = new Map();
  for (const r of readJsonl(file)) map.set(String(r.id), r);
  let added = 0;
  for (const r of records) {
    if (!r || !r.id) continue;
    if (r.error) continue;
    const previous = map.get(String(r.id)) || {};
    const present = Object.fromEntries(Object.entries(r).filter(([, v]) => v !== '' && v !== null && v !== undefined));
    map.set(String(r.id), { ...previous, ...present });
    added += 1;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, Array.from(map.values()).map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return { size: map.size, added };
}

/* ================================================================ 主流程 */
function printPlan(dest, slices, phase = null) {
  const perCity = slices.length / Math.max(1, dest.mode === 'city' ? dest.cities.length : 1);
  logLine('=== 切片计划 ===');
  logLine(`城市 ${dest.mode === 'city' ? dest.cities.length : 1} 个 × 住宿类型 ${OPT.types.length} 类 × 星级 ${OPT.stars.length} 档 × 排序 ${OPT.sorts.length} 种`);
  logLine(`住宿类型：${OPT.types.map((t) => (t || '全部') + (t ? '' : '(不带 filter)')).join(' / ')}`);
  logLine(`星级：${OPT.stars.map((s) => (s === '' ? '不限' : s + '星')).join(' / ')}    排序：${OPT.sorts.join(' / ')}`);
  logLine(`切片总数：${nf(slices.length)} 个（每城市 ${perCity} 个）`);
  if (phase) {
    logLine(`本轮：第 ${phase.round} 轮 —— 一次点击把本范围的基础 ${nf(slices.length)} 个切片（星级 × 排序1）跑完；${OPT.sorts.length > 1 ? '撞到服务端 250 条翻页上限的切片会自动按 住宿类型 → 价格档 → 其它排序（' + OPT.sorts.join('/') + '） 逐层细分继续挖，直到全城挖全；' : ''}下次再点自动进入下一轮`);
  }
  if (OPT.newOnly) {
    const w = OPT.newWindow === '1' ? '6 个月' : OPT.newWindow === '2' ? '1 年' : '2 年';
    logLine(`筛选：只采「开业/装修时间」在 ${w}以内的酒店（携程筛选 88|${OPT.newWindow}）`);
  }
  logLine(`日期：${OPT.checkIn} → ${OPT.checkOut}（发送 ${ymd(OPT.checkIn)} / ${ymd(OPT.checkOut)}）`);
  logLine(`详情并发：${OPT.concurrency}，每请求后 ${OPT.detailGap}ms，非 200 退避 800ms→8s`);
  logLine(`单切片${OPT.maxPages > 0 ? `最多 ${OPT.maxPages} 页` : '不限页数（翻到空页/无进展为止）'} × 每页 ${OPT.pageSize}（服务端实际 30 条/页）`);
  logLine(`列表记录写入：${OPT.rowsOut}（追加，不去重）`);
  logLine(`去重视图写入：${OPT.uniqueOut}`);
  logLine(`详情写入：${OPT.detailsOut}（按 id 合并，只留有电话的）`);
  logLine(`日志：${LOG_FILE}`);
  logLine(`前 12 个切片：`);
  for (const s of slices.slice(0, 12)) logLine('  - ' + sliceText(s) + '  geo=' + JSON.stringify(s.geo));
  if (slices.length > 12) logLine(`  … 其余 ${nf(slices.length - 12)} 个切片见 out\\api\\v2_plan_${STAMP}.txt`);
}

function writePlanFile(slices) {
  const file = path.join(ROOT, 'out', 'api', `v2_plan_${STAMP}.txt`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = slices.map((s, i) => `${i + 1}\t${s.key}\t${sliceText(s)}\t${JSON.stringify(s.geo)}`);
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  return file;
}

async function launchBrowser() {
  try {
    const r = await launchChrome({
      chrome: OPT.chrome,
      profileDir: OPT.profileDir,
      cdpUrl: OPT.cdpUrl,
      headful: true,
      port: 0,
      keepOpen: false,
    });
    return r;
  } catch (e) {
    // 浏览器起不来时给出明确的替代方案（很多公司电脑有终端管控/沙箱，会禁止本程序拉起浏览器）
    console.error('');
    console.error('┌────────────────────────────────────────────────────────────┐');
    console.error('│ 无法自动启动浏览器（本机安全策略可能限制了程序拉起进程）      │');
    console.error('│                                                            │');
    console.error('│ 请改用【浏览器控制台版】，这个方法 100% 可行：              │');
    console.error('│   1. 自己打开 Chrome 或 Edge                               │');
    console.error('│   2. 访问携程任意城市酒店列表页，等酒店列表显示出来         │');
    console.error('│   3. 按 F12 → 选「控制台 / Console」                       │');
    console.error('│   4. 打开 tools\\harvest_v2_console.js，全选复制，粘贴进去   │');
    console.error('│   5. 回车，等待自动下载 hotels_v2_*.jsonl 与 details_v2_*.jsonl │');
    console.error('│                                                            │');
    console.error('│ 或者：自己用调试端口启动浏览器后，加参数接管                 │');
    console.error('│   chrome.exe --remote-debugging-port=9222                   │');
    console.error('│   bin\\node.exe src\\api_v2.mjs --cdp-url http://127.0.0.1:9222 │');
    console.error('└────────────────────────────────────────────────────────────┘');
    console.error('');
    throw e;
  }
}

/* ------------------------------------------------------ w-payload-source 缓存 */
const WPAY_FILE = path.join(ROOT, 'out', 'api', 'wpay.txt');
let loginWallCount = 0;                 // 登录墙单独计数，不混进 failThreshold 的 432 计数

function readWpayCache() {
  try {
    const t = fs.readFileSync(WPAY_FILE, 'utf8').trim();
    return t.length > 20 ? t : '';
  } catch { return ''; }
}
function writeWpayCache(token) {
  try {
    if (!token || token.length < 20) return;
    fs.mkdirSync(path.dirname(WPAY_FILE), { recursive: true });
    fs.writeFileSync(WPAY_FILE, token, 'utf8');
  } catch { /* 缓存写不进去不影响采集 */ }
}

/**
 * 入口探测（纯逻辑，openList/openDetail/probe 全部可注入 → 离线可测）
 *
 * 实测：全新隔离会话直接打开酒店列表页，会被 302 到 passport.ctrip.com/user/login，
 * 页面没有 window.signature、抓不到 w-payload-source；但同一个会话先打开任意详情页
 * （/hotels/detail/?hotelId=<id>）就正常 200 且有 signature —— 列表 API 本身不校验登录态。
 *
 * @returns {Promise<{ok:boolean, path:'list'|'detail', loginWall:boolean, probeHref:string, reason:string}>}
 */
export async function resolveEntry(cfg) {
  const out = { ok: true, path: 'list', loginWall: false, probeHref: '', reason: '' };

  await cfg.openList();
  let p = (await cfg.probe()) || {};
  out.probeHref = String(p.href || '');
  const wall = out.probeHref.includes('passport.ctrip.com') || !p.hasSig;
  out.loginWall = wall;

  if (!wall) return out;

  cfg.log('ℹ 列表页被重定向到登录页 / 页面没有 window.signature，改用详情页入口获取签名继续（列表接口本身不要求登录）');
  await cfg.openDetail(cfg.detailId);
  p = (await cfg.probe()) || {};
  out.path = 'detail';
  if (!p.hasSig) {
    out.ok = false;
    out.reason = '详情页入口也没有 window.signature';
    cfg.log('✗ 详情页入口也没有 window.signature（本次会话不可用，交给会话轮换）');
  }
  return out;
}

/** 携程登录态失效/需要人工验证时给面板的统一提示（platform-guide.js 会把人话再补全）。 */
export const CTRIP_LOGIN_EXPIRED_MSG = '携程登录态已过期或需要验证：请点「打开官网登录」重新登录，登录后点「我已登录完成」，再点「开始」';

/** 把保存的 Cookie 头拆成 {name,value} 列表（同名只保留最后一个）。 */
export function parseCookieHeader(cookie) {
  const map = new Map();
  for (const part of String(cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (name) map.set(name, value);
  }
  return [...map].map(([name, value]) => ({ name, value }));
}

/** 把 CDP 的 Cookie 列表拼回 Cookie 头（只取指定域名及其子域，同名只保留最后一个）。 */
export function cookieHeaderFrom(cookies, domain = 'ctrip.com') {
  const d = String(domain || '').replace(/^\./, '').toLowerCase();
  const map = new Map();
  for (const c of (Array.isArray(cookies) ? cookies : [])) {
    if (!c || !c.name || c.value === undefined || c.value === null) continue;
    const h = String(c.domain || '').replace(/^\./, '').toLowerCase();
    if (!(h === d || h.endsWith('.' + d))) continue;
    map.set(c.name, c.value);
  }
  return [...map].map(([name, value]) => `${name}=${value}`).join('; ');
}

/** 把已保存的携程登录 Cookie 注入当前浏览器会话（domain=.ctrip.com，30 天有效）。 */
export async function injectCtripCookies(cdp, sessionId, cookie, now = Date.now()) {
  const pairs = parseCookieHeader(cookie);
  if (!pairs.length) return 0;
  try { await cdp.send('Network.enable', {}, sessionId); } catch { /* 不开启也能写 Cookie */ }
  const expires = Math.floor(now / 1000) + 86400 * 30;
  let ok = 0;
  for (const c of pairs) {
    try {
      await cdp.send('Network.setCookie', {
        name: c.name, value: c.value, domain: '.ctrip.com', path: '/', secure: true, expires,
      }, sessionId);
      ok += 1;
    } catch { /* 单条写不进去不影响其它 Cookie */ }
  }
  return ok;
}

/**
 * 判断当前携程页面是不是真的处于登录状态：
 * 已登录时页面顶部显示「尊敬的会员 / 退出登录」，游客只显示「登录 / 注册」。
 * 注意：hotels.ctrip.com/hotels/list 这个列表页现在对已登录用户也会 302 到 passport 登录页，
 * 不能拿「列表页被重定向」当登录过期；详情页/首页的登录标记才是可靠依据。
 */
export async function pageShowsCtripLogin(cdp, sessionId) {
  try {
    const text = await cdp.evaluate(sessionId, "((document.body && document.body.innerText) || '').slice(0, 20000)");
    return /尊敬的|退出登录/.test(String(text || ''));
  } catch {
    return false;
  }
}

async function openListPage(cdp, sessionId, dest) {
  const base = 'https://hotels.ctrip.com/hotels/list?countryId=1';
  let listUrl;
  if (dest.mode === 'province') {
    listUrl = base + `&city=-1&provinceId=${dest.provinceId}&optionId=${dest.provinceId}&optionType=Province`;
  } else {
    const c = dest.cities[0];
    listUrl = base + `&city=${c.cityId}&optionId=${c.cityId}&optionType=City`;
  }
  listUrl += `&checkin=${OPT.checkIn}&checkout=${OPT.checkOut}&crn=1&adult=1&children=0&searchType=${dest.mode === 'province' ? 'P' : 'C'}&directSearch=0`;

  const detailUrlOf = (id) => `https://hotels.ctrip.com/hotels/detail/?hotelId=${encodeURIComponent(id)}&checkIn=${OPT.checkIn}&checkOut=${OPT.checkOut}`;

  const probe = async () => {
    const href = await cdp.evaluate(sessionId, 'location.href').catch(() => '');
    const hasSig = await cdp.evaluate(sessionId, "typeof window.signature === 'function'").catch(() => false);
    return { href: String(href || ''), hasSig: !!hasSig };
  };

  logLine('打开列表页：' + listUrl.slice(0, 130));
  const entry = await resolveEntry({
    detailId: OPT.loginWallProbeId,
    log: (s) => logLine(s),
    openList: async () => { await cdp.goto(sessionId, listUrl, 9000); },
    openDetail: async (id) => {
      const u = detailUrlOf(id);
      logLine('  登录墙备用入口 → 打开详情页取签名：' + u.slice(0, 120));
      await cdp.goto(sessionId, u, 9000);
      await cdp.call(sessionId, pageInit.toString());     // 顺带装上 fetch 钩子
    },
    probe,
  });

  if (entry.loginWall) loginWallCount += 1;
  if (!entry.ok) throw new Error('登录墙处理失败：' + entry.reason);
  logLine(entry.path === 'detail'
    ? `✓ 已通过详情页入口拿到 window.signature（登录墙计数 ${loginWallCount}，不计入 432 连续失败）`
    : '✓ 列表页入口正常（有 window.signature）');

  // ---- 取 w-payload-source：可选。实测该请求头非必需（不带也 200），
  //      所以这里只做「页面已经发过请求就顺手拿一下」，绝不为它滚动页面或等待。
  let init = await cdp.call(sessionId, pageInit.toString()).catch(() => null);   // 只装钩子，不发请求
  let fromCache = false;
  if (!init || !init.ok) {
    const cached = readWpayCache();
    if (cached) {
      const len = await cdp.evaluate(sessionId, 'window.__wpay = ' + JSON.stringify(cached) + '; window.__wpay.length;').catch(() => 0);
      if (len && len > 20) {
        init = { ok: true, wpayLen: len };
        fromCache = true;
        logLine(`ℹ 复用本地已缓存的 w-payload-source（长度 ${len}；可选头，不影响采集）`);
      }
    }
  }
  if (!init || !init.ok) {
    init = { ok: true, wpayLen: 0, optional: true };
    logLine('ℹ 不抓 w-payload-source（该请求头非必需，实测不带也返回 200），直接开始采集');
  }

  // ---- 兜底 3：从页面 HTML / window 里搜令牌（有些 SSR 页面把令牌内联在脚本里） ----
  if (!init.ok) {
    const found = await cdp.evaluate(sessionId, `(() => {
      try {
        const RE = /1\\.0\\.\\d+@\\d+![A-Za-z0-9+/=]{80,}/;
        const html = document.documentElement ? document.documentElement.innerHTML : '';
        const m1 = html.match(RE);
        if (m1) return m1[0];
        for (const k of Object.keys(window)) {
          try {
            const v = window[k];
            if (typeof v === 'string' && RE.test(v)) return v.match(RE)[0];
          } catch (e) { /* 跨域对象跳过 */ }
        }
        return '';
      } catch (e) { return ''; }
    })()`).catch(() => '');
    if (found && String(found).length > 20) {
      init = { ok: true, wpayLen: String(found).length };
      await cdp.evaluate(sessionId, 'window.__wpay = ' + JSON.stringify(String(found)) + '; 1;').catch(() => 0);
      logLine(`✓ 从页面内容里提取到 w-payload-source（长度 ${String(found).length}）`);
    }
  }

  if (!init.ok) {
    // 实测结论：w-payload-source 缺失不影响接口返回（200 OK，正常 30 家/页）。
    // 早期版本把它当硬依赖，导致客户机器（登录墙会话）直接失败，这里改成可选。
    logLine('ℹ 未取到 w-payload-source —— 该请求头非必需（实测不带也返回 200），继续采集');
    init = { ok: true, wpayLen: 0, optional: true };
  }

  if (!fromCache && !(init && init.optional)) {
    const tok = await cdp.evaluate(sessionId, 'window.__wpay || ""').catch(() => '');
    writeWpayCache(String(tok || ''));
    logLine(`✓ signature + w-payload-source 就绪（令牌长度 ${init.wpayLen}，已缓存到 out\\api\\wpay.txt）`);
  }

  const total = await cdp.evaluate(sessionId, "(document.body.innerText.match(/找到\\s*([\\d,]+)\\s*家酒店/)||[])[1]||''").catch(() => '');
  if (total) logLine('页面标称家数：' + total);
  // 注入共用的详情解析器（与 node 侧 parseDetailHtml 同一份源码）
  const injected = await cdp.evaluate(sessionId, 'window.__createCtripPageAccumulator = (' + createCtripPageAccumulator.toString() + '); window.__parseDetailHtml = (' + parseDetailHtml.toString() + '); typeof window.__parseDetailHtml;');
  logLine('✓ 详情解析器注入页面：' + injected);
  return { total: total || '', entryPath: entry.path, loginWall: entry.loginWall };
}

/* ============================================================ 环境快照 */
/**
 * 启动环境快照：客户报错时靠这个定位（网络归属、代理、浏览器版本、参数全量）。
 * 结果同时写 out\diag\env_<时间戳>.json 与日志开头。
 */
async function collectEnv() {
  const env = {
    collectedAt: isoLocal(),
    scriptVersion: VERSION,
    argv: process.argv.slice(2),
    node: { version: process.version, execPath: process.execPath, pid: process.pid },
    os: {
      platform: process.platform,
      type: os.type(),
      release: os.release(),
      version: os.version(),
      arch: process.arch,
      cpus: os.cpus().length,
      memGB: +(os.totalmem() / 1073741824).toFixed(1),
    },
    timezone: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return ''; } })(),
    locale: (() => { try { return Intl.DateTimeFormat().resolvedOptions().locale; } catch { return ''; } })(),
    envLang: process.env.LANG || process.env.LC_ALL || '',
    browsers: [],
    proxy: { env: [], windowsProxyEnable: 'unknown', windowsProxyServer: '' },
    outboundIp: null,
  };

  // 浏览器路径 + 版本（从 Application\<版本号>\chrome.exe 的目录名推断，不启动浏览器）
  try {
    for (const p of findChromeList(OPT.chrome).slice(0, 6)) {
      let ver = '';
      try {
        const dir = path.dirname(p);
        const vs = fs.readdirSync(dir).filter((x) => /^\d+(\.\d+){2,}$/.test(x)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
        ver = vs[vs.length - 1] || '';
      } catch { /* */ }
      env.browsers.push({ path: p, version: ver });
    }
  } catch { /* */ }

  // 代理 / VPN：环境变量 + Windows 注册表
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    if (process.env[k]) env.proxy.env.push(`${k}=${process.env[k]}`);
  }
  if (process.platform === 'win32') {
    try {
      const r = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      env.proxy.windowsProxyEnable = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(r) ? 'enabled' : 'disabled';
      const m = r.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
      if (m) env.proxy.windowsProxyServer = m[1].trim();
    } catch { env.proxy.windowsProxyEnable = 'unknown'; }
  }

  // 出口 IP + 归属地（非中国大陆网络 会被携程 432 拦，这条必须记下来）
  if (OPT.netEnv) {
    try {
      const r = await fetch('https://myip.ipip.net', { signal: AbortSignal.timeout(6000), headers: { 'user-agent': 'curl/8.0' } });
      const t = await r.text();
      const ip = (t.match(/(\d{1,3}(?:\.\d{1,3}){3})/) || [])[1] || '';
      const domestic = /中国/.test(t);
      env.outboundIp = {
        source: 'myip.ipip.net',
        ip,
        raw: t.trim().replace(/\s+/g, ' ').slice(0, 120),
        domestic,
        overseas: ip ? !domestic : null,
      };
    } catch (e1) {
      try {
        const r2 = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(6000) });
        const j2 = await r2.json();
        env.outboundIp = { source: 'api.ipify.org', ip: j2.ip || '', domestic: null, overseas: null, raw: JSON.stringify(j2).slice(0, 120) };
      } catch (e2) {
        env.outboundIp = { error: '取不到出口 IP（' + String((e1 && e1.message) || e1).slice(0, 80) + ' / ' + String((e2 && e2.message) || e2).slice(0, 80) + '）' };
      }
    }
  } else {
    env.outboundIp = { error: '已用 --no-net-env 跳过探测' };
  }

  const dir = path.join(ROOT, 'out', 'diag');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `env_${STAMP}.json`);
    fs.writeFileSync(file, JSON.stringify(env, null, 2), 'utf8');
    env.file = file;
  } catch (e) { log.error('main', '环境快照写盘失败', e); }

  // 写进日志
  log.info('main', '=== 启动环境快照 ===');
  log.info('main', `脚本 ${VERSION}｜Node ${env.node.version}｜${env.os.type} ${env.os.release} ${env.os.arch}｜CPU ${env.os.cpus}｜内存 ${env.os.memGB}GB｜时区 ${env.timezone}｜语言 ${env.locale}`);
  log.info('main', `参数：${env.argv.length ? env.argv.join(' ') : '(无)'}`);
  log.info('main', `浏览器：${env.browsers.length ? env.browsers.map((b) => `${path.basename(b.path)} ${b.version || '(版本未知)'}`).join(' , ') : '(未找到)'}`);
  log.info('main', `代理环境变量：${env.proxy.env.length ? env.proxy.env.join(' ') : '(无)'}｜Windows 系统代理：${env.proxy.windowsProxyEnable}${env.proxy.windowsProxyServer ? ' ' + env.proxy.windowsProxyServer : ''}`);
  if (env.outboundIp && env.outboundIp.error) {
    log.warn('main', '出口 IP：' + env.outboundIp.error);
  } else if (env.outboundIp) {
    log.info('main', `出口 IP：${env.outboundIp.ip || '(未知)'}（${env.outboundIp.raw || env.outboundIp.source}）`);
    if (env.outboundIp.overseas === true) {
      log.warn('main', '⚠ 出口 IP 在非中国大陆：携程会直接返回 HTTP 432 / 访问限制（与脚本无关），请关掉 VPN / 代理改用国内网络直连');
      if (!OPT.allowOverseas) {
        console.error('');
        console.error('┌────────────────────────────────────────────────────────────┐');
        console.error('│ 检测到当前网络出口在【中国大陆以外】                        │');
        console.error('│                                                            │');
        console.error('│ 携程对非中国大陆网络 的处理是：强制登录 + HTTP 432 拦截，           │');
        console.error('│ 结果就是拿不到酒店列表、也拿不到 w-payload-source。          │');
        console.error('│                                                            │');
        console.error('│ 请先关闭：VPN / 梯子 / Clash / v2ray / 公司加速器            │');
        console.error('│ 关闭后重新双击运行即可。                                    │');
        console.error('│                                                            │');
        console.error('│ 坚持要在非中国大陆网络试：加参数 --allow-overseas 跳过本检查        │');
        console.error('└────────────────────────────────────────────────────────────┘');
        console.error('');
        const e = new Error('出口 IP 在非中国大陆（需国内网络直连）');
        e.code = 'OVERSEAS_IP';
        throw e;
      }
    } else if (env.outboundIp.overseas === null) {
      log.warn('main', '⚠ 无法判断出口 IP 归属地（只用到了 ipify 兜底），若采集全被 432 拦截请先确认是否挂了 VPN');
    }
  }
  if (env.proxy.windowsProxyEnable === 'enabled' || env.proxy.env.length) {
    log.warn('main', '⚠ 检测到系统代理/VPN 配置：非中国大陆出口会被携程 432 拦截，建议关闭后直连');
  }
  log.info('main', `环境快照文件：${env.file || '(未生成)'}`);
  return env;
}

async function runSelfTest(files) {
  let bad = 0;
  for (const f of files) {
    if (!fs.existsSync(f)) { logLine('✗ 文件不存在：' + f); bad += 1; continue; }
    const html = fs.readFileSync(f, 'utf8');
    const id = (path.basename(f).match(/(\d{4,})/) || [])[1] || '0';
    const rec = parseDetailHtml(html, id);
    logLine(`=== 自测 ${path.basename(f)}（${nf(html.length)} 字符）===`);
    logLine(`  id=${rec.id}  name=${rec.name || '(空)'}`);
    logLine(`  phone=${rec.phone || '(空)'}  来源=${rec.phoneFrom || '-'}`);
    logLine(`  address=${rec.address || '(空)'}`);
    logLine(`  star=${rec.star || '(空)'}  score=${rec.score || '(空)'}  comments=${rec.comments || '(空)'}`);
    logLine(`  openTime=${rec.openTime || '(空)'}  decorateTime=${rec.decorateTime || '(空)'}  roomCount=${rec.roomCount || '(空)'}`);
    const need = ['name', 'address', 'star', 'score'];
    const miss = need.filter((k) => !rec[k]);
    if (miss.length) { logLine('  ⚠ 缺失字段：' + miss.join(',')); bad += 1; }
    else logLine('  ✓ 关键字段全部解析成功');
  }
  logLine(bad ? `自测完成，${bad} 个文件有缺失` : '自测完成，全部通过');
  return bad === 0 ? 0 : 1;
}

async function main() {
  if (OPT.help) { console.log(helpText()); return; }

  if (OPT.selfTest) {
    const files = OPT.selfTest.split(',').map((s) => s.trim()).filter(Boolean);
    const rc = await runSelfTest(files);
    finalize(rc === 0 ? 0 : 1, '离线自测');
    return;
  }

  log.info('main', `携程酒店采集 v${VERSION} 启动（日志级别 ${LOG_LEVEL}，日志文件 ${LOG_FILE}）`);
  await collectEnv();

  const dest = loadCities();

  /* ---------------- 轮次判断（全自动，客户想跑几次都行） ----------------
     · 一次运行 = 把本轮全部切片（当前范围 × 全部排序 × 全部类型 × 全部星级 = 全量列表）一次跑完
     · 上一轮「正常跑完」→ 下次再点自动开新一轮（round+1，重新核对本范围新增酒店）
     · 上一轮「中途断了」（崩溃/关机/限流中断）→ 自动续采：跳过已完成切片把剩余切片跑完
     · --no-resume 强制从第 1 轮重新开始；--resume 强制续采（一般不用管）        */
  fs.mkdirSync(path.dirname(OPT.rowsOut), { recursive: true });
  let prevState = {};
  try { prevState = JSON.parse(fs.readFileSync(OPT.stateOut, 'utf8')) || {}; } catch { /* 没状态文件 */ }
  const lastFinished = prevState.finished === true;
  const lastAt = prevState.finishedAt || prevState.updatedAt || '';

  // 只有「上次真的没跑完且有进度记录」才算中断续采；其余一律当新一轮
  const hasInterrupted = !lastFinished && (
    Number(prevState.rows) > 0 ||
    (Array.isArray(prevState.doneSlices) && prevState.doneSlices.length > 0) ||
    (prevState.sliceNextPage && typeof prevState.sliceNextPage === 'object' && Object.keys(prevState.sliceNextPage).length > 0)
  );
  let runMode = OPT.resumeMode;
  if (runMode === 'auto') runMode = hasInterrupted ? 'resume' : 'new';

  // 一次点击 = 跑完全城全量：全部排序（1,3,4,6,9，换排序能翻到默认排序看不到的深尾/满房酒店）× 全部类型 × 全部星级，
  // 一次运行把整份切片矩阵跑完；下次再点自动进入下一轮（重新核对新增酒店）。
  const prevRound = Math.max(1, Math.floor(Number(prevState.round) || 1));
  let round = 1;
  if (runMode === 'resume') round = prevRound;
  else if (lastFinished) round = prevRound + 1;
  const slices = planSlices(dest);
  RUNTIME.slicesTotal = slices.length;
  printPlan(dest, slices, { round });
  if (OPT.plan) { logLine('计划文件：' + writePlanFile(slices)); finalize(0, '仅生成切片计划'); return; }

  let rows = [];
  rowsRef = rows;
  let doneSlices = new Set();
  const phaseText = `第 ${round} 轮（基础切片 类型 × 星级 × 排序1，撞到服务端 250 条上限自动按 类型→价格→排序 细分挖全城）`;

  if (runMode === 'new') {
    if (!process.argv.includes('--rows-out')) {
      OPT.rowsOut = path.join(path.dirname(DEFAULT_ROWS_OUT), 'hn_v2_rows_' + STAMP + '.jsonl');
    }
    if (lastFinished) {
      logLine('上一轮已于 ' + (lastAt || '之前') + ' 正常结束 → 自动开始新一轮采集：' + phaseText + '，' + nf(slices.length) + ' 个切片一次跑完（不需要任何额外参数）');
    } else if (OPT.resumeMode === 'new') {
      logLine('--no-resume：强制开始新一轮采集（' + phaseText + '）');
    } else {
      logLine('本地还没有采集记录 → 开始第一轮采集（' + phaseText + '，' + nf(slices.length) + ' 个切片 = 全城全量）');
    }
    logLine('本轮列表写入独立文件：' + OPT.rowsOut);
    logLine('历史批次文件原样保留，不会覆盖，出表时自动一起汇总');
    if (fs.existsSync(OPT.stateOut)) {
      try { fs.renameSync(OPT.stateOut, OPT.stateOut.replace(/\.json$/i, '.' + STAMP + '.finished.json')); } catch { /* */ }
    }
  } else {
    if (!process.argv.includes('--rows-out') && prevState.rowsOut) OPT.rowsOut = prevState.rowsOut;
    rows = readJsonl(OPT.rowsOut);
    try { doneSlices = new Set(prevState.doneSlices || []); } catch { /* */ }
    logLine('中断续采：回读 ' + nf(rows.length) + ' 条记录，已完成切片 ' + nf(doneSlices.size) + ' 个，' + phaseText + '（跳过已完成切片，把本轮剩余切片跑完；强制从头跑加 --no-resume）');
  }

  rowsRef = rows;

  if (OPT.dryMode) {
    logLine('=== 轮次判断（--dry-mode，不启动浏览器）===');
    logLine('  判断结果：' + (runMode === 'new' ? '新一轮采集（不跳过任何切片）' : '中断续采（跳过已完成切片）'));
    logLine('  本轮：' + phaseText + '，基础切片 ' + nf(slices.length) + ' 个（一次跑完；撞上限自动追加细分切片）');
    logLine('  上一轮是否正常结束：' + (lastFinished ? '是（' + lastAt + '）' : '否 / 无记录'));
    logLine('  本轮列表文件：' + OPT.rowsOut);
    logLine('  将跳过的已完成切片：' + nf(doneSlices.size) + ' 个');
    finalize(0, '仅判断轮次（--dry-mode）');
    return;
  }

  /* 去重视图（仅统计用，不影响交付） */
  const uniq = new Map();
  for (const r of rows) {
    const u = uniq.get(String(r.id)) || { id: String(r.id), name: r.name || '', cityName: r.cityName || '', hits: 0, firstSlice: r.sliceLabel || '' };
    u.hits += 1;
    if (!u.name && r.name) u.name = r.name;
    if (!u.cityName && r.cityName) u.cityName = r.cityName;
    uniq.set(String(r.id), u);
  }

  const existingDetails = readJsonl(OPT.detailsOut);
  const detailIds = new Set(existingDetails.filter((d) => String(d.phone || '').trim()).map((d) => String(d.id)));
  logLine(`详情已有 ${nf(detailIds.size)} 条（有电话），续采将跳过这些 id`);

  /* ---------------- 会话管理：每次都用全新随机隔离 profile ---------------- */
  // 复用默认 profile = 复用旧会话 = 一启动就已被封；所以默认在 %TEMP% 下建新的空目录
  let handle = null;
  let sessionSeq = 0;
  const profileRoot = path.join(ROOT, 'data', 'ctrip_profiles');
  if (!OPT.profileDir) fs.mkdirSync(profileRoot, { recursive: true });

  const makeProfile = () => {
    if (OPT.profileDir) return OPT.profileDir;
    const dir = path.join(profileRoot, 'p_' + STAMP + '_' + Math.random().toString(36).slice(2, 8));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  const closeSession = async (h) => {
    if (!h) return;
    try { await Promise.race([Promise.resolve(h.cdp.send('Browser.close')).catch(() => {}), sleep(OPT.closeTimeoutMs)]); } catch { /* */ }
    const deadline = Date.now() + OPT.closeTimeoutMs;
    while (Date.now() < deadline) {
      if (!h.child || h.child.exitCode !== null) return;
      await sleep(200);
    }
    try { h.child.kill(); } catch { /* 强杀兜底 */ }
  };

  const openSession = async () => {
    const profile = makeProfile();
    sessionSeq += 1;
    const tag = 's' + sessionSeq;
    log.info('rotate', `启动浏览器（会话 ${tag}，隔离 profile：${profile}）`);
    const r = await launchChrome({
      chrome: OPT.chrome,
      profileDir: profile,
      cdpUrl: OPT.cdpUrl,
      headful: true,
      port: 0,
      keepOpen: false,
    });
    // launchChrome 返回的 cdp 在「管道模式」/「端口模式」下由 ctrip_hotel_scraper 内部类实现，
    // 只有 send()，没有 cdp_lite 那套 newPage/evaluate/call/goto —— 这里补一层适配器，两种模式通用
    const cdp = adaptCdp(r.cdp);
    const { sessionId } = await cdp.newPage('about:blank');
    handle = { cdp, child: r.child, sessionId, profile, tag, pid: r.child ? r.child.pid : 0 };
    // 复用面板保存的携程登录态：每个新会话开页前注入（会话轮换后的新 profile 同样注入）
    if (OPT.cookie) {
      const seeded = await injectCtripCookies(cdp, sessionId, OPT.cookie);
      if (seeded) log.info('login', `已注入本机保存的携程登录态（${seeded} 个 Cookie）`);
    }
    let info;
    try {
      info = await openListPage(cdp, sessionId, dest);
    } catch (e) {
      const why = String((e && e.message) || '');
      const expired = OPT.cookie && /登录墙/.test(why)
        ? !(await pageShowsCtripLogin(cdp, sessionId).catch(() => false))
        : false;
      try { await closeSession(handle); } catch { /* */ }
      handle = null;
      if (expired) throw new Error(CTRIP_LOGIN_EXPIRED_MSG);
      throw e;
    }
    // 带了保存的登录态时，按页面上的登录标记判断是否真的过期（列表页重定向本身不算过期）
    if (OPT.cookie) {
      let logged = false;
      for (let attempt = 0; attempt < 3 && !logged; attempt++) {
        if (attempt) await sleep(800);
        logged = await pageShowsCtripLogin(cdp, sessionId);
      }
      if (!logged) {
        log.warn('login', '本机保存的携程登录态已失效：打开携程页面后显示未登录');
        await closeSession(handle);
        handle = null;
        throw new Error(CTRIP_LOGIN_EXPIRED_MSG);
      }
      log.info('login', '携程登录态有效（页面显示已登录），继续采集');
    }
    if (OPT.cookieOut && OPT.cookie) {
      try {
        const r = await cdp.send('Network.getAllCookies', {}, sessionId);
        const header = cookieHeaderFrom(r && r.cookies, 'ctrip.com');
        // 只写回真正带登录态的 Cookie，避免把游客 Cookie 存成「已登录」
        if (header && /(^|;\s*)(cticket|_udl)=/.test(header)) {
          fs.mkdirSync(path.dirname(OPT.cookieOut), { recursive: true });
          fs.writeFileSync(OPT.cookieOut, header, 'utf8');
        }
      } catch { /* 写不回 Cookie 不影响采集 */ }
    }
    if (info && info.loginWall) RUNTIME.loginWalls = loginWallCount;
    log.info('rotate', `会话 ${tag} 就绪（浏览器 pid ${handle.pid || 'n/a'}，入口 ${(info && info.entryPath) || 'list'}）`);
    return handle;
  };

  const t0 = Date.now();
  let flushedRows = rows.length;
  let errors = 0;
  let slicesRun = 0;
  let guard = null;                        // 会话轮换守卫（下面初始化）
  const detailMap = new Map(existingDetails.filter((d) => String(d.phone || '').trim()).map((d) => [String(d.id), d]));
  const sliceResults = new Map(runMode === 'resume' ? (prevState.coverage?.slices || []).map((s) => [s.key, s]) : []);
  // 切片级续爬游标：未跑完的切片下次从上次停下的页码继续（跨轮次持久化在 stateOut 里）
  const sliceNextPage = new Map(
    runMode === 'resume' && prevState.sliceNextPage && typeof prevState.sliceNextPage === 'object'
      ? Object.entries(prevState.sliceNextPage).filter(([, v]) => Number(v) > 1)
      : [],
  );
  // 切片连续硬失败（请求失败/响应无效）次数：同一片连续 3 轮都跑不完就跳过，避免永远卡在一片
  const sliceFails = new Map(
    runMode === 'resume' && prevState.sliceFails && typeof prevState.sliceFails === 'object'
      ? Object.entries(prevState.sliceFails).map(([k, v]) => [k, Number(v) || 0])
      : [],
  );

  const stateSnapshot = () => ({
    stamp: STAMP,
    finished: RUNTIME.completed === true,        // true = 本轮正常跑完；下次启动会自动开新一轮
    finishedAt: RUNTIME.completed === true ? new Date().toISOString() : '',
    updatedAt: new Date().toISOString(),
    round,
    sliceTotal: slices.length,
    doneSlices: Array.from(doneSlices),
    sliceNextPage: Object.fromEntries(sliceNextPage),
    sliceFails: Object.fromEntries(sliceFails),
    rows: rows.length,
    rowsOut: path.resolve(OPT.rowsOut),
    coverage: {
      complete: RUNTIME.completed === true,
      round,
      plannedSlices: RUNTIME.slicesTotal,
      completedSlices: doneSlices.size,
      attemptedSlices: sliceResults.size,
      slices: Array.from(sliceResults.values()),
      scope: 'configured-slices',
    },
    unique: uniq.size,
    phone: detailMap.size,
    rotations: guard ? guard.rotations : 0,
    types: OPT.types,
    stars: OPT.stars,
    checkIn: OPT.checkIn,
    checkOut: OPT.checkOut,
  });

  let stateDirty = false;
  const flushRows = (final = false) => {
    const pending = rows.slice(flushedRows);
    if (pending.length) {
      appendJsonl(OPT.rowsOut, pending);
      flushedRows = rows.length;
    }
    writeJsonl(OPT.uniqueOut, Array.from(uniq.values()));
    if (stateDirty || final) {
      fs.mkdirSync(path.dirname(OPT.stateOut), { recursive: true });
      fs.writeFileSync(OPT.stateOut, JSON.stringify(stateSnapshot(), null, 2), 'utf8');
      stateDirty = false;
    }
    RUNTIME.rows = rows.length;
    RUNTIME.unique = uniq.size;
    RUNTIME.phones = detailMap.size;
    RUNTIME.slicesDone = doneSlices.size;
    if (final) log.debug('flush', `收尾落盘：列表 ${nf(rows.length)} 条 / 唯一 ${nf(uniq.size)} / 电话 ${nf(detailMap.size)} / 切片 ${nf(doneSlices.size)}`);
    else if (pending.length) log.info('flush', `落盘 +${nf(pending.length)} 条 → ${OPT.rowsOut}（累计 ${nf(rows.length)}，唯一 ${nf(uniq.size)}，电话 ${nf(detailMap.size)}）`);
  };
  // 崩溃兜底 / 统一收尾都靠这个函数落盘
  RUNTIME.flush = () => {
    try { flushRows(true); } catch (e) { log.error('flush', '兜底落盘失败', e); }
  };

  // 地名字典自学习：把本次采到的「城市名 → cityId」写回 config\areas.json
  const learnTimer = setInterval(() => {
    try { areas.learnFromRows(rows); } catch { /* 学习失败不影响采集 */ }
  }, 60000);

  const timer = setInterval(() => {
    try { flushRows(false); } catch (e) { log.error('flush', '定时落盘失败', e); }
  }, OPT.flushMs);

  /* ---------------- 会话轮换守卫（连续失败 → 换干净会话） ---------------- */
  guard = new SessionGuard({
    log: (s) => log.info('rotate', s),
    launch: () => openSession(),
    close: (h) => closeSession(h),
    failThreshold: OPT.failThreshold,
    maxRotations: OPT.maxRotations,
    // 轮换记录里要带「轮换前已采多少」
    liveStats: () => ({ rows: rows.length, unique: uniq.size, phones: detailMap.size, slicesDone: doneSlices.size }),
    onBeforeRotate: () => {
      flushRows(true);
      log.warn('rotate', `轮换前落盘完成：列表 ${nf(rows.length)} 条 / 唯一 ${nf(uniq.size)} / 电话 ${nf(detailMap.size)} / 已完成切片 ${nf(doneSlices.size)}`);
    },
    // 结构化轮换记录（一行 JSON，便于技术支持统计）
    onRotated: (rec) => {
      RUNTIME.rotations = guard.rotations;
      try {
        fs.appendFileSync(path.join(LOG_DIR, `rotations_${STAMP}.jsonl`), JSON.stringify({ t: isoLocal(), ...rec }) + '\n', 'utf8');
      } catch (e) { log.debug('rotate', '轮换记录写盘失败：' + e.message); }
    },
  });

  const onExit = () => {
    try { clearInterval(timer); } catch { /* */ }
    try { flushRows(true); } catch (e) { log.error('flush', '退出前落盘失败', e); }
    try { if (handle && handle.child) handle.child.kill(); } catch { /* */ }
  };
  process.on('SIGINT', () => { log.warn('main', '收到 Ctrl+C，落盘后退出…'); onExit(); finalize(130, 'SIGINT'); });
  process.on('SIGTERM', () => { onExit(); finalize(143, 'SIGTERM'); });

  /** 轮换次数用尽：落盘 + 明确提示 + 退出码 3 */
  const fatalRotation = async (e) => {
    clearInterval(timer);
    log.error('rotate', '会话轮换次数用尽，停止采集', e);
    logLine('  携程限流严重，建议 30 分钟后再跑。');
    logLine('  已采的数据都已落盘：' + OPT.rowsOut + ' / ' + OPT.detailsOut);
    logLine('  重跑时会自动跳过已完成切片与已有电话的 id（断点续采默认开启）。');
    try { await closeSession(guard.session || handle); } catch { /* */ }
    finalize(3, '会话轮换次数用尽');
    process.exit(3);
  };

  await guard.start();

  /* ---------------- 列表阶段：切片矩阵 ---------------- */
  logLine(`=== 列表采集开始：${nf(slices.length)} 个切片（${phaseText}），不去重追加 ===`);
  const todo = OPT.maxSlices > 0 ? slices.slice(0, OPT.maxSlices) : slices;
  const baseSliceCount = slices.length;
  const stepLimit = OPT.stepSlices > 0 ? OPT.stepSlices : 0;
  let stepUsed = 0;
  if (stepLimit > 0) logLine(`本轮切片推进量：最多 ${nf(stepLimit)} 个切片（--step-slices，剩余切片下次自动继续）`);

  for (let i = 0; i < todo.length; i++) {
    const s = todo[i];
    if (OPT.resume && doneSlices.has(s.key)) continue;
    if (stepLimit > 0 && stepUsed >= stepLimit) {
      logLine(`本轮切片推进量已用完（${nf(stepUsed)}/${nf(stepLimit)} 个切片），未完成的切片下次自动从断点继续`);
      break;
    }
    if (OPT.maxHotels > 0 && rows.length >= OPT.maxHotels) { logLine(`记录数已达上限 ${nf(OPT.maxHotels)}，停止列表采集`); break; }
    stepUsed += 1;

    let res = null;
    for (let pass = 0; pass < 2; pass++) {
      try {
        const r = await runAttempts(guard, async (sess) => {
          const out = await sess.cdp.call(sess.sessionId, pageHarvestSlice.toString(), {
            geo: s.geo,
            typeTag: s.typeTag,
            star: s.star,
            sort: s.sort,
            newOnly: (s.newOnly !== undefined ? s.newOnly : OPT.newOnly),
            newWindow: s.newWindow || OPT.newWindow,
            price: s.price || null,
            noStdFilters: !!OPT.noStdFilters,
            checkIn: ymd(OPT.checkIn),
            checkOut: ymd(OPT.checkOut),
            maxPages: OPT.maxPages,
            startPage: sliceNextPage.get(s.key) || 1,
            pageSize: OPT.pageSize,
            pageDelay: OPT.pageDelay,
          });
          if (!out) return { ok: false, reason: '切片无返回（页面上下文可能已失效）' };
          // 400 是请求体/参数问题，换会话没用，直接记账不触发轮换
          if (out.lastStatus === 400) return { ok: true, data: out };
          // Keep successful earlier pages even when a later page fails.
          if (out.rows?.length) return { ok: true, data: out };
          // 软空（登录态下 ResultId=203/无 data）也先返回给外层，由外层降级游客会话重试，不计轮换
          if (out.softEmpty) return { ok: true, data: out };
          const okNow = out.lastStatus === 200;
          return {
            ok: okNow,
            reason: okNow ? '' : ('HTTP ' + out.lastStatus + (out.note ? ' ' + out.note : '')),
            data: out,
          };
        });
        res = r.data;
      } catch (e) {
        if (e.code === 'ROTATION_EXHAUSTED' || e.code === 'RETRY_EXHAUSTED') { await fatalRotation(e); }
        errors += 1;
        logLine(`  ✗ 切片失败 ${sliceText(s)}：${String(e.message).slice(0, 120)}`);
        res = null;
        break;
      }
      // 登录态下携程只回 HTTP 200 + Ack Success + ResultId=203（没有 data）：降级为游客公开列表重试同一片
      if (res && res.softEmpty && OPT.cookie) {
        const why = res.resultId ? `ResultId=${res.resultId}` : '无 data';
        log.warn('login', `登录态下携程列表接口只返回空数据（${why}），自动切换游客公开列表继续采集（已保存的登录态不动）`);
        logLine(`ℹ 登录态下列表接口返回空数据（${why}），自动切换游客公开列表重试当前切片`);
        OPT.cookie = '';   // 仅本次运行改为游客会话；不回写配置，不覆盖本机保存的 ctripCookie
        try { await guard.close(guard.session); } catch { /* */ }
        guard.session = null;
        guard.consecutiveFails = 0;
        let downgraded = true;
        try { await guard.start(); } catch (e) { log.error('login', '降级游客会话启动失败', e); res = null; downgraded = false; }
        if (!downgraded) break;
        continue;
      }
      break;
    }
    if (!res) {
      errors += 1;
      const n = (sliceFails.get(s.key) || 0) + 1;
      if (n >= 3) {
        sliceFails.delete(s.key); doneSlices.add(s.key); sliceNextPage.delete(s.key);
        logLine(`⚠ 切片连续 ${n} 次失败，已跳过它继续往后跑：${sliceText(s)}`);
      } else sliceFails.set(s.key, n);
      stateDirty = true;
      continue;
    }

    errors += res.errors || 0;
    // 失败请求明细：每次非 200 都记一条（含会话/pid/连续失败数），便于技术支持回溯
    for (const f of (res.failures || [])) {
      RUNTIME.failures += 1;
      recordFailure({
        module: 'list',
        url: f.url,
        status: f.status,
        attempt: f.attempt,
        page: f.page,
        why: f.why,
        consecutiveFails: guard.consecutiveFails,
        session: (handle && handle.tag) || '',
        pid: (handle && handle.pid) || 0,
      });
    }
    const got = res.rows || [];
    const batch = `api_v2_${STAMP}`;
    for (const r of got) {
      const rec = {
        ...r,
        srcType: s.typeTag || '',
        typeLabel: s.typeLabel,
        starFilter: s.star,
        sort: s.sort,
        cityLabel: s.cityLabel,
        sliceKey: s.key,
        sliceLabel: sliceText(s),
        batch,
        ts: new Date().toISOString(),
      };
      rows.push(rec);
      const u = uniq.get(String(rec.id)) || { id: String(rec.id), name: rec.name || '', cityName: rec.cityName || '', hits: 0, firstSlice: rec.sliceLabel };
      u.hits += 1;
      if (!u.name && rec.name) u.name = rec.name;
      if (!u.cityName && rec.cityName) u.cityName = rec.cityName;
      uniq.set(String(rec.id), u);
    }
    const fCities = res.filteredCities && typeof res.filteredCities === 'object'
      ? Object.fromEntries(Object.entries(res.filteredCities).sort((a, b) => b[1] - a[1]).slice(0, 30))
      : undefined;
    sliceResults.set(s.key, { key: s.key, complete: res.complete === true, termination: res.termination,
      pages: res.pages || 0, rows: got.length, filteredRows: res.filteredRows || 0,
      invalidRows: res.invalidRows || 0, duplicateRows: res.duplicateRows || 0,
      countyRows: res.countyRows || 0,
      startPage: res.startPage || 1, nextPage: res.nextPage || 1,
      ...(fCities && Object.keys(fCities).length ? { filteredCities: fCities } : {}),
      ...(res.filteredSample && res.filteredSample.length ? { filteredSample: res.filteredSample } : {}) });
    // 翻到「无进展/无新增」说明该查询已到服务端能返回的尽头（携程单查询有上限），也算这个切片跑完，
    // 否则会一直卡在这个切片上每次从第 1 页重来
    const sliceFinished = sliceIsFinished(res);
    if (sliceFinished) {
      doneSlices.add(s.key);
      sliceNextPage.delete(s.key);
      sliceFails.delete(s.key);
    } else if (Number(res.nextPage) > 1) {
      sliceNextPage.set(s.key, Number(res.nextPage));   // 未跑完：记住下一页，下次接着翻
    } else {
      sliceNextPage.delete(s.key);
    }
    if (!sliceFinished) {
      // 硬失败（请求失败/响应无效）才计连续失败次数；页预算没翻完（page-limit）属于正常推进，不算失败
      const hardFail = res.termination === 'request-failed' || res.termination === 'invalid-response';
      const n = hardFail ? (sliceFails.get(s.key) || 0) + 1 : 0;
      if (n >= 3) {
        sliceFails.delete(s.key); doneSlices.add(s.key); sliceNextPage.delete(s.key);
        logLine(`⚠ 切片连续 ${n} 次没跑完（${res.termination || ''}），已跳过它继续往后跑：${sliceText(s)}`);
      } else if (n > 0) sliceFails.set(s.key, n);
      else sliceFails.delete(s.key);
    }
    // 撞到服务端翻页上限（单查询最多 10 页 × 25 = 250 条）→ 自适应细分继续挖深尾，把这一桶酒店挖全：
    //   ① 类型=全部 的切片撞上限 → 按住宿类型（酒店/民宿/公寓/客栈/旅馆/青年旅馆/酒店公寓/特色住宿/农家乐/别墅）细分
    //   ② 某类型仍撞上限 → 按价格档（¥150 以下 / 150-200 / … / 450 以上，携程 type=15）细分
    //   ③ 某价格档仍撞上限 → 换排序（3/4/6/9）再翻一遍深尾
    if (res.termination === 'server-cap') {
      const have = new Set([...Array.from(doneSlices), ...todo.map((x) => x.key)]);
      const subSlices = [];
      let how = '';
      if (!s.typeTag) {
        how = '按住宿类型细分';
        for (const tag of SUB_TYPE_TAGS) {
          const key = sliceKeyFor(tag, s.cityId, s.star, s.sort, s.price ? s.price.id : '');
          if (have.has(key)) continue;
          subSlices.push({ ...s, typeTag: tag, typeLabel: TYPE_LABEL.get(tag) || tag, key });
        }
      } else if (!s.price) {
        how = '按价格档细分';
        for (const band of PRICE_BANDS) {
          const key = sliceKeyFor(s.typeTag, s.cityId, s.star, s.sort, band.id);
          if (have.has(key)) continue;
          subSlices.push({ ...s, price: band, key });
        }
      } else if (s.price.coarse && Array.isArray(s.price.subBands) && s.price.subBands.length) {
        how = '按更细的价格区间细分';
        for (const band of s.price.subBands) {
          const key = sliceKeyFor(s.typeTag, s.cityId, s.star, s.sort, band.id);
          if (have.has(key)) continue;
          subSlices.push({ ...s, price: band, key });
        }
      } else if (halvePrice(s.price).length) {
        how = '把价格区间对半细分';
        for (const band of halvePrice(s.price)) {
          const key = sliceKeyFor(s.typeTag, s.cityId, s.star, s.sort, band.id);
          if (have.has(key)) continue;
          subSlices.push({ ...s, price: band, key });
        }
      } else if (String(s.sort) === '1' && (Array.isArray(OPT.sorts) ? OPT.sorts.length : 0) > 1) {
        how = '换排序再翻深尾';
        for (const so of OPT.sorts.map(String)) {
          if (so === String(s.sort)) continue;
          const key = sliceKeyFor(s.typeTag, s.cityId, s.star, so, s.price.id);
          if (have.has(key)) continue;
          subSlices.push({ ...s, sort: so, key });
        }
      }
      if (subSlices.length) {
        for (const x of subSlices) todo.push(x);
        RUNTIME.slicesTotal = todo.length;
        logLine(`⚠ 切片撞到服务端翻页上限（250 条/查询）→ 自动${how}出 ${nf(subSlices.length)} 个切片继续挖深尾：${sliceText(s)}`);
      }
    } else if (res.termination === 'no-progress' && String(s.sort) === '1' && (Array.isArray(OPT.sorts) ? OPT.sorts.length : 0) > 1) {
      // 翻页出现「无进展」（服务端分页偶发重复页，可能还有深尾）→ 换排序再翻一遍补齐
      const have = new Set([...Array.from(doneSlices), ...todo.map((x) => x.key)]);
      const subs = [];
      for (const so of OPT.sorts.map(String)) {
        if (so === '1') continue;
        const key = sliceKeyFor(s.typeTag, s.cityId, s.star, so, s.price ? s.price.id : '');
        if (have.has(key)) continue;
        subs.push({ ...s, sort: so, key });
      }
      if (subs.length) {
        for (const x of subs) todo.push(x);
        RUNTIME.slicesTotal = todo.length;
        logLine(`⚠ 切片翻页出现「无进展」（可能还有深尾）→ 自动换排序（${OPT.sorts.filter((x) => String(x) !== '1').join('/')}）再翻 ${nf(subs.length)} 个切片补齐：${sliceText(s)}`);
      }
    }
    slicesRun += 1;
    stateDirty = true;

    // 省级阶段跑完后：自动从已采数据里发现城市，追加城市级切片（提高覆盖率的关键）
    if (dest.mode === 'province' && OPT.autoCities && !RUNTIME.cityExpanded && i === baseSliceCount - 1) {
      const found = new Map();
      for (const r of rows) {
        const cid = Number(r.cityId);
        if (cid > 0) found.set(cid, r.cityName || ('city' + cid));
      }
      if (found.size > 1) {
        const cities = [...found].map(([cityId, name]) => ({ cityId, name, n: 0 }));
        const cfgPath = path.join(ROOT, 'config', `cities_prov${dest.provinceId}.json`);
        try {
          fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
          fs.writeFileSync(cfgPath, JSON.stringify(cities, null, 1), 'utf8');
        } catch { /* 写不了也不影响采集 */ }
        const extra = planSlices({ mode: 'city', cities }).filter((cs) => !doneSlices.has(cs.key));
        for (const cs of extra) todo.push(cs);
        RUNTIME.slicesTotal = todo.length;
        RUNTIME.cityExpanded = true;
        logLine(`🌏 省级阶段完成：自动发现 ${nf(found.size)} 个城市，追加 ${nf(extra.length)} 个城市级切片（清单已存 ${cfgPath}）`);
      } else {
        RUNTIME.cityExpanded = true;
      }
    }

    const elapsed = Date.now() - t0;
    const perMin = rows.length / Math.max(1, elapsed / 60000);
    const remainSlices = todo.length - (i + 1);
    const avgSliceMs = elapsed / Math.max(1, slicesRun);
    const etaMs = remainSlices * avgSliceMs;
    log.info('list',
      `[切片 ${nf(i + 1)}/${nf(todo.length)} ${((i + 1) / todo.length * 100).toFixed(1)}%] ${sliceText(s)} | ` +
      `本切片 ${nf(got.length)} 条(${res.pages || 0} 页)${res.note ? ' ⚠' + res.note : ''}${res.countyRows ? ` ｜含下辖县/县级市 ${nf(res.countyRows)} 条` : ''}${res.filteredRows ? ` ｜过滤外地 ${nf(res.filteredRows)} 条` : ''} | ` +
      `累计 ${nf(rows.length)} 条 | 唯一 ${nf(uniq.size)} | 电话 ${nf(detailMap.size)} | 错误 ${nf(errors)} | ` +
      `连续失败 ${guard.consecutiveFails} | 轮换 ${guard.rotations} | 登录墙 ${loginWallCount} | ${nf(Math.round(perMin))} 条/分 | ETA ${dt(etaMs)}`
    );
    RUNTIME.slicesDone = doneSlices.size;

    if (i % 20 === 19) flushRows(false);
    if (OPT.sliceDelay) await sleep(OPT.sliceDelay);
  }

  flushRows(true);
  log.info('list', `=== 列表阶段完成：累计 ${nf(rows.length)} 条，唯一 ${nf(uniq.size)} 家，轮换 ${guard.rotations} 次，用时 ${dt(Date.now() - t0)} ===`);

  /* ---------------- 详情阶段：电话 / 地址 / 星级 / 点评 / 开业 / 装修 / 客房数 ---------------- */
  if (!OPT.noDetails) {
    const need = Array.from(uniq.keys()).filter((id) => !detailIds.has(id));
    log.info('detail', `=== 详情补采：待采 ${nf(need.length)} 家（已有电话 ${nf(detailIds.size)} 家跳过），并发 ${OPT.concurrency}，每请求后 ${OPT.detailGap}ms ===`);
    const td = Date.now();
    let doneN = 0;
    let pending = [];

    const flushDetails = (force = false) => {
      if (!pending.length && !force) return;
      if (pending.length >= 500 || (force && pending.length)) {
        const res = mergeDetailsInto(OPT.detailsOut, pending);
        for (const r of pending) if (r.phone) detailMap.set(String(r.id), r);
        RUNTIME.phones = detailMap.size;
        log.info('flush', `详情落盘 +${nf(res.added)} 条（文件内 ${nf(res.size)} 条有电话）`);
        pending = [];
      }
    };

    for (let i = 0; i < need.length; i += OPT.detailBatch) {
      const ids = need.slice(i, i + OPT.detailBatch);
      let records = [];
      let failures = [];
      try {
        const r = await runAttempts(guard, async (sess) => {
          const out = await sess.cdp.call(sess.sessionId, pageDetailBatch.toString(), {
            ids,
            checkIn: ymd(OPT.checkIn),
            checkOut: ymd(OPT.checkOut),
            concurrency: OPT.concurrency,
            gapMs: OPT.detailGap,
          });
          const recs = (out && out.records) || [];
          const okCount = (out && out.ok) || 0;
          return {
            ok: okCount > 0,
            reason: okCount > 0 ? '' : `整批 ${ids.length} 家全部失败（会话可能已被封）`,
            data: recs,
            failures: (out && out.failures) || [],
          };
        });
        records = r.data || [];
        failures = r.failures || [];
      } catch (e) {
        if (e.code === 'ROTATION_EXHAUSTED' || e.code === 'RETRY_EXHAUSTED') { await fatalRotation(e); }
        errors += ids.length;
        log.error('detail', `详情批次失败（${ids.length} 家）`, e);
        continue;
      }

      for (const f of failures) {
        RUNTIME.failures += 1;
        recordFailure({
          module: 'detail',
          url: f.url,
          status: f.status,
          attempt: f.attempt,
          page: 0,
          why: f.why,
          consecutiveFails: guard.consecutiveFails,
          session: (handle && handle.tag) || '',
          pid: (handle && handle.pid) || 0,
        });
      }

      let batchPhone = 0;
      for (const rec of records) {
        if (!rec || !rec.id) continue;
        doneN += 1;
        if (rec.error) { errors += 1; continue; }
        if (String(rec.phone || '').trim()) batchPhone += 1;
        pending.push(rec);
      }
      flushDetails(true);
      const el = Date.now() - td;
      const rate = doneN / Math.max(1, el / 1000);
      const eta = rate > 0 ? (need.length - doneN) / rate * 1000 : 0;
      log.info('detail',
        `[详情 ${nf(Math.min(i + OPT.detailBatch, need.length))}/${nf(need.length)}] ` +
        `本批有电话 ${nf(batchPhone)} | 累计有电话 ${nf(detailMap.size)} | ` +
        `错误 ${nf(errors)} | 连续失败 ${guard.consecutiveFails} | 轮换 ${guard.rotations} | ${rate.toFixed(1)} 家/秒 | ETA ${dt(eta)}`
      );
    }
    flushDetails(true);
    log.info('detail', `=== 详情阶段完成：有电话 ${nf(detailMap.size)} 家，轮换 ${guard.rotations} 次，用时 ${dt(Date.now() - td)} ===`);
  }

  clearInterval(timer);
  flushRows(true);

  /* ---------------- 收尾统计 ---------------- */
  const totalMs = Date.now() - t0;
  const withPhone = Array.from(uniq.keys()).filter((id) => detailMap.has(id) && String((detailMap.get(id).phone || '')).trim()).length;
  logLine('');
  logLine('=== 本轮结果 ===');
  logLine(`列表记录（不去重）：${nf(rows.length)} 条`);
  logLine(`唯一酒店：${nf(uniq.size)} 家`);
  logLine(`有电话：${nf(withPhone)} 家（占唯一酒店 ${(withPhone / Math.max(1, uniq.size) * 100).toFixed(2)}%）`);
  logLine(`错误数：${nf(errors)} | 会话轮换：${guard.rotations} 次 | 登录墙：${nf(loginWallCount)} 次`);
  logLine(`用时：${dt(totalMs)}（${nf(Math.round(rows.length / Math.max(1, totalMs / 60000)))} 条/分）`);
  logLine(`列表记录：${OPT.rowsOut}`);
  logLine(`去重视图：${OPT.uniqueOut}`);
  logLine(`详情：${OPT.detailsOut}`);
  logLine(`断点状态：${OPT.stateOut}`);
  logLine(`日志：${LOG_FILE}`);
  logLine('出表请跑：node tools\\build_full_nodedupe.mjs （18 列，不去重，直接复用现成脚本）');
  logLine('统计请跑：node tools\\emit_stats.mjs');

  RUNTIME.rows = rows.length;
  RUNTIME.unique = uniq.size;
  RUNTIME.phones = detailMap.size;
  RUNTIME.rotations = guard.rotations;
  RUNTIME.loginWalls = loginWallCount;

  try { await closeSession(handle); } catch (e) { log.debug('rotate', '收尾关浏览器失败：' + e.message); }
  RUNTIME.completed = errors === 0 && todo.length >= slices.length && todo.every((s) => doneSlices.has(s.key));
  if (RUNTIME.completed) {
    // 本轮全量完成：doneSlices 只保留本轮切片 key（清掉旧版/旧排序残留），状态更干净
    const keepKeys = new Set(todo.map((s) => s.key));
    for (const k of Array.from(doneSlices)) if (!keepKeys.has(k)) doneSlices.delete(k);
    sliceFails.clear();
    logLine(`✔ 全量完成：${phaseText}，切片 ${nf(doneSlices.size)}/${nf(slices.length)} 个（全部排序 × 类型 × 星级的全量列表已爬完并落库）`);
    logLine(`  下次再点开始：自动进入第 ${round + 1} 轮（重新核对全城新增酒店）；多城市队列会自动切到下一个城市`);
  }
  finalize(0, RUNTIME.completed ? `正常完成（${phaseText}）` : '部分完成，详见断点状态 coverage');
}

const isMain = (() => {
  try {
    const entry = (process.argv[1] || '').replace(/\\/g, '/');
    return /(^|\/)api_v2\.mjs$/.test(entry);
  } catch { return false; }
})();

if (isMain) {
  main().catch((e) => {
    const msg = e && e.message ? String(e.message).split('\n')[0] : String(e);
    try { log.error('main', '程序异常终止', e); } catch { /* */ }
    console.error(`✗ 程序异常：${msg}`);
    console.error(`完整堆栈已写入：${LOG_FILE}`);
    console.error('请把 out\\logs\\ 整个目录回传给技术支持（或双击 diag.bat 生成诊断包）');
    let found = 0;
    try { found = findChromeList(OPT.chrome).length; } catch { found = 0; }
    if (found === 0) console.error('  本机没检测到 Chromium 内核浏览器：装 Chrome/Edge 或用 --chrome "完整路径\\chrome.exe"');
    if (/所有组合都失败|spawn|EPERM|launch/i.test(msg)) {
      console.error('');
      console.error('──────────────────────────────────────────────────────────────');
      console.error(' 本机无法由程序自动拉起浏览器（公司电脑的终端管控/沙箱常见）。');
      console.error(' 请改用【浏览器控制台版】，这个方法不依赖启动浏览器，确定可行：');
      console.error('   1) 自己打开 Chrome / Edge');
      console.error('   2) 访问携程某个城市的酒店列表页，等酒店卡片显示出来');
      console.error('   3) 按 F12，切到「控制台 / Console」标签');
      console.error('   4) 用记事本打开 tools\\harvest_v2_console.js，Ctrl+A 全选、Ctrl+C 复制');
      console.error('   5) 回到控制台，Ctrl+V 粘贴 → 回车');
      console.error('   6) 等它跑完，会自动下载 hotels_v2_<时间>.jsonl 与 details_v2_<时间>.jsonl');
      console.error(' 若浏览器提示“不要粘贴代码”，在控制台里手输 allow pasting 回车后再粘贴。');
      console.error(' 另一种办法：自己带调试端口启动浏览器后接管：');
      console.error('   chrome.exe --remote-debugging-port=9222');
      console.error('   bin\\node.exe src\\api_v2.mjs --cdp-url http://127.0.0.1:9222');
      console.error('──────────────────────────────────────────────────────────────');
      console.error('');
    }
    finalize(1, '程序异常');
  });
}
