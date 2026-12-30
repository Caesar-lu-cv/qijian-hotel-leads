import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT, CONFIG_PATH, loadConfig, saveConfig } from './config.mjs';
import { adaptCdp } from '../ctrip/cdp_adapter.mjs';
import { launchChrome } from '../ctrip/ctrip_hotel_scraper.mjs';
import { buildDianpingCityUrl, DIANPING_LOGIN_URL } from './sources/dianping.mjs';
import { FLIGGY_DEFAULT_URL, buildFliggyListUrl, isFliggyGenericUrl } from './sources/fliggy.mjs';

/** 携程官方登录页（手机号验证码 / 携程 App 扫码都在这一页完成）。 */
export const CTRIP_LOGIN_URL = 'https://passport.ctrip.com/user/login';

/**
 * 登录助手：在带独立用户目录的浏览器窗口里由客户本人手动登录，
 * 登录后自动把该平台的 Cookie 和当前酒店列表页 URL 保存到本机配置。
 * 账号密码不经过本程序，也不写入磁盘。
 */
export const LOGIN_SOURCES = {
  boss: {
    key: 'boss', label: 'BOSS 直聘', url: 'https://www.zhipin.com/',
    domain: 'zhipin.com', cookieKey: 'bossCookie', urlKey: '',
    proxyBypass: '*.zhipin.com;zhipin.com', noProxy: true,
    plain: true,
    hint: '登录后可在 BOSS 直聘页面搜索“酒店”，不用复制 Cookie。',
  },
  fliggy: {
    key: 'fliggy', label: '飞猪', url: FLIGGY_DEFAULT_URL,
    domain: 'fliggy.com', cookieKey: 'fliggyCookie', urlKey: 'fliggyUrl',
    hint: '登录窗口会直接打开飞猪酒店频道；登录后直接回来点「我已登录完成」即可，页面地址会自动保存。',
  },
  dianping: {
    key: 'dianping', label: '大众点评', url: 'https://www.dianping.com/',
    domain: 'dianping.com', cookieKey: 'dianpingCookie', urlKey: 'dianpingUrl',
    hint: '登录窗口会打开大众点评官方 PC 登录页（account.dianping.com/pclogin），用点评 App 扫码或账号登录后回来点「我已登录完成」即可；采集列表网址留空时会按所选城市自动生成。',
  },
  ctrip: {
    key: 'ctrip', label: '携程', url: CTRIP_LOGIN_URL,
    domain: 'ctrip.com', cookieKey: 'ctripCookie', urlKey: '',
    hint: '登录窗口会打开携程官方登录页（passport.ctrip.com/user/login），用手机号验证码或携程 App 扫码登录后回来点「我已登录完成」即可；登录态会保存在本机，后续按城市采集时自动复用。',
  },
};

export function loginSourceInfo(source) {
  const key = String(source || '').trim().toLowerCase();
  const info = LOGIN_SOURCES[key];
  if (!info) throw new Error(`未知登录平台：${source}（可选 boss / fliggy / dianping / ctrip）`);
  return info;
}

/** 登录窗口起始页：大众点评/携程打开官方登录页；飞猪打开酒店频道；BOSS 打开首页。 */
export function loginStartUrl(source, city = '') {
  const info = loginSourceInfo(source);
  if (info.key === 'dianping') return DIANPING_LOGIN_URL;
  if (info.key === 'ctrip') return CTRIP_LOGIN_URL;
  if (info.key === 'fliggy') return buildFliggyListUrl({ city }) || info.url;
  return info.url;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export function findBrowserExe(explicit) {
  const list = [
    explicit || '',
    path.join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
  for (const p of list) {
    try { if (fs.existsSync(p)) return p; } catch { /* */ }
  }
  return '';
}

export async function closePlainBrowser(child, profileDir) {
  // 先温和关闭窗口，让 Chrome 把 Cookie 刷进磁盘
  try {
    const ps = `$p = Get-Process -Id ${(child && child.pid) || 0} -ErrorAction SilentlyContinue; if ($p) { $p.CloseMainWindow() | Out-Null }`;
    spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 8000, windowsHide: true });
  } catch { /* */ }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!child || child.exitCode !== null) break;
    await sleep(300);
  }
  // 还活着就强制清理这个登录专用 profile 的进程（不碰用户自己的浏览器）
  try {
    const needle = String(profileDir).replace(/'/g, "''");
    const ps = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${needle}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 8000, windowsHide: true });
  } catch { /* */ }
  await sleep(600);
}

export function cookieDomainMatches(domain, host) {
  const d = String(domain || '').replace(/^\./, '').toLowerCase();
  const h = String(host || '').toLowerCase();
  if (!d || !h) return false;
  return h === d || h.endsWith('.' + d);
}

export function extractCookieHeader(cookies, domain) {
  // 同名 Cookie 可能分别挂在 .ctrip.com 和 hotels.ctrip.com 上，只保留最后一次出现的值
  const pairs = new Map();
  for (const c of (Array.isArray(cookies) ? cookies : [])) {
    if (!c || !c.name || c.value === undefined || c.value === null) continue;
    if (!cookieDomainMatches(domain, c.domain)) continue;
    pairs.set(c.name, c.value);
  }
  return [...pairs].map(([name, value]) => `${name}=${value}`).join('; ');
}

export function isUsablePageUrl(url, domain) {
  try {
    const u = new URL(String(url || ''));
    if (!/^https?:$/.test(u.protocol)) return false;
    if (!cookieDomainMatches(domain, u.hostname)) return false;
    if (/(^|\.)(login|passport|signin)\./.test(u.hostname.toLowerCase())) return false;
    if (/(login|signin|passport)/i.test(u.pathname)) return false;
    if (/(app-m-user-growth|noshop|\/app\/|\/download\/|punish|x5sec|_____tmd_____)/i.test(u.pathname + u.search)) return false;
    if (!u.pathname || u.pathname === '/') return false;
    return true;
  } catch {
    return false;
  }
}

export function buildLoginConfigUpdate(cfg, source, cookies, currentUrl = '', { city = '' } = {}) {
  const info = loginSourceInfo(source);
  const header = extractCookieHeader(cookies, info.domain);
  const updated = { ...(cfg || {}) };
  if (header) updated[info.cookieKey] = header;
  let savedUrl = '';
  // 大众点评的列表网址改为按所选城市自动生成（城市切换后不会串城市），登录时不再把当前城市页写死进配置
  if (info.urlKey && info.key !== 'dianping') {
    if (info.key === 'fliggy') {
      // 飞猪只保存可用的酒店列表页；登录窗口里的地址会随登录/跳转/日期参数变化，不能让它覆盖已有配置：
      //  · 已有含 {city} 的多城市轮换模板 → 原样保留，绝不用登录窗口里的固定城市地址覆盖
      //  · 已有自定义列表网址（非通用频道页）→ 保留用户配置
      //  · 标准酒店列表页（hotel_list3.htm / ajax/hotelList.htm）→ 只保存不带查询串的规范地址（城市按所选城市自动解析）
      //  · 其它可用页面且当前没配/配的是通用频道页 → 保存
      const existing = String(updated.fliggyUrl || '').trim();
      const canonicalize = (u) => {
        try {
          const x = new URL(u);
          if (/(^|\.)hotel\.fliggy\.com$/i.test(x.hostname) && /^\/(?:hotel_list3\.htm|ajax\/hotelList\.htm)$/i.test(x.pathname)) {
            return `${x.protocol}//${x.host}${x.pathname}`;
          }
        } catch { /* 非法地址按原样处理 */ }
        return String(u).trim();
      };
      if (!existing.includes('{city}')) {
        if (isUsablePageUrl(currentUrl, info.domain) && !isFliggyGenericUrl(currentUrl)) {
          if (!existing || isFliggyGenericUrl(existing)) {
            const saved = canonicalize(currentUrl);
            updated.fliggyUrl = saved;
            savedUrl = saved;
          }
        } else if (!existing) {
          const canonical = buildFliggyListUrl({ city });
          if (canonical) { updated.fliggyUrl = canonical; savedUrl = canonical; }
        }
      }
    } else if (isUsablePageUrl(currentUrl, info.domain)) {
      updated[info.urlKey] = String(currentUrl).trim();
      savedUrl = String(currentUrl).trim();
    }
  }
  return {
    updated, hasCookie: Boolean(header),
    cookieCount: header ? header.split('; ').filter(Boolean).length : 0,
    savedUrl,
  };
}

export async function loginAndCapture(source, {
  cfg = loadConfig(), dataDir, waitForUser, log = () => {}, save = true,
  launchImpl = launchChrome, connect = adaptCdp, timeoutMs = 20000,
  city = '',
} = {}) {
  const info = loginSourceInfo(source);
  const startUrl = loginStartUrl(info.key, city);
  if (typeof waitForUser !== 'function') throw new Error('缺少 waitForUser 等待登录完成的回调');
  const dir = dataDir ? path.resolve(dataDir) : path.join(ROOT, 'data');
  const profileDir = path.join(dir, 'login-profiles', info.key);
  fs.mkdirSync(profileDir, { recursive: true });
  log(`打开 ${info.label} 登录窗口（会话保存在 ${profileDir}）`);
  log(`登录页：${startUrl}`);
  log(info.hint);
  let browser = null;
  let plainChild = null;
  try {
    let cdp = null;
    let sessionId;
    if (info.plain) {
      // 普通浏览器（无任何调试参数）：BOSS 会检测 CDP 并把页面跳成 about:blank
      const exe = findBrowserExe(cfg.chrome || '');
      if (!exe) throw new Error('找不到 Chrome / Edge 浏览器，请先安装 Chrome');
      const flags = [
        `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check',
        '--window-size=1600,1000',
        ...(info.proxyBypass ? [`--proxy-bypass-list=${info.proxyBypass}`] : []),
        ...(info.noProxy ? ['--no-proxy-server'] : []),
        startUrl,
      ];
      plainChild = spawn(exe, flags, { stdio: 'ignore' });
      log('已打开专用登录窗口，登录完成后回到工具点「我已登录完成」');
      await waitForUser(info);
      // 登录完成：先关闭浏览器让 Cookie 落盘，再用同一 profile 短连一次 CDP 读取 Cookie
      await closePlainBrowser(plainChild, profileDir);
      browser = await launchImpl({
        profileDir, headful: true, port: 0, keepOpen: false,
        chrome: cfg.chrome || '', cdpUrl: cfg.cdpUrl || '',
        proxyBypass: '', noProxy: true,
      });
      cdp = connect(browser.cdp);
      try { sessionId = (await cdp.newPage('about:blank')).sessionId; } catch { sessionId = undefined; }
    } else {
      browser = await launchImpl({
        profileDir, headful: true, port: 0, keepOpen: false,
        chrome: cfg.chrome || '', cdpUrl: cfg.cdpUrl || '',
        proxyBypass: info.proxyBypass || '', noProxy: Boolean(info.noProxy),
      });
      cdp = connect(browser.cdp);
      ({ sessionId } = await cdp.newPage('about:blank'));
      await cdp.goto(sessionId, startUrl, timeoutMs);
      await waitForUser(info);
    }
    let cookies = [];
    for (const method of ['Network.getAllCookies', 'Storage.getCookies']) {
      for (const sid of [sessionId, undefined]) {
        try {
          const r = await cdp.send(method, {}, sid);
          if (r && Array.isArray(r.cookies) && r.cookies.length) { cookies = r.cookies; break; }
        } catch { /* 尝试另一种 CDP 方法/会话作用域 */ }
      }
      if (cookies.length) break;
    }
    let currentUrl = '';
    if (!info.plain) {
      try { currentUrl = await cdp.evaluate(sessionId, 'location.href'); } catch { /* 页面已关闭则留空 */ }
    }
    if (info.key === 'boss') {
      const names = (cookies || []).filter((c) => cookieDomainMatches(info.domain, c.domain)).map((c) => c.name);
      if (!names.includes('wt2')) {
        throw new Error('未检测到 BOSS 登录态（缺少 wt2 Cookie）；请先在登录窗口里完成登录，再点「我已登录完成」');
      }
    }
    if (info.key === 'dianping') {
      const names = (cookies || []).filter((c) => cookieDomainMatches(info.domain, c.domain)).map((c) => c.name);
      if (!names.includes('dper')) {
        throw new Error('未检测到大众点评登录态（缺少 dper Cookie）；请先在登录窗口用点评 App 扫码或账号登录，看到已登录后再点「我已登录完成」');
      }
    }
    if (info.key === 'ctrip') {
      const names = (cookies || []).filter((c) => cookieDomainMatches(info.domain, c.domain)).map((c) => c.name);
      if (!names.includes('cticket') && !names.includes('_udl')) {
        throw new Error('未检测到携程登录态（缺少 cticket / _udl Cookie）；请先在登录窗口用手机号验证码或携程 App 扫码完成登录，看到已登录后再点「我已登录完成」');
      }
    }
    const res = buildLoginConfigUpdate(cfg, info.key, cookies, currentUrl, { city: city || cfg.defaultCity || '' });
    if (!res.hasCookie) {
      throw new Error(`没有捕获到 ${info.label} 的登录 Cookie；请确认已在浏览器中登录后再点确定`);
    }
    if (save) saveConfig(res.updated);
    log(`已保存 ${info.label} 登录态：${res.cookieCount} 个 Cookie${res.savedUrl ? '，酒店列表页 URL 已保存' : ''}`);
    return {
      ok: true, source: info.key, cookieCount: res.cookieCount,
      savedUrl: res.savedUrl, configPath: save ? CONFIG_PATH : '',
    };
  } finally {
    try { const p = browser?.cdp?.send?.('Browser.close'); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch { /* ignore */ }
    try { if (browser?.child && browser.child.exitCode === null) browser.child.kill(); } catch { /* ignore */ }
    try { if (plainChild && plainChild.exitCode === null) plainChild.kill(); } catch { /* ignore */ }
  }
}

export default {
  LOGIN_SOURCES, loginSourceInfo, cookieDomainMatches, extractCookieHeader,
  isUsablePageUrl, buildLoginConfigUpdate, loginAndCapture, loginStartUrl,
};
