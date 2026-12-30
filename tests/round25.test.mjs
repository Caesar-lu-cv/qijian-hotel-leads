import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pageHarvestSlice, sliceIsFinished, sliceKeyFor } from '../src/ctrip/api_v2.mjs';
import { createCtripPageAccumulator } from '../src/ctrip/list_business.mjs';
import { collectBoss } from '../src/leads/sources/boss.mjs';
import { collectDianping } from '../src/leads/sources/dianping.mjs';
import { collectFliggy } from '../src/leads/sources/fliggy.mjs';
import { collectOsm } from '../src/leads/sources/osm.mjs';
import { collectCtripWith, claimLegacyCtripState } from '../src/leads/sources/ctrip.mjs';
import { DEFAULT_STEPS, resolveStepBudget } from '../src/leads/cursor.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = new Date('2026-12-20T05:00:00Z');
const tmpDir = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `qj-${label}-`));
const rmDir = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 句柄延迟释放 */ } };

test('T01: 携程一次点击跑完全城（基础 类型×星级×排序1，撞 250 条上限自动按 类型→价格档→更细价格→排序 细分挖深尾），跑完才进入下一轮；旧版状态可续采', () => {
  const dir = tmpDir('t01-ctrip-full');
  try {
    const engine = path.join(ROOT, 'src', 'ctrip', 'api_v2.mjs');
    const stateFile = path.join(dir, 'state-city-110.json');
    const runDry = (extra = []) => spawnSync(process.execPath, [
      engine, '--city-ids', '110', '--types', 'all,TAG_495', '--stars', '54', '--sorts', '1,3,4',
      '--step-slices', '0', '--dry-mode', '--no-net-env',
      '--state-out', stateFile,
      '--rows-out', path.join(dir, 'rows.jsonl'),
      '--details-out', path.join(dir, 'details.jsonl'),
      '--unique-out', path.join(dir, 'unique.jsonl'),
      '--log', path.join(dir, 'engine.log'),
      ...extra,
    ], { cwd: dir, encoding: 'utf8', windowsHide: true });

    // 第 1 次：没有状态 → 第 1 轮；基础切片 = 2 类型 × 2 星级 × 排序1 = 4 片（其它排序留给撞上限后的自适应细分）
    const a = runDry();
    assert.equal(a.status, 0, a.stderr);
    assert.match(a.stdout, /切片总数：4 个（每城市 4 个）/);
    assert.match(a.stdout, /撞到服务端 250 条翻页上限的切片会自动按 住宿类型 → 价格档 → 其它排序/);
    assert.match(a.stdout, /新一轮采集（不跳过任何切片）/);
    const order = [...a.stdout.matchAll(/\]   - city110 \/ (\S+) \/ (\d)星 \/ 排序(\d)/g)].map((m) => m[3]);
    assert.deepEqual(order, ['1', '1', '1', '1'], '基础切片只跑排序 1');

    // 整轮跑完（finished）→ 下次再点 = 新一轮（round+1）
    fs.writeFileSync(stateFile, JSON.stringify({ finished: true, round: 1, doneSlices: ['ALL|110|5'] }), 'utf8');
    const b = runDry();
    assert.equal(b.status, 0, b.stderr);
    assert.match(b.stdout, /本轮：第 2 轮/);
    assert.match(b.stdout, /切片总数：4 个（每城市 4 个）/);
    assert.match(b.stdout, /新一轮采集（不跳过任何切片）/);

    // 旧版 1.8.19 状态（finished=false，已完成若干切片）→ 按第 1 轮续采，跳过已完成切片继续跑
    fs.writeFileSync(stateFile, JSON.stringify({
      finished: false, round: 1, rows: 32, doneSlices: ['ALL|110|5', 'ALL|110|5|s3'],
      coverage: { slices: [{ key: 'ALL|110|5', complete: true }] }, sliceNextPage: {},
    }), 'utf8');
    const d = runDry();
    assert.match(d.stdout, /中断续采（跳过已完成切片）/);
    assert.match(d.stdout, /第 1 轮/);
    assert.match(d.stdout, /将跳过的已完成切片：2 个/);

    // 默认参数（不给 --types/--stars/--sorts）→ 每城基础 5 片（5 星档 × 排序1）；--stars all → 不限星级
    const stateFile2 = path.join(dir, 'state-city-110-def.json');
    const runDef = (extra = []) => spawnSync(process.execPath, [
      engine, '--city-ids', '110', '--step-slices', '0', '--dry-mode', '--no-net-env',
      '--state-out', stateFile2,
      '--rows-out', path.join(dir, 'rows2.jsonl'), '--details-out', path.join(dir, 'details2.jsonl'),
      '--unique-out', path.join(dir, 'unique2.jsonl'), '--log', path.join(dir, 'engine2.log'), ...extra,
    ], { cwd: dir, encoding: 'utf8', windowsHide: true });
    const def = runDef();
    assert.equal(def.status, 0, def.stderr);
    assert.match(def.stdout, /切片总数：5 个（每城市 5 个）/, '默认类型=全部、排序1：基础 5 个星级档');
    const allStar = runDef(['--stars', 'all']);
    assert.match(allStar.stdout, /星级：不限\s+排序/, '--stars all = 不限星级');
    assert.match(allStar.stdout, /切片总数：1 个（每城市 1 个）/, '不限星级时基础只有 1 个切片');
  } finally {
    rmDir(dir);
  }
});

test('T02: 携程翻到服务端翻页上限（深页 200 + ResultId=201）按「翻到底」算切片完成，不再每轮卡在同一页重来', async () => {
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  const pagesSeen = [];
  try {
    globalThis.window = { signature: () => 'tok', __wpay: '', __createCtripPageAccumulator: createAcc() };
    const hotel = (id) => ({ hotelInfo: { summary: { hotelId: id }, nameInfo: { name: '携程上限酒店' + id }, positionInfo: { cityId: 110, cityName: '延安' }, priceInfo: { price: 200 } } });
    globalThis.fetch = async (_url, init) => {
      const p = JSON.parse(init.body).paging.pageIndex;
      pagesSeen.push(p);
      if (p <= 10) return { status: 200, text: async () => JSON.stringify({ data: { hotelList: [hotel(String(1000 + p))] } }) };
      // 第 11 页起：服务端翻页上限，返回 200 但没有列表，ResultId=201
      return { status: 200, text: async () => JSON.stringify({ ResponseStatus: { Ack: 'Success', Extension: [{ id: 'ResultId', value: '201' }] } }) };
    };
    const base = { sort: 1, star: 2, typeTag: '', newOnly: false, geo: { cityId: 110 }, checkIn: '2026-12-30', checkOut: '2026-12-31', pageSize: 25, pageDelay: 0 };
    const r = await pageHarvestSlice({ ...base, maxPages: 0, startPage: 1 });
    assert.equal(r.rows.length, 10, '前 10 页都拿到了');
    assert.equal(pagesSeen.length, 11, '第 11 页第一次返回上限就停，不再盲目重试');
    assert.equal(r.complete, true, '到服务端上限 = 这一查询翻到底');
    assert.equal(r.termination, 'server-cap');
    assert.equal(r.nextPage, 1);
    assert.equal(sliceIsFinished(r), true);

    // 第 1 页就返回 201 不算上限（是参数/接口异常，仍按失败处理，下次重试）
    globalThis.fetch = async () => ({ status: 200, text: async () => JSON.stringify({ ResponseStatus: { Ack: 'Success', Extension: [{ id: 'ResultId', value: '201' }] } }) });
    const bad = await pageHarvestSlice({ ...base, maxPages: 0, startPage: 1 });
    assert.equal(bad.complete, false);
    assert.equal(bad.termination, 'request-failed');
    assert.equal(sliceIsFinished(bad), false);
  } finally {
    globalThis.window = prevWindow;
    globalThis.fetch = prevFetch;
  }
  function createAcc() {
    // 与页面内注入的累加器一致的极简实现：按 id 去重，空页/无新增即停
    return () => {
      const seen = new Set();
      let rows = [];
      let termination = '';
      let complete = false;
      return {
        consume(payload, page) {
          const list = (payload && payload.data && payload.data.hotelList) || [];
          if (!list.length) { termination = 'empty-page'; complete = true; return { stop: true }; }
          let added = 0;
          for (const it of list) {
            const id = String(it.hotelInfo.summary.hotelId);
            if (seen.has(id)) continue;
            seen.add(id); added++;
            rows.push({ id, name: it.hotelInfo.nameInfo.name, cityName: it.hotelInfo.positionInfo.cityName, page });
          }
          if (!added) { termination = 'no-progress'; return { stop: true }; }
          return { stop: false };
        },
        result() { return { rows, complete, termination: termination || 'page-limit' }; },
      };
    };
  }
});

test('T03: 默认「一次点击跑完全部维度」——BOSS/点评全部关键词、飞猪整表、OSM 全部片区；跑完才回绕进入下一轮', async () => {
  // —— BOSS：一次把所有关键词全部翻完 ——
  const jobs = (prefix, n) => Array.from({ length: n }, (_, i) => ({ encryptJobId: prefix + i, brandName: '延安酒店' + prefix + i, jobName: '前台', brandIndustry: '酒店', cityName: '延安', areaDistrict: '宝塔区' }));
  const bossTable = { '酒店:1': jobs('A', 30), '酒店:2': jobs('B', 30), '酒店:3': jobs('C', 5), '宾馆:1': jobs('D', 30), '宾馆:2': jobs('E', 5) };
  const bossCalls = [];
  const bossFetch = async (url) => {
    const u = new URL(url);
    const key = `${u.searchParams.get('query')}:${u.searchParams.get('page')}`;
    bossCalls.push(key);
    return { ok: true, status: 200, url: String(url), headers: new Headers(), text: async () => JSON.stringify({ code: 0, zpData: { jobList: bossTable[key] || [] } }) };
  };
  const bossBase = { city: '延安', province: '陕西', cityCode: '101110300', query: '酒店', queries: ['酒店', '宾馆'], cookie: 'wt2=x', fetchImpl: bossFetch, now: NOW, log: () => {}, pageDelayMs: 0 };
  const b1 = await collectBoss({ ...bossBase, pages: 0, cursor: null });
  assert.deepEqual(bossCalls, ['酒店:1', '酒店:2', '酒店:3', '宾馆:1', '宾馆:2'], '一次点击把「酒店」「宾馆」全部翻完 = 全城全量');
  assert.equal(b1.length, 100);
  assert.equal(b1.nextCursor.queryIndex, 0);
  assert.equal(b1.nextCursor.page, 1);
  assert.equal(b1.nextCursor.round, 2, '全部关键词跑完 → 回绕进入下一轮');
  assert.equal(b1.nextCursor.wrapped, true);
  const b2 = await collectBoss({ ...bossBase, pages: 0, cursor: b1.nextCursor });
  assert.deepEqual(bossCalls.slice(5), ['酒店:1', '酒店:2', '酒店:3', '宾馆:1', '宾馆:2'], '第二次点开始 = 新一轮重新核对全城');
  assert.equal(b2.nextCursor.round, 3);
  // 显式 pages>0 才按页截断（调试用）
  const b3 = await collectBoss({ ...bossBase, pages: 2, cursor: null });
  assert.deepEqual(bossCalls.slice(-2), ['酒店:1', '酒店:2']);
  assert.equal(b3.nextCursor.queryIndex, 0);
  assert.equal(b3.nextCursor.page, 3);

  // —— 点评：一次把所有关键词翻完 ——
  const card = (id, name) => `<li><div class="pic"><a data-shopid="${id}" href="https://www.dianping.com/shop/${id}"><img title="${name}"></a></div><div class="txt"><h4>${name}</h4></div></li>`;
  const dpHtml = (cards, next) => `<html><div class="shop-list"><ul>${cards.join('')}</ul></div>${next ? '<a href="/search/keyword/160/0_x/p3" class="next">下一页</a>' : ''}</html>`;
  const reply = (body, url) => ({ ok: true, status: 200, url, headers: new Headers(), text: async () => body });
  const dpCalls = [];
  const dpFetch = async (url) => {
    const u = decodeURIComponent(String(url));
    if (u === 'https://www.dianping.com/yanan') return reply("<script>window._DP_HeaderData = {'cityId':'160'};</script>", u);
    const m = u.match(/0_([^/]+)(?:\/p(\d+))?$/);
    const kw = m ? m[1] : '';
    const page = m && m[2] ? Number(m[2]) : 1;
    dpCalls.push(`${kw}:${page}`);
    if (kw === '酒店') return reply(dpHtml([card('h' + page, '延安酒店' + page)], page < 3), u);
    return reply(dpHtml([card('b' + page, '延安宾馆' + page)], false), u);
  };
  const dpBase = { city: '延安', province: '陕西', url: '', keywords: ['酒店', '宾馆'], cookie: 'dper=x', fetchImpl: dpFetch, now: NOW, log: () => {}, pageDelayMs: 0 };
  const d1 = await collectDianping({ ...dpBase, pages: 0, cursor: null });
  assert.deepEqual(dpCalls, ['酒店:1', '酒店:2', '酒店:3', '宾馆:1'], '一次点击把「酒店」「宾馆」全部翻完');
  assert.equal(d1.length, 4);
  assert.equal(d1.nextCursor.keywordIndex, 0);
  assert.equal(d1.nextCursor.page, 1);
  assert.equal(d1.nextCursor.round, 2);
  assert.equal(d1.nextCursor.wrapped, true);

  // —— 飞猪：默认不限页，一次把整份列表（25 页）翻完 ——
  const fetched = [];
  const hotel = (id) => ({ shid: id, name: '飞猪整表酒店' + id, address: '延安市', cityName: '延安市' });
  const fliggyFetch = async (url) => {
    const page = Number(new URL(url).searchParams.get('currentPage'));
    fetched.push(page);
    return { ok: true, status: 200, url: String(url), headers: new Headers(), text: async () => JSON.stringify({ code: 200, total: 25, query: { pageSize: 1, totalPage: 25, currentPage: page }, hotelList: [hotel(page)] }) };
  };
  const f1 = await collectFliggy({ city: '延安', province: '陕西', url: '', cookie: 'c', fetchImpl: fliggyFetch, now: NOW, log: () => {}, pageDelayMs: 0, pages: DEFAULT_STEPS.fliggy, cursor: null });
  assert.equal(fetched.length, 25, '默认一次把整表 25 页都翻完');
  assert.equal(f1.length, 25);
  assert.equal(f1.nextCursor.exhausted, true);
  assert.equal(f1.nextCursor.page, 1);
  assert.equal(f1.nextCursor.round, 2, '整表翻完 → 进入下一轮');

  // —— OSM：默认一次把 9 个片区全部跑完 ——
  const overpassCalls = [];
  const osmFetch = async (url, init) => {
    if (String(url).includes('nominatim')) {
      return { ok: true, status: 200, json: async () => [{ display_name: '郑州', lat: '34.75', lon: '113.65', boundingbox: ['34', '35', '114', '113'] }] };
    }
    overpassCalls.push(decodeURIComponent(String((init && init.body) || '')));
    const el = { type: 'node', id: String(7000 + overpassCalls.length), lat: 34.6, lon: 113.6, tags: { name: 'OSM全城酒店' + overpassCalls.length, tourism: 'hotel' } };
    return { ok: true, status: 200, text: async () => JSON.stringify({ elements: [el] }) };
  };
  const o1 = await collectOsm({ city: '郑州', province: '河南', maxTiles: 0, shardDelayMs: 0, fetchImpl: osmFetch, now: NOW, log: () => {} });
  assert.equal(overpassCalls.length, 9, '默认一次把 9 个片区全跑完');
  assert.equal(o1.length, 9);
  assert.equal(o1.nextCursor.tileIndex, 0);
  assert.equal(o1.nextCursor.round, 2);
  assert.equal(o1.nextCursor.wrapped, true);
  assert.equal(new Set(overpassCalls).size, 9);

  // 默认推进量全部 0（不限 = 一次跑完全量）
  assert.equal(resolveStepBudget('fliggy', {}), 0);
  assert.equal(resolveStepBudget('dianping', {}), 0);
  assert.equal(resolveStepBudget('boss', {}), 0);
  assert.equal(resolveStepBudget('amap', {}), 0);
  assert.equal(resolveStepBudget('news', {}), 0);
  assert.equal(resolveStepBudget('osm', {}), 0);
  assert.equal(resolveStepBudget('ctrip', {}), 0);
  assert.deepEqual(DEFAULT_STEPS, { fliggy: 0, dianping: 0, boss: 0, amap: 0, news: 0, osm: 0, ctrip: 0 });
});

test('T04: 携程按范围分状态文件（state-city-<id>.json）+ 旧版统一 state.json 的进度被认领，城市队列切换不互相覆盖', async () => {
  const dir = tmpDir('t04-ctrip-state');
  try {
    const legacyKeys = ['ALL|110|5', 'ALL|110|5|s3', 'ALL|110|4'];
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ finished: false, rows: 32, doneSlices: legacyKeys, sliceNextPage: {} }), 'utf8');
    // 不是同一个城市的范围 → 不认领
    assert.equal(claimLegacyCtripState(dir, 'state-city-10.json', { cityIds: '10' }), '');
    assert.ok(fs.existsSync(path.join(dir, 'state.json')), '没认领时旧文件保持不动');
    // 同一城市（延安 cityId=110）→ 认领并归档旧文件
    const claimed = claimLegacyCtripState(dir, 'state-city-110.json', { cityIds: '110' });
    assert.ok(claimed);
    assert.ok(fs.existsSync(path.join(dir, 'state-city-110.json')));
    assert.ok(!fs.existsSync(path.join(dir, 'state.json')), '旧文件已改名归档，不会被别的城市误认领');
    assert.ok(fs.existsSync(path.join(dir, 'state.claimed.json')));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'state-city-110.json'), 'utf8')).doneSlices, legacyKeys);
    // 再认领一次：目标已存在 → 不再动
    assert.equal(claimLegacyCtripState(dir, 'state-city-110.json', { cityIds: '110' }), '');

    // collectCtripWith：按 stateName 落状态路径，并自动认领旧进度
    const seen = [];
    fs.rmSync(path.join(dir, 'state-city-110.json'));
    fs.writeFileSync(path.join(dir, 'state.claimed.json'), JSON.stringify({ doneSlices: ['ALL|110|5'] }), 'utf8');
    fs.renameSync(path.join(dir, 'state.claimed.json'), path.join(dir, 'state.json'));
    const runImpl = async (o) => { seen.push(o.stateOut); return { ok: true, records: [], observations: [] }; };
    await collectCtripWith({ cityId: '110', stateDir: dir, stateName: 'state-city-110.json' }, { outDir: path.join(dir, 'out'), runImpl, log: () => {} });
    await collectCtripWith({ cityId: '10', stateDir: dir, stateName: 'state-city-10.json' }, { outDir: path.join(dir, 'out'), runImpl, log: () => {} });
    assert.equal(seen[0], path.join(dir, 'state-city-110.json'));
    assert.equal(seen[1], path.join(dir, 'state-city-10.json'));
    assert.notEqual(seen[0], seen[1], '不同城市各用各的状态文件，城市队列来回切换不互相覆盖');
    assert.ok(fs.existsSync(path.join(dir, 'state-city-110.json')), '旧状态已认领为延安的状态文件');
    // 不传 stateName 时保持旧行为 state.json
    const seen2 = [];
    await collectCtripWith({ cityId: '110', stateDir: dir }, { outDir: path.join(dir, 'out'), runImpl: async (o) => { seen2.push(o.stateOut); return { ok: true, records: [], observations: [] }; }, log: () => {} });
    assert.equal(seen2[0], path.join(dir, 'state.json'));
    // 切片 key：排序 1 兼容旧 key，其它排序带后缀
    assert.equal(sliceKeyFor('ALL', 110, 5, '1'), 'ALL|110|5');
    assert.equal(sliceKeyFor('ALL', 110, 5, '3'), 'ALL|110|5|s3');
  } finally {
    rmDir(dir);
  }
});

test('T05: 携程地级市下辖县/县级市酒店不再被地理过滤误杀；价格档细分 key 不冲突；切片计划命中 250 上限可继续细分', () => {
  // —— 累加器的地理过滤：同省不同 cityId = 本市下辖县（保留）；外省 = 外地酒店（过滤）——
  const acc = createCtripPageAccumulator();
  const mkItem = (id, name, cityId, cityName, provinceId) => ({ hotelInfo: { summary: { hotelId: String(id) }, nameInfo: { name }, positionInfo: { cityId, cityName, provinceId, address: '路', districtName: '' }, priceInfo: {}, commentInfo: {} } });
  // 延安市 110（provinceId 12）= 陕西省；子长 1940（provinceId 12）是延安下辖县级市；平凉 658（provinceId 30）是外省
  acc.consume({ data: { hotelList: [mkItem(1, '延安市区酒店', 110, '延安', 12)] } }, 1, { cityId: 110 });
  acc.consume({ data: { hotelList: [mkItem(2, '子长酒店', 1940, '子长', 12), mkItem(3, '外省酒店', 658, '平凉', 30), mkItem(4, '洛川酒店', 2580, '洛川', 12)] } }, 2, { cityId: 110 });
  const r = acc.result();
  const keptIds = r.rows.map((x) => x.id).sort();
  assert.deepEqual(keptIds, ['1', '2', '4'], '同省的县级市酒店保留，外省酒店过滤');
  assert.equal(r.countyRows, 2, '计入下辖县/县级市 2 条');
  assert.equal(r.filteredRows, 1);
  assert.ok(r.filteredCities['平凉'] === 1);
  // 尚未学到本省时（整片只有县酒店）→ 没有外省证据，全部保留（不因缺 provinceId 丢数据）
  const acc2 = createCtripPageAccumulator();
  acc2.consume({ data: { hotelList: [mkItem(11, '志丹酒店', 21394, '志丹', 12)] } }, 1, { cityId: 110 });
  assert.deepEqual(acc2.result().rows.map((x) => x.id), ['11']);

  // —— 切片 key：价格档 / 更细价格区间各自独立不冲突 ——
  assert.equal(sliceKeyFor('TAG_495', 110, 2, '1'), 'TAG_495|110|2');
  assert.equal(sliceKeyFor('TAG_495', 110, 2, '1', '1'), 'TAG_495|110|2|p1', '价格档 1（¥150以下）');
  assert.equal(sliceKeyFor('TAG_495', 110, 2, '1', '1e'), 'TAG_495|110|2|p1e', '价格档 1 的细档 e');
  assert.equal(sliceKeyFor('TAG_495', 110, 2, '3', '1'), 'TAG_495|110|2|s3|p1', '排序+价格档组合不冲突');
  assert.equal(sliceKeyFor('', 110, '', '1'), 'ALL|110|ALL', '不限星级 key 用 ALL 区分');
  assert.equal(sliceIsFinished({ complete: true, termination: 'server-cap' }), true);
});
