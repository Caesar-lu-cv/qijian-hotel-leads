import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanText } from '../normalize.mjs';
import { recordsToObservations } from '../import.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ENGINE = path.join(ROOT, 'src', 'ctrip', 'api_v2.mjs');

export function buildCtripArgs(options = {}, outDir) {
  const o = options;
  const args = [ENGINE];
  const add = (flag, val) => { if (val !== undefined && val !== null && val !== '') args.push(flag, String(val)); };
  add('--city-ids', o.cityId || o.cityIds);
  add('--province-id', o.provinceId);
  add('--url', o.url || o.ctripUrl);
  add('--province-url', o.provinceUrl);
  add('--area', o.area);
  add('--city-config', o.cityConfig?path.resolve(ROOT,o.cityConfig):path.join(ROOT,'config','hn_cities.json'));
  add('--checkin', o.checkin);
  add('--checkout', o.checkout);
  add('--types', o.types);
  add('--stars', o.stars);
  add('--sorts', o.sorts);
  add('--max-pages', o.maxPages);
  add('--max-hotels', o.maxHotels);
  add('--max-slices', o.maxSlices);
  add('--step-slices', o.stepSlices);
  add('--fail-threshold', o.failThreshold);
  add('--max-rotations', o.maxRotations);
  add('--chrome', o.chrome);
  add('--profile', o.profile);
  add('--cdp-url', o.cdpUrl);
  add('--rows-out', path.join(outDir, 'ctrip_rows.jsonl'));
  add('--details-out', path.join(outDir, 'ctrip_details.jsonl'));
  add('--unique-out', path.join(outDir, 'ctrip_unique.jsonl'));
  // 断点/续爬状态：调用方传 stateOut 时用跨轮次持久的路径（默认仍放本轮输出目录，兼容旧调用）
  add('--state-out', o.stateOut || path.join(outDir, 'ctrip_state.json'));
  add('--log', path.join(outDir, 'ctrip.log'));
  add('--cookie-out', path.join(outDir, 'ctrip_cookie.txt'));
  if (o.noDetails) args.push('--no-details');
  if (o.newOnly) args.push('--new-only');
  return args;
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8').trim();
  if (!text) return [];
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    try { out.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
  }
  return out;
}

export function ctripRecordsFromDir(outDir) {
  const rows = readJsonl(path.join(outDir, 'ctrip_rows.jsonl'));
  const details = readJsonl(path.join(outDir, 'ctrip_details.jsonl'));
  const byId = new Map(details.map((d) => [String(d.id ?? ''), d]));
  return rows.map((r) => {
    const d = byId.get(String(r.id ?? '')) || {};
    return {
      id: r.id ?? d.id,
      name: r.name || d.name,
      city: r.cityName || d.cityName || '',
      province: r.provinceName || d.provinceName || '',
      address: d.address || r.address || '',
      phone: d.phone || r.phone || '',
      openTime: d.openTime || r.openTime || '',
      star: r.star ?? d.star,
      score: r.score ?? d.score,
      comments: r.comments ?? d.comments,
      price: r.price ?? d.price,
      status: r.status ?? d.status,
      snippet: d.meta || '',
    };
  });
}

export function runCtrip(options = {}, { outDir, timeoutMs = 0, now = new Date(), log = () => {} } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const args = buildCtripArgs(options, outDir);
  const cmd = `"${process.execPath}" "${ENGINE}" ...`;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    // 已保存的携程登录态通过环境变量传给引擎（不放进命令行参数，避免出现在进程列表/环境快照里）
    const cookie = String(options.cookie || options.ctripCookie || process.env.CTRIP_COOKIE || '');
    const child = spawn(process.execPath, args, {
      cwd: path.resolve(outDir), windowsHide: true,
      env: { ...process.env, CTRIP_COOKIE: cookie },
    });
    const onData = (buf) => {
      const s = buf.toString('utf8');
      stdout += s;
      if (stdout.length > 20000) stdout = stdout.slice(-20000);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (b) => { stderr += b.toString('utf8'); if (stderr.length > 20000) stderr = stderr.slice(-20000); });
    // 默认不设总运行超时，一直跑到引擎自然退出；只有显式传入正数 timeoutMs 时才限时
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill(); } catch { /* ignore */ }
      }, timeoutMs);
    }
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      resolve({ ok: false, error: e.message, cmd, args, stdout, stderr: stderr + '\n' + e.message, timedOut, records: [], observations: [] });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      let records = [];
      try { records = ctripRecordsFromDir(outDir); } catch (e) { stderr += '\n读取结果失败：' + e.message; }
      // 引擎用登录态打开页面后会把平台刷新过的 Cookie 写回，这里回传给调用方保存
      try {
        const cookieFile = path.join(outDir, 'ctrip_cookie.txt');
        if (fs.existsSync(cookieFile)) {
          const fresh = fs.readFileSync(cookieFile, 'utf8').trim();
          const hasLogin = /(^|;\s*)(cticket|_udl)=/.test(fresh);
          if (fresh && hasLogin && fresh !== cookie && typeof options.onCookie === 'function') {
            try { options.onCookie(fresh); } catch { /* 保存失败不影响本轮结果 */ }
          }
        }
      } catch { /* 忽略 */ }
      const observations = recordsToObservations(records, { now, source: 'ctrip' });
      const partial = timedOut && records.length > 0;
      const ok = partial || (!timedOut && code === 0);
      // 同一次采集里多排序/多切片会反复出现同一家酒店：列表条数 ≠ 酒店数，这里把去重后家数一并打出来
      const uniqueHotels = new Set(records.map((r) => String((r && r.id) || '')).filter(Boolean)).size;
      log(`携程引擎退出码 ${code}，列表 ${records.length} 条（去重 ${uniqueHotels} 家酒店），转观察 ${observations.length} 条${timedOut ? (partial ? '（超时终止，已保留已落盘数据）' : '（超时终止，无已落盘数据）') : ''}`);
      resolve({
        ok, partial, exitCode: code, timedOut, cmd, args,
        stdout: stdout.slice(-4000), stderr: stderr.slice(-4000), records, observations,
        outputDir: outDir, rows: records.length,
      });
    });
  });
}

export async function collectCtrip(options = {}, { outDir, timeoutMs = 0, now = new Date(), log = () => {} } = {}) {
  return collectCtripWith(options, { outDir, timeoutMs, now, log });
}

export function splitCityIds(cityIds, size = 0) {
  const ids = Array.isArray(cityIds)
    ? cityIds.map((x) => String(x).trim()).filter(Boolean)
    : String(cityIds || '').split(',').map((x) => x.trim()).filter(Boolean);
  const n = Math.max(0, Number(size) || 0);
  if (!n || ids.length <= n) return ids.length ? [ids] : [];
  const chunks = [];
  for (let i = 0; i < ids.length; i += n) chunks.push(ids.slice(i, i + n));
  return chunks;
}

/**
 * 旧版（1.8.17 及以前）所有城市共用 stateDir/state.json；现在单范围用 state-city-<id>.json 等分文件。
 * 目标状态文件还不存在时，如果旧 state.json 里记录的切片属于同一批城市，就把它认领过来（复制后把旧文件改名归档），
 * 这样升级后继续跑同一个城市不会丢掉之前的断点/排序阶段。
 * @returns {string} 认领到的旧文件路径；没认领到返回 ''
 */
export function claimLegacyCtripState(stateDir, stateName, { cityIds = '', cityId = '' } = {}) {
  try {
    const dir = cleanText(stateDir || '');
    if (!dir) return '';
    const target = path.join(dir, stateName);
    const legacy = path.join(dir, 'state.json');
    if (fs.existsSync(target) || !fs.existsSync(legacy)) return '';
    let st = null;
    try { st = JSON.parse(fs.readFileSync(legacy, 'utf8')); } catch { return ''; }
    if (!st || typeof st !== 'object' || Array.isArray(st)) return '';
    const want = new Set(String(cityIds || cityId || '').split(',').map((x) => x.trim()).filter(Boolean));
    if (!want.size) return '';
    const keys = [
      ...(Array.isArray(st.doneSlices) ? st.doneSlices : []),
      ...Object.keys(st.sliceNextPage && typeof st.sliceNextPage === 'object' ? st.sliceNextPage : {}),
      ...((st.coverage && Array.isArray(st.coverage.slices)) ? st.coverage.slices.map((s) => s && s.key) : []),
    ].filter(Boolean).map(String);
    const got = new Set(keys.map((k) => k.split('|')[1]).filter(Boolean));
    if (!got.size) return '';
    for (const g of got) if (!want.has(g)) return '';   // 旧状态不是这个范围的城市 → 不认领，留给它的城市用
    fs.copyFileSync(legacy, target);
    try { fs.renameSync(legacy, legacy.replace(/\.json$/i, '.claimed.json')); } catch { /* 改名失败不影响已复制的进度 */ }
    return legacy;
  } catch { return ''; }
}

export async function collectCtripWith(options = {}, {
  outDir, timeoutMs = 0, now = new Date(), log = () => {}, runImpl = runCtrip,
} = {}) {
  const chunks = splitCityIds(options.cityIds, options.shardSize || 0);
  const multi = chunks.length > 1;
  // 续爬状态文件跨轮次持久化：stateDir 由调用方传入 dataDir/ctrip；不传时保持旧行为（放本轮 outDir）
  const stateDir = cleanText(options.stateDir || '');
  const withState = (opts, name) => (stateDir && !opts.stateOut
    ? { ...opts, stateOut: path.join(stateDir, name) }
    : opts);
  if (!multi) {
    // 单范围状态文件：按范围分文件（state-city-110.json 等），城市队列轮换时每城各记各的进度/排序阶段；
    // 旧版统一 state.json 里如果有同一城市的进度，认领过来继续（不丢老进度）
    const stateName = cleanText(options.stateName || '') || 'state.json';
    if (stateDir && stateName !== 'state.json') {
      const claimed = claimLegacyCtripState(stateDir, stateName, { cityIds: options.cityIds, cityId: options.cityId });
      if (claimed) log(`携程续采：沿用旧版状态文件里的进度（${path.basename(claimed)}）`);
    }
    const singleOpts = withState(options, stateName);
    const res = await runImpl(singleOpts, { outDir, timeoutMs, now, log });
    if (!res.ok) {
      const msg = res.timedOut ? `携程引擎超时（${Math.round(timeoutMs / 1000)}s）` : `携程引擎退出码 ${res.exitCode}`;
      const err = new Error(msg + (res.stderr ? '：' + cleanText(res.stderr).slice(-500) : ''));
      err.result = res;
      throw err;
    }
    if (res.partial) {
      res.observations.partialFailure = `携程引擎超时（${Math.round(timeoutMs / 1000)}s），已保留部分数据（列表 ${res.records ? res.records.length : 0} 条）`;
      res.observations.partial = true;
    }
    return res.observations;
  }
  const allObs = [];
  const failures = [];
  let success = 0;
  let partialShards = 0;
  for (let i = 0; i < chunks.length; i++) {
    const subDir = path.join(outDir, `shard_${String(i + 1).padStart(3, '0')}`);
    log(`携程全国分片 ${i + 1}/${chunks.length}：${chunks[i].length} 个城市`);
    // 每个分片独立的持久状态文件（按分片首个 cityId 命名，城市清单不变时文件名稳定）
    const shardOpts = withState(
      { ...options, cityIds: chunks[i].join(','), cityId: '' },
      `shard-${chunks[i][0] || (i + 1)}.json`,
    );
    const res = await runImpl(shardOpts, {
      outDir: subDir, timeoutMs, now, log,
    });
    if (res && res.ok) {
      success++;
      allObs.push(...(res.observations || []));
      if (res.partial) {
        partialShards++;
        log(`携程分片 ${i + 1}/${chunks.length} 超时，已保留部分数据：${res.records ? res.records.length : 0} 条`);
      } else {
        log(`携程分片 ${i + 1}/${chunks.length} 完成：${res.records ? res.records.length : 0} 条`);
      }
    } else {
      const msg = res?.timedOut ? `超时 ${Math.round(timeoutMs / 1000)}s` : `退出码 ${res?.exitCode ?? 'unknown'}`;
      failures.push({ shard: i + 1, error: msg });
      log(`携程分片 ${i + 1}/${chunks.length} 失败：${msg}`);
    }
  }
  if (!success) {
    const err = new Error(`携程全国分片全部失败（${failures.length} 个分片）：${failures.slice(0, 3).map((f) => `#${f.shard} ${f.error}`).join('；')}`);
    err.failures = failures;
    throw err;
  }
  allObs.shardErrors = failures;
  allObs.shards = chunks.length;
  allObs.shardsSucceeded = success;
  allObs.shardsPartial = partialShards;
  if (partialShards) allObs.partialFailure = `${partialShards} 个携程分片超时，已保留部分数据`;
  if (partialShards) allObs.partial = true;
  return allObs;
}
