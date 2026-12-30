import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { launchChrome } from '../ctrip/ctrip_hotel_scraper.mjs';
import { adaptCdp } from '../ctrip/cdp_adapter.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowserExe(explicit = '') {
  const list = [
    explicit || process.env.CHROME_PATH || '',
    path.join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
  for (const p of list) { try { if (fs.existsSync(p)) return p; } catch { /* */ } }
  return '';
}

function extractCookieHeader(cookies, domain) {
  const d = String(domain || '').replace(/^\./, '').toLowerCase();
  return (Array.isArray(cookies) ? cookies : [])
    .filter((c) => {
      if (!c || !c.name || c.value === undefined || c.value === null) return false;
      const h = String(c.domain || '').replace(/^\./, '').toLowerCase();
      return h === d || h.endsWith('.' + d);
    })
    .map((c) => `${c.name}=${c.value}`).join('; ');
}

async function closePlainBrowser(child, profileDir) {
  try {
    const ps = `$p = Get-Process -Id ${(child && child.pid) || 0} -ErrorAction SilentlyContinue; if ($p) { $p.CloseMainWindow() | Out-Null }`;
    spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 8000, windowsHide: true });
  } catch { /* */ }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!child || child.exitCode !== null) break;
    await sleep(300);
  }
  try {
    const needle = String(profileDir).replace(/'/g, "''");
    const ps = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${needle}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 8000, windowsHide: true });
  } catch { /* */ }
  await sleep(500);
}

async function safeClose(browser) {
  try {
    if (browser?.cdp?.send) await Promise.race([browser.cdp.send('Browser.close'), sleep(1500)]);
  } catch { /* */ }
  try { if (browser?.child) browser.child.kill(); } catch { /* */ }
}

function parseCookiePairs(cookie) {
  return String(cookie || '').split(';').map((s) => s.trim()).filter(Boolean).map((p) => {
    const i = p.indexOf('=');
    return i > 0 ? { name: p.slice(0, i).trim(), value: p.slice(i + 1).trim() } : null;
  }).filter(Boolean);
}

/**
 * 用已保存 Cookie 启一次普通 Chrome 打开飞猪酒店列表页，让页面重新签发 tfstk 等风控 Cookie，
 * 再通过 CDP 读回刷新后的 Cookie（独立临时 profile，不影响用户目录）。
 */
export async function refreshFliggyCookie({ cookie = '', cityCode = '', city = '', chrome = '', waitMs = 10000, log = () => {} } = {}) {
  const pairs = parseCookiePairs(cookie);
  if (!pairs.length) throw new Error('没有可用的飞猪登录 Cookie');
  const exe = findBrowserExe(chrome);
  if (!exe) throw new Error('找不到 Chrome / Edge，无法刷新飞猪登录态');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qj-fliggy-refresh-'));
  const origCwd = process.cwd();
  const profile = path.join(work, 'profile');
  let browser = null;
  let child = null;
  process.chdir(work);
  try {
    browser = await launchChrome({ profileDir: profile, headful: true, port: 0, keepOpen: false, chrome: exe, cdpUrl: '', proxyBypass: '', noProxy: true });
    let cdp = adaptCdp(browser.cdp);
    const p1 = await cdp.newPage('about:blank');
    const expires = Math.floor(Date.now() / 1000) + 86400 * 30;
    for (const c of pairs) {
      try {
        await cdp.send('Network.setCookie', { name: c.name, value: c.value, domain: '.fliggy.com', path: '/', secure: true, expires }, p1.sessionId);
      } catch { /* */ }
    }
    await safeClose(browser);
    browser = null;
    await sleep(800);

    const code = String(cityCode || '').trim();
    const url = code ? `https://hotel.fliggy.com/hotel_list3.htm?city=${encodeURIComponent(code)}` : 'https://www.fliggy.com/jiudian/';
    child = spawn(exe, [
      `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
      '--window-size=1600,1000', '--no-proxy-server', '--disable-blink-features=AutomationControlled', url,
    ], { stdio: 'ignore' });
    await sleep(Math.max(3000, Number(waitMs) || 10000));
    await closePlainBrowser(child, profile);
    child = null;

    browser = await launchChrome({ profileDir: profile, headful: true, port: 0, keepOpen: false, chrome: exe, cdpUrl: '', proxyBypass: '', noProxy: true });
    cdp = adaptCdp(browser.cdp);
    const p2 = await cdp.newPage('about:blank');
    const r = await cdp.send('Network.getAllCookies', {}, p2.sessionId);
    const header = extractCookieHeader(r.cookies || [], 'fliggy.com');
    await safeClose(browser);
    browser = null;
    await sleep(400);
    if (!header) throw new Error('未读取到刷新后的飞猪 Cookie');
    log('飞猪登录态已刷新');
    return header;
  } finally {
    if (browser) await safeClose(browser);
    try { if (child) child.kill(); } catch { /* */ }
    try { process.chdir(origCwd); } catch { /* */ }
    await sleep(300);
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* */ }
  }
}

export default { refreshFliggyCookie };
