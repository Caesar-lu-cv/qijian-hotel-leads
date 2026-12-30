import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { launchChrome } from '../ctrip/ctrip_hotel_scraper.mjs';
import { adaptCdp } from '../ctrip/cdp_adapter.mjs';
import { extractCookieHeader, findBrowserExe, closePlainBrowser } from './login-helper.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function safeClose(browser) {
  try {
    if (browser?.cdp?.send) await Promise.race([browser.cdp.send('Browser.close'), sleep(1500)]);
  } catch { /* */ }
  try { if (browser?.child) browser.child.kill(); } catch { /* */ }
}

function parseCookiePairs(cookie) {
  return String(cookie || '').split(';').map((s) => s.trim()).filter(Boolean).map((p) => {
    const i = p.indexOf('=');
    if (i <= 0) return null;
    return { name: p.slice(0, i).trim(), value: p.slice(i + 1).trim() };
  }).filter(Boolean);
}

/**
 * BOSS code=37 安全校验（zpData.seed/ts/name）刷新：
 * 用已保存 Cookie 启动一次真实 Chrome 打开搜索页，让页面安全 JS 重新生成 __zp_stoken__ 等 Cookie，
 * 再通过 CDP 读取刷新后的 Cookie。全程使用临时 profile，不触碰用户的浏览器目录。
 */
export async function refreshBossCookie({ cookie = '', cityCode = '', query = '酒店', chrome = '', timeoutMs = 20000, log = () => {} } = {}) {
  const pairs = parseCookiePairs(cookie);
  if (!pairs.length) throw new Error('没有可用的 BOSS 登录 Cookie');
  const exe = findBrowserExe(chrome);
  if (!exe) throw new Error('找不到 Chrome / Edge，无法刷新 BOSS 安全令牌');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qj-boss-refresh-'));
  const origCwd = process.cwd();
  const profile = path.join(work, 'profile');
  let browser = null;
  let child = null;
  process.chdir(work);
  try {
    // 1) 通过 CDP 写入持久化 Cookie（临时 profile）
    browser = await launchChrome({ profileDir: profile, headful: true, port: 0, keepOpen: false, chrome: exe, cdpUrl: '', proxyBypass: '', noProxy: true });
    let cdp = adaptCdp(browser.cdp);
    const p1 = await cdp.newPage('about:blank');
    const expires = Math.floor(Date.now() / 1000) + 86400 * 30;
    for (const c of pairs) {
      try {
        await cdp.send('Network.setCookie', { name: c.name, value: c.value, domain: '.zhipin.com', path: '/', secure: true, expires }, p1.sessionId);
      } catch { /* 单个 Cookie 失败不阻断 */ }
    }
    await safeClose(browser);
    browser = null;
    await sleep(900);

    // 2) 普通浏览器（无调试参数）打开 BOSS 搜索页，让页面安全 JS 触发并写入新的 __zp_stoken__
    const url = `https://www.zhipin.com/web/geek/job?query=${encodeURIComponent(query || '酒店')}&city=${encodeURIComponent(cityCode || '')}`;
    child = spawn(exe, [
      `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
      '--window-size=1600,1000', '--no-proxy-server', '--disable-blink-features=AutomationControlled', url,
    ], { stdio: 'ignore' });
    const cookiesFile = path.join(profile, 'Default', 'Network', 'Cookies');
    const t0 = Date.now();
    let initialMtime = null;
    let changed = false;
    while (Date.now() - t0 < timeoutMs) {
      await sleep(500);
      try {
        const st = fs.statSync(cookiesFile);
        if (initialMtime === null) initialMtime = st.mtimeMs;
        else if (st.mtimeMs > initialMtime) { changed = true; break; }
      } catch { /* 文件尚未生成 */ }
    }
    log(changed ? 'BOSS 页面安全脚本已刷新令牌' : 'BOSS 页面等待超时，仍尝试读取当前 Cookie');
    await sleep(1800);
    await closePlainBrowser(child, profile);
    child = null;

    // 3) 再通过 CDP 读出刷新后的 Cookie
    log('读取刷新后的 BOSS 登录态…');
    browser = await launchChrome({ profileDir: profile, headful: true, port: 0, keepOpen: false, chrome: exe, cdpUrl: '', proxyBypass: '', noProxy: true });
    cdp = adaptCdp(browser.cdp);
    let p2;
    try { p2 = await cdp.newPage('about:blank'); } catch (e) { log('打开 CDP 空白页失败：' + e.message); throw e; }
    let r;
    try { r = await cdp.send('Network.getAllCookies', {}, p2.sessionId); } catch (e) { log('读取 Cookie 失败：' + e.message); throw e; }
    const cookies = r.cookies || [];
    const header = extractCookieHeader(cookies, 'zhipin.com');
    await safeClose(browser);
    browser = null;
    await sleep(500);
    if (!header) throw new Error('未读取到刷新后的 BOSS Cookie');
    return header;
  } finally {
    if (browser) await safeClose(browser);
    try { if (child) child.kill(); } catch { /* */ }
    try { process.chdir(origCwd); } catch { /* */ }
    await sleep(300);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* */ }
  }
}

export default { refreshBossCookie };
