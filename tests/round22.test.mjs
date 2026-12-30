import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStore } from '../src/leads/store.mjs';
import { sourceCursorKey, adoptLegacyCursor, readSourceCursor, writeSourceCursor } from '../src/leads/cursor.mjs';
import { buildLoginConfigUpdate } from '../src/leads/login-helper.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `qj-${label}-`));
const NOW = new Date('2026-12-20T05:00:00Z');
const rmDir = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 句柄延迟释放 */ } };

test('L01: 飞猪登录不再覆盖 {city} 轮换模板/自定义网址，标准列表页地址去掉易变的查询串', () => {
  // 已有 {city} 轮换模板 → 登录后原样保留（否则多城市轮换会坏、游标 key 也会变）
  const tpl = buildLoginConfigUpdate(
    { fliggyUrl: 'https://www.fliggy.com/hotels/list?city={city}' },
    'fliggy',
    [{ name: 'unb', value: '1', domain: '.fliggy.com' }],
    'https://hotel.fliggy.com/hotel_list3.htm?city=410100&checkIn=2026-12-29&checkOut=2026-12-30',
    { city: '郑州' },
  );
  assert.equal(tpl.updated.fliggyUrl, 'https://www.fliggy.com/hotels/list?city={city}')
  assert.equal(tpl.savedUrl, '');
  assert.equal(tpl.hasCookie, true);

  // 已有自定义列表网址 → 登录窗口地址不覆盖它
  const custom = buildLoginConfigUpdate(
    { fliggyUrl: 'https://www.fliggy.com/hotels/list?city=410100' },
    'fliggy',
    [{ name: 'unb', value: '1', domain: '.fliggy.com' }],
    'https://hotel.fliggy.com/hotel_list3.htm?city=410100',
    { city: '郑州' },
  );
  assert.equal(custom.updated.fliggyUrl, 'https://www.fliggy.com/hotels/list?city=410100');

  // 没配过网址 + 登录后停在标准酒店列表页（带日期等动态参数）→ 只保存规范地址（不带查询串/不绑死城市）
  const fresh = buildLoginConfigUpdate(
    {}, 'fliggy',
    [{ name: 'unb', value: '1', domain: '.fliggy.com' }],
    'https://hotel.fliggy.com/hotel_list3.htm?city=410100&checkIn=2026-12-29&searchId=abc',
    { city: '郑州' },
  );
  assert.equal(fresh.updated.fliggyUrl, 'https://hotel.fliggy.com/hotel_list3.htm');
  assert.equal(fresh.savedUrl, 'https://hotel.fliggy.com/hotel_list3.htm');

  // 没配过网址 + 登录后停在通用频道页 → 按城市生成标准列表地址
  const generic = buildLoginConfigUpdate(
    {}, 'fliggy',
    [{ name: 'unb', value: '1', domain: '.fliggy.com' }],
    'https://www.fliggy.com/jiudian/',
    { city: '郑州' },
  );
  assert.equal(generic.updated.fliggyUrl, 'https://hotel.fliggy.com/hotel_list3.htm?city=410100');

  // 大众点评登录只保存 Cookie，不写列表网址（网址留空按城市自动生成）
  const dp = buildLoginConfigUpdate(
    { defaultCity: '郑州' }, 'dianping',
    [{ name: 'dper', value: 'x', domain: '.dianping.com' }],
    'https://www.dianping.com/zhengzhou/hotel',
    { city: '郑州' },
  );
  assert.equal(dp.updated.dianpingCookie, 'dper=x');
  assert.equal(dp.updated.dianpingUrl, undefined);
  assert.equal(dp.savedUrl, '');
});

test('L02: 游标 key 不再拼列表网址；登录后配置变了也读同一个 key；旧 key 的进度会被认领迁移', async () => {
  // 新 key 与网址/登录态无关
  assert.equal(
    sourceCursorKey('fliggy', { city: '郑州', province: '河南' }),
    'source|fliggy|city=郑州|province=河南',
  );
  assert.equal(sourceCursorKey('dianping', { city: '郑州', province: '河南' }), 'source|dianping|city=郑州|province=河南');

  const dir = tmpDir('cursor-legacy');
  try {
    const store = await createStore({ dataDir: dir });
    const newKey = sourceCursorKey('fliggy', { city: '郑州', province: '河南' });
    // 旧版 key（拼了某个网址）里有进度 page=11
    await store.setCursor('source|fliggy|city=郑州|url=https://www.fliggy.com/jiudian/', { version: 1, page: 11, round: 1, updatedAt: '2026-12-20T01:00:00.000Z' });
    await store.setCursor('source|fliggy|city=郑州|url=https://hotel.fliggy.com/hotel_list3.htm?city=410100', { version: 1, page: 15, round: 1, updatedAt: '2026-12-20T02:00:00.000Z' });
    // 别的城市的旧 key 不能被误认
    await store.setCursor('source|fliggy|city=洛阳|url=https://www.fliggy.com/jiudian/', { version: 1, page: 99, round: 1, updatedAt: '2026-12-20T03:00:00.000Z' });
    assert.equal(await readSourceCursor(store, newKey), null);

    const adopted = await adoptLegacyCursor(store, newKey, ['source|fliggy|city=郑州|url=']);
    assert.equal(adopted.page, 15, '取同城旧 key 里最新的一条');
    assert.equal(adopted.migratedFrom, 'source|fliggy|city=郑州|url=https://hotel.fliggy.com/hotel_list3.htm?city=410100');
    assert.equal((await readSourceCursor(store, newKey)).page, 15);
    // 新 key 已有进度后不再迁移（adoptLegacyCursor 只用于补齐缺失）
    await writeSourceCursor(store, newKey, { page: 21, round: 1 });
    assert.equal((await readSourceCursor(store, newKey)).page, 21);
    await store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('L03: 登录流程（loginAndCapture 保存配置）不碰线索库游标：登录后同一个游标 key 仍指向原来的页码', async () => {
  const dir = tmpDir('login-cursor');
  const cfgFile = path.join(dir, 'leads.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ defaultProvince: '河南', defaultCity: '郑州' }), 'utf8');
  try {
    // 模拟「先爬了一段」：线索库里已有 fliggy 游标 page=11
    const store = await createStore({ dataDir: dir });
    const key = sourceCursorKey('fliggy', { city: '郑州', province: '河南' });
    await store.setCursor(key, { version: 1, page: 11, round: 1, updatedAt: NOW.toISOString() });
    await store.close();

    // 模拟一次飞猪登录（子进程里设好 QJ_CONFIG 再跑 loginAndCapture，和面板 spawn 的 login 进程一致）：
    // 登录窗口停在带动态参数的酒店列表页
    const script = path.join(dir, 'fake-login.mjs');
    const rootUrl = pathToFileURL(ROOT).href + '/';
    fs.writeFileSync(script, `
      const { loginAndCapture } = await import(${JSON.stringify(rootUrl + 'src/leads/login-helper.mjs')});
      const { loadConfig } = await import(${JSON.stringify(rootUrl + 'src/leads/config.mjs')});
      const fakeLaunch = async () => ({ cdp: { send: async () => ({}) }, child: { exitCode: 0, kill() {} } });
      const fakeConnect = () => ({
        newPage: async () => ({ sessionId: 's1' }), goto: async () => {},
        evaluate: async () => 'https://hotel.fliggy.com/hotel_list3.htm?city=410100&checkIn=2026-12-29&searchId=zzz',
        send: async (m) => (m === 'Network.getAllCookies'
          ? { cookies: [{ name: 'unb', value: '1', domain: '.fliggy.com' }, { name: 'cookie2', value: '2', domain: '.fliggy.com' }] }
          : {}),
      });
      const res = await loginAndCapture('fliggy', {
        cfg: loadConfig(), dataDir: ${JSON.stringify(dir)}, city: '郑州', waitForUser: async () => {},
        log: () => {}, save: true, launchImpl: fakeLaunch, connect: fakeConnect,
      });
      console.log('LOGIN_RESULT ' + JSON.stringify(res));
    `, 'utf8');
    const loginOut = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script], { cwd: os.tmpdir(), windowsHide: true, env: { ...process.env, QJ_CONFIG: cfgFile } });
      let text = '';
      child.stdout.on('data', (b) => { text += b; });
      child.stderr.on('data', (b) => { text += b; });
      child.on('error', reject);
      child.on('close', () => resolve(text));
    });
    assert.match(loginOut, /LOGIN_RESULT \{"ok":true/, loginOut);
    const savedCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(savedCfg.fliggyUrl, 'https://hotel.fliggy.com/hotel_list3.htm', '登录保存的列表网址已规范化，不带易变参数');
    assert.equal(savedCfg.fliggyCookie, 'unb=1; cookie2=2');

    // 登录后游标 key 不变、进度还在 page=11
    const store2 = await createStore({ dataDir: dir });
    const back = await readSourceCursor(store2, key);
    assert.equal(back.page, 11);
    assert.deepEqual(await readSourceCursor(store2, sourceCursorKey('fliggy', { city: '郑州', province: '河南' })), back);
    await store2.close();
  } finally {
    rmDir(dir);
  }
});

test('L04: CLI 真实路径——旧版（带 url 的 key）里的进度被沿用；登录改了配置里的列表网址后仍从上次页继续', async () => {
  const dir = tmpDir('cli-legacy');
  const cfgFile = path.join(dir, 'leads.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ defaultProvince: '河南', defaultCity: '郑州' }), 'utf8');
  // 本地模拟飞猪列表页（HTML 解析路径）：验证 CLI 启动时会认领旧 key 并输出续爬页码
  const pageHtml = `<html><script>window.__INITIAL_STATE__ = ${JSON.stringify({ hotelList: [{ shid: 9001, name: '郑州迁移测试酒店', address: '郑州金水路1号', cityName: '郑州' }] })};</script></html>`;
  const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(pageHtml); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/hotel_list3.htm`;
  const store = await createStore({ dataDir: dir });
  await store.setCursor(`source|fliggy|city=郑州|url=${url}`, { version: 1, page: 11, round: 1, updatedAt: NOW.toISOString() });
  await store.close();
  try {
    const out = await new Promise((resolve) => {
      const child = spawn(process.execPath, [
        path.join(ROOT, 'src', 'leads-cli.mjs'), 'collect', '--data-dir', dir, '--source', 'fliggy',
        '--province', '河南', '--city', '郑州', '--fliggy-url', url, '--no-export',
      ], { cwd: os.tmpdir(), windowsHide: true, env: { ...process.env, LEADS_NO_DIALOG: '1', QJ_CONFIG: cfgFile, QJ_DESKTOP: '1' } });
      let text = '';
      child.stdout.on('data', (b) => { text += b; });
      child.stderr.on('data', (b) => { text += b; });
      child.on('close', () => resolve(text));
    });
    assert.match(out, /沿用旧版进度记录/, 'CLI 认领了旧 key 的游标');
    assert.match(out, /续爬：第 11 页起/, '迁移后从旧进度（第 11 页）继续，而不是第 1 页');
    const store2 = await createStore({ dataDir: dir });
    const migrated = await readSourceCursor(store2, sourceCursorKey('fliggy', { city: '郑州', province: '河南' }));
    assert.ok(migrated, '新 key 已写入');
    await store2.close();
    // 旧 key 的记录仍在（迁移不删除旧记录），但后续读取/写入都走新 key
    const store3 = await createStore({ dataDir: dir });
    assert.equal((await readSourceCursor(store3, `source|fliggy|city=郑州|url=${url}`)).page, 11);
    await store3.close();
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmDir(dir);
  }
});
