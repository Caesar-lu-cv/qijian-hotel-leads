#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { createStore, ingestObservation, summarizeLeadForConsole } from './leads/store.mjs';
import { exportLeads, formatStats } from './leads/export.mjs';
import { collectNews } from './leads/sources/news.mjs';
import { collectOsm } from './leads/sources/osm.mjs';
import { collectAmap } from './leads/sources/amap.mjs';
import { collectCtrip } from './leads/sources/ctrip.mjs';
import { collectBoss } from './leads/sources/boss.mjs';
import { collectFliggy } from './leads/sources/fliggy.mjs';
import { collectDianping, resolveDianpingUrl } from './leads/sources/dianping.mjs';
import { resolveScope, scopeSummary, lookupCityId } from './leads/areas.mjs';
import { enrichLeads } from './leads/enrich.mjs';
import { runScheduler } from './leads/scheduler.mjs';
import { loadObservationsFromFile } from './leads/import.mjs';
import { notifyRun } from './leads/notify.mjs';
import { ROOT, CONFIG_PATH, loadConfig, configValue, saveConfig, readAppVersion } from './leads/config.mjs';
import {
  dialogEnabled, notifyDialog, confirmDialog, configureWithDialogs, ensureConfigForRun,
} from './leads/dialog.mjs';
import {
  startMonitor, stopMonitor, monitorStatus, clearMonitorStateIfOwner,
} from './leads/monitor-daemon.mjs';
import { loginAndCapture, loginSourceInfo } from './leads/login-helper.mjs';
import {
  buildCityQueue, ensureRotationState, updateRotationState, saveRotationState,
} from './leads/rotation.mjs';
import {
  sourceCursorKey, sourceCursorKeys, readSourceCursor, writeSourceCursor, describeCursor,
  resolveStepBudget, advanceAfterFailure, adoptLegacyCursor,
} from './leads/cursor.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
// 版本号运行时从 package.json 读取（不再写死，避免和安装包版本对不上）
const VERSION = readAppVersion() || '0.0.0';

// 渠道默认的「关键词/查询词维度」：一个关键词翻到底自动接着下一个（全部跑完才回绕到第 1 个），
// 这样整份列表覆盖完后还会继续在下一个关键词里产出新线索，而不是很快回到同一批。
const DEFAULT_BOSS_QUERIES = ['酒店', '宾馆', '民宿', '公寓', '客栈', '旅馆', '招待所', '度假村'];
const DEFAULT_AMAP_KEYWORDS = ['酒店', '宾馆', '民宿', '公寓', '客栈', '旅馆', '招待所', '度假村', '青年旅舍'];
const DEFAULT_DIANPING_KEYWORDS = ['酒店', '宾馆', '民宿', '公寓', '客栈', '旅馆', '度假村', '招待所'];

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
    list = ['news', 'osm', 'amap', 'ctrip', 'boss', 'fliggy', 'dianping'];
    if (opts.file && opts.file.length) list.push('import');
  }
  return [...new Set(list)];
}

function printHelp() {
  console.log(`栖见Hotel Leads v${VERSION} —— 酒店线索发现系统
用法：
  node src/leads-cli.mjs <命令> [选项]
  node src/leads-cli.mjs menu                打开交互菜单（run_leads.bat 默认调用）

命令：
  init                       初始化线索库
  collect                    采集并增量入库
  enrich                     给库里缺电话的线索回查联系方式（--limit / --provider / --force）
  monitor                    串行定时循环采集（--every 分钟 --cycles 次数，0=常驻）
  monitor --start            后台启动定时监控（日志 data/monitor/monitor.log）
  monitor --stop             停止后台监控
  monitor --status           查看后台监控状态与最近日志
  config                     配置向导（弹窗填写 key / Cookie / webhook）
  login <平台>               登录助手（boss|fliggy|dianping|ctrip）：浏览器登录后自动保存 Cookie/URL
  ingest --file <路径>        导入本地 CSV/JSON/JSONL 文件
  list [筛选]                 查看线索
  export [筛选] --out <目录>  导出 CSV + XLSX
  stats                      统计与最近轮次
  menu                       交互菜单

collect 选项：
  --source news,osm,amap,ctrip,boss,fliggy,dianping,import,all   采集来源（默认 news,osm）
  --province <省> --city <市> --all           地域（默认取 config/leads.json；--all=全国）
  --baseline                                 本轮首次入库记为基线（不标记“新发现”）
  --limit <N>                                每个来源最多条数（默认 0=不限，跑到本轮结束）
  --pages <N>                                飞猪/点评/BOSS/高德 每次最多翻的页数（默认 0=不限：一次跑完全部页/全部关键词）
  --step-pages <N>                           同上（>0 才截断）；--step-queries <N> 新闻查询词数（默认 0=全部）；
  --step-shards <N> OSM 片区数（默认 0=全部）；--step-slices <N> 携程切片数（默认 0=全城 100 切片一次跑完）
  --queries "郑州 酒店 开业|..."              自定义新闻查询
  --bbox "south,west,north,east"             OSM 自定义边界框
  --ctrip-url <URL> --ctrip-city-id <ID> --ctrip-province-id <ID>   携程范围（也可写进 config/leads.json）
  --max-pages <N> --max-hotels <N> --max-slices <N> --no-details   透传给携程引擎（默认单切片不限页、全城 100 个切片一次跑完）
  --ctrip-shard-size <N>                     全国采集时每 N 个城市启一个引擎进程（默认 80）
  --ctrip-timeout <秒>                       兼容保留；渠道默认不设运行超时，忽略该限制
  --boss-cookie <Cookie> --boss-city-code <编码> --boss-query <关键词>   BOSS 直聘（默认按 酒店→宾馆→民宿… 轮换翻；
                                          多个词用逗号分隔；游标只按城市记，不随登录/Cookie/搜索词变化）
  --keywords "酒店,宾馆"                      高德/大众点评关键词（留空用内置轮换词表；关键词翻到底自动接着下一个）
  --fliggy-url <URL> --fliggy-cookie <Cookie>    飞猪酒店列表页
  --dianping-url <URL> --dianping-cookie <Cookie> 大众点评酒店列表页
  --ctrip-cookie <Cookie>                    携程登录 Cookie（默认复用面板保存的登录态）
  --amap-key <key>                           高德 Web 服务 key
  --file <路径>                               import 源文件（可重复或用逗号分隔）
  --out-dir <目录>                           导出的目录（默认 data/exports）
  --no-export                                不导出
  --webhook <URL>                            新线索/新开业候选通知地址（也可用 LEADS_WEBHOOK_URL）
  --json                                     结构化输出

  续爬说明：各渠道的上次进度（页码/关键词/城市分片/携程切片）自动保存在线索库的 source_cursors 表与
  data/ctrip/state-city-<城市>.json；游标只跟「渠道+城市/省份（+显式关键词）」挂钩，登录/换 Cookie/改列表网址不会重置进度。
  默认「一次点开始 = 把当前城市/范围的全量爬完整」：飞猪整表全部页、点评/BOSS/高德全部关键词、新闻全部查询词、
  OSM 全部片区、携程全城全部排序 × 类型 × 星级（每城 100 切片 × 全部页），不会被「每轮推进量」截断成部分数据；
  整份跑完后再点开始 → 自动进入下一轮（round+1，重新核对新增）；城市队列则切到下一个城市；
  同一页/分片连续被风控拦住超过 2 次自动跳过；config.cursorSteps 可按渠道覆盖（>0 才按段截断）。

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
  AMAP_KEY              高德地图 Web 服务 key（不配置则跳过 amap 源）
  BOSS_COOKIE           BOSS 直聘人工登录后的 Cookie（不配置时接口若要求登录会报 AUTH_REQUIRED）
  FLIGGY_COOKIE         飞猪人工登录后的 Cookie
  DIANPING_COOKIE       大众点评人工登录后的 Cookie
  CTRIP_COOKIE          携程人工登录后的 Cookie
  BAIDU_AK              百度地图开放平台 AK（可选）
  DATABASE_URL          postgres://... 时改用 PostgreSQL
  LEADS_WEBHOOK_URL     可选通知 webhook
  LEADS_NO_DIALOG=1     禁用缺失配置弹窗（无人值守时自动设置）

配置：config/leads.json（也可通过 config 命令弹窗填写；缺配置时会弹窗提示）

提示：第一次建库建议先跑一次 --baseline（历史存量），之后每次增量跑出来的首见酒店才是“新发现”。
`);
}

async function runLogin(source, { cfg, dataDir, wait, city = '' }) {
  const info = loginSourceInfo(source);
  console.log(`登录助手：${info.label}`);
  console.log(info.hint);
  console.log('浏览器打开后请用手机扫码或验证码登录；登录完成后按提示继续。');
  const res = await loginAndCapture(source, {
    cfg, dataDir, city: city || cfg.defaultCity || '',
    log: (m) => console.log(`[${new Date().toTimeString().slice(0,8)}] ${m}`),
    waitForUser: wait,
  });
  console.log(`完成：已保存 ${info.label} 登录态（${res.cookieCount} 个 Cookie）${res.savedUrl ? '，并保存了酒店列表页 URL' : ''}`);
  return res;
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
  const leads = await store.listLeads({ ...filters });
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
  // 命令行直接传的 Cookie / Key（--ctrip-cookie 等）也算已配置，避免配置检查误报「配置缺失」
  const cfgChecked = { ...cfg };
  for (const [k, optKey] of [['bossCookie', 'boss-cookie'], ['fliggyCookie', 'fliggy-cookie'], ['dianpingCookie', 'dianping-cookie'], ['ctripCookie', 'ctrip-cookie'], ['amapKey', 'amap-key']]) {
    const v = opts[optKey];
    if (typeof v === 'string' && v.trim()) cfgChecked[k] = v.trim();
  }
  await ensureConfigForRun({
    cfg: cfgChecked, sources, hasCity: Boolean(city), purpose: '采集', log,
  });
  const webhookUrl = opts.webhook || cfg.webhookUrl || process.env.LEADS_WEBHOOK_URL || '';
  const amapKey = opts.amapKey || cfg.amapKey || process.env.AMAP_KEY || '';
  // 渠道默认不限制条数/页数/运行时长（0 = 不限），一直跑到本轮自然结束；显式传 --limit/--pages 仅供命令行调试
  const limit = Number(opts.limit) || 0;
  let bossCookie = opts['boss-cookie'] || cfg.bossCookie || process.env.BOSS_COOKIE || '';
  // scope-first（城市轮换）时按当前城市让 BOSS 自己查城市编码，避免所有城市都用配置里写死的同一个编码
  const bossCityCode = opts['scope-first'] ? '' : (opts['boss-city-code'] || cfg.bossCityCode || '');
  const bossQuery = opts['boss-query'] || cfg.bossQuery || '酒店';
  const fliggyUrl = opts['fliggy-url'] || cfg.fliggyUrl || process.env.FLIGGY_URL || '';
  let fliggyCookie = opts['fliggy-cookie'] || cfg.fliggyCookie || process.env.FLIGGY_COOKIE || '';
  const dianpingUrl = opts['dianping-url'] || cfg.dianpingUrl || process.env.DIANPING_URL || '';
  let dianpingCookie = opts['dianping-cookie'] || cfg.dianpingCookie || process.env.DIANPING_COOKIE || '';
  // 携程登录态：面板「打开官网登录」保存到本机配置，每次采集自动复用
  let ctripCookie = opts['ctrip-cookie'] || cfg.ctripCookie || process.env.CTRIP_COOKIE || '';
  // 城市轮换传 scope-first 时，必须按当前轮换城市解析携程范围，忽略配置里写死的固定城市/URL
  const scopeFirst = Boolean(opts['scope-first']);
  let ctripCityId = scopeFirst ? '' : (opts['ctrip-city-id'] || cfg.ctripCityId || '');
  let ctripProvinceId = scopeFirst ? '' : (opts['ctrip-province-id'] || cfg.ctripProvinceId || '');
  let ctripUrl = scopeFirst ? '' : (opts['ctrip-url'] || cfg.ctripUrl || '');
  let ctripProvinceUrl = scopeFirst ? '' : (opts['ctrip-province-url'] || cfg.ctripProvinceUrl || '');
  let ctripCityConfig = scopeFirst ? '' : (opts['ctrip-city-config'] || cfg.ctripCityConfig || '');
  let ctripArea = scopeFirst ? '' : (opts.area || '');
  let ctripCityIds = '';
  let ctripMaxSlices = opts['max-slices'];
  if (scope && !ctripCityId && !ctripProvinceId && !ctripUrl && !ctripProvinceUrl && !ctripCityConfig && !ctripArea) {
    if (scope.kind === 'city') {
      ctripCityId = lookupCityId(scope.city, scope.province) || '';
      if (!ctripCityId) ctripArea = scope.name;
    } else if (scope.kind === 'province') {
      // 必须带“省/自治区”后缀，否则“河南”会和携程里同名城市（cityId 21389）撞名
      ctripArea = scope.fullName || scope.province;
    } else if (scope.kind === 'national') {
      ctripCityIds = scope.cityIds.join(',');
    }
  }
  if (sources.includes('ctrip') &&
      !ctripCityId && !ctripProvinceId && !ctripUrl && !ctripProvinceUrl && !ctripCityConfig && !ctripArea && !ctripCityIds) {
    throw new Error('携程采集需要指定范围：请提供 --province/--city/--all，或 --ctrip-city-id / --ctrip-url / --ctrip-province-id，或在 config/leads.json 配置');
  }
  if (scope) log(`采集范围：${scopeSummary(scope)}`);

  await store.startRun({
    runId, source: sources.join('+'), mode, province, city,
    args: {
      sources, limit, pages: opts.pages || 1, baseline: !!opts.baseline,
      scope: scope ? scope.kind : '', area: scope ? scope.name : '',
      cityId: ctripCityId, cityIds: ctripCityIds,
      url: ctripUrl,
      files: opts.file || [],
    },
    startedAt: now.toISOString(),
  });

  const allObs = [];
  const errors = [];
  const sourceStats = {};
  // 每个渠道每轮最多推进多少：一轮只吃一段（页 / 查询词 / 省份片区 / 切片），游标记住下一段，
  // 下一次运行接着往后爬（而不是一次把整份列表全爬完、下次又从第 1 页重来）；
  // 设为 0 = 不限（一次跑完整份列表，下次回绕从头）。可用 --step-pages / --step-slices 或 config.cursorSteps 调整。
  const stepOf = (srcName) => {
    if (opts.pages !== undefined && ['fliggy', 'dianping', 'boss', 'amap'].includes(srcName)) {
      const n = Number(opts.pages);
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
    }
    return resolveStepBudget(srcName, { opts, cfg });
  };
  const steps = {
    fliggy: stepOf('fliggy'), dianping: stepOf('dianping'), boss: stepOf('boss'),
    amap: stepOf('amap'), news: stepOf('news'), osm: stepOf('osm'), ctrip: stepOf('ctrip'),
  };
  // 0（默认）= 一次点击把当前城市/范围的全量爬完：飞猪整表、点评/BOSS/高德全部关键词、新闻全部查询词、OSM 全部片区、携程全城全排序
  log(`本轮推进量（不限=一次跑完全量）：飞猪 ${steps.fliggy || '全部'} 页｜点评 ${steps.dianping || '全部关键词'} 页｜BOSS ${steps.boss || '全部关键词'} 页｜高德 ${steps.amap || '全部关键词'} 页｜新闻 ${steps.news || '全部查询词'} 词｜OSM ${steps.osm || '全部片区'} 片｜携程 ${steps.ctrip || '全城全排序'} 切片`);
  for (const src of sources) {
    log(`开始来源：${src}`);
    try {
      let obs = [];
      // 续爬游标：每个渠道按「渠道+范围维度」记住上次跑到第几页/第几个分片，下一次接着往后爬；
      // 一个分片翻到底后自动回绕到第 1 页并进入下一轮（round+1）。
      const withCursor = async (key, fn, legacyPrefixes = null) => {
        let prev = await readSourceCursor(store, key);
        if (!prev && legacyPrefixes && legacyPrefixes.length) {
          // 旧版游标 key 里拼了列表网址（登录后网址会变），认领并迁移旧 key 的进度，避免升级/登录后从第 1 页重来
          prev = await adoptLegacyCursor(store, key, legacyPrefixes, { now: now.toISOString() });
          if (prev) log(`${src} 续爬：沿用旧版进度记录`);
        }
        if (prev) {
          const desc = describeCursor(prev);
          if (desc) log(`${src} 续爬：${desc}`);
        }
        try {
          const out = await fn(prev);
          if (out && out.nextCursor) await writeSourceCursor(store, key, out.nextCursor, { now: now.toISOString() });
          return out;
        } catch (e) {
          // 本轮一条都没拿到就失败（例如续爬起点正好被风控拦住）：记录连续失败次数，
          // 同一位置连续失败超过 2 次就跳过它，避免游标永远停在同一个被拦页/分片
          const next = advanceAfterFailure(prev, { now: now.toISOString() });
          if (next) {
            await writeSourceCursor(store, key, next, { now: now.toISOString() });
            if (next.skipped) log(`${src} 续爬：同一位置连续失败，已跳过 ${next.skippedPage ? '第 ' + next.skippedPage + ' 页' : (next.skippedKey || '该分片')}，游标推进到下一个位置`);
          }
          throw e;
        }
      };
      if (src === 'news') {
        // 游标只按「渠道+城市+省份」记：默认查询词由程序内置轮换（游标里只记 queryIndex），不随登录/配置改写而变化
        const ck = sourceCursorKeys('news', {
          city, province,
          customQueries: opts.queries !== undefined && String(opts.queries).trim() !== '',
          queries: opts.queries || '',
        });
        const ckey = ck.key;
        obs = await withCursor(ckey, (prev) => collectNews({
          city, province, queries: opts.queries || null, pages: Number(opts.pages) || 0,
          limit, now, log, cursor: prev, maxQueries: steps.news,
        }), ck.legacy);
      } else if (src === 'osm') {
        const ck = sourceCursorKeys('osm', {
          city, province, bbox: opts.bbox || '', all: allFlag ? '1' : '0',
        });
        const ckey = ck.key;
        obs = await withCursor(ckey, (prev) => collectOsm({
          city, province, bbox: parseBbox(opts.bbox), limit, all: allFlag, now, log, cursor: prev,
          maxProvinces: steps.osm, maxTiles: steps.osm,
        }), ck.legacy);
      } else if (src === 'amap') {
        if (!amapKey) {
          log('未配置 AMAP_KEY，跳过高德源');
          sourceStats.amap = { skipped: true, reason: 'no AMAP_KEY' };
          continue;
        }
        const customAmapKeywords = opts.keywords !== undefined && String(opts.keywords).trim() !== '';
        const amapKeywords = customAmapKeywords
          ? String(opts.keywords).split(',').map((s) => s.trim()).filter(Boolean)
          : DEFAULT_AMAP_KEYWORDS;
        const ck = sourceCursorKeys('amap', {
          city, province, keywords: amapKeywords.join(','), customKeywords: customAmapKeywords,
        });
        const ckey = ck.key;
        obs = await withCursor(ckey, (prev) => collectAmap({
          city, province, keywords: amapKeywords,
          key: amapKey, pages: steps.amap, limit, now, log, cursor: prev,
        }), ck.legacy);
      } else if (src === 'ctrip') {
        const outDir = path.join(dataDir, 'runs', runId, 'ctrip');
        const timeoutMs = 0; // 不设携程运行超时，一直跑到本轮结束
        const shardSize = Number(opts['ctrip-shard-size'] ?? cfg.ctripShardSize ?? 80) || 0;
        // 默认一次把当前排序的整城矩阵跑完（step-slices=0 → 不限切片、单切片不限页数，翻到空页/无进展/服务端上限为止）；
        // 只有在 config.cursorSteps / --step-slices 显式限了切片数时才顺带给单切片 10 页的截断
        const ctripMaxPages = opts['max-pages'] !== undefined ? opts['max-pages'] : (steps.ctrip > 0 ? 10 : undefined);
        // 单范围状态文件按城市/省份/地区分开（state-city-<id>.json）：面板城市队列来回切换时每城各记各的断点和排序阶段
        const scopeIds = String(ctripCityIds || ctripCityId || '').split(',').map((s) => s.trim()).filter(Boolean);
        const areaTag = scopeIds.length ? `city-${scopeIds.join('-')}`
          : ctripProvinceId ? `province-${String(ctripProvinceId).trim()}`
          : ctripArea ? `area-${String(ctripArea).replace(/[^0-9A-Za-z_\u4e00-\u9fa5-]+/g, '_')}` : '';
        const res = await collectCtrip({
          cityId: ctripCityId,
          cityIds: ctripCityIds,
          provinceId: ctripProvinceId,
          url: ctripUrl,
          provinceUrl: ctripProvinceUrl,
          cityConfig: ctripCityConfig,
          area: ctripArea,
          maxPages: ctripMaxPages, maxHotels: opts['max-hotels'],
          stepSlices: steps.ctrip || undefined,
          maxSlices: ctripMaxSlices, sorts: opts.sorts, types: opts.types,
          shardSize,
          // 携程引擎的切片断点/续爬状态持久化到 dataDir/ctrip/，跨轮次复用（不再随每轮 runId 目录丢失）
          stateDir: path.join(dataDir, 'ctrip'),
          stateName: areaTag ? `state-${areaTag}.json` : undefined,
          noDetails: !!opts['no-details'], newOnly: !!opts['new-only'],
          checkin: opts.checkin, checkout: opts.checkout,
          chrome: opts.chrome || cfg.chrome || '', profile: opts.profile || '',
          cookie: ctripCookie,
          onCookie: (fresh) => {
            ctripCookie = fresh;
            cfg.ctripCookie = fresh;
            try { saveConfig(cfg); } catch { /* 保留内存最新 Cookie 继续采集 */ }
          },
          timeoutMs, now, log,
        }, { outDir, timeoutMs, now, log });
        obs = res;
        if (res.shardErrors && res.shardErrors.length) {
          errors.push({ source: 'ctrip', error: `${res.shardErrors.length} 个分片失败` });
          log(`携程分片失败：${res.shardErrors.map((f) => `#${f.shard} ${f.error}`).join('；')}`);
        }
        sourceStats.ctrip = {
          scraped: res.length,
          shards: res.shards || 1,
          shardsSucceeded: res.shardsSucceeded || 1,
          shardErrors: res.shardErrors || [],
          partial: !!res.partial,
        };
      } else if (src === 'boss') {
        if (!city && !bossCityCode) {
          log('BOSS 直聘按城市查询，当前范围没有具体城市，跳过（可加 --city 或 --boss-city-code）');
          sourceStats.boss = { skipped: true, reason: 'needs city' };
          continue;
        }
        // 关键词维度：默认从当前搜索词出发轮换内置扩展词（酒店→宾馆→民宿…）；显式 --boss-query 可写多个词（逗号分隔）
        const customBossQuery = opts['boss-query'] !== undefined && String(opts['boss-query']).trim() !== '';
        const bossQueries = customBossQuery
          ? [...new Set(String(opts['boss-query']).split(/[,，|]/).map((s) => s.trim()).filter(Boolean))]
          : [...new Set([bossQuery, ...DEFAULT_BOSS_QUERIES].map((s) => String(s).trim()).filter(Boolean))];
        // 游标 key 只按「渠道+城市+省份+城市编码」记，不拼搜索词/登录态
        const ck = sourceCursorKeys('boss', { city, province, cityCode: bossCityCode });
        const ckey = ck.key;
        obs = await withCursor(ckey, (prev) => collectBoss({
          city, province, cityCode: bossCityCode, query: bossQueries[0] || bossQuery, queries: bossQueries,
          pages: steps.boss, limit, cookie: bossCookie, now, log, cursor: prev,
          onCookie: (fresh) => {
            bossCookie = fresh;
            cfg.bossCookie = fresh;
            try { saveConfig(cfg); } catch { /* 保留内存最新 Cookie 继续采集 */ }
          },
        }), ck.legacy);
      } else if (src === 'fliggy') {
        if (!fliggyUrl) {
          log('未配置飞猪列表页地址（--fliggy-url / FLIGGY_URL），跳过飞猪源');
          sourceStats.fliggy = { skipped: true, reason: 'no fliggyUrl' };
          continue;
        }
        const fliggyCityUrl = fliggyUrl.split('{city}').join(encodeURIComponent(city || ''));
        if (opts['scope-first'] && !fliggyUrl.includes('{city}')) {
          log('飞猪列表 URL 没有 {city} 占位符，城市轮换时跳过（避免把同一个固定页面标成不同城市）');
          sourceStats.fliggy = { skipped: true, reason: 'rotation needs {city} placeholder in fliggyUrl' };
          continue;
        }
        // 游标 key 只按「渠道+城市+省份」记，不拼列表网址：登录/改网址（如飞猪登录后自动保存列表网址）不会把进度打回第 1 页
        const ck = sourceCursorKeys('fliggy', { city, province });
        const ckey = ck.key;
        obs = await withCursor(ckey, (prev) => collectFliggy({
          city, province, url: fliggyCityUrl, cookie: fliggyCookie, limit, pages: steps.fliggy, now, log, cursor: prev,
          onCookie: (fresh) => {
            fliggyCookie = fresh;
            cfg.fliggyCookie = fresh;
            try { saveConfig(cfg); } catch { /* 保留内存最新 Cookie 继续采集 */ }
          },
        }), ck.legacy);
      } else if (src === 'dianping') {
        if (opts['scope-first'] && dianpingUrl && !dianpingUrl.includes('{city}')) {
          log('大众点评列表 URL 没有 {city} 占位符，城市轮换时跳过（避免把同一个固定页面标成不同城市）');
          sourceStats.dianping = { skipped: true, reason: 'rotation needs {city} placeholder in dianpingUrl' };
          continue;
        }
        // 没填列表网址时按城市自动搜索酒店；旧版/带 {city} 的点评网址由采集器统一忽略并按所选城市自动搜索
        const dianpingCityUrl = dianpingUrl || '';
        if (!city && !dianpingCityUrl) {
          log('大众点评需要城市名（自动搜索酒店列表）或 --dianping-url / DIANPING_URL，跳过大众点评源');
          sourceStats.dianping = { skipped: true, reason: 'city or dianpingUrl required' };
          continue;
        }
        // 关键词维度：默认从「酒店」出发轮换内置扩展词（酒店→宾馆→民宿…）；--keywords 可指定多个词
        const customDianpingKeywords = opts.keywords !== undefined && String(opts.keywords).trim() !== '';
        const dianpingKeywords = customDianpingKeywords
          ? [...new Set(String(opts.keywords).split(/[,，|]/).map((s) => s.trim()).filter(Boolean))]
          : DEFAULT_DIANPING_KEYWORDS;
        // 同飞猪：游标只按「渠道+城市+省份」记，不随列表网址/登录态变化而重置
        const ck = sourceCursorKeys('dianping', { city, province });
        const ckey = ck.key;
        obs = await withCursor(ckey, (prev) => collectDianping({
          city, province, url: dianpingCityUrl, keywords: dianpingKeywords, cookie: dianpingCookie, limit, pages: steps.dianping, now, log, cursor: prev,
          onCookie: (fresh) => {
            dianpingCookie = fresh;
            cfg.dianpingCookie = fresh;
            try { saveConfig(cfg); } catch { /* 保留内存最新 Cookie 继续采集 */ }
          },
        }), ck.legacy);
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
        throw new Error(`未知来源：${src}（可用 news/osm/amap/ctrip/boss/fliggy/dianping/import）`);
      }
      if (src !== 'ctrip' || !sourceStats.ctrip) sourceStats[src] = { scraped: obs.length };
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
  const runCreated = await store.listLeads({ runId });
  const files = [];
  if (!opts['no-export']) {
    const outDir = path.resolve(process.cwd(), opts['out-dir'] || path.join(dataDir, 'exports'));
    const all = await store.listLeads();
    const allRes = exportLeads(all, outDir, '酒店线索_全部');
    files.push(...allRes.files);
    if (runCreated.length) {
      const stem = mode === 'baseline' ? `基线线索_${runId}` : `新增数据_${runId}`;
      const res = exportLeads(runCreated, outDir, stem, mode === 'baseline' ? {} : { runId });
      files.push(...res.files);
    }
  }
  const notify = await notifyRun({
    store, runId, source: sources.join('+'), stats, leads: runCreated, files,
    dataDir, webhookUrl, now,
  });
  console.log('');
  console.log(`轮次 ${runId}（${mode}）完成：${status}`);
  console.log(`本轮观察 ${uniqueObs.length} 条（按酒店去重，合并重复出现 ${Math.max(0, allObs.length - uniqueObs.length)} 条），新入库线索 ${createdCount} 条，报错来源 ${errors.length} 个`);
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
  const baseOpts = { province, city, source: '' };
  console.log(`\n=== 栖见Hotel Leads v${VERSION} ===`);
  console.log(`数据目录：${dataDir}`);
  try {
    while (true) {
      console.log('\n1. 增量采集（新闻 + OSM + 高德）');
      console.log('2. 携程采集（浏览器，较慢）');
      console.log('3. 导入本地文件（CSV/JSON/JSONL）');
      console.log('4. 查看线索');
      console.log('5. 导出线索（CSV + XLSX）');
      console.log('6. 统计与最近轮次');
      console.log('7. 设置本次默认省市');
      console.log('8. 使用说明');
      console.log('9. 联系方式回查（补电话）');
      console.log('10. 定时监控（按间隔循环采集）');
      console.log('11. 启动后台监控（守护进程）');
      console.log('12. 停止后台监控');
      console.log('13. 查看后台监控状态');
      console.log('14. 配置向导（key / Cookie / webhook）');
      console.log('15. 登录助手（BOSS / 飞猪 / 大众点评，扫码登录自动保存）');
      console.log('16. 自动切换城市（城市队列自动轮换，默认每城 2 小时）');
      console.log('0. 退出');
      const choice = (await ask('请选择', '0')).trim();
      if (choice === '0' || choice === 'q') break;
      if (choice === '1') {
        const src = await ask('来源（默认 news,osm；可加 amap,ctrip,boss,fliggy,dianping,import）', amapKeyOf(cfg) ? 'news,osm,amap' : 'news,osm');
        const p = await ask('省份（留空按默认；全国填“全国”）', province);
        const c = await ask('城市（留空不限制）', city);
        const baseline = /^(y|yes|是)$/i.test(await ask('是否记为基线（首次批量入库填 y）', 'n'));
        const files = src.includes('import') ? await ask('导入文件路径（多个用逗号分隔）', '') : '';
        await runCollect({
          province: p, city: c, source: src, baseline,
          file: files ? files.split(',').map((x) => x.trim()).filter(Boolean) : [],
        }, { store, dataDir, cfg });
      } else if (choice === '2') {
        const p = await ask('省份（填“全国”=全国范围；留空按默认）', province);
        const c = await ask('城市（留空=全省；也可只填城市名）', city);
        const url = await ask('携程列表 URL（可选，留空按省市解析）', cfg.ctripUrl || '');
        const cid = await ask('携程 cityId（可选，留空按省市自动解析）', cfg.ctripCityId || '');
        const pages = await ask('最大页数', '3');
        const baseline = /^(y|yes|是)$/i.test(await ask('是否记为基线', 'n'));
        await runCollect({
          province: p, city: c, source: 'ctrip', baseline,
          'ctrip-url': url, 'ctrip-city-id': cid, 'max-pages': pages,
        }, { store, dataDir, cfg });
      } else if (choice === '3') {
        const f = await ask('文件路径（多个用逗号分隔）');
        if (!f) { console.log('留空了，跳过。'); continue; }
        const files = f.split(',').map((x) => x.trim().replace(/^"|"$/g, '')).filter(Boolean);
        const p = await ask('省份（文件里没有时用）', province);
        const c = await ask('城市（文件里没有时用）', city);
        const baseline = /^(y|yes|是)$/i.test(await ask('是否记为基线', 'n'));
        await runCollect({ province: p, city: c, source: 'import', file: files, baseline }, { store, dataDir, cfg });
      } else if (choice === '4') {
        const f = await ask('筛选 1全部 2新增 3新开业候选 4有电话 5开业候选', '1');
        const limit = await ask('条数', '30');
        const filters = { limit: Number(limit) || 30 };
        if (f === '2') filters.newOnly = true;
        else if (f === '3') filters.newOpeningOnly = true;
        else if (f === '4') filters.hasPhone = true;
        else if (f === '5') filters.openingOnly = true;
        printLeadList(await store.listLeads(filters));
      } else if (choice === '5') {
        const f = await ask('筛选 1全部 2新增 3新开业候选 4有电话', '1');
        const opts = { limit: 50000 };
        if (f === '2') opts.newOnly = true;
        else if (f === '3') opts.newOpeningOnly = true;
        else if (f === '4') opts.hasPhone = true;
        await doExport(store, path.join(dataDir, 'exports'), opts);
      } else if (choice === '6') {
        console.log(formatStats(await store.getStats()));
        const runs = await store.listRuns(8);
        if (runs.length) {
          console.log('最近轮次：');
          runs.forEach((r) => console.log(`  ${r.runId} | ${r.source} | ${r.mode} | ${r.status} | ${r.startedAt} | ${JSON.stringify(r.stats)}`));
        }
      } else if (choice === '7') {
        province = await ask('默认省份', province);
        city = await ask('默认城市', city);
        cfg.defaultProvince = province;
        cfg.defaultCity = city;
        saveConfig(cfg);
        console.log(`已设置：${province || '-'} ${city || '-'}`);
      } else if (choice === '8') {
        printHelp();
      } else if (choice === '9') {
        const provider = await ask('回查来源（source,nominatim,amap,baidu）', 'source,nominatim,amap,baidu');
        const limit = await ask('最多回查多少条缺电话线索', '20');
        const force = /^(y|yes|是)$/i.test(await ask('已有电话的也回查吗', 'n'));
        await runEnrich({ provider, limit, force }, { store, dataDir, cfg });
      } else if (choice === '10') {
        const src = await ask('每轮来源（默认 news,osm；可加 amap,ctrip,boss,fliggy,dianping）', 'news,osm');
        const p = await ask('省份（留空按默认；全国填“全国”）', province);
        const c = await ask('城市（留空不限制）', city);
        const every = await ask('每轮间隔（分钟）', '60');
        const cycles = await ask('共运行几轮（0=常驻，Ctrl+C 停止）', '0');
        const baseline = /^(y|yes|是)$/i.test(await ask('是否记为基线', 'n'));
        await runMonitor({ source: src, province: p, city: c, every, cycles, baseline }, { store, dataDir, cfg });
      } else if (choice === '11') {
        const src = await ask('每轮来源（默认 news,osm；可加 amap,ctrip,boss,fliggy,dianping）', 'news,osm');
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
      } else if (choice === '12') {
        const r = stopMonitor({ dataDir });
        console.log(r.stopped ? `已停止后台监控（pid=${r.pid}）` : '后台监控没有在运行。');
      } else if (choice === '13') {
        printMonitorStatus(dataDir);
      } else if (choice === '14') {
        if (!dialogEnabled()) {
          console.log('当前环境未启用弹窗（非 Windows 或 LEADS_NO_DIALOG=1）；请直接编辑 config/leads.json 或设置环境变量。');
        } else {
          const patch = configureWithDialogs(cfg);
          console.log(`配置向导结束：${Object.keys(patch).length ? `已更新 ${Object.keys(patch).join(', ')}` : '未修改'}`);
          console.log(`配置文件：${CONFIG_PATH}`);
        }
      } else if (choice === '15') {
        const src = (await ask('选择平台：1 BOSS 直聘  2 飞猪  3 大众点评', '1')).trim().toLowerCase();
        const map = { '1': 'boss', '2': 'fliggy', '3': 'dianping', boss: 'boss', fliggy: 'fliggy', dianping: 'dianping' };
        const platform = map[src];
        if (!platform) { console.log('未识别平台。'); continue; }
        const info = loginSourceInfo(platform);
        await runLogin(platform, {
          cfg, dataDir,
          wait: async () => { await ask(`完成 ${info.label} 登录并打开列表页后，按回车继续`); },
        });
      } else if (choice === '16') {
        const src = await ask('每轮来源（默认 news,osm；可加 amap,ctrip,boss,fliggy,dianping）', 'news,osm');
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
    } else if (cmd === 'login') {
      const source = opts._[1] || opts._[2] || '';
      if (!source) {
        console.error('用法：login <boss|fliggy|dianping|ctrip>');
        process.exitCode = 2;
      } else {
        // 面板可能在浏览器还没启动完时就点了「我已登录完成」：把提前到达的回车缓存下来，等真正需要时立即放行
        let linePending = false;
        const waiters = [];
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.on('line', () => {
          if (waiters.length) waiters.shift()();
          else linePending = true;
        });
        const waitForUser = () => {
          if (linePending) { linePending = false; return Promise.resolve(); }
          return new Promise((resolve) => waiters.push(resolve));
        };
        try {
          const info = loginSourceInfo(source);
          console.log(`完成 ${info.label} 登录并打开列表页后，在面板点「我已登录完成」继续`);
          try {
            await runLogin(source, {
              cfg, dataDir, city: opts.city || '',
              wait: waitForUser,
            });
          } catch (e) {
            console.error('登录失败：' + (e && e.message ? e.message : e));
            process.exitCode = 1;
          }
        } finally {
          rl.close();
        }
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
    } else if (cmd === 'run-ctrip') {
      const res = await runCollect({ ...opts, source: 'ctrip' }, { store, dataDir, cfg });
      if (opts.json) console.log(JSON.stringify(res, null, 2));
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
