#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { createStore, ingestObservation, summarizeLeadForConsole } from './leads/store.mjs';
import { exportLeads, formatStats } from './leads/export.mjs';
import { collectNews } from './leads/sources/news.mjs';
import { collectOsm } from './leads/sources/osm.mjs';
import { resolveScope, scopeSummary } from './leads/areas.mjs';
import { enrichLeads } from './leads/enrich.mjs';
import { runScheduler } from './leads/scheduler.mjs';
import { loadObservationsFromFile } from './leads/import.mjs';
import { notifyRun } from './leads/notify.mjs';
import { ROOT, CONFIG_PATH, loadConfig, configValue, saveConfig } from './leads/config.mjs';
import {
  dialogEnabled, notifyDialog, confirmDialog, configureWithDialogs, ensureConfigForRun,
} from './leads/dialog.mjs';
import {
  startMonitor, stopMonitor, monitorStatus, clearMonitorStateIfOwner,
} from './leads/monitor-daemon.mjs';
import {
  buildCityQueue, ensureRotationState, updateRotationState, saveRotationState,
} from './leads/rotation.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const VERSION = '1.7.5';

const BOOL_FLAGS = new Set([
  'baseline', 'json', 'no-details', 'notify', 'help', 'version', 'new-only',
  'opening', 'new', 'new-opening', 'has-phone', 'no-export', 'newOnly', 'all',
  'force', 'once', 'start', 'stop', 'status', 'daemon', 'daemon-child', 'configure',
  'rotate', 'rotate-ignore-no-new',
]);

function parseCli(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { opts._.push(a); continue; }
    let key = a.slice(2);
    let val;
    const eq = key.indexOf('=');
    if (eq >= 0) { val = key.slice(eq + 1); key = key.slice(0, eq); }
    else if (!BOOL_FLAGS.has(key) && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) {
      val = argv[++i];
    } else val = true;
    if (key === 'file' || key === 'files') {
      opts.file = opts.file || [];
      opts.file.push(...String(val).split(',').map((x) => x.trim()).filter(Boolean));
    } else opts[key] = val;
  }
  return opts;
}

function makeRunId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `run_${stamp}_${Math.random().toString(36).slice(2, 6)}`;
}

function parseBbox(v) {
  if (!v || typeof v !== 'string') return null;
  const [south, west, north, east] = v.split(',').map(Number);
  if ([south, west, north, east].some((x) => !Number.isFinite(x))) throw new Error('--bbox 格式应为 south,west,north,east');
  return { south, west, north, east };
}

function resolveSources(opts, cfg) {
  const raw = opts.source || opts.sources || '';
  if (!raw) return ['news', 'osm'];
  let list = String(raw).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (list.includes('all')) {
    list = ['news', 'osm'];
    if (opts.file && opts.file.length) list.push('import');
  }
  for (const s of list) {
    if (!['news', 'osm', 'import', 'all'].includes(s)) throw new Error(`未知来源：${s}（可用 news/osm/import）`);
  }
  return [...new Set(list)];
}

function printHelp() {
  console.log(`栖见Hotel Leads v${VERSION} —— 酒店线索发现系统
用法：
  node src/leads-cli.mjs <命令> [选项]
  node src/leads-cli.mjs menu                打开交互菜单

命令：
  init                       初始化线索库
  collect                    采集并增量入库
  enrich                     给库里缺电话的线索回查联系方式（--limit / --provider / --force）
  monitor                    串行定时循环采集（--every 分钟 --cycles 次数，0=常驻）
  monitor --start            后台启动定时监控（日志 data/monitor/monitor.log）
  monitor --stop             停止后台监控
  monitor --status           查看后台监控状态与最近日志
  config                     配置向导（弹窗填写 key / webhook）
  ingest --file <路径>        导入本地 CSV/JSON/JSONL 文件
  list [筛选]                 查看线索
  export [筛选] --out <目录>  导出 CSV + XLSX
  stats                      统计与最近轮次
  menu                       交互菜单

collect 选项：
  --source news,osm,import,all   采集来源（默认 news,osm）
  --province <省> --city <市> --all           地域（默认取 config/leads.json；--all=全国）
  --baseline                                 本轮首次入库记为基线（不标记“新发现”）
  --limit <N>                                每个来源最多条数
  --pages <N>                                新闻分页页数
  --queries "郑州 酒店 开业|..."              自定义新闻查询
  --bbox "south,west,north,east"             OSM 自定义边界框
  --file <路径>                               import 源文件（可重复或用逗号分隔）
  --out-dir <目录>                           导出的目录（默认 data/exports）
  --no-export                                不导出
  --webhook <URL>                            新线索/新开业候选通知地址（也可用 LEADS_WEBHOOK_URL）
  --json                                     结构化输出

enrich 选项：
  --limit <N>               最多回查多少条缺电话线索（默认 20）
  --provider local,source,nominatim,amap,baidu   回查来源（默认全部；local=库内同名合并）
  --force                   已有电话的线索也回查
  --province/--city         只看某个范围

monitor 选项：
   继承 collect 选项，另加：
  --every <分钟>            两轮之间间隔（默认 60，最小 1）
  --cycles <N>              运行几轮（默认 0 常驻，Ctrl+C 结束）
  --start / --stop / --status  后台守护进程管理
  --rotate                  开启“城市队列自动轮换”：每轮处理当前城市，到时间/差不多了就切下一个
  --rotate-cities "成都,重庆,西安"   显式轮换城市（支持 “四川:成都”；也可配置 rotation.cities）
  --rotate-provinces "四川,云南"     按省展开全部城市（填“全国”=全国城市；留空用默认省份）
  --rotate-every <分钟>     每个城市停留多久后切换（默认 120；0=每轮切一个城市）
  --rotate-max-rounds <N>   每个城市最多跑 N 轮后切换（默认 0=按停留时间和无新增判断）
  --rotate-ignore-no-new    关闭“本轮有数据但无新增就切换”的判断

  城市轮换只看队列和目标城市，不会切换 IP 地址或账号；状态保存在 data/rotation/state.json，重启后接着上次的城市。

环境变量：
  AMAP_KEY              高德地图 Web 服务 key（可选，用于 enrich 回查）
  BAIDU_AK              百度地图开放平台 AK（可选，用于 enrich 回查）
  DATABASE_URL          postgres://... 时改用 PostgreSQL
  LEADS_WEBHOOK_URL     可选通知 webhook
  LEADS_NO_DIALOG=1     禁用缺失配置弹窗（无人值守时自动设置）

配置：config/leads.json（也可通过 config 命令弹窗填写；缺配置时会弹窗提示）

提示：第一次建库建议先跑一次 --baseline（历史存量），之后每次增量跑出来的首见酒店才是“新发现”。
`);
}

function printLeadList(leads) {
  if (!leads.length) { console.log('没有符合条件的线索。'); return; }
  console.log(`共 ${leads.length} 条（按新开业候选/新发现/开业候选排序）：`);
  for (const l of leads) console.log('  ' + summarizeLeadForConsole(l));
}

function listFilters(opts) {
  const f = {};
  if (opts.new || opts.newOnly) f.newOnly = true;
  if (opts['new-opening'] || opts.newOpeningOnly) f.newOpeningOnly = true;
  if (opts.opening) f.openingOnly = true;
  if (opts['has-phone'] || opts.hasPhone) f.hasPhone = true;
  if (opts.province) f.province = opts.province;
  if (opts.city) f.city = opts.city;
  if (opts.source) f.source = String(opts.source).split(',')[0];
  if (opts.search) f.search = opts.search;
  if (opts.limit) f.limit = Number(opts.limit);
  return f;
}

async function doExport(store, outDir, opts = {}) {
  const filters = listFilters(opts);
  const leads = await store.listLeads({ ...filters, limit: Number(opts.limit) || 50000 });
  const stem = opts.stem || '酒店线索';
  const res = exportLeads(leads, outDir, stem);
  console.log(`已导出 ${res.rows} 条线索：`);
  res.files.forEach((f) => console.log('  ' + f));
  return res;
}

async function runCollect(opts, { store, dataDir, cfg }) {
  const now = new Date();
  const runId = opts['run-id'] || makeRunId();
  const mode = opts.baseline ? 'baseline' : 'incremental';
  // 只有用户完全没有指定范围时才套用默认省市；显式 --province 时不再带上默认城市，
  // 显式 --city 时也不带默认省份，避免把“上海”解析成“河南省·郑州”之类的范围冲突。
  const noScopeArg = !opts.province && !opts.city && !opts.all;
  const rawProvince = noScopeArg ? (cfg.defaultProvince || '') : (opts.province || '');
  const rawCity = noScopeArg ? (cfg.defaultCity || '') : (opts.city || '');
  const allFlag = opts.all === true || /^(全国|全部|all)$/i.test(String(rawProvince).trim()) ||
    /^(全国|全部|all)$/i.test(String(rawCity).trim());
  let scope = null;
  if (rawProvince || rawCity || allFlag) {
    scope = resolveScope({ province: rawProvince, city: rawCity, all: allFlag });
    if (!scope) throw new Error(`无法识别地域：省份=${rawProvince || '-'} 城市=${rawCity || '-'}（请看 config/cn_areas.json 支持的省市名）`);
  }
  const province = scope ? (scope.province === '全国' ? '' : scope.province) : rawProvince;
  const city = scope ? (scope.city === '全国' ? '' : scope.city) : rawCity;
  const sources = resolveSources(opts, cfg);
  const log = (m) => console.log(`[${new Date().toTimeString().slice(0,8)}] ${m}`);
  await ensureConfigForRun({
    cfg, sources, hasCity: Boolean(city), purpose: '采集', log,
  });
  const webhookUrl = opts.webhook || cfg.webhookUrl || process.env.LEADS_WEBHOOK_URL || '';
  const limit = Number(opts.limit) || 100;
  if (scope) log(`采集范围：${scopeSummary(scope)}`);

  await store.startRun({
    runId, source: sources.join('+'), mode, province, city,
    args: {
      sources, limit, pages: opts.pages || 1, baseline: !!opts.baseline,
      scope: scope ? scope.kind : '', area: scope ? scope.name : '',
      files: opts.file || [],
    },
    startedAt: now.toISOString(),
  });

  const allObs = [];
  const errors = [];
  const sourceStats = {};
  for (const src of sources) {
    log(`开始来源：${src}`);
    try {
      let obs = [];
      if (src === 'news') {
        obs = await collectNews({
          city, province, queries: opts.queries || null, pages: Number(opts.pages) || 1,
          limit, now, log,
        });
      } else if (src === 'osm') {
        obs = await collectOsm({
          city, province, bbox: parseBbox(opts.bbox), limit, all: allFlag, now, log,
        });
      } else if (src === 'import') {
        const files = opts.file || [];
        if (!files.length) throw new Error('import 源需要 --file <路径>');
        for (const f of files) {
          const full = path.isAbsolute(f) ? f : path.resolve(process.cwd(), f);
          if (!fs.existsSync(full)) throw new Error(`文件不存在：${full}`);
          const part = loadObservationsFromFile(full, { now });
          log(`导入 ${path.basename(full)}：${part.length} 条观察`);
          obs.push(...part);
        }
      } else {
        throw new Error(`未知来源：${src}（可用 news/osm/import）`);
      }
      sourceStats[src] = { scraped: obs.length };
      if(obs.partialFailure)errors.push({source:src,error:obs.partialFailure});
      allObs.push(...obs);
      log(`来源 ${src} 完成：${obs.length} 条观察`);
    } catch (e) {
      errors.push({ source: src, error: e.message });
      sourceStats[src] = { error: e.message };
      log(`来源 ${src} 失败：${e.message}`);
    }
  }

  const seenObs = new Set();
  const uniqueObs = [];
  for (const o of allObs) {
    const k = `${o.source}|${o.sourceItemId}`;
    if (seenObs.has(k)) continue;
    seenObs.add(k);
    uniqueObs.push(o);
  }

  let createdCount = 0;
  let updatedCount = 0;
  let seenCount = 0;
  for (const o of uniqueObs) {
    const r = await ingestObservation(store, o, { runId, mode, now: now.toISOString(), source: o.source });
    if (r.skipped) continue;
    sourceStats[o.source] = sourceStats[o.source] || { scraped: 0 };
    sourceStats[o.source].ingested = (sourceStats[o.source].ingested || 0) + 1;
    if (r.created) createdCount++; else seenCount++;
  }
  const status = errors.length ? (uniqueObs.length ? 'partial' : 'failed') : 'finished';
  const runStats = { scraped: allObs.length, unique: uniqueObs.length, created: createdCount, seen: seenCount, errors };
  await store.finishRun(runId, status, { ...runStats, sourceStats });
  const stats = await store.getStats();
  const runCreated = await store.listLeads({ runId, limit: 50000 });
  const files = [];
  if (!opts['no-export']) {
    const outDir = path.resolve(process.cwd(), opts['out-dir'] || path.join(dataDir, 'exports'));
    const all = await store.listLeads({ limit: 50000 });
    const allRes = exportLeads(all, outDir, '酒店线索_全部');
    files.push(...allRes.files);
    if (runCreated.length) {
      const stem = mode === 'baseline' ? `基线线索_${runId}` : `新增线索_${runId}`;
      const res = exportLeads(runCreated, outDir, stem);
      files.push(...res.files);
    }
  }
  const notify = await notifyRun({
    store, runId, source: sources.join('+'), stats, leads: runCreated, files,
    dataDir, webhookUrl, now,
  });
  console.log('');
  console.log(`轮次 ${runId}（${mode}）完成：${status}`);
  console.log(`本轮观察 ${uniqueObs.length} 条，新入库线索 ${createdCount} 条，报错来源 ${errors.length} 个`);
  console.log(formatStats(stats));
  if (files.length) {
    console.log('导出文件：');
    files.forEach((f) => console.log('  ' + f));
  }
  console.log(`通知记录：${notify.file}${notify.webhook.sent ? '（webhook 已发送）' : notify.webhook.skipped ? '' : `（webhook 未发送：${notify.webhook.error}）`}`);
  return { runId, status, created: createdCount, observations: uniqueObs.length, errors, stats, files };
}

async function runEnrich(opts, { store, dataDir, cfg }) {
  const now = new Date();
  const runId = opts['run-id'] || makeRunId();
  const providers = opts.provider || opts.providers || 'source,nominatim,amap,baidu';
  const limit = Number(opts.limit ?? opts['enrich-limit']) || 20;
  const force = !!opts.force;
  const province = opts.province || '';
  const city = opts.city || '';
  const log = (m) => console.log(`[${new Date().toTimeString().slice(0,8)}] ${m}`);
  await ensureConfigForRun({
    cfg, sources: [], enrichProviders: providers, purpose: '联系方式回查', log,
  });
  const amapKey = opts.amapKey || cfg.amapKey || process.env.AMAP_KEY || '';
  const baiduAk = opts.baiduAk || cfg.baiduAk || process.env.BAIDU_AK || process.env.BAIDU_MAP_AK || '';
  await store.startRun({
    runId, source: 'enrich', mode: 'enrich', province, city,
    args: { limit, providers, force }, startedAt: now.toISOString(),
  });
  try {
    const res = await enrichLeads(store, {
      limit, providers, force, amapKey, baiduAk, runId, now, log, province, city,
      delayMs: opts['enrich-delay'] != null ? Number(opts['enrich-delay']) : 1100,
    });
    await store.finishRun(runId, 'finished', { ...res });
    console.log(`联系方式回查 ${runId} 完成：检查 ${res.checked} 条，补全 ${res.enriched} 条，新增电话 ${res.phonesAdded} 个，错误 ${res.errors.length} 个`);
    if (opts.json) console.log(JSON.stringify({ runId, ...res }, null, 2));
    return { runId, ...res };
  } catch (e) {
    await store.finishRun(runId, 'failed', { error: e.message });
    throw e;
  }
}

async function runMonitor(opts, { store, dataDir, cfg }) {
  const everyMin = Math.max(1, Number(opts.every ?? opts.interval) || 60);
  const cycles = Math.max(0, Number(opts.cycles) || 0);
  const { every: _e, interval: _i, cycles: _c, 'run-id': _r, ...collectOpts } = opts;
  const log = (m) => console.log(`[${new Date().toTimeString().slice(0,8)}] ${m}`);
  const ac = new AbortController();
  const onSigint = () => { log('收到 Ctrl+C，准备在当前轮结束后停止'); ac.abort(); };
  process.once('SIGINT', onSigint);
  log(`定时监控启动：每 ${everyMin} 分钟一轮，共 ${cycles || '无限'} 轮（Ctrl+C 停止）`);

  const cfgRot = (cfg && cfg.rotation) || {};
  const rotate = Boolean(
    opts.rotate || opts.rotateCities || opts['rotate-cities'] ||
    opts.rotateProvinces || opts['rotate-provinces'] || cfgRot.enabled === true,
  );
  let rotState = null;
  let rotOpts = null;
  if (rotate) {
    const queue = buildCityQueue(opts, cfg);
    if (!queue.length) {
      throw new Error('自动切换城市需要城市队列：请加 --rotate-cities "成都,重庆" 或 --rotate-provinces 四川（留空则用默认省份全部城市）');
    }
    const dwellRaw = opts['rotate-every'] !== undefined
      ? Number(opts['rotate-every'])
      : Number(cfgRot.dwellMinutes ?? 120);
    const dwellMinutes = Number.isFinite(dwellRaw) && dwellRaw >= 0 ? dwellRaw : 120;
    const maxRoundsRaw = Number(opts['rotate-max-rounds'] ?? cfgRot.maxRoundsPerCity ?? 0);
    const maxRoundsPerCity = Number.isFinite(maxRoundsRaw) && maxRoundsRaw > 0 ? Math.floor(maxRoundsRaw) : 0;
    const doneWhenNoNew = opts['rotate-ignore-no-new'] ? false : cfgRot.doneWhenNoNew !== false;
    rotOpts = { dwellMinutes, maxRoundsPerCity, doneWhenNoNew };
    rotState = ensureRotationState(dataDir, queue, { now: new Date(), ...rotOpts });
    const cur = rotState.queue[rotState.index];
    log(`自动切换城市已开启：共 ${queue.length} 个城市，当前 ${cur.province ? `${cur.province}·` : ''}${cur.city}（${rotState.index + 1}/${queue.length}）；每城停留 ${dwellMinutes} 分钟，最多 ${maxRoundsPerCity || '不限'} 轮${doneWhenNoNew ? '，本轮无新增也会切' : ''}`);
  }
  try {
    const sleep = (ms) => new Promise((resolve) => {
      const t = setTimeout(done, ms);
      function done() { clearTimeout(t); ac.signal.removeEventListener('abort', done); resolve(); }
      ac.signal.addEventListener('abort', done, { once: true });
    });
    const res = await runScheduler({
      intervalMs: everyMin * 60000, maxCycles: cycles, signal: ac.signal, sleep, log,
      runCycle: async ({ cycle }) => {
        log(`[monitor] 第 ${cycle} 轮开始`);
        if (rotate) {
          const cur = rotState.queue[rotState.index];
          log(`[monitor] 当前城市：${cur.province ? `${cur.province}·` : ''}${cur.city}（${rotState.index + 1}/${rotState.queue.length}）`);
          // scope-first：按当前轮换城市重新解析范围，忽略配置里写死的固定城市/URL
          const cycleOpts = {
            ...collectOpts,
            province: cur.province,
            city: cur.city,
            all: false,
            'scope-first': true,
          };
          let r;
          try {
            r = await runCollect(cycleOpts, { store, dataDir, cfg });
          } catch (e) {
            rotState.lastError = { at: new Date().toISOString(), message: e.message };
            saveRotationState(dataDir, rotState);
            log(`[monitor] 当前城市本轮失败，保持 ${cur.city} 不变：${e.message}`);
            throw e;
          }
          const now = new Date();
          rotState = updateRotationState(rotState, r, { now, ...rotOpts });
          saveRotationState(dataDir, rotState);
          if (rotState.lastSwitch && rotState.lastSwitch.at === now.toISOString()) {
            const sw = rotState.lastSwitch;
            log(`[monitor] 自动切换城市：${sw.from} → ${sw.to}（${sw.reason}）`);
          } else {
            log(`[monitor] 保持当前城市：${cur.city}（${rotState.lastAdvance || '继续采集'}）`);
          }
          log(`[monitor] 第 ${cycle} 轮结束：${r.runId} status=${r.status} 新增=${r.created} 观察=${r.observations}`);
          return {
            runId: r.runId, status: r.status, created: r.created,
            observations: r.observations, city: cur.city, nextCity: rotState.queue[rotState.index].city,
          };
        }
        const r = await runCollect({ ...collectOpts }, { store, dataDir, cfg });
        log(`[monitor] 第 ${cycle} 轮结束：${r.runId} status=${r.status} 新增=${r.created}`);
        return { runId: r.runId, status: r.status, created: r.created };
      },
    });
    log(`定时监控结束：共运行 ${res.cycles} 轮`);
    return res;
  } finally {
    process.removeListener('SIGINT', onSigint);
    if (opts['daemon-child']) clearMonitorStateIfOwner(dataDir, process.pid);
  }
}

async function runMenu({ store, dataDir, cfg }) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (q, def = '') => {
    const a = (await rl.question(`${q}${def !== '' ? ` [${def}]` : ''}: `)).trim();
    return a || def;
  };
  let province = cfg.defaultProvince || '';
  let city = cfg.defaultCity || '';
  console.log(`\n=== 栖见Hotel Leads v${VERSION} ===`);
  console.log(`数据目录：${dataDir}`);
  try {
    while (true) {
      console.log('\n1. 增量采集（新闻 / OSM / 本地导入）');
      console.log('2. 导入本地文件（CSV/JSON/JSONL）');
      console.log('3. 查看线索');
      console.log('4. 导出线索（CSV + XLSX）');
      console.log('5. 统计与最近轮次');
      console.log('6. 设置本次默认省市');
      console.log('7. 使用说明');
      console.log('8. 联系方式回查（补电话）');
      console.log('9. 定时监控（按间隔循环采集）');
      console.log('10. 启动后台监控（守护进程）');
      console.log('11. 停止后台监控');
      console.log('12. 查看后台监控状态');
      console.log('13. 配置向导（地图 key / webhook）');
      console.log('14. 自动切换城市（城市队列自动轮换，默认每城 2 小时）');
      console.log('0. 退出');
      const choice = (await ask('请选择', '0')).trim();
      if (choice === '0' || choice === 'q') break;
      if (choice === '1') {
        const src = await ask('来源（默认 news,osm；可加 import）', 'news,osm');
        const p = await ask('省份（留空按默认；全国填“全国”）', province);
        const c = await ask('城市（留空不限制）', city);
        const baseline = /^(y|yes|是)$/i.test(await ask('是否记为基线（首次批量入库填 y）', 'n'));
        const files = src.includes('import') ? await ask('导入文件路径（多个用逗号分隔）', '') : '';
        await runCollect({
          province: p, city: c, source: src, baseline,
          file: files ? files.split(',').map((x) => x.trim()).filter(Boolean) : [],
        }, { store, dataDir, cfg });
      } else if (choice === '2') {
        const f = await ask('文件路径（多个用逗号分隔）');
        if (!f) { console.log('留空了，跳过。'); continue; }
        const files = f.split(',').map((x) => x.trim().replace(/^"|"$/g, '')).filter(Boolean);
        const p = await ask('省份（文件里没有时用）', province);
        const c = await ask('城市（文件里没有时用）', city);
        const baseline = /^(y|yes|是)$/i.test(await ask('是否记为基线', 'n'));
        await runCollect({ province: p, city: c, source: 'import', file: files, baseline }, { store, dataDir, cfg });
      } else if (choice === '3') {
        const f = await ask('筛选 1全部 2新增 3新开业候选 4有电话 5开业候选', '1');
        const limit = await ask('条数', '30');
        const filters = { limit: Number(limit) || 30 };
        if (f === '2') filters.newOnly = true;
        else if (f === '3') filters.newOpeningOnly = true;
        else if (f === '4') filters.hasPhone = true;
        else if (f === '5') filters.openingOnly = true;
        printLeadList(await store.listLeads(filters));
      } else if (choice === '4') {
        const f = await ask('筛选 1全部 2新增 3新开业候选 4有电话', '1');
        const opts = { limit: 50000 };
        if (f === '2') opts.newOnly = true;
        else if (f === '3') opts.newOpeningOnly = true;
        else if (f === '4') opts.hasPhone = true;
        await doExport(store, path.join(dataDir, 'exports'), opts);
      } else if (choice === '5') {
        console.log(formatStats(await store.getStats()));
        const runs = await store.listRuns(8);
        if (runs.length) {
          console.log('最近轮次：');
          runs.forEach((r) => console.log(`  ${r.runId} | ${r.source} | ${r.mode} | ${r.status} | ${r.startedAt} | ${JSON.stringify(r.stats)}`));
        }
      } else if (choice === '6') {
        province = await ask('默认省份', province);
        city = await ask('默认城市', city);
        cfg.defaultProvince = province;
        cfg.defaultCity = city;
        saveConfig(cfg);
        console.log(`已设置：${province || '-'} ${city || '-'}`);
      } else if (choice === '7') {
        printHelp();
      } else if (choice === '8') {
        const provider = await ask('回查来源（source,nominatim,amap,baidu）', 'source,nominatim,amap,baidu');
        const limit = await ask('最多回查多少条缺电话线索', '20');
        const force = /^(y|yes|是)$/i.test(await ask('已有电话的也回查吗', 'n'));
        await runEnrich({ provider, limit, force }, { store, dataDir, cfg });
      } else if (choice === '9') {
        const src = await ask('每轮来源（默认 news,osm；可加 import）', 'news,osm');
        const p = await ask('省份（留空按默认；全国填“全国”）', province);
        const c = await ask('城市（留空不限制）', city);
        const every = await ask('每轮间隔（分钟）', '60');
        const cycles = await ask('共运行几轮（0=常驻，Ctrl+C 停止）', '0');
        const baseline = /^(y|yes|是)$/i.test(await ask('是否记为基线', 'n'));
        await runMonitor({ source: src, province: p, city: c, every, cycles, baseline }, { store, dataDir, cfg });
      } else if (choice === '10') {
        const src = await ask('每轮来源（默认 news,osm；可加 import）', 'news,osm');
        const p = await ask('省份（留空按默认；全国填“全国”）', province);
        const c = await ask('城市（留空不限制）', city);
        const every = await ask('每轮间隔（分钟）', '60');
        const cycles = await ask('共运行几轮（0=常驻）', '0');
        const baseline = /^(y|yes|是)$/i.test(await ask('是否记为基线', 'n'));
        const st = startMonitor({
          dataDir, scriptPath: SCRIPT_PATH,
          opts: { source: src, province: p, city: c, every, cycles, baseline },
        });
        console.log(`后台监控已启动：pid=${st.pid}，每 ${st.everyMin} 分钟一轮`);
        console.log(`日志：${st.logFile}`);
      } else if (choice === '11') {
        const r = stopMonitor({ dataDir });
        console.log(r.stopped ? `已停止后台监控（pid=${r.pid}）` : '后台监控没有在运行。');
      } else if (choice === '12') {
        printMonitorStatus(dataDir);
      } else if (choice === '13') {
        if (!dialogEnabled()) {
          console.log('当前环境未启用弹窗（非 Windows 或 LEADS_NO_DIALOG=1）；请直接编辑 config/leads.json 或设置环境变量。');
        } else {
          const patch = configureWithDialogs(cfg);
          console.log(`配置向导结束：${Object.keys(patch).length ? `已更新 ${Object.keys(patch).join(', ')}` : '未修改'}`);
          console.log(`配置文件：${CONFIG_PATH}`);
        }
      } else if (choice === '14') {
        const src = await ask('每轮来源（默认 news,osm；可加 import）', 'news,osm');
        const cities = await ask('要轮换的城市（逗号分隔，如 成都,重庆,西安；支持 四川:成都；留空=按省份用全部城市）', '');
        const p = await ask('按哪个省份展开城市（填“全国”=全国城市；留空=默认省份）', '');
        const every = await ask('每轮间隔（分钟）', '60');
        const cityMin = await ask('每个城市停留多久后切换（分钟，0=每轮切一个）', '120');
        const maxRounds = await ask('每个城市最多跑几轮（0=按停留时间/无新增判断）', '0');
        const cycles = await ask('总共运行几轮（0=常驻）', '0');
        const bg = /^(y|yes|是)$/i.test(await ask('后台运行吗（y=后台守护，n=前台运行）', 'y'));
        const rotOpts = {
          source: src, rotate: true,
          'rotate-cities': cities, 'rotate-provinces': p,
          every, 'rotate-every': cityMin, 'rotate-max-rounds': maxRounds, cycles,
        };
        if (bg) {
          const st = startMonitor({ dataDir, scriptPath: SCRIPT_PATH, opts: rotOpts });
          console.log(`后台自动切换城市已启动：pid=${st.pid}，每 ${st.everyMin} 分钟一轮`);
          console.log(`轮换状态：${path.join(dataDir, 'rotation', 'state.json')}`);
          console.log(`日志：${st.logFile}`);
        } else {
          await runMonitor(rotOpts, { store, dataDir, cfg });
        }
      }
    }
  } finally {
    rl.close();
  }
}

function printMonitorStatus(dataDir) {
  const s = monitorStatus({ dataDir });
  if (s.running) {
    console.log(`后台监控运行中：pid=${s.state.pid}，启动于 ${s.state.startedAt}，间隔 ${s.state.everyMin} 分钟，轮数 ${s.state.cycles || '无限'}`);
    if (s.state.rotate) console.log('模式：自动切换城市（城市队列轮换）');
  } else {
    console.log('后台监控未运行。');
  }
  console.log(`日志：${s.logFile}`);
  if (s.logTail.length) {
    console.log('最近日志：');
    s.logTail.forEach((l) => console.log('  ' + l));
  }
  return s;
}

function amapKeyOf(cfg) {
  return cfg.amapKey || process.env.AMAP_KEY || '';
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  const cmd = opts._[0] || (process.stdin.isTTY ? 'menu' : 'help');
  if (cmd === 'help' || opts.help) { printHelp(); return; }
  if (cmd === 'version') { console.log(VERSION); return; }
  const dataDir = path.resolve(process.cwd(), opts['data-dir'] || path.join(ROOT, 'data'));
  const cfg = loadConfig();
  const store = await createStore({ dataDir, databaseUrl: opts['database-url'] || '' });
  try {
    if (cmd === 'menu') {
      await runMenu({ store, dataDir, cfg });
    } else if (cmd === 'init') {
      console.log(`线索库已初始化：${store.kind === 'sqlite' ? path.join(dataDir, 'leads.sqlite') : 'PostgreSQL'}`);
      console.log(formatStats(await store.getStats()));
    } else if (cmd === 'collect') {
      const res = await runCollect(opts, { store, dataDir, cfg });
      if(process.env.QJ_DESKTOP) console.log("QJ_RESULT "+JSON.stringify({status:res.status,count:res.observations,created:res.created,error:res.errors[0]?.error}));
      if (opts.json) console.log(JSON.stringify(res, null, 2));
    } else if (cmd === 'enrich') {
      await runEnrich(opts, { store, dataDir, cfg });
    } else if (cmd === 'monitor') {
      if (opts.status) {
        printMonitorStatus(dataDir);
      } else if (opts.stop) {
        const r = stopMonitor({ dataDir });
        console.log(r.stopped ? `已停止后台监控（pid=${r.pid}）` : '后台监控没有在运行。');
      } else if (opts.start || opts.daemon) {
        const { _args, ...spawnOpts } = opts;
        void _args;
        const st = startMonitor({ dataDir, scriptPath: SCRIPT_PATH, opts: spawnOpts });
        console.log(`后台监控已启动：pid=${st.pid}，每 ${st.everyMin} 分钟一轮`);
        console.log(`日志：${st.logFile}`);
      } else {
        await runMonitor(opts, { store, dataDir, cfg });
      }
    } else if (cmd === 'config') {
      if (!dialogEnabled()) {
        console.log('当前环境未启用弹窗（非 Windows 或 LEADS_NO_DIALOG=1）；请直接编辑 config/leads.json 或设置环境变量。');
      } else {
        const patch = configureWithDialogs(cfg);
        console.log(`配置向导结束：${Object.keys(patch).length ? `已更新 ${Object.keys(patch).join(', ')}` : '未修改'}`);
        console.log(`配置文件：${CONFIG_PATH}`);
      }
    } else if (cmd === 'ingest') {
      const files = opts.file || [];
      if (!files.length) throw new Error('ingest 需要 --file <路径>');
      const res = await runCollect({ ...opts, source: 'import', file: files }, { store, dataDir, cfg });
      if (opts.json) console.log(JSON.stringify(res, null, 2));
    } else if (cmd === 'list') {
      const leads = await store.listLeads(listFilters(opts));
      if (opts.json) console.log(JSON.stringify(leads, null, 2));
      else printLeadList(leads);
    } else if (cmd === 'export') {
      const outDir = path.resolve(process.cwd(), opts.out || opts['out-dir'] || path.join(dataDir, 'exports'));
      await doExport(store, outDir, opts);
    } else if (cmd === 'stats') {
      const stats = await store.getStats();
      if (opts.json) console.log(JSON.stringify(stats, null, 2));
      else {
        console.log(formatStats(stats));
        const runs = await store.listRuns(10);
        if (runs.length) {
          console.log('最近轮次：');
          runs.forEach((r) => console.log(`  ${r.runId} | ${r.source} | ${r.mode} | ${r.status} | ${r.startedAt} | ${JSON.stringify(r.stats)}`));
        }
      }
    } else {
      console.error(`未知命令：${cmd}`);
      printHelp();
      process.exitCode = 2;
    }
  } finally {
    await store.close();
  }
}

main().catch((e) => {
  console.error('错误：' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
});
