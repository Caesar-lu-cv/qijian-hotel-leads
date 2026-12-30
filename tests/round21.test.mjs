import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createStore, ingestObservation } from '../src/leads/store.mjs';
import {
  sourceCursorKey, pageAdvance, advanceAfterFailure, resolveStepBudget, DEFAULT_STEPS,
} from '../src/leads/cursor.mjs';
import { collectFliggy } from '../src/leads/sources/fliggy.mjs';
import { collectDianping } from '../src/leads/sources/dianping.mjs';
import { collectBoss } from '../src/leads/sources/boss.mjs';
import { collectAmap } from '../src/leads/sources/amap.mjs';
import { collectNews } from '../src/leads/sources/news.mjs';
import { collectOsm, splitBboxTiles } from '../src/leads/sources/osm.mjs';
import { buildCtripArgs } from '../src/leads/sources/ctrip.mjs';
import { pageHarvestSlice } from '../src/ctrip/api_v2.mjs';
import { createCtripPageAccumulator } from '../src/ctrip/list_business.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = new Date('2026-12-20T05:00:00Z');
const tmpDir = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `qj-${label}-`));

test('S01: 游标推进/被拦跳页/每轮推进量解析', () => {
  // 正常推进
  const n = pageAdvance({ startPage: 1, startRound: 1, lastPage: 10, totalPage: 25 });
  assert.equal(n.page, 11);
  assert.equal(n.round, 1);
  assert.equal(n.wrapped, false);
  // 翻到底回绕
  const w = pageAdvance({ startPage: 1, startRound: 1, lastPage: 25, totalPage: 25, exhausted: true });
  assert.equal(w.page, 1);
  assert.equal(w.round, 2);
  assert.equal(w.wrapped, true);
  // 被拦页重试计数
  const b1 = pageAdvance({ startPage: 1, startRound: 1, lastPage: 1, totalPage: 25, blocked: 2, prev: null });
  assert.equal(b1.page, 2);
  assert.equal(b1.stuckPage, 2);
  assert.equal(b1.stuckCount, 1);
  const b2 = pageAdvance({ startPage: 2, startRound: 1, lastPage: 1, totalPage: 25, blocked: 2, prev: b1 });
  assert.equal(b2.page, 2);
  assert.equal(b2.stuckCount, 2);
  // 同一页连续被拦 2 次后（第三次）跳过该页继续推进
  const b3 = pageAdvance({ startPage: 2, startRound: 1, lastPage: 1, totalPage: 25, blocked: 2, prev: b2 });
  assert.equal(b3.page, 3);
  assert.equal(b3.skipped, true);
  assert.equal(b3.skippedPage, 2);
  assert.equal(b3.stuckPage, undefined);

  // 整轮失败（collector 直接抛错）时游标仍能计数/跳过
  const f1 = advanceAfterFailure({ page: 5, round: 1 });
  assert.equal(f1.page, 5);
  assert.equal(f1.stuckCount, 1);
  const f2 = advanceAfterFailure(f1);
  assert.equal(f2.page, 5);
  assert.equal(f2.stuckCount, 2);
  const f3 = advanceAfterFailure(f2);
  assert.equal(f3.page, 6);
  assert.equal(f3.skipped, true);
  // 索引型（关键词/查询词/分片）
  const k1 = advanceAfterFailure({ keywordIndex: 0, page: 3, round: 1, totalKeywords: 2 });
  assert.equal(k1.keywordIndex, 0);
  assert.equal(k1.page, 3);
  assert.equal(k1.stuckCount, 1);
  const k2 = advanceAfterFailure(k1, { maxStuckRetries: 0 });
  assert.equal(k2.keywordIndex, 1, '跳过失败关键词');
  assert.equal(k2.page, 1);
  assert.equal(k2.skipped, true);
  const k3 = advanceAfterFailure({ queryIndex: 2, round: 1, totalQueries: 3 }, { maxStuckRetries: 0 });
  assert.equal(k3.queryIndex, 0);
  assert.equal(k3.round, 2, '轮完一圈进入下一轮');

  // 每轮推进量：默认 0=一次把当前维度跑完整（飞猪整表/点评·BOSS·高德整关键词/携程整排序矩阵）；显式覆盖仍生效
  assert.equal(DEFAULT_STEPS.fliggy, 0);
  assert.equal(resolveStepBudget('fliggy', {}), 0);
  assert.equal(resolveStepBudget('dianping', {}), 0);
  assert.equal(resolveStepBudget('boss', {}), 0);
  assert.equal(resolveStepBudget('amap', {}), 0);
  assert.equal(resolveStepBudget('ctrip', {}), 0);
  assert.equal(resolveStepBudget('news', {}), 0, '新闻默认一次查完全部查询词');
  assert.equal(resolveStepBudget('osm', {}), 0, 'OSM 默认一次跑完全部片区');
  assert.equal(resolveStepBudget('fliggy', { opts: { pages: 2 } }), 0, 'opts.pages 由 CLI 优先处理');
  assert.equal(resolveStepBudget('fliggy', { opts: { 'step-pages': 3 } }), 3);
  assert.equal(resolveStepBudget('boss', { opts: { step: 0 } }), 0);
  assert.equal(resolveStepBudget('news', { opts: { 'step-queries': 2 } }), 2);
  assert.equal(resolveStepBudget('osm', { opts: { 'step-shards': 3 } }), 3);
  assert.equal(resolveStepBudget('ctrip', { opts: { 'step-slices': 6 } }), 6);
  assert.equal(resolveStepBudget('amap', { cfg: { cursorSteps: { amap: 7 } } }), 7);
});

test('S02: 飞猪显式 --step-pages 10 按段推进——第二次从第 11 页继续拿新酒店，翻到底后回绕', async () => {
  const TOTAL = 25;
  const fetched = [];
  const hotel = (id) => ({ shid: id, name: '飞猪推进酒店' + id, address: '郑州市', cityName: '郑州市', level: { star: '3' } });
  const fetchImpl = async (url) => {
    const page = Number(new URL(url).searchParams.get('currentPage'));
    fetched.push(page);
    return {
      ok: true, status: 200, url: String(url), headers: new Headers(),
      text: async () => JSON.stringify({
        code: 200, total: TOTAL, query: { pageSize: 1, totalPage: TOTAL, currentPage: page },
        hotelList: [hotel(page)],
      }),
    };
  };
  const base = { city: '郑州', province: '河南', url: '', cookie: 'c', fetchImpl, now: NOW, log: () => {}, pageDelayMs: 0 };
  const step = 10;

  const r1 = await collectFliggy({ ...base, pages: step, cursor: null });
  assert.equal(r1.length, 10);
  assert.equal(fetched[0], 1);
  assert.equal(fetched[9], 10);
  assert.equal(r1.nextCursor.page, 11);

  const r2 = await collectFliggy({ ...base, pages: step, cursor: r1.nextCursor });
  assert.equal(r2.length, 10);
  assert.deepEqual(fetched.slice(10), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  assert.equal(r2.nextCursor.page, 21);
  assert.ok(r2.every((o) => !r1.some((x) => x.sourceItemId === o.sourceItemId)), '第二次结果是新增延伸的，不重复第一次');

  const r3 = await collectFliggy({ ...base, pages: step, cursor: r2.nextCursor });
  assert.deepEqual(fetched.slice(20), [21, 22, 23, 24, 25]);
  assert.equal(r3.nextCursor.page, 1, '翻到底回绕');
  assert.equal(r3.nextCursor.round, 2);
  assert.equal(r3.nextCursor.exhausted, true);
});

test('S03: 飞猪被拦页：游标停在被拦页并计重试次数；通过 CLI 真实路径连续失败后自动跳过该页推进', async () => {
  const hotel = (id) => ({ shid: id, name: '飞猪被拦酒店' + id, address: '郑州市', cityName: '郑州市' });
  const fetchImpl = async (url) => {
    const page = Number(new URL(url).searchParams.get('currentPage'));
    if (page === 3) return { ok: true, status: 200, url: String(url), headers: new Headers(), text: async () => '<html>punish 验证码拦截</html>' };
    return {
      ok: true, status: 200, url: String(url), headers: new Headers(),
      text: async () => JSON.stringify({ code: 200, total: 5, query: { pageSize: 1, totalPage: 5, currentPage: page }, hotelList: [hotel(page)] }),
    };
  };
  const base = { city: '郑州', province: '河南', url: '', cookie: 'c', fetchImpl, now: NOW, log: () => {}, pageDelayMs: 0 };
  const r1 = await collectFliggy({ ...base, pages: 10, cursor: null });
  assert.deepEqual(r1.map((o) => o.sourceItemId), ['fliggy:1', 'fliggy:2']);
  assert.ok(r1.partialFailure);
  assert.equal(r1.nextCursor.page, 3);
  assert.equal(r1.nextCursor.stuckPage, 3);
  assert.equal(r1.nextCursor.stuckCount, 1);

  // —— 通过真实 CLI 路径验证：本地 HTTP 服务永远返回登录墙，预置游标 page=3，
  //    连续 3 次运行后游标从 3 跳过到 4（不会永远卡在同一页）
  const dir = tmpDir('cli-skip');
  const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end('<html><body>请登录 安全验证</body></html>'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/list`;
  const cfg = path.join(dir, 'leads.json');
  fs.writeFileSync(cfg, JSON.stringify({ defaultProvince: '河南', defaultCity: '郑州', fliggyUrl: url }), 'utf8');
  const store = await createStore({ dataDir: dir });
  // 游标 key 只按「渠道+城市+省份」记（不拼列表网址）
  const key = sourceCursorKey('fliggy', { city: '郑州', province: '河南' });
  await store.setCursor(key, { version: 1, page: 3, round: 1, updatedAt: NOW.toISOString() });
  await store.close();
  const runCliOnce = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [
      path.join(ROOT, 'src', 'leads-cli.mjs'), 'collect', '--data-dir', dir, '--source', 'fliggy',
      '--province', '河南', '--city', '郑州', '--fliggy-url', url, '--no-export',
    ], { cwd: dir, windowsHide: true, env: { ...process.env, LEADS_NO_DIALOG: '1', QJ_CONFIG: cfg, QJ_DESKTOP: '1' } });
    let out = '';
    child.stdout.on('data', (b) => { out += b; });
    child.stderr.on('data', (b) => { out += b; });
    child.on('close', () => resolve(out));
  });
  try {
    const o1 = await runCliOnce();
    assert.match(o1, /续爬：第 3 页起/);
    let s = await createStore({ dataDir: dir });
    let cur = await s.getCursor(key);
    assert.equal(cur.page, 3, '第一次失败仍停在第 3 页');
    assert.equal(cur.stuckCount, 1);
    await s.close();

    await runCliOnce();
    s = await createStore({ dataDir: dir });
    cur = await s.getCursor(key);
    assert.equal(cur.page, 3);
    assert.equal(cur.stuckCount, 2);
    await s.close();

    const o3 = await runCliOnce();
    assert.match(o3, /跳过.*第 3 页/);
    s = await createStore({ dataDir: dir });
    cur = await s.getCursor(key);
    assert.equal(cur.page, 4, '同一页连续失败 3 次后跳过，游标推进到第 4 页');
    assert.equal(cur.skipped, true);
    assert.equal(cur.skippedPage, 3);
    await s.close();
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S04: 大众点评按每轮推进量跨轮次推进（第 1 页 → 第 2 页 → 第 3 页 → 无下一页回绕）', async () => {
  const card = (id, name) => `<li><div class="pic"><a data-shopid="${id}" href="https://www.dianping.com/shop/${id}"><img title="${name}"></a></div><div class="txt"><h4>${name}</h4><a data-click-name="shop_tag_region_click"><span class="tag">二七广场</span></a></div></li>`;
  const html = (cards, hasNext) => `<html><div class="shop-list"><ul>${cards.join('')}</ul></div>${hasNext ? '<a href="/search/keyword/160/0_x/p3" class="next">下一页</a>' : ''}</html>`;
  const reply = (body, url) => ({ ok: true, status: 200, url, headers: new Headers(), text: async () => body });
  const pagesSeen = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u === 'https://www.dianping.com/zhengzhou') return reply("<script>window._DP_HeaderData = {'cityId':'160'};</script>", u);
    const m = u.match(/\/p(\d+)$/);
    const page = m ? Number(m[1]) : 1;
    pagesSeen.push(page);
    if (page === 1) return reply(html([card('d1', '点评一页酒店')], true), u);
    if (page === 2) return reply(html([card('d2', '点评二页酒店')], true), u);
    return reply(html([card('d3', '点评三页酒店')], false), u);
  };
  const base = { city: '郑州', province: '河南', url: '', cookie: 'dper=x', fetchImpl, now: NOW, log: () => {}, pageDelayMs: 0 };
  const r1 = await collectDianping({ ...base, pages: 1, cursor: null });
  assert.deepEqual(r1.map((o) => o.sourceItemId), ['dianping:d1']);
  assert.equal(r1.nextCursor.page, 2);
  const r2 = await collectDianping({ ...base, pages: 1, cursor: r1.nextCursor });
  assert.deepEqual(r2.map((o) => o.sourceItemId), ['dianping:d2']);
  assert.equal(r2.nextCursor.page, 3);
  assert.deepEqual(pagesSeen, [1, 2], '第二轮直接请求第 2 页，不重抓第 1 页');
  const r3 = await collectDianping({ ...base, pages: 1, cursor: r2.nextCursor });
  assert.deepEqual(r3.map((o) => o.sourceItemId), ['dianping:d3']);
  assert.equal(r3.nextCursor.page, 1);
  assert.equal(r3.nextCursor.round, 2);
  assert.equal(r3.nextCursor.exhausted, true);
});

test('S05: BOSS 每轮 2 页推进：第 1-2 页 → 第 3 页（末页不足 30 条）→ 回绕', async () => {
  const jobs = (start, n) => Array.from({ length: n }, (_, i) => ({
    encryptJobId: 'job' + (start + i), brandName: '测试酒店' + (start + i), jobName: '前台',
    brandIndustry: '酒店', areaDistrict: '金水区', cityName: '郑州', salaryDesc: '4k',
  }));
  const data = { 1: jobs(0, 30), 2: jobs(30, 30), 3: jobs(60, 5) };
  const pagesSeen = [];
  const fetchImpl = async (url) => {
    const page = Number(new URL(url).searchParams.get('page'));
    pagesSeen.push(page);
    return { ok: true, status: 200, url: String(url), headers: new Headers(), text: async () => JSON.stringify({ code: 0, zpData: { jobList: data[page] || [] } }) };
  };
  const base = { city: '郑州', province: '河南', cityCode: '101180100', cookie: 'c', fetchImpl, now: NOW, log: () => {}, pageDelayMs: 0 };
  const r1 = await collectBoss({ ...base, pages: 2, cursor: null });
  assert.equal(r1.length, 60);
  assert.equal(r1.nextCursor.page, 3);
  const r2 = await collectBoss({ ...base, pages: 2, cursor: r1.nextCursor });
  assert.deepEqual(pagesSeen, [1, 2, 3]);
  assert.equal(r2.length, 5);
  assert.ok(r2.every((o) => !r1.some((x) => x.sourceItemId === o.sourceItemId)));
  assert.equal(r2.nextCursor.page, 1);
  assert.equal(r2.nextCursor.round, 2);
});

test('S06: 高德一次把所有关键词全部翻完（页数不限）→ 全城全量，跑完才回绕进入下一轮', async () => {
  const pois = (prefix, n) => Array.from({ length: n }, (_, i) => ({
    id: prefix + i, name: '高德推进酒店' + prefix + i, cityname: '郑州市', pname: '河南省',
    adname: '金水区', address: '测试路', tel: '0371-12345678', location: '113.6,34.7', type: '住宿服务;酒店',
  }));
  const table = { '酒店:1': pois('A', 25), '酒店:2': pois('B', 5), '宾馆:1': pois('C', 5) };
  const calls = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const kw = u.searchParams.get('keywords');
    const page = Number(u.searchParams.get('page'));
    calls.push(`${kw}:${page}`);
    return { ok: true, status: 200, json: async () => ({ status: '1', pois: table[`${kw}:${page}`] || [] }) };
  };
  const base = { city: '郑州', province: '河南', keywords: ['酒店', '宾馆'], key: 'k', fetchImpl, now: NOW, log: () => {} };
  // 默认 pages=0（不限页）：一次把全部关键词都翻到底（酒店 2 页 + 宾馆 1 页 = 全城全量），跑完才回绕进入下一轮
  const r1 = await collectAmap({ ...base, pages: 0, cursor: null });
  assert.deepEqual(calls, ['酒店:1', '酒店:2', '宾馆:1'], '一次点击把「酒店」「宾馆」全部关键词都跑完');
  assert.equal(r1.length, 35);
  assert.equal(r1.nextCursor.keywordIndex, 0);
  assert.equal(r1.nextCursor.page, 1);
  assert.equal(r1.nextCursor.totalKeywords, 2);
  assert.equal(r1.nextCursor.round, 2, '全城全量跑完 → 进入下一轮');
  assert.equal(r1.nextCursor.wrapped, true);
  // 第二次点开始（下一轮）：从第 1 个关键词重新核对
  const r2 = await collectAmap({ ...base, pages: 0, cursor: r1.nextCursor });
  assert.deepEqual(calls.slice(3), ['酒店:1', '酒店:2', '宾馆:1']);
  assert.equal(r2.length, 35);
  assert.equal(r2.nextCursor.round, 3);
  // 显式限页（--pages 1）恢复按页截断
  const p1 = await collectAmap({ ...base, pages: 1, cursor: null });
  assert.equal(p1.length, 25);
  assert.equal(p1.nextCursor.keywordIndex, 0);
  assert.equal(p1.nextCursor.page, 2);
});

test('S07: 新闻每轮只查 1 个查询词并轮换推进（依次查完全部内置查询词后回绕）', async () => {
  const xml = `<rss><channel><item><title>郑州测试酒店正式开业</title><link>https://example.com/n/1</link><pubDate>Sat, 19 Dec 2026 08:00:00 GMT</pubDate><description>郑州开业</description></item></channel></rss>`;
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(new URL(url).searchParams.get('q'));
    return { ok: true, status: 200, text: async () => xml };
  };
  const base = { city: '郑州', province: '河南', now: NOW, log: () => {}, fetchImpl, maxQueries: 1 };
  const r1 = await collectNews({ ...base, cursor: null });
  assert.equal(asked.length, 1);
  assert.equal(asked[0], '郑州 酒店 新开业');
  assert.equal(r1.nextCursor.queryIndex, 1);
  const r2 = await collectNews({ ...base, cursor: r1.nextCursor });
  assert.equal(asked[1], '郑州 酒店 试营业');
  assert.equal(r2.nextCursor.queryIndex, 2);
  // 依次把内置的其余查询词查完，查满一圈才回绕到第 1 个词并 round+1
  let cur = r2.nextCursor;
  let n = 2;
  for (;;) {
    const r = await collectNews({ ...base, cursor: cur });
    n += 1;
    if (r.nextCursor.wrapped) {
      assert.equal(r.nextCursor.queryIndex, 0);
      assert.equal(r.nextCursor.round, 2);
      cur = r.nextCursor;
      break;
    }
    assert.equal(r.nextCursor.round, 1);
    cur = r.nextCursor;
  }
  assert.equal(n, r1.nextCursor.totalQueries || n, '查满内置查询词总数才回绕');
  assert.ok(n >= 6, '内置查询词已扩展（不是 3 个词一轮就回绕）');
  assert.equal(new Set(asked.slice(0, n)).size, n, '一圈内每个查询词都不同');
  const r4 = await collectNews({ ...base, cursor: cur });
  assert.equal(asked[n], '郑州 酒店 新开业');
  assert.equal(r4.nextCursor.queryIndex, 1);
  assert.equal(r4.nextCursor.round, 2);
});

test('S08: OSM 城市边界框切 3×3 片区按游标轮转推进（每轮 1 片，9 片后回绕）', async () => {
  const tiles = splitBboxTiles({ south: 34, west: 113, north: 35, east: 114 });
  assert.equal(tiles.length, 9);
  assert.ok(Math.abs(tiles[0].south - 34) < 1e-9 && Math.abs(tiles[0].west - 113) < 1e-9);
  assert.ok(Math.abs(tiles[0].north - 34 - 1 / 3) < 1e-9 && Math.abs(tiles[0].east - 113 - 1 / 3) < 1e-9);
  assert.ok(Math.abs(tiles[8].north - 35) < 1e-9 && Math.abs(tiles[8].east - 114) < 1e-9);

  const overpassCalls = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('nominatim')) {
      return { ok: true, status: 200, json: async () => [{ display_name: '郑州', lat: '34.75', lon: '113.65', boundingbox: ['34', '35', '114', '113'] }] };
    }
    const body = decodeURIComponent(String((init && init.body) || ''));
    overpassCalls.push(body);
    const m = body.match(/\(([\d.]+),([\d.]+),([\d.]+),([\d.]+)\)/);
    const key = m ? m[1] + ',' + m[2] : 'x';
    const el = { type: 'node', id: key.replace(/\./g, ''), lat: 34.6, lon: 113.6, tags: { name: 'OSM酒店' + overpassCalls.length, tourism: 'hotel' } };
    return { ok: true, status: 200, text: async () => JSON.stringify({ elements: [el] }) };
  };
  const base = { city: '郑州', province: '河南', maxTiles: 1, shardDelayMs: 0, fetchImpl, now: NOW, log: () => {} };
  const r1 = await collectOsm({ ...base, cursor: null });
  assert.equal(r1.length, 1);
  assert.equal(r1.nextCursor.tileIndex, 1);
  let cur = r1.nextCursor;
  const seenIds = new Set(r1.map((o) => o.sourceItemId));
  for (let i = 2; i <= 9; i++) {
    const r = await collectOsm({ ...base, cursor: cur });
    assert.equal(r.length, 1);
    assert.ok(r.every((o) => !seenIds.has(o.sourceItemId)), '每次片区结果是新的');
    r.forEach((o) => seenIds.add(o.sourceItemId));
    cur = r.nextCursor;
    if (i < 9) assert.equal(cur.tileIndex, i);
  }
  assert.equal(cur.tileIndex, 0);
  assert.equal(cur.round, 2);
  assert.equal(cur.wrapped, true);
  assert.equal(overpassCalls.length, 9);
  assert.equal(new Set(overpassCalls).size, 9, '9 个片区每次查的 bbox 都不同');
});

test('S09: 携程每轮切片推进量参数/断点续采/dry-mode 输出，以及切片内页游标 startPage/nextPage', async () => {
  const args = buildCtripArgs({ cityId: '1', stepSlices: 4, maxPages: 10 }, path.join(os.tmpdir(), 'ctrip-out'));
  const i = args.indexOf('--step-slices');
  assert.ok(i >= 0, '透传 --step-slices');
  assert.equal(args[i + 1], '4');
  const j = args.indexOf('--max-pages');
  assert.equal(args[j + 1], '10');

  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  const pagesSeen = [];
  try {
    globalThis.window = { signature: () => 'tok', __wpay: '', __createCtripPageAccumulator: createCtripPageAccumulator };
    const hotel = (id) => ({ hotelInfo: { summary: { hotelId: id }, nameInfo: { name: '携程推进酒店' + id }, positionInfo: { cityId: 1, cityName: '郑州' }, priceInfo: { price: 300 } } });
    globalThis.fetch = async (_url, init) => {
      const p = JSON.parse(init.body).paging.pageIndex;
      pagesSeen.push(p);
      if (p <= 3) return { status: 200, text: async () => JSON.stringify({ data: { hotelList: [hotel(String(100 + p))] } }) };
      return { status: 200, text: async () => JSON.stringify({ data: { hotelList: [] } }) };
    };
    const base = { sort: 1, star: 5, typeTag: 'TAG_495', newOnly: false, geo: { cityId: 1 }, checkIn: '2026-12-20', checkOut: '2026-12-21', pageSize: 25, pageDelay: 0 };
    const r1 = await pageHarvestSlice({ ...base, maxPages: 2, startPage: 1 });
    assert.deepEqual(r1.rows.map((x) => x.id), ['101', '102']);
    assert.equal(r1.nextPage, 3);
    assert.equal(r1.complete, false);
    const r2 = await pageHarvestSlice({ ...base, maxPages: 2, startPage: r1.nextPage });
    assert.deepEqual(pagesSeen, [1, 2, 3, 4]);
    assert.deepEqual(r2.rows.map((x) => x.id), ['103']);
    assert.equal(r2.complete, true);
    assert.equal(r2.nextPage, 1, '切片翻到底后下一页回绕到第 1 页');
  } finally {
    globalThis.window = prevWindow;
    globalThis.fetch = prevFetch;
  }

  const dir = tmpDir('ctrip-dry');
  try {
    const engine = path.join(ROOT, 'src', 'ctrip', 'api_v2.mjs');
    const stateFile = path.join(dir, 'ctrip', 'state.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const runDry = () => spawnSync(process.execPath, [
      engine, '--city-ids', '1', '--types', 'TAG_495', '--stars', '5', '--sorts', '1',
      '--step-slices', '4', '--dry-mode', '--no-net-env',
      '--state-out', stateFile,
      '--rows-out', path.join(dir, 'rows.jsonl'),
      '--details-out', path.join(dir, 'details.jsonl'),
      '--unique-out', path.join(dir, 'unique.jsonl'),
      '--log', path.join(dir, 'engine.log'),
    ], { cwd: dir, encoding: 'utf8', windowsHide: true });
    fs.writeFileSync(stateFile, JSON.stringify({
      finished: false, rows: 10, doneSlices: ['TAG_495|1|5'],
      coverage: { slices: [{ key: 'TAG_495|1|5', complete: true }] },
      sliceNextPage: { 'ALL|1|4': 3 },
    }), 'utf8');
    const interrupted = runDry();
    assert.equal(interrupted.status, 0, interrupted.stderr);
    assert.match(interrupted.stdout, /中断续采（跳过已完成切片）/, '上次没跑完 → 自动续采，不再从第 1 个切片重来');
    fs.writeFileSync(stateFile, JSON.stringify({ finished: true, finishedAt: '2026-12-20T00:00:00.000Z', doneSlices: ['TAG_495|1|5'] }), 'utf8');
    const fresh = runDry();
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.match(fresh.stdout, /新一轮采集（不跳过任何切片）/, '整份矩阵跑完后回绕，从第 1 个切片开始新一轮');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S10: 游标存进现有线索库并跨重启保留；续爬两轮入库只把新页里的新线索记为新增', async () => {
  const dir = tmpDir('store-cursor');
  try {
    let store = await createStore({ dataDir: dir });
    const key = sourceCursorKey('fliggy', { city: '郑州', url: 'https://www.fliggy.com/jiudian/' });
    assert.equal(await store.getCursor(key), null);
    await store.setCursor(key, { version: 1, page: 11, round: 1 });
    await store.close();
    store = await createStore({ dataDir: dir });
    const back = await store.getCursor(key);
    assert.equal(back.page, 11);

    const obs = (id, name) => ({ source: 'fliggy', sourceItemId: `fliggy:${id}`, name, city: '郑州', province: '河南', address: '测试路' + id });
    let created1 = 0;
    for (const o of [obs(1, '郑州续爬甲酒店'), obs(2, '郑州续爬乙酒店')]) {
      if ((await ingestObservation(store, o, { runId: 'r1', now: NOW.toISOString() })).created) created1 += 1;
    }
    let created2 = 0;
    for (const o of [obs(2, '郑州续爬乙酒店'), obs(3, '郑州续爬丙酒店')]) {
      if ((await ingestObservation(store, o, { runId: 'r2', now: NOW.toISOString() })).created) created2 += 1;
    }
    assert.equal(created1, 2);
    assert.equal(created2, 1, '重复的仍被本地去重挡住，只有新页里的新酒店算新增');
    const r2 = await store.listRunNewLeads('r2');
    assert.deepEqual(r2.map((l) => l.name), ['郑州续爬丙酒店']);
    await store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
