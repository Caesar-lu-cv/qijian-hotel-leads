import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/leads/store.mjs';
import {
  sourceCursorKey, sourceCursorKeys, stuckCheck, readSourceCursor, writeSourceCursor, adoptLegacyCursor,
} from '../src/leads/cursor.mjs';
import { buildLoginConfigUpdate } from '../src/leads/login-helper.mjs';
import { collectBoss } from '../src/leads/sources/boss.mjs';
import { collectDianping } from '../src/leads/sources/dianping.mjs';
import { collectFliggy } from '../src/leads/sources/fliggy.mjs';
import { collectAmap } from '../src/leads/sources/amap.mjs';
import { collectNews } from '../src/leads/sources/news.mjs';
import { collectOsm } from '../src/leads/sources/osm.mjs';
import { collectCtripWith } from '../src/leads/sources/ctrip.mjs';
import { sliceKeyFor, sliceIsFinished } from '../src/ctrip/api_v2.mjs';

const NOW = new Date('2026-12-20T05:00:00Z');
const tmpDir = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `qj-${label}-`));
const rmDir = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 句柄延迟释放 */ } };

test('M01: 所有渠道游标只跟渠道+城市/省份(+显式关键词)挂钩，不拼 Cookie/登录网址/搜索词；旧 key 可认领', async () => {
  // 飞猪/点评：登录会改 fliggyUrl/写 Cookie，但 key 只按城市+省份
  for (const src of ['fliggy', 'dianping']) {
    const a = sourceCursorKeys(src, { city: '郑州', province: '河南' });
    const b = sourceCursorKeys(src, { city: '郑州', province: '河南', url: 'https://hotel.fliggy.com/hotel_list3.htm?city=410100&checkIn=2026-12-29' });
    assert.equal(a.key, b.key, `${src} key 不随网址变化`);
    assert.equal(a.key, sourceCursorKey(src, { city: '郑州', province: '河南' }));
    assert.ok(a.legacy.some((p) => p.startsWith(`source|${src}|city=郑州|`)), `${src} 保留旧版带 url 的 key 前缀`);
  }
  // BOSS：key 不含 query/搜索词；旧 key（含 query=酒店）可认领
  const bossKey = sourceCursorKeys('boss', { city: '榆林', province: '陕西', cityCode: '' });
  assert.equal(bossKey.key, 'source|boss|city=榆林|province=陕西');
  assert.ok(bossKey.legacy.includes('source|boss|city=榆林|'));
  const dir = tmpDir('m01');
  try {
    const store = await createStore({ dataDir: dir });
    // 旧 key（1.8.15 及以前带 query）里有进度 page=6、round=2
    const oldKey = sourceCursorKey('boss', { city: '榆林', province: '陕西', query: '酒店' });
    await store.setCursor(oldKey, { version: 1, page: 6, round: 2, updatedAt: '2026-12-20T01:00:00.000Z' });
    // 模拟一次 BOSS 登录（Cookie 换了、bossQuery 没动）→ 新 key 不变
    const cfg = { defaultProvince: '陕西', defaultCity: '榆林', bossQuery: '酒店', bossCookie: 'wt2=old' };
    const upd = buildLoginConfigUpdate(cfg, 'boss', [{ name: 'wt2', value: 'new', domain: '.zhipin.com' }], '', { city: '榆林' });
    assert.equal(upd.updated.bossCookie, 'wt2=new');
    assert.equal(upd.updated.bossQuery, '酒店');
    const afterLogin = sourceCursorKeys('boss', { city: '榆林', province: '陕西', cityCode: '' });
    assert.equal(afterLogin.key, bossKey.key);
    const adopted = await adoptLegacyCursor(store, afterLogin.key, afterLogin.legacy, { now: NOW.toISOString() });
    assert.equal(adopted.page, 6);
    assert.equal(adopted.round, 2);
    const back = await readSourceCursor(store, afterLogin.key);
    assert.equal(back.page, 6, '登录后同一个 key 仍指向原来的进度');
    await store.close();

    // 高德：默认关键词轮换时 key 只按城市+省份；显式 --keywords 才把关键词写进 key
    const amapDefault = sourceCursorKeys('amap', { city: '郑州', province: '河南', keywords: '酒店,宾馆', customKeywords: false });
    assert.equal(amapDefault.key, sourceCursorKey('amap', { city: '郑州', province: '河南' }));
    assert.ok(amapDefault.legacy.includes('source|amap|city=郑州|'));
    const amapCustom = sourceCursorKeys('amap', { city: '郑州', province: '河南', keywords: '宾馆', customKeywords: true });
    assert.equal(amapCustom.key, sourceCursorKey('amap', { city: '郑州', province: '河南', keywords: '宾馆' }));

    // 新闻 / OSM：key 格式与旧版完全一致（旧游标直接可用）
    assert.equal(sourceCursorKeys('news', { city: '郑州', province: '河南' }).key,
      sourceCursorKey('news', { city: '郑州', province: '河南', queries: '' }));
    assert.equal(sourceCursorKeys('osm', { city: '郑州', province: '河南', bbox: '', all: false }).key,
      sourceCursorKey('osm', { city: '郑州', province: '河南', bbox: '', all: '0' }));

    // stuckCheck：同位置连续失败 2 次后提示跳过
    const s1 = stuckCheck(null, 'q0:p2');
    assert.equal(s1.skip, false);
    assert.equal(s1.stuckCount, 1);
    const s2 = stuckCheck({ stuckKey: 'q0:p2', stuckCount: 1 }, 'q0:p2');
    assert.equal(s2.skip, false);
    assert.equal(s2.stuckCount, 2);
    const s3 = stuckCheck({ stuckKey: 'q0:p2', stuckCount: 2 }, 'q0:p2');
    assert.equal(s3.skip, true);
  } finally {
    rmDir(dir);
  }
});

test('M02: BOSS 关键词轮换：酒店翻到底自动接着宾馆（请求参数真的带上新关键词），全部关键词跑完才回绕；登录不改 key', async () => {
  const jobs = (prefix, n) => Array.from({ length: n }, (_, i) => ({
    encryptJobId: `${prefix}${i}`, brandName: `榆林测试酒店${prefix}${i}`, jobName: '前台',
    brandIndustry: '酒店', areaDistrict: '榆阳区', cityName: '榆林', salaryDesc: '4k',
  }));
  const table = { '酒店:1': jobs('A', 30), '酒店:2': jobs('B', 10), '宾馆:1': jobs('C', 30), '宾馆:2': jobs('D', 5) };
  const calls = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const q = u.searchParams.get('query');
    const page = Number(u.searchParams.get('page'));
    calls.push(`${q}:${page}`);
    return { ok: true, status: 200, url: String(url), headers: new Headers(), text: async () => JSON.stringify({ code: 0, zpData: { jobList: table[`${q}:${page}`] || [] } }) };
  };
  const base = {
    city: '榆林', province: '陕西', cityCode: '101180100', query: '酒店', queries: ['酒店', '宾馆'],
    cookie: 'wt2=x', fetchImpl, now: NOW, log: () => {}, pageDelayMs: 0,
  };
  const r1 = await collectBoss({ ...base, pages: 2, cursor: null });
  assert.deepEqual(calls, ['酒店:1', '酒店:2'], '请求里真的带上了关键词 query=酒店');
  assert.equal(r1.length, 40);
  assert.equal(r1.nextCursor.queryIndex, 1, '酒店翻到底 → 游标推进到下一个关键词（宾馆）');
  assert.equal(r1.nextCursor.page, 1);
  assert.equal(r1.nextCursor.round, 1);

  // 模拟一次登录：Cookie 更新、配置回写，但游标 key 不变
  const cfg = { defaultProvince: '陕西', defaultCity: '榆林', bossQuery: '酒店', bossCookie: 'wt2=old' };
  const keyBefore = sourceCursorKeys('boss', { city: '榆林', province: '陕西', cityCode: '' }).key;
  buildLoginConfigUpdate(cfg, 'boss', [{ name: 'wt2', value: 'fresh', domain: '.zhipin.com' }], '', { city: '榆林' });
  assert.equal(sourceCursorKeys('boss', { city: '榆林', province: '陕西', cityCode: '' }).key, keyBefore);

  const r2 = await collectBoss({ ...base, cookie: cfg.bossCookie, pages: 2, cursor: r1.nextCursor });
  assert.deepEqual(calls.slice(2), ['宾馆:1', '宾馆:2'], '第二次从下一个关键词的第 1 页继续，没有回头爬酒店');
  assert.equal(r2.length, 35);
  assert.ok(r2.every((o) => !r1.some((x) => x.sourceItemId === o.sourceItemId)), '第二次结果是新增延伸，不重复第一次');
  assert.equal(r2.nextCursor.queryIndex, 0, '两个关键词都跑完 → 回绕到第 1 个关键词');
  assert.equal(r2.nextCursor.page, 1);
  assert.equal(r2.nextCursor.round, 2);
  assert.equal(r2.nextCursor.wrapped, true);

  // 第三次：新一轮从酒店第 1 页开始
  const r3 = await collectBoss({ ...base, cookie: cfg.bossCookie, pages: 1, cursor: r2.nextCursor });
  assert.deepEqual(calls.slice(4), ['酒店:1']);
  assert.equal(r3.length, 30);
});

test('M03: 大众点评关键词轮换：酒店翻完接着宾馆（请求 URL 带新关键词），全部关键词跑完才回绕；登录不改 key', async () => {
  const card = (id, name) => `<li><div class="pic"><a data-shopid="${id}" href="https://www.dianping.com/shop/${id}"><img title="${name}"></a></div><div class="txt"><h4>${name}</h4></div></li>`;
  const html = (cards, hasNext) => `<html><div class="shop-list"><ul>${cards.join('')}</ul></div>${hasNext ? '<a href="/search/keyword/160/0_x/p3" class="next">下一页</a>' : ''}</html>`;
  const reply = (body, url) => ({ ok: true, status: 200, url, headers: new Headers(), text: async () => body });
  const calls = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u === 'https://www.dianping.com/zhengzhou') {
      return reply("<script>window._DP_HeaderData = {'cityId':'160','cityCName':'郑州'};</script>", u);
    }
    const decoded = decodeURIComponent(u);
    calls.push(decoded.replace('https://www.dianping.com/search/keyword/160/0_', '').replace('https://www.dianping.com', ''));
    const m = decoded.match(/\/search\/keyword\/160\/0_([^/]+)(?:\/p(\d+))?/);
    const kw = m ? m[1] : '';
    const page = m && m[2] ? Number(m[2]) : 1;
    if (kw === '酒店' && page === 1) return reply(html([card('d1', '点评酒店一页')], true), u);
    if (kw === '酒店' && page === 2) return reply(html([card('d2', '点评酒店二页')], false), u);
    if (kw === '宾馆' && page === 1) return reply(html([card('d3', '点评宾馆一页')], false), u);
    return reply(html([card('dx', '点评兜底')], false), u);
  };
  const base = { city: '郑州', province: '河南', url: '', keywords: ['酒店', '宾馆'], cookie: 'dper=x', fetchImpl, now: NOW, log: () => {}, pageDelayMs: 0 };
  const r1 = await collectDianping({ ...base, pages: 1, cursor: null });
  assert.deepEqual(r1.map((o) => o.sourceItemId), ['dianping:d1']);
  assert.equal(r1.nextCursor.keywordIndex, 0);
  assert.equal(r1.nextCursor.page, 2);
  assert.ok(calls.some((c) => c.includes('酒店/p1') || c.includes('酒店')), '第一次请求真的带了关键词 酒店');

  // 模拟一次点评登录：Cookie 更新（点评登录不写列表网址）
  const cfg = { defaultProvince: '河南', defaultCity: '郑州', dianpingCookie: 'dper=old' };
  const upd = buildLoginConfigUpdate(cfg, 'dianping', [{ name: 'dper', value: 'fresh', domain: '.dianping.com' }], 'https://www.dianping.com/zhengzhou/hotel', { city: '郑州' });
  assert.equal(upd.updated.dianpingCookie, 'dper=fresh');
  assert.equal(upd.updated.dianpingUrl, undefined);
  const keyBefore = sourceCursorKeys('dianping', { city: '郑州', province: '河南' }).key;
  assert.equal(sourceCursorKeys('dianping', { city: '郑州', province: '河南' }).key, keyBefore);

  const r2 = await collectDianping({ ...base, cookie: cfg.dianpingCookie, pages: 1, cursor: r1.nextCursor });
  assert.deepEqual(r2.map((o) => o.sourceItemId), ['dianping:d2'], '第二次接着第 2 页，不重抓第 1 页');
  assert.equal(r2.nextCursor.keywordIndex, 1, '酒店翻完（无下一页）→ 游标推进到下一个关键词（宾馆）');
  assert.equal(r2.nextCursor.page, 1);

  const r3 = await collectDianping({ ...base, cookie: cfg.dianpingCookie, pages: 1, cursor: r2.nextCursor });
  assert.deepEqual(r3.map((o) => o.sourceItemId), ['dianping:d3']);
  assert.ok(calls.some((c) => c.includes('宾馆')), '第二次请求 URL 真的带上了关键词 宾馆');
  assert.equal(r3.nextCursor.keywordIndex, 0, '两个关键词都跑完 → 回绕到第 1 个关键词');
  assert.equal(r3.nextCursor.page, 1);
  assert.equal(r3.nextCursor.round, 2);
  assert.equal(r3.nextCursor.wrapped, true);
});

test('M04: 高德默认关键词轮换跨轮次推进（酒店→宾馆），登录/配置写回不改游标 key 与关键词列表', async () => {
  const pois = (prefix, n) => Array.from({ length: n }, (_, i) => ({
    id: prefix + i, name: '高德测试酒店' + prefix + i, cityname: '郑州市', pname: '河南省',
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
  // 一次点击把全部关键词（酒店 + 宾馆）都翻完整 = 全城全量，跑完才回绕进入下一轮
  const r1 = await collectAmap({ ...base, pages: 0, cursor: null });
  assert.deepEqual(calls, ['酒店:1', '酒店:2', '宾馆:1'], '一次点击把全部关键词跑完');
  assert.equal(r1.length, 35);
  assert.equal(r1.nextCursor.keywordIndex, 0);
  assert.equal(r1.nextCursor.page, 1);
  assert.equal(r1.nextCursor.round, 2);
  assert.equal(r1.nextCursor.wrapped, true);
  // 模拟一次配置写回（高德无登录，登录动作可能顺带保存配置/Key）：key 只按城市+省份，不变
  const keyBefore = sourceCursorKeys('amap', { city: '郑州', province: '河南', keywords: '酒店,宾馆', customKeywords: false }).key;
  assert.equal(keyBefore, sourceCursorKey('amap', { city: '郑州', province: '河南' }));
  const r2 = await collectAmap({ ...base, pages: 0, cursor: r1.nextCursor });
  assert.deepEqual(calls.slice(3), ['酒店:1', '酒店:2', '宾馆:1'], '第二次点开始 = 新一轮重新核对全城');
  assert.equal(r2.nextCursor.round, 3);
});

test('M05: 新闻/OSM 游标 key 与登录无关（旧 key 直接复用），查询词与片区数已扩展', async () => {
  // 新闻：默认内置查询词 ≥ 6 个（不再 3 个词一轮就回绕）
  const xml = `<rss><channel><item><title>郑州测试酒店正式开业</title><link>https://example.com/n/1</link><pubDate>Sat, 19 Dec 2026 08:00:00 GMT</pubDate><description>郑州开业</description></item></channel></rss>`;
  const asked = [];
  const fetchImpl = async (url) => { asked.push(decodeURIComponent(new URL(url).searchParams.get('q') || '')); return { ok: true, status: 200, text: async () => xml }; };
  const newsBase = { city: '郑州', province: '河南', now: NOW, log: () => {}, fetchImpl, maxQueries: 1 };
  const first = await collectNews({ ...newsBase, cursor: null });
  assert.equal(first.nextCursor.totalQueries, 8);
  assert.equal(asked[0], '郑州 酒店 新开业');
  assert.equal(first.nextCursor.queryIndex, 1);
  // 模拟登录配置写回（cookie 改了）→ 新闻游标 key 不变
  const cfg = { defaultProvince: '河南', defaultCity: '郑州', fliggyCookie: 'old' };
  buildLoginConfigUpdate(cfg, 'fliggy', [{ name: 'unb', value: 'new', domain: '.fliggy.com' }], 'https://hotel.fliggy.com/hotel_list3.htm?city=410100', { city: '郑州' });
  assert.equal(sourceCursorKeys('news', { city: '郑州', province: '河南' }).key, 'source|news|city=郑州|province=河南');
  assert.equal(sourceCursorKeys('osm', { city: '郑州', province: '河南', bbox: '', all: false }).key, 'source|osm|all=0|city=郑州|province=河南');

  // OSM：城市片区 9 个，一轮 1 片 → 9 轮才回绕
  const overpassCalls = [];
  const osmFetch = async (url, init) => {
    if (String(url).includes('nominatim')) {
      return { ok: true, status: 200, json: async () => [{ display_name: '郑州', lat: '34.75', lon: '113.65', boundingbox: ['34', '35', '114', '113'] }] };
    }
    overpassCalls.push(decodeURIComponent(String((init && init.body) || '')));
    const el = { type: 'node', id: String(1000 + overpassCalls.length), lat: 34.6, lon: 113.6, tags: { name: 'OSM测试酒店' + overpassCalls.length, tourism: 'hotel' } };
    return { ok: true, status: 200, text: async () => JSON.stringify({ elements: [el] }) };
  };
  const osmBase = { city: '郑州', province: '河南', maxTiles: 1, shardDelayMs: 0, fetchImpl: osmFetch, now: NOW, log: () => {} };
  const o1 = await collectOsm({ ...osmBase, cursor: null });
  assert.equal(o1.length, 1);
  assert.equal(o1.nextCursor.totalTiles, 9);
  assert.equal(o1.nextCursor.tileIndex, 1);
  const o2 = await collectOsm({ ...osmBase, cursor: o1.nextCursor });
  assert.equal(o2.nextCursor.tileIndex, 2);
  assert.ok(o2.every((o) => !o1.some((x) => x.sourceItemId === o.sourceItemId)), '下一个片区是新的数据');
  assert.notEqual(overpassCalls[0], overpassCalls[1], '两次查询的 bbox 不同');
});

test('M06: 携程切片 key 多排序不冲突、无进展算切片完成；状态文件路径与登录/Cookie 无关', async () => {
  // 默认排序 1 的切片 key 与旧版一致（已有断点兼容），其它排序追加 |s<排序> 避免互相覆盖
  assert.equal(sliceKeyFor('TAG_495', 527, 5, '1'), 'TAG_495|527|5');
  assert.equal(sliceKeyFor('', 527, 5, 1), 'ALL|527|5');
  assert.equal(sliceKeyFor('', 527, 5, '3'), 'ALL|527|5|s3');
  assert.notEqual(sliceKeyFor('', 527, 5, '1'), sliceKeyFor('', 527, 5, '4'));
  // 无进展（服务端翻到上限返回同一批）也算切片跑完，不再每次从第 1 页重来
  assert.equal(sliceIsFinished({ complete: true, termination: 'empty-page' }), true);
  assert.equal(sliceIsFinished({ complete: false, termination: 'no-progress' }), true);
  assert.equal(sliceIsFinished({ complete: false, termination: 'page-limit' }), false);
  assert.equal(sliceIsFinished({ complete: false, termination: 'request-failed' }), false);
  assert.equal(sliceIsFinished(null), false);

  // 携程状态文件用 dataDir/ctrip/state.json，只看 stateDir，不看 Cookie
  const dir = tmpDir('m06-ctrip');
  try {
    const stateDir = path.join(dir, 'ctrip');
    const seen = [];
    for (const cookie of ['cticket=old; _udl=u1', 'cticket=fresh; _udl=u2']) {
      await collectCtripWith({ cityId: '527', stateDir, cookie }, {
        outDir: path.join(dir, 'run-' + seen.length), log: () => {},
        runImpl: async (o) => { seen.push(o.stateOut); return { ok: true, records: [], observations: [] }; },
      });
    }
    assert.equal(seen[0], path.join(stateDir, 'state.json'));
    assert.equal(seen[1], seen[0], '换登录 Cookie 后还是同一个状态文件');
    // 引擎默认排序已扩为多排序
    const { buildCtripArgs } = await import('../src/leads/sources/ctrip.mjs');
    const args = buildCtripArgs({ cityId: '527', stepSlices: 4 }, dir);
    assert.ok(!args.includes('--sorts'), 'CLI 不传 --sorts 时用引擎默认多排序（1,3,4,6,9）');
  } finally {
    rmDir(dir);
  }
});

test('M07: 逐渠道「登录→爬→再登录→再爬」模拟：登录只换凭证，第二次一定接着第一次的进度', async () => {
  const dir = tmpDir('m07-login-e2e');
  try {
    const store = await createStore({ dataDir: dir });
    // 模拟 CLI 的 withCursor：读游标 → 采集 → 写游标（key 由 sourceCursorKeys 生成）
    const runStep = async (key, fn, prev) => {
      const cur = prev !== undefined ? prev : await readSourceCursor(store, key);
      const out = await fn(cur);
      if (out && out.nextCursor) await writeSourceCursor(store, key, out.nextCursor, { now: NOW.toISOString() });
      return out;
    };
    const login = (cfg, source, cookies, url, city) => {
      const upd = buildLoginConfigUpdate(cfg, source, cookies, url, { city });
      // 面板登录后会把配置写回 leads.json（这里只验证写回后游标 key 不变）
      return upd.updated;
    };

    // ---- 飞猪 ----
    {
      const hotel = (id) => ({ shid: id, name: '飞猪登录续爬酒店' + id, address: '郑州市', cityName: '郑州市' });
      const fetched = [];
      const fetchImpl = async (url) => {
        const page = Number(new URL(url).searchParams.get('currentPage'));
        fetched.push(page);
        return { ok: true, status: 200, url: String(url), headers: new Headers(), text: async () => JSON.stringify({ code: 200, total: 10, query: { pageSize: 1, totalPage: 10, currentPage: page }, hotelList: [hotel(page)] }) };
      };
      const base = { city: '郑州', province: '河南', cookie: 'unb=old', fetchImpl, now: NOW, log: () => {}, pageDelayMs: 0, pages: 2 };
      let cfg = { defaultProvince: '河南', defaultCity: '郑州', fliggyCookie: 'unb=old', fliggyUrl: 'https://www.fliggy.com/jiudian/' };
      let k = sourceCursorKeys('fliggy', { city: '郑州', province: '河南' });
      const a = await runStep(k.key, (c) => collectFliggy({ ...base, url: cfg.fliggyUrl, cursor: c }), null);
      cfg = login(cfg, 'fliggy', [{ name: 'unb', value: 'new', domain: '.fliggy.com' }], 'https://hotel.fliggy.com/hotel_list3.htm?city=410100&searchId=abc', '郑州');
      const k2 = sourceCursorKeys('fliggy', { city: '郑州', province: '河南' });
      assert.equal(k2.key, k.key);
      const b = await runStep(k2.key, (c) => collectFliggy({ ...base, url: cfg.fliggyUrl, cookie: cfg.fliggyCookie, cursor: c }));
      assert.deepEqual(fetched, [1, 2, 3, 4], '飞猪第二次从第 3 页继续');
      assert.ok(b.every((o) => !a.some((x) => x.sourceItemId === o.sourceItemId)));
    }

    // ---- 大众点评 ----
    {
      const card = (id, name) => `<li><div class="pic"><a data-shopid="${id}" href="https://www.dianping.com/shop/${id}"><img title="${name}"></a></div><div class="txt"><h4>${name}</h4></div></li>`;
      const html = (cards, next) => `<html><div class="shop-list"><ul>${cards.join('')}</ul></div>${next ? '<a href="/search/keyword/160/0_x/p3" class="next">下一页</a>' : ''}</html>`;
      const reply = (body, url) => ({ ok: true, status: 200, url, headers: new Headers(), text: async () => body });
      const seenPages = [];
      const fetchImpl = async (url) => {
        const u = decodeURIComponent(String(url));
        if (u === 'https://www.dianping.com/zhengzhou') return reply("<script>window._DP_HeaderData = {'cityId':'160'};</script>", u);
        const m = u.match(/0_([^/]+)(?:\/p(\d+))?$/);
        seenPages.push(`${m && m[1]}:${m && m[2] ? m[2] : 1}`);
        if (!m || m[1] === '酒店') return reply(html([card('d' + (m && m[2] ? m[2] : 1), '点评酒店')], !(m && m[2])), u);
        return reply(html([card('b1', '点评宾馆')], false), u);
      };
      const base = { city: '郑州', province: '河南', url: '', keywords: ['酒店', '宾馆'], cookie: 'dper=old', fetchImpl, now: NOW, log: () => {}, pageDelayMs: 0, pages: 1 };
      let cfg = { defaultProvince: '河南', defaultCity: '郑州', dianpingCookie: 'dper=old' };
      let k = sourceCursorKeys('dianping', { city: '郑州', province: '河南' });
      const a = await runStep(k.key, (c) => collectDianping({ ...base, cookie: cfg.dianpingCookie, cursor: c }), null);
      cfg = login(cfg, 'dianping', [{ name: 'dper', value: 'new', domain: '.dianping.com' }], 'https://www.dianping.com/zhengzhou/hotel', '郑州');
      assert.equal(sourceCursorKeys('dianping', { city: '郑州', province: '河南' }).key, k.key);
      const b = await runStep(k.key, (c) => collectDianping({ ...base, cookie: cfg.dianpingCookie, cursor: c }));
      assert.deepEqual(seenPages, ['酒店:1', '酒店:2'], '点评第二次从酒店第 2 页继续');
      assert.ok(b.every((o) => !a.some((x) => x.sourceItemId === o.sourceItemId)));
    }

    // ---- BOSS ----
    {
      const jobs = (prefix, n) => Array.from({ length: n }, (_, i) => ({ encryptJobId: `${prefix}${i}`, brandName: `酒店${prefix}${i}`, jobName: '前台', brandIndustry: '酒店', cityName: '榆林', areaDistrict: '榆阳区' }));
      const table = { '酒店:1': jobs('A', 30), '酒店:2': jobs('B', 30) };
      const calls = [];
      const fetchImpl = async (url) => {
        const u = new URL(url);
        const key = `${u.searchParams.get('query')}:${u.searchParams.get('page')}`;
        calls.push(key);
        return { ok: true, status: 200, url: String(url), headers: new Headers(), text: async () => JSON.stringify({ code: 0, zpData: { jobList: table[key] || [] } }) };
      };
      const base = { city: '榆林', province: '陕西', cityCode: '101180100', query: '酒店', queries: ['酒店', '宾馆'], cookie: 'wt2=old', fetchImpl, now: NOW, log: () => {}, pageDelayMs: 0, pages: 1 };
      let cfg = { defaultProvince: '陕西', defaultCity: '榆林', bossCookie: 'wt2=old', bossQuery: '酒店' };
      const k = sourceCursorKeys('boss', { city: '榆林', province: '陕西', cityCode: '' });
      const a = await runStep(k.key, (c) => collectBoss({ ...base, cookie: cfg.bossCookie, cursor: c }), null);
      cfg = login(cfg, 'boss', [{ name: 'wt2', value: 'new', domain: '.zhipin.com' }], '', '榆林');
      assert.equal(sourceCursorKeys('boss', { city: '榆林', province: '陕西', cityCode: '' }).key, k.key);
      const b = await runStep(k.key, (c) => collectBoss({ ...base, cookie: cfg.bossCookie, cursor: c }));
      assert.deepEqual(calls, ['酒店:1', '酒店:2'], 'BOSS 第二次从第 2 页继续');
      assert.ok(b.every((o) => !a.some((x) => x.sourceItemId === o.sourceItemId)));
    }

    // ---- 高德 ----
    {
      const pois = (prefix, n) => Array.from({ length: n }, (_, i) => ({ id: prefix + i, name: '高德酒店' + prefix + i, cityname: '郑州市', pname: '河南省', adname: '金水区', address: '路', tel: '0371-12345678', location: '113.6,34.7', type: '住宿服务;酒店' }));
      const table = { '酒店:1': pois('A', 25), '酒店:2': pois('B', 25) };
      const calls = [];
      const fetchImpl = async (url) => {
        const u = new URL(url);
        const key = `${u.searchParams.get('keywords')}:${u.searchParams.get('page')}`;
        calls.push(key);
        return { ok: true, status: 200, json: async () => ({ status: '1', pois: table[key] || [] }) };
      };
      const base = { city: '郑州', province: '河南', keywords: ['酒店', '宾馆'], key: 'k', fetchImpl, now: NOW, log: () => {}, pages: 1 };
      const k = sourceCursorKeys('amap', { city: '郑州', province: '河南', keywords: '酒店,宾馆', customKeywords: false }).key;
      const a = await runStep(k, (c) => collectAmap({ ...base, cursor: c }), null);
      // 模拟面板登录后配置写回（高德 Key 保留）
      login({ defaultProvince: '河南', defaultCity: '郑州', amapKey: 'k' }, 'fliggy', [{ name: 'unb', value: 'new', domain: '.fliggy.com' }], '', '郑州');
      assert.equal(sourceCursorKeys('amap', { city: '郑州', province: '河南', keywords: '酒店,宾馆', customKeywords: false }).key, k);
      const b = await runStep(k, (c) => collectAmap({ ...base, cursor: c }));
      assert.deepEqual(calls, ['酒店:1', '酒店:2'], '高德第二次从第 2 页继续');
      assert.ok(b.every((o) => !a.some((x) => x.sourceItemId === o.sourceItemId)));
    }

    // ---- 新闻 ----
    {
      const xml = `<rss><channel><item><title>郑州测试酒店正式开业</title><link>https://example.com/n/1</link><pubDate>Sat, 19 Dec 2026 08:00:00 GMT</pubDate><description>郑州开业</description></item></channel></rss>`;
      const asked = [];
      const fetchImpl = async (url) => { asked.push(decodeURIComponent(new URL(url).searchParams.get('q') || '')); return { ok: true, status: 200, text: async () => xml }; };
      const k = sourceCursorKeys('news', { city: '郑州', province: '河南' }).key;
      await runStep(k, (c) => collectNews({ city: '郑州', province: '河南', now: NOW, log: () => {}, fetchImpl, maxQueries: 1, cursor: c }), null);
      login({ defaultProvince: '河南', defaultCity: '郑州', fliggyCookie: 'old' }, 'fliggy', [{ name: 'unb', value: 'new', domain: '.fliggy.com' }], 'https://hotel.fliggy.com/hotel_list3.htm', '郑州');
      assert.equal(sourceCursorKeys('news', { city: '郑州', province: '河南' }).key, k);
      await runStep(k, (c) => collectNews({ city: '郑州', province: '河南', now: NOW, log: () => {}, fetchImpl, maxQueries: 1, cursor: c }));
      assert.deepEqual(asked, ['郑州 酒店 新开业', '郑州 酒店 试营业'], '新闻第二次接着下一个查询词');
    }

    // ---- OSM ----
    {
      const calls = [];
      const fetchImpl = async (url, init) => {
        if (String(url).includes('nominatim')) {
          return { ok: true, status: 200, json: async () => [{ display_name: '郑州', lat: '34.75', lon: '113.65', boundingbox: ['34', '35', '114', '113'] }] };
        }
        calls.push(decodeURIComponent(String((init && init.body) || '')));
        const el = { type: 'node', id: String(5000 + calls.length), lat: 34.6, lon: 113.6, tags: { name: 'OSM酒店' + calls.length, tourism: 'hotel' } };
        return { ok: true, status: 200, text: async () => JSON.stringify({ elements: [el] }) };
      };
      const base = { city: '郑州', province: '河南', maxTiles: 1, shardDelayMs: 0, fetchImpl, now: NOW, log: () => {} };
      const k = sourceCursorKeys('osm', { city: '郑州', province: '河南', bbox: '', all: false }).key;
      const a = await runStep(k, (c) => collectOsm({ ...base, cursor: c }), null);
      login({ defaultProvince: '河南', defaultCity: '郑州' }, 'fliggy', [{ name: 'unb', value: 'new', domain: '.fliggy.com' }], '', '郑州');
      assert.equal(sourceCursorKeys('osm', { city: '郑州', province: '河南', bbox: '', all: false }).key, k);
      const b = await runStep(k, (c) => collectOsm({ ...base, cursor: c }));
      assert.equal(calls.length, 2);
      assert.notEqual(calls[0], calls[1], 'OSM 第二次查的是下一个片区');
      assert.ok(b.every((o) => !a.some((x) => x.sourceItemId === o.sourceItemId)));
    }

    await store.close();
  } finally {
    rmDir(dir);
  }
});
