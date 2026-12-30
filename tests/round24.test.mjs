import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readAppVersion } from '../src/leads/config.mjs';
import { service } from '../desktop/service.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const tmpDir = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `qj-${label}-`));
const rmDir = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 句柄延迟释放 */ } };

test('V01: 界面/CLI 版本号运行时取自 package.json，desktop/ 与 src/ 不再写死旧版本号', () => {
  assert.equal(readAppVersion(), pkgVersion);
  // 桌面界面左下角：动态插值，不再写死「桌面版 1.8.12」
  const html = fs.readFileSync(path.join(ROOT, 'desktop', 'index.html'), 'utf8');
  assert.ok(html.includes('桌面版　{{appVersion}}'), 'footer 版本号用运行时变量渲染');
  assert.ok(!/桌面版[\s　]*\d+\.\d+\.\d+/.test(html), 'index.html 里没有写死的版本号');
  const appjs = fs.readFileSync(path.join(ROOT, 'desktop', 'app.js'), 'utf8');
  assert.ok(appjs.includes("call('version')"), 'app.js 启动时向主进程/服务取版本号');
  assert.ok(/return \{[^}]*appVersion\}/.test(appjs), 'appVersion 暴露给模板');
  const mainjs = fs.readFileSync(path.join(ROOT, 'desktop', 'main.mjs'), 'utf8');
  assert.ok(mainjs.includes('version:app.getVersion()'), '主进程把 app.getVersion() 传给服务');
  const svc = fs.readFileSync(path.join(ROOT, 'desktop', 'service.mjs'), 'utf8');
  assert.ok(svc.includes("api.post('/version'"), '服务提供 /version 接口');

  // desktop/ 与 src/ 里不再有写死的旧版本号（平台提示语里的 1.8.9、CLI 1.5.0、离线版 1.1.0、引擎 2.1.0 都已清掉）
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const files = [...walk(path.join(ROOT, 'desktop')), ...walk(path.join(ROOT, 'src'))].filter((f) => /\.(js|mjs|cjs|html|json)$/.test(f));
  const hits = [];
  for (const f of files) {
    if (f.endsWith(path.join('src', 'leads', 'cursor.mjs'))) continue; // 游标迁移说明里合理提到 1.8.14/1.8.15 的旧 key 格式
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
    lines.forEach((l, i) => {
      if (/\b1\.8\.1[0-6]\b/.test(l) || /\b1\.5\.0\b/.test(l) || /\b1\.1\.0\b/.test(l) || /\b2\.1\.0\b/.test(l)) hits.push(`${path.relative(ROOT, f)}:${i + 1}: ${l.trim().slice(0, 100)}`);
      if (/\b1\.8\.9\b/.test(l)) hits.push(`${path.relative(ROOT, f)}:${i + 1}: ${l.trim().slice(0, 100)}`);
      if (/const VERSION\s*=\s*['"]/.test(l)) hits.push(`${path.relative(ROOT, f)}:${i + 1}: ${l.trim().slice(0, 100)}`);
    });
  }
  assert.deepEqual(hits, [], 'desktop/ 与 src/ 里没有写死的版本号');

  // CLI 的 version 输出 = package.json 版本（不再写死 1.5.0）
  const r = spawnSync(process.execPath, [path.join(ROOT, 'src', 'leads-cli.mjs'), 'version'], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, QJ_APP_VERSION: '' },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(String(r.stdout).trim(), pkgVersion);
});

test('V02: 桌面服务 /version 返回运行时版本（主进程 app.getVersion() 优先，否则读 package.json）；界面模板渲染出当前版本', async () => {
  const prevDb = process.env.DATABASE_URL;
  const prevDialog = process.env.LEADS_NO_DIALOG;
  process.env.LEADS_NO_DIALOG = '1';
  const dir1 = tmpDir('v02a');
  const dir2 = tmpDir('v02b');
  const stubUi = { site() {}, pick() {}, folder() {}, show() {}, open() {} };
  try {
    // 不带 version（开发/测试直接起服务）→ 运行时从 package.json 读
    const api = await service(dir1, stubUi);
    try {
      const r = api.inject ? await api.inject({ method: 'POST', url: '/version', payload: {} }) : await api({ method: 'POST', url: '/version', payload: {} });
      assert.equal(r.json().version, pkgVersion);
    } finally { await api.close(); }
    // 主进程传了 app.getVersion()（打包后）→ 用主进程给的
    const api2 = await service(dir2, { ...stubUi, version: '9.9.9-test' });
    try {
      const r = await api2.inject({ method: 'POST', url: '/version', payload: {} });
      assert.equal(r.json().version, '9.9.9-test');
    } finally { await api2.close(); }

    // 静态渲染检查：把 index.html 的 {{appVersion}} 换成 /version 返回的版本 → 左下角显示「桌面版　<版本>」
    const html = fs.readFileSync(path.join(ROOT, 'desktop', 'index.html'), 'utf8');
    const rendered = html.replace(/\{\{appVersion\}\}/g, pkgVersion);
    const footer = (rendered.match(/<footer>[\s\S]*?<\/footer>/) || [''])[0];
    assert.ok(footer.includes(`桌面版　${pkgVersion}`), `footer 应显示当前版本，实际：${footer}`);
    assert.ok(!footer.includes('1.8.12'));
  } finally {
    if (prevDb === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prevDb;
    if (prevDialog === undefined) delete process.env.LEADS_NO_DIALOG; else process.env.LEADS_NO_DIALOG = prevDialog;
    rmDir(dir1);
    rmDir(dir2);
  }
});
