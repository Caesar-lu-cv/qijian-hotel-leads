#!/usr/bin/env node
/**
 * ctrip_hotel_scraper.mjs —— 携程酒店列表「名称 / 地址 / 电话」采集器
 * ------------------------------------------------------------------
 * 零依赖：只用 Node 内置模块 + Chrome 官方 CDP 协议（不装 playwright/puppeteer）。
 * 原理：真实 Chrome 打开携程首页 → 在「目的地/酒店名称」输入框（图一红框处）清空并
 *       输入关键词 → 点「搜索」→ 首屏列表页 → 滚动加载全部卡片 → 对每个 hotelId
 *       在同源页面内 fetch 详情页 HTML，按四级优先级抽取 电话 / 地址 / 星级 / 评分。
 *
 * 为何不用纯 HTTP 直连：列表分页接口 POST m.ctrip.com/restapi/soa2/34951/fetchHotelList
 * 需要浏览器 JS 生成的 phantom-token / w-payload-source 签名头，脱离浏览器直接请求
 * 会返回空数据（Ack=Success 但 data 为空）。所以必须借真实浏览器上下文发请求。
 *
 * 用法：
 *   node ctrip_hotel_scraper.mjs --keyword 河南
 *   node ctrip_hotel_scraper.mjs --keyword 河南 --checkin 2026-11-18 --checkout 2026-11-19
 *   node ctrip_hotel_scraper.mjs --keyword 洛阳 --max-hotels 100 --headful
 *   node ctrip_hotel_scraper.mjs --list-url "https://hotels.ctrip.com/hotels/list?countryId=1&city=..." 
 *
 * 环境：Node >= 22（内置全局 WebSocket）。Windows 下双击 run.bat 即可。
 */

import { spawn, execFileSync } from 'node:child_process';
import readline from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/* ------------------------------------------------------------------ args */

function parseArgs(argv) {
  const o = {
    keyword: '',        // 关键词：河南、洛阳、三亚、某个区、某个地标都行，不写死
    checkin: '',
    checkout: '',
    maxHotels: 0,           // 0 = 不限，一直拿到没有为止
    maxScrollRounds: 0,     // 0 = 不限，一直滚到连续多轮没有新卡片
    jitter: 350,            // 每轮滚动的随机抖动(ms)，打散固定节奏
    sliceRest: 8,           // 每采多少个切片休息一次
    restMs: 30000,          // 每次休息多久(ms)，会再加随机
    stallRounds: 5,         // 连续多少轮没有新卡片就判定到底
    scrollWait: 1200,       // 每滚一次的等待毫秒；登录后会自动调小
    workers: 3,             // 详情页并发数（实测 5+ 容易被限流）
    batchSize: 40,          // 每批取多少家的详情
    outDir: path.join(process.cwd(), 'out'),
    // 用户目录放在纯英文路径下：Chrome 对含中文的 --user-data-dir 有时起不来
    profileDir: '',   // 留空=自动挑一个能用的英文目录（含中文路径会让 Chrome 起不来）
    chrome: process.env.CHROME_PATH || '',
    port: 0,
    headful: true,
    delay: 500,             // 每批之间的间隔(ms)
    retries: 2,
    listUrl: '',
    resume: true,
    selfTest: '',
    keepOpen: false,
    split: 'none',       // none | stars | auto | deep | adaptive
    urlsFile: '',
    plan: false,
    planUrl: '',
    cdpUrl: '',          // 接管已开着的浏览器（外部浏览器/AdsPower 等指纹环境）
    loginWait: 0        // >0 时等人工登录：打开浏览器后等用户登录完再继续
  };
  const alias = {
    '--keyword': 'keyword', '-k': 'keyword',
    '--checkin': 'checkin', '--checkout': 'checkout',
    '--max-hotels': 'maxHotels', '--max': 'maxHotels',
    '--out': 'outDir', '--profile': 'profileDir',
    '--chrome': 'chrome', '--port': 'port',
    '--delay': 'delay', '--retries': 'retries',
    '--rounds': 'maxScrollRounds', '--scroll-wait': 'scrollWait',
    '--workers': 'workers', '--batch': 'batchSize', '--stall': 'stallRounds',
    '--list-url': 'listUrl', '--self-test': 'selfTest',
    '--cdp-url': 'cdpUrl', '--attach': 'cdpUrl', '--ws': 'cdpUrl',
    '--jitter': 'jitter', '--slice-rest': 'sliceRest', '--rest-ms': 'restMs',
    '--split': 'split', '--urls': 'urlsFile', '--plan': 'planUrl',
    '--find-browser': 'findBrowser', '--browser': 'browser',
    '--login-wait': 'loginWait', '--login': 'loginWait'
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--headful') { o.headful = true; continue; }
    if (a === '--headless') { o.headful = false; continue; }
    if (a === '--no-resume') { o.resume = false; continue; }
    if (a === '--keep-open') { o.keepOpen = true; continue; }
    if (a === '-h' || a === '--help') { console.log(helpText()); process.exit(0); }
    if (a === '--find-browser') { o.findBrowser = true; continue; }
    if (a === '--login') {
      // 只写 --login 时默认等 300 秒人工登录
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) { o.loginWait = Number(next); i++; } else o.loginWait = 300;
      continue;
    }
    const key = alias[a];
    if (!key) { console.error('未知参数:', a); console.error(helpText()); process.exit(2); }
    const v = argv[++i];
    if (v === undefined) { console.error('参数缺值:', a); process.exit(2); }
    o[key] = typeof o[key] === 'number' ? Number(v) : v;
  }
  if (!o.checkin || !o.checkout) {
    const d = new Date();
    const fmt = (x) => `${x.getFullYear()}/${String(x.getMonth() + 1).padStart(2, '0')}/${String(x.getDate()).padStart(2, '0')}`;
    const t = new Date(d.getTime() + 86400000);
    o.checkin = o.checkin || fmt(d);
    o.checkout = o.checkout || fmt(t);
  }
  o.checkin = o.checkin.replace(/-/g, '/');
  o.checkout = o.checkout.replace(/-/g, '/');
  // 分片模式默认放宽上限
  const explicitMax = argv.some((x) => x === '--max-hotels' || x === '--max');
  if (!explicitMax && (o.split !== 'none' || o.urlsFile)) o.maxHotels = 0;
  if (o.planUrl) o.plan = true;
  // 登录模式：单列表不再封顶 → 默认不限量、快滚
  if (o.loginWait > 0) {
    if (!explicitMax) o.maxHotels = 0;                                // 0 = 不设上限
    if (!argv.some((x) => x === '--rounds')) o.maxScrollRounds = 0;    // 0 = 一直滚到底
    if (!argv.some((x) => x === '--scroll-wait')) o.scrollWait = 400;
    // 登录后单个列表滚到 ~800-900 家就会到底，所以默认开「星级×价格」32 片自动续采
    if (o.split === 'none' && !o.urlsFile) o.split = 'adaptive';
  }
  return o;
}

/* --------------------------------------------------- 0) 关键词 / 登录 */

/** 没给关键词就现场问，别写死省份 */
async function askKeyword() {
  if (!process.stdin.isTTY) return '';
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ans = await new Promise((res) => rl.question('要搜哪个地方？（河南 / 洛阳 / 三亚 / 某个区或地标都可以）: ', res));
  rl.close();
  return String(ans || '').trim();
}

export const LOGIN_STATE = `(() => {
  const t = (document.body && document.body.innerText) || '';
  const ck = document.cookie || '';
  const cookieLogin = /(^|;\\s*)(cticket|_udl|login_type)=/i.test(ck);
  const textLogin = /尊敬的|退出登录/.test(t);
  const w = document.querySelector('[class*="header_login_wrapper"], [class*="header_account"]');
  const stillLoginBtn = !!(w && /^\\s*登录\\s*$/.test((w.innerText || '').trim()));
  return { loggedIn: !stillLoginBtn && (cookieLogin || textLogin), cookieLogin, textLogin, stillLoginBtn };
})()`;

/** 打开浏览器让用户人工登录，检测到登录态再往下走 */
async function ensureLogin(cdp, sessionId, opt) {
  if (!opt.loginWait) return true;
  await goto(cdp, sessionId, 'https://www.ctrip.com/', 5000);
  let st = await evaluate(cdp, sessionId, LOGIN_STATE).catch(() => null);
  if (st && st.loggedIn) { log('检测到已经登录（沿用上次保存的登录状态）'); return true; }
  log('=====================================================');
  log('  浏览器已打开：请在弹出的窗口点右上角「登录」，扫码/输入账号完成登录');
  log(`  登录完不用按键，程序每 3 秒自己检测，最多等 ${opt.loginWait} 秒`);
  log('=====================================================');
  const deadline = Date.now() + opt.loginWait * 1000;
  while (Date.now() < deadline) {
    await sleep(3000);
    st = await evaluate(cdp, sessionId, LOGIN_STATE).catch(() => null);
    if (st && st.loggedIn) { log('✅ 检测到登录成功，开始采集'); return true; }
  }
  log('⚠ 等登录超时，按未登录状态继续（能采到的家数会少很多）');
  return false;
}

/* 把列表 URL 按「星级 × 价格档」切成若干小列表（每个小列表 ≤100 家，避免被封顶截断） */
export function planSlices(baseUrl, split) {
  const withFilters = (filters) => {
    const u = baseUrl.replace(/([?&])listFilters=[^&]*/g, '$1').replace(/[?&]$/, '');
    return u + (u.includes('?') ? '&' : '?') + 'listFilters=' + filters + '&locale=zh-CN&old=1';
  };
  const stars = [5, 4, 3, 2];
  const sorts = [1, 3, 4, 6, 9];   // 欢迎度/低价/高价/好评/评分 —— 换排序能翻到默认排序看不到的深尾和满房酒店
  const prices = ['0~100', '100~150', '150~200', '200~250', '250~350', '350~450', '450~550', '550~max'];
  const out = [];
  if (split === 'auto') {
    for (const price of prices) {
      for (const star of stars) out.push(withFilters(`29~1*29*1~1*2,16~${star}*16~${star},15~Range*15*${price},80~2*80*2`));
    }
  } else if (split === 'deep') {
    // 排序 × 价格档：能翻到默认排序里看不到的深尾酒店和满房/无报价房源
    for (const s of sorts) {
      for (const price of prices) out.push(withFilters(`29~1*29*1~1*2,17~${s}*17~${s},15~Range*15*${price},80~2*80*2`));
    }
    for (const star of stars) out.push(withFilters(`29~1*29*1~1*2,16~${star}*16~${star},80~2*80*2`));
  } else {
    for (const star of stars) out.push(withFilters(`29~1*29*1~1*2,16~${star}*16~${star},80~2*80*2`));
  }
  return out;
}

function helpText() {
  return `携程酒店采集器（搜哪个地方都可以，不写死省份）
--keyword <词>      目的地关键词：河南 / 洛阳 / 三亚 / 某个区 / 某个地标都行；不传会现场问
--login [秒]        打开浏览器后等你人工登录（默认等 300 秒），登录后能翻到的家数更多
--checkin  <日期>   入住日期 YYYY-MM-DD 或 YYYY/MM/DD，默认今天
--checkout <日期>   退房日期，默认明天
--max-hotels <n>    最多采集多少家，默认 0 = 不限（一直采到没有为止）
--find-browser      只检查本机有没有 Chrome/Edge，不采集（给客户排环境用）
--out <目录>        输出目录，默认 ./out
--list-url <url>    跳过首页搜索，直接打开这个列表 URL（可换城市/区域突破 100 上限）
--split stars       按星级分片（5/4/3/2 钻各采一遍再按 hotelId 去重），突破单列表 100 家上限
--split adaptive    自适应递归切片（默认，目标全部采全）：采不全就继续细分，缺口透明
--split auto        按 4 星级 × 8 价格档自动切 32 片（默认）
--split deep        排序(5种) × 价格档(8) + 星级 = 44 片，能翻到深尾/满房房源（最全，最慢）
--plan <列表URL>    只算切片计划，不启动浏览器，输出 out\slices_xxx.txt
--urls <文件>       一行一个列表 URL，按你给的切片批量采（城市/价格/区域随便切）
--jitter <ms>       每轮滚动的随机抖动，默认 350（打散固定节奏）
--slice-rest <n>    每采 n 个切片休息一次，默认 8
--rest-ms <ms>      每次休息时长，默认 30000（会再加随机）
--delay <ms>        每个详情请求间隔，默认 700
--headless          无头模式（更快，但更容易被访问限制拦）
--headful           有窗口模式（默认，成功率最高）
--no-resume         不读取上次进度，从头开始
--keep-open         采完不关浏览器
--self-test <html>  离线自检：解析本地保存的详情页 HTML，验证抽取规则
`;
}

/* ------------------------------------------------------------------ utils */

const log = (...a) => console.log(new Date().toLocaleTimeString('zh-CN', { hour12: false }), ...a);
const ln = (s) => console.log(s);
const stripTags = (s) => String(s || '')
  .replace(/<[^>]*>/g, '')
  .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"')
  .replace(/&#(\d+);/g, (_, d) => {
    try { return String.fromCodePoint(Number(d)); } catch { return ''; }
  })
  .replace(/\s+/g, ' ')
  .trim();

const ymd = (s) => s.replace(/\//g, '');

/* --------------------------------------------------- 详情页 HTML 字段抽取 */

export function extractHotel(raw, id) {
  // 统一转义：MCP/JSON 中转过的 HTML 里属性引号是 \" ，这里拉平，两种形态都能解析
  const html = String(raw || '').replace(/\\"/g, '"');
  const g = (re) => stripTags((html.match(re) || [])[1]);

  // 名称：详情页唯一 h1（图四红框位置）
  const name = g(/<h1[^>]*>([\s\S]{0,200}?)<\/h1>/);

  // 地址：图五红框 —— hotelAddressBar_hotelOverview_addressDesc
  let address = g(/hotelAddressBar_hotelOverview_addressDesc[^>]*>([\s\S]{0,300}?)</);
  if (!address) address = g(/hotelAddressBar_hotelOverview_addressText[^"]*"\s+aria-label="([^"]{4,300})"/);
  if (!address) address = g(/"address"\s*:\s*"([^"]{4,200})"/);

  // 星级：图四名称右侧的 4/5 颗星
  const star = g(/hotelStarLevel_hotelOverview_starLevel[^"]*" role="img" aria-label="(\d)"/);

  // 评分 / 点评数 / 评语：aria-label="4.8 超棒 显示所有4,409条点评"
  const aria = html.match(/aria-label="([\d.]+)\s+([^"]*?显示所有([\d,]+)条点评)"/) || [];
  const score = aria[1] || '';
  const scoreDesc = stripTags(aria[2] || '').replace(/显示所有[\d,]+条点评/, '').trim();
  const comments = aria[3] || g(/([\d,]+)条点评/);

  // 开业/装修/客房数
  const metaList = Array.from(html.matchAll(/hotelOverview-label_item[^>]*>([\s\S]{0,60}?)</g)).map((m) => stripTags(m[1]));
  const metaOf = (k) => {
    const hit = metaList.find((x) => x.startsWith(k));
    return hit ? hit.split(/[：:]/).slice(1).join(':').trim() : '';
  };
  // 兜底：详情页内联 JSON 的 detailDescPopTags（{"type":"openTime","value":"开业：2023"}）
  const payloadTag = (keys) => {
    const loose = html.replace(/\\+/g, '');
    for (const k of keys) {
      const mm = loose.match(new RegExp(`"type":"${k}","value":"([^"]{0,40})"`));
      if (mm && mm[1]) return mm[1].replace(/^[^：:]{1,6}[：:]/, '').trim();
    }
    return '';
  };

  // 电话：图六红框 —— 四级优先级
  // 1) 简介区的联系方式块（大房量酒店 SSR 直出）
  // 2) 鼠标悬停名称后的浮层 DOM
  // 3) SSR 内联 JSON： \"type\":\"tel\",\"value\":\"\",\"values\":[\"号码\"]
  // 4) 未转义 JSON 变体
  let phone = '';
  let phoneFrom = '';
  let m = html.match(/hotelContact_real-tel-text[^>]*>([^<]{5,32})</);
  if (m) { phone = stripTags(m[1]); phoneFrom = 'contact-block'; }
  if (!phone) {
    m = html.match(/descRealTel[^>]*>([^<]{5,32})</);
    if (m) { phone = stripTags(m[1]); phoneFrom = 'hover-tooltip'; }
  }
  if (!phone) {
    const i = html.indexOf('\\"type\\":\\"tel\\"');
    if (i > 0) {
      const seg = html.slice(i, i + 300);
      const mm = seg.match(/\\"value\\":\\"([^"\\]{5,32})\\"/) || seg.match(/\\"values\\":\[\\"([^"\\]{5,32})\\"/);
      if (mm) { phone = mm[1].trim(); phoneFrom = 'ssr-payload'; }
    }
  }
  if (!phone) {
    const i = html.indexOf('"type":"tel"');
    if (i > 0) {
      const seg = html.slice(i, i + 300);
      const mm = seg.match(/"values":\["([^"]{5,32})"/) || seg.match(/"value":"([^"]{5,32})"/);
      if (mm) { phone = mm[1].trim(); phoneFrom = 'ssr-plain'; }
    }
  }
  if (!phone) {
    // 5) 兜底：去掉所有反斜杠后再找一次，兼容多层 JSON 转义
    const loose = html.replace(/\\+/g, '');
    const m2 = loose.match(/"type":"tel","value":"([^"]{5,32})"/)
      || loose.match(/"type":"tel"[^}]{0,120}?"values":\["([^"]{5,32})"/);
    if (m2) { phone = m2[1].trim(); phoneFrom = 'ssr-loose'; }
  }

  const email = g(/hotelContact_descriptionInfo-email[^>]*>[\s\S]{0,200}?邮箱：<\/span><span[^>]*>([\s\S]{0,120}?)</);

  return {
    id,
    name,
    address,
    phone,
    phoneFrom,
    email,
    star,
    score,
    scoreDesc,
    comments,
    openTime: metaOf('开业') || payloadTag(['openTime']),
    decorateTime: metaOf('装修') || payloadTag(['renovateTime', 'decorateTime']),
    roomCount: metaOf('客房数') || payloadTag(['roomNum']),
    meta: metaList.join(' | '),
    htmlLen: html.length,
    url: `https://hotels.ctrip.com/hotels/detail/?hotelId=${id}`
  };
}

/* ------------------------------------------------------------------- CDP */

/* ---------------- CDP 传输层：端口(WebSocket) / 管道(stdio) 两种 ----------------
   安全软件常掐掉 --remote-debugging-port 的浏览器进程，管道模式更可靠，所以优先用它。 */

class WSTransport {
  constructor(ws) { this.ws = ws; }
  send(str) { this.ws.send(str); }
  onMessage(cb) {
    this.ws.addEventListener('message', (ev) => { try { cb(JSON.parse(ev.data)); } catch { /* */ } });
  }
  static async connect(url) {
    if (typeof WebSocket === 'undefined') throw new Error('当前 Node 不支持 WebSocket，请用 Node 22+');
    const ws = new WebSocket(url);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error('CDP WebSocket 连接失败')), { once: true });
    });
    return new WSTransport(ws);
  }
}

class PipeTransport {
  constructor(child) {
    this.out = child.stdio[3];
    this.in = child.stdio[4];
    this.buf = '';
    this.cb = null;
    if (!this.out || !this.in) throw new Error('管道没建立起来（stdio[3]/[4] 缺失）');
    this.in.setEncoding('utf8');
    this.in.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf(String.fromCharCode(0))) >= 0) {
        const raw = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (!raw.trim()) continue;
        let m; try { m = JSON.parse(raw); } catch { continue; }
        if (this.cb) this.cb(m);
      }
    });
    this.in.on('error', () => { /* */ });
  }
  send(str) { this.out.write(str + String.fromCharCode(0)); }
  onMessage(cb) { this.cb = cb; }
}

class CDP {
  constructor(transport) {
    this.t = transport;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    transport.onMessage((msg) => {
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(`${msg.method || 'cdp'}: ${JSON.stringify(msg.error)}`)) : resolve(msg.result);
      } else if (msg.method) {
        const hs = this.handlers.get(msg.method) || [];
        for (const h of hs) { try { h(msg.params, msg.sessionId); } catch { /* ignore */ } }
      }
    });
  }

  static fromPipe(child) { return new CDP(new PipeTransport(child)); }

  static async connect(wsUrl) {
    if (typeof WebSocket === 'undefined') {
      throw new Error('当前 Node 不支持全局 WebSocket，请用 Node 22+（包内 bin\\node.exe 已自带）');
    }
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error('CDP WebSocket 连接失败')), { once: true });
    });
    return new CDP(new WSTransport(ws));
  }

  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP 超时: ${method}`)); }
      }, 120000);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.t.send(JSON.stringify(payload));
    });
  }

  on(method, fn) {
    const arr = this.handlers.get(method) || [];
    arr.push(fn);
    this.handlers.set(method, arr);
  }

  once(method, timeoutMs = 60000) {
    return new Promise((resolve) => {
      const arr = this.handlers.get(method) || [];
      const fn = (p) => {
        const i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
        resolve(p);
      };
      arr.push(fn);
      this.handlers.set(method, arr);
      setTimeout(() => {
        const i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
        resolve(null);
      }, timeoutMs);
    });
  }
}

/* 到处找浏览器：便携目录 → 注册表 → 标准安装路径 → 受限目录扫描。
   客户机器上是 Chrome / Edge / Chromium / Brave / Vivaldi 任意一个都能用。 */
function boundedFind(root, names, maxDepth, budgetMs) {
  const t0 = Date.now();
  const hits = [];
  const stack = [{ dir: root, d: 0 }];
  while (stack.length) {
    if (Date.now() - t0 > budgetMs || hits.length >= 8) break;
    const { dir, d } = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isFile() && names.includes(e.name.toLowerCase())) hits.push(full);
      else if (e.isDirectory() && d < maxDepth) {
        if (/^(windows|winsxs|servicing|system32|temp|tmp|cache|node_modules|\.git)$/i.test(e.name)) continue;
        stack.push({ dir: full, d: d + 1 });
      }
    }
  }
  return hits;
}

export function findChromeList(explicit) {
  const out = [];
  const push = (p) => { if (p && !out.includes(p)) out.push(p); };
  const here = path.dirname(process.argv[1] || process.cwd());

  push(explicit);
  push(process.env.CHROME_PATH);
  for (const rel of [
    'browser/chrome.exe', 'browser/chrome-win64/chrome.exe', 'browser/chromium.exe',
    'browser/msedge.exe', 'browser/chrome/chrome.exe'
  ]) push(path.join(here, rel));

  // 注册表里登记的实际安装位置（Chrome 被装到非标准目录时靠这个）
  if (process.platform === 'win32') {
    for (const key of [
      'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
      'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
      'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
      'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe',
      'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe'
    ]) {
      try {
        const r = execFileSync('reg', ['query', key, '/ve'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
        const m = r.match(/REG_SZ\s+([^\r\n]+)/);
        if (m) push(m[1].trim().replace(/^"|"$/g, ''));
      } catch { /* 没有就算了 */ }
    }
  }

  const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.ProgramW6432, process.env.LOCALAPPDATA].filter(Boolean);
  // 国产/第三方 Chromium 内核浏览器（360极速/360安全/QQ/搜狗/2345/猎豹/傲游/世界之窗…）
  const vendors = [
    ['Google/Chrome/Application', 'chrome.exe'], ['Google/Chrome Beta/Application', 'chrome.exe'],
    ['Google/Chrome SxS/Application', 'chrome.exe'], ['Chromium/Application', 'chrome.exe'],
    ['Microsoft/Edge/Application', 'msedge.exe'], ['Microsoft/Edge Beta/Application', 'msedge.exe'],
    ['BraveSoftware/Brave-Browser/Application', 'brave.exe'], ['Vivaldi/Application', 'vivaldi.exe'],
    // 360 极速浏览器（Chromium 内核，支持 --remote-debugging-port）
    ['360Chrome/Chrome/Application', '360chrome.exe'], ['360ChromeX/Chrome/Application', '360chromeX.exe'],
    ['360/360Chrome/Chrome/Application', '360chrome.exe'], ['360Chrome/Application', '360chrome.exe'],
    // 360 安全浏览器（极速模式基于 Chromium）
    ['360se6/Application', '360se.exe'], ['360se/Application', '360se.exe'],
    ['360/360se6/Application/360se.exe', ''],
    // 腾讯 QQ 浏览器
    ['Tencent/QQBrowser/Application', 'QQBrowser.exe'], ['Tencent/QQBrowser/QQBrowser.exe', ''],
    // 搜狗高速浏览器
    ['SogouExplorer', 'SogouExplorer.exe'], ['SogouExplorer/Application', 'SogouExplorer.exe'],
    // 2345 加速浏览器
    ['2345Explorer/Application', '2345Explorer.exe'], ['2345Explorer', '2345Explorer.exe'],
    // 猎豹浏览器
    ['liebao/Application', 'liebao.exe'], ['liebao', 'liebao.exe'],
    // 傲游浏览器
    ['Maxthon/Application', 'Maxthon.exe'], ['Maxthon5/Application', 'Maxthon.exe'],
    // 世界之窗
    ['TheWorld/Application', 'TheWorld.exe'], ['TheWorld6/Application', 'TheWorld.exe']
  ];
  for (const root of roots) for (const [dir, exe] of vendors) push(path.join(root, dir, exe));

  push('/usr/bin/google-chrome'); push('/usr/bin/chromium'); push('/usr/bin/chromium-browser');
  push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');

  const exist = out.filter((p) => { try { return fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; } });

  // 还是没找到 → 在常见目录里扫 5 层（最多 4 秒）
  if (!exist.length && process.platform === 'win32') {
    const names = ['chrome.exe', 'msedge.exe', 'chromium.exe', 'brave.exe', 'vivaldi.exe',
      '360chrome.exe', '360chromex.exe', '360se.exe', 'qqbrowser.exe', 'sogouexplorer.exe',
      '2345explorer.exe', 'liebao.exe', 'maxthon.exe', 'theworld.exe'];
    const scanRoots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
    const budget = 4000;
    for (const r of scanRoots) {
      for (const hit of boundedFind(r, names, 5, budget / scanRoots.length)) if (!exist.includes(hit)) exist.push(hit);
    }
  }
  return exist;
}

function findChrome(explicit) {
  const list = findChromeList(explicit);
  if (!list.length) {
    log('⚠ 没在常见位置找到 Chrome/Edge。请用 --chrome "浏览器路径" 指定，');
    log('  或把便携版浏览器解压到本目录的 browser\\ 文件夹（chrome.exe 放进去即可）。');
    return '';
  }
  if (list.length > 1) log('检测到可用浏览器：', list.map((p) => path.basename(p)).join(' , '));
  const first = list[0];
  if (!/chrome|msedge/i.test(path.basename(first))) log('⚠ 用的是第三方内核浏览器（' + path.basename(first) + '）：能跑，但内核版本较旧时携程页面可能渲染不完整，建议优先装 Chrome/Edge。');
  return list[0];
}


async function tryLaunchPort(exe, profileDir, opt) {
  const port = opt.port || (9200 + Math.floor(Math.random() * 600));
  const flags = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--disable-sync',
    '--lang=zh-CN',
    '--window-size=1600,1000',
    ...(opt.proxyBypass ? [`--proxy-bypass-list=${opt.proxyBypass}`] : []),
    ...(opt.noProxy ? ['--no-proxy-server'] : []),
    'about:blank'
  ];
  if (!opt.headful) flags.push('--headless=new', '--disable-gpu');

  const chromeLog = path.join(process.cwd(), 'out', '_chrome.log');
  try { fs.mkdirSync(path.dirname(chromeLog), { recursive: true }); } catch { /* */ }
  let logFd = null;
  try { logFd = fs.openSync(chromeLog, 'a'); } catch { /* */ }
  try { fs.writeSync(logFd, `\n===== ${new Date().toLocaleString('zh-CN')} exe=${path.basename(exe)} profile=${profileDir} port=${port} =====\n`); } catch { /* */ }

  const child = spawn(exe, flags, logFd !== null ? { stdio: ['ignore', logFd, logFd] } : { stdio: 'ignore' });
  child.on('error', (e) => log('  ✗ 启动报错:', e.message));

  // Chrome 开好调试口后会写 <profile>\DevToolsActivePort，第一行就是真实端口
  const activePortFile = path.join(profileDir, 'DevToolsActivePort');
  let version = null;
  let realPort = port;
  const deadline = Date.now() + 22000;
  let beat = 0;
  while (Date.now() < deadline) {
    beat++;
    try { if (fs.existsSync(activePortFile)) { const line = String(fs.readFileSync(activePortFile, 'utf8')).split(/\r?\n/)[0].trim(); if (/^\d+$/.test(line)) realPort = Number(line); } } catch { /* */ }
    try {
      const r = await fetch(`http://127.0.0.1:${realPort}/json/version`, { signal: AbortSignal.timeout(1500) });
      version = await r.json();
      break;
    } catch { /* 还没起来 */ }
    if (child.exitCode !== null && !fs.existsSync(activePortFile)) break;   // 主进程退了也没写端口文件 → 这个组合没戏
    if (beat % 8 === 0) ln(`  …等待调试口 ${Math.round((Date.now() - (deadline - 22000)) / 1000)}s（端口 ${realPort}）`);
    await sleep(500);
  }
  if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* */ } }

  if (version) {
    if (realPort !== port) log(`  （Chrome 自己换成了端口 ${realPort}）`);
    log('  ✓ 浏览器就绪(端口模式):', version.Browser);
    const cdp = await CDP.connect(version.webSocketDebuggerUrl);
    return { child, cdp, version, port: realPort, profileDir, mode: 'port' };
  }
  try { child.kill(); } catch { /* */ }
  const why = child.exitCode === null ? '调试口没开（进程活着但 DevToolsActivePort 未出现）' : `进程已退出 exitCode=${child.exitCode}`;
  throw new Error(`${why}｜端口 ${port}`);
}

/* 管道模式：不开 TCP 端口，改用 fd3/fd4 传 CDP 消息。
   安全软件一般只盯 --remote-debugging-port，所以这个模式存活率高得多。 */
async function tryLaunchPipe(exe, profileDir, opt) {
  const flags = [
    '--remote-debugging-pipe',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--disable-sync',
    '--lang=zh-CN',
    '--window-size=1600,1000',
    ...(opt.proxyBypass ? [`--proxy-bypass-list=${opt.proxyBypass}`] : []),
    ...(opt.noProxy ? ['--no-proxy-server'] : []),
    'about:blank'
  ];
  if (!opt.headful) flags.push('--headless=new', '--disable-gpu');

  const chromeLog = path.join(process.cwd(), 'out', '_chrome.log');
  let fd = null;
  try { fs.mkdirSync(path.dirname(chromeLog), { recursive: true }); fd = fs.openSync(chromeLog, 'a'); } catch { /* */ }
  try { fs.writeSync(fd, `\n----- ${new Date().toLocaleString('zh-CN')} PIPE ${path.basename(exe)} ${profileDir} -----\n`); } catch { /* */ }

  const child = spawn(exe, flags, fd !== null
    ? { stdio: ['ignore', fd, fd, 'pipe', 'pipe'] }
    : { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  let spawnErr = null;
  child.on('error', (e) => { spawnErr = e; });

  let cdp;
  try { cdp = CDP.fromPipe(child); } catch (e) { try { child.kill(); } catch { /* */ } throw new Error('管道未建立: ' + e.message); }

  for (let i = 0; i < 30; i++) {
    if (spawnErr) break;
    if (child.exitCode !== null) break;
    try {
      const v = await Promise.race([
        cdp.send('Browser.getVersion'),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1500))
      ]);
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* */ } }
      log('  ✓ 浏览器就绪(管道模式):', v.product || '未知版本');
      return { child, cdp, version: v, profileDir, mode: 'pipe' };
    } catch { await sleep(500); }
  }
  if (fd !== null) { try { fs.closeSync(fd); } catch { /* */ } }
  try { child.kill(); } catch { /* */ }
  const why = spawnErr ? 'spawn 报错: ' + spawnErr.message
    : child.exitCode !== null ? `进程已退出 exitCode=${child.exitCode}` : '管道握手超时';
  throw new Error(why);
}

async function tryLaunch(exe, profileDir, opt) {
  try { return await tryLaunchPipe(exe, profileDir, opt); }
  catch (e) { log('  ✗ 管道模式失败:', e.message); }
  return await tryLaunchPort(exe, profileDir, opt);
}

export async function launchChrome(opt) {
  // ---- 接管模式：指纹浏览器（外部浏览器/AdsPower 等）已开好一个环境
  //      直接连它的 CDP，不自己起浏览器：指纹 + 已登录会话 + 独立 IP 全都继承
  if (opt.cdpUrl) {
    let base = String(opt.cdpUrl).trim();
    let version = null;
    if (/^wss?:\/\//i.test(base)) {
      log('接管已有浏览器（WebSocket）:', base.slice(0, 70) + '…');
      version = { webSocketDebuggerUrl: base, Browser: 'attached-ws' };
    } else {
      if (!/^https?:\/\//i.test(base)) base = 'http://' + base;
      base = base.replace(/\/+$/, '');
      log('接管已有浏览器:', base);
      for (let i = 0; i < 20; i++) {
        try {
          const r = await fetch(base + '/json/version', { signal: AbortSignal.timeout(3000) });
          version = await r.json();
          break;
        } catch { await sleep(1000); }
      }
      if (!version) throw new Error('连不上 ' + base + '/json/version\n' +
        '  检查：① 指纹浏览器是否已启动该环境 ② 端口是否正确（外部浏览器默认 API 54345，环境调试端口在 open 接口返回）');
    }
    const cdp = await CDP.connect(version.webSocketDebuggerUrl);
    log('✓ 已接管:', version.Browser, '|', version.webSocketDebuggerUrl.slice(0, 60) + '…');
    return { child: null, cdp, version, port: 0, profileDir: '(attach)', mode: 'attach' };
  }

  let exes = findChromeList(opt.chrome);
  if (!exes.length) {
    throw new Error('找不到任何 Chrome / Edge / Chromium / 360 / QQ / 搜狗 等 Chromium 内核浏览器。\n' +
      '  办法一：装 Chrome 或 Edge（Win10/11 自带 Edge）\n' +
      '  办法二：把便携版解压到本目录 browser\\ 文件夹（chrome.exe 放进即可）\n' +
      '  办法三：--chrome "完整路径\\chrome.exe"');
  }
  if (opt.browser === 'edge') exes = exes.filter((p) => /msedge/i.test(p)).concat(exes.filter((p) => !/msedge/i.test(p)));
  if (opt.browser === 'chrome') exes = exes.filter((p) => /chrome\.exe$/i.test(p)).concat(exes.filter((p) => !/chrome\.exe$/i.test(p)));

  const base = path.join(process.cwd(), '.profile-en');
  const profiles = [];
  if (opt.profileDir) profiles.push(opt.profileDir);
  for (let i = 0; i < 4; i++) profiles.push(i === 0 ? base : base + (i + 1));   // .profile-en / -en2 / -en3 / -en4

// 上次成功的组合存起来，下次直接用（也保证登录态不丢）
  const memoFile = path.join(process.cwd(), 'out', '_browser.json');
  let memo = null;
  try { memo = JSON.parse(fs.readFileSync(memoFile, 'utf8')); } catch { /* */ }
  if (!opt.profileDir && memo && memo.exe && memo.profile && fs.existsSync(memo.exe)) {
    try { fs.mkdirSync(memo.profile, { recursive: true }); } catch { /* */ }
    log('沿用上次成功的浏览器组合:', path.basename(memo.exe), '+', path.basename(memo.profile));
    try {
      const r = await tryLaunch(memo.exe, memo.profile, opt);
      log('（记住这个组合，写进 out\\_browser.json）');
      return r;
    } catch (e) {
      log('  ✗ 上次的组合这次不行：', e.message, '→ 重新遍历');
    }
  }

  log(`将尝试 ${profiles.length} 个用户目录 × ${exes.length} 个浏览器（每个组合最多等 22 秒）`);
  const tried = [];
  // 用户目录在外层、浏览器在内层：Chrome 不通就立刻换 Edge，不用等完 4 个目录
  for (const dir of profiles) {
    for (const exe of exes) {
      try { fs.mkdirSync(dir, { recursive: true }); }
      catch (e) { tried.push(`${path.basename(exe)} + ${path.basename(dir)} → 目录建不了 (${e.code})`); continue; }
      log(`→ 试 ${path.basename(exe)} + ${path.basename(dir)}`);
      try {
        const r = await tryLaunch(exe, dir, opt);
        try { fs.mkdirSync(path.dirname(memoFile), { recursive: true }); fs.writeFileSync(memoFile, JSON.stringify({ exe, profile: dir }, null, 2)); } catch { /* */ }
        if (tried.length) log('（之前这些组合没成功，已跳过）');
        return r;
      } catch (e) {
        log('  ✗ 失败:', e.message);
        tried.push(`${path.basename(exe)} + ${path.basename(dir)} → ${e.message}`);
      }
    }
  }
  throw new Error('所有组合都失败（共 ' + tried.length + ' 种）：\n  ' + tried.join('\n  ') + '\n  详见 out\\_chrome.log');
}

/* ------------------------------------------------------------- page utils */



async function newPage(cdp) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  // 反自动化指纹：隐藏 navigator.webdriver
  try {
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: "Object.defineProperty(navigator,'webdriver',{get:()=>undefined});window.chrome=window.chrome||{};"
    }, sessionId);
  } catch { /* 老版本内核忽略 */ }
  return { targetId, sessionId };
}

async function evaluate(cdp, sessionId, expression, awaitPromise = true) {
  const r = await cdp.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise,
    userGesture: true, includeCommandLineAPI: true
  }, sessionId);
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error(`页面脚本异常: ${d.exception ? d.exception.description : d.text}`);
  }
  return r.result ? r.result.value : undefined;
}

/** 页面跳转/上下文销毁时自动重试的 evaluate */
async function evaluateRetry(cdp, sessionId, expr, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try { return await evaluate(cdp, sessionId, expr); }
    catch (e) {
      lastErr = e;
      if (!/navigated or closed|Execution context|destroyed|Cannot find context|No target/i.test(e.message)) throw e;
      await sleep(1200);
    }
  }
  throw lastErr;
}

async function goto(cdp, sessionId, url, waitMs = 3000) {
  const loaded = cdp.once('Page.loadEventFired', waitMs + 30000);
  await cdp.send('Page.navigate', { url }, sessionId);
  await loaded;
  await sleep(waitMs);
}

/* ------------------------------------------------- 1) 首页搜索 → 列表页 */

export const FILL_AND_SEARCH = (keyword) => `(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const setVal = (el, v) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  // 图一红框：目的地/酒店名称
  const sels = [
    'input[placeholder*="城市、机场"]',
    'input[placeholder*="目的地"]',
    'input[placeholder*="酒店名称"]'
  ];
  let box = null;
  for (const s of sels) { box = document.querySelector(s); if (box) break; }
  if (!box) return { ok: false, why: 'no-destination-input' };
  box.scrollIntoView({ block: 'center' });
  box.click(); box.focus();
  setVal(box, '');
  await sleep(200);
  setVal(box, ${JSON.stringify(keyword)});
  box.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'a' }));
  box.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'a' }));
  await sleep(1500);

  // 联想浮层里挑第一个包含关键词的项，写入正确的 province/city id
  let picked = null;
  const items = Array.from(document.querySelectorAll('li,div[role=option],div[class*=suggest] li,div[class*=Suggest] li'));
  for (const it of items) {
    const txt = (it.innerText || '').replace(/\\s+/g, '');
    if (!txt || txt.length > 20) continue;
    if (txt.includes(${JSON.stringify(keyword)}) && /河南|中国|省|市|地区|,/g.test(txt)) { picked = it; break; }
  }
  if (!picked) {
    for (const it of items) {
      const txt = (it.innerText || '').replace(/\\s+/g, '');
      if (txt.includes(${JSON.stringify(keyword)})) { picked = it; break; }
    }
  }
  if (picked) { picked.click(); await sleep(1200); }

  // 找「预订酒店」模块里的搜索按钮
  let btn = null;
  const nodes = Array.from(document.querySelectorAll('button,div[role=button],a,span,div'));
  for (const n of nodes) {
    const t = (n.innerText || '').trim();
    if (t === '搜索' && n.getBoundingClientRect().width > 30) { btn = n; }
  }
  if (btn) { btn.click(); } else { box.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })); }
  await sleep(2500);
  return { ok: true, picked: !!picked, clicked: !!btn, url: location.href };
})()`;

/* ------------------------------------------------------ 2) 列表滚动采集 */

export const COLLECT_CARDS = `(() => {
  const q = (el, sel) => (el.querySelector(sel) ? el.querySelector(sel).innerText : '');
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  return Array.from(document.querySelectorAll('.hotel-card')).map((c) => {
    const txt = clean(c.innerText);   // 整张卡片：价格/会员价提示不在 .hotel-info 里
    const priceEl = c.querySelector('[class*=price]');
    const priceTxt = clean(priceEl ? priceEl.innerText : '');
    const pm = (priceTxt || txt).match(/[¥￥]\s*([\d,]+)/);
    // 满房/无报价的也保留，只打标记，不丢记录
    let status = '';
    if (/查无房|满房|暂无可订|无房/.test(txt)) status = '满房/无房';
    else if (pm) status = '有报价';
    else if (/登录以查看会员价|会员价/.test(txt)) status = '会员价(未登录)';
    else status = '未报价';
    return {
      id: c.id,
      name: clean(q(c, '.hotel-title')).replace(/\s*(广告|推广|AD)\s*$/i, ''),
      rating: clean(q(c, '.hotel-comment')),
      position: clean(q(c, '.hotel-position')),
      tagline: clean(q(c, '.hotel-tag')),
      listPrice: pm ? Number(pm[1].replace(/,/g, '')) : '',
      status,
      raw: txt.slice(0, 400)
    };
  });
})()`;

export const SCROLL_ONCE = (waitMs) => `(async () => {
  const before = document.querySelectorAll('.hotel-card').length;
  window.scrollTo(0, document.body.scrollHeight);
  const inner = document.querySelector('[class*=listContainer],[class*=hotel-list]');
  if (inner) inner.scrollTop = inner.scrollHeight;
  await new Promise(r => setTimeout(r, ${waitMs}));
  const bodyText = document.body.innerText || '';
  const tail = bodyText.slice(-600);
  const atEnd = /资质与规则|违法和不良信息举报|全国旅游投诉热线/.test(tail);
  return {
    before,
    after: document.querySelectorAll('.hotel-card').length,
    total: (bodyText.match(/找到\\s*([\\d,]+)\\s*家酒店/) || [])[1] || '',
    atEnd,
    loading: /加载中|正在加载|请稍候/.test(bodyText.slice(0, 800)),
    blocked: /验证|滑动|安全校验|访问过于频繁/.test(bodyText.slice(0, 400))
  };
})()`;

/* 卡住时点一下「加载更多 / 查看更多 / 重试」 */
export const NUDGE_MORE = `(() => {
  const nodes = Array.from(document.querySelectorAll('button,div[role=button],a,span,div'));
  for (const n of nodes) {
    const t = (n.innerText || '').trim();
    if ((t === '加载更多' || t === '查看更多' || t === '查看更多酒店' || t === '重试' || t === '点击重试') && n.getBoundingClientRect().width > 20) {
      n.click();
      return { clicked: t };
    }
  }
  return { clicked: null };
})()`;

const DETAIL_FETCH = (id, checkin, checkout, retries) => `(async () => {
  const url = '/hotels/detail/?hotelId=' + ${JSON.stringify(id)} +
    '&checkIn=' + encodeURIComponent(${JSON.stringify(checkin)}) +
    '&checkOut=' + encodeURIComponent(${JSON.stringify(checkout)});
  let lastErr = '';
  for (let i = 0; i < ${retries + 1}; i++) {
    try {
      const r = await fetch(url, { headers: { accept: 'text/html' }, credentials: 'include' });
      if (r.status !== 200) { lastErr = 'HTTP ' + r.status; await new Promise(s => setTimeout(s, 800)); continue; }
      const t = await r.text();
      if (t.length < 20000) { lastErr = 'too-short:' + t.length; await new Promise(s => setTimeout(s, 1200)); continue; }
      return t;
    } catch (e) { lastErr = String(e); await new Promise(s => setTimeout(s, 800)); }
  }
  return '__ERR__' + lastErr;
})()`;

/* 一批酒店 ID，在页面里并发取详情页并就地解析（省往返、速度快） */
export const DETAIL_BATCH = (ids, checkin, checkout, workers, retries, gapMs) => `(async () => {
  const ids = ${JSON.stringify(ids)};
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const strip = (s) => (s || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
    .replace(/&#\\d+;/g, '').replace(/\\s+/g, ' ').trim();
  const grab = (t, re) => strip((t.match(re) || [])[1]);

  const pickPhone = (t) => {
    let m = t.match(/hotelContact_real-tel-text[^>]*>([^<]{5,32})</);
    if (m) return { phone: strip(m[1]), from: 'contact-block' };
    m = t.match(/descRealTel[^>]*>([^<]{5,32})</);
    if (m) return { phone: strip(m[1]), from: 'hover-tooltip' };
    const loose = t.replace(/\\\\+/g, '');
    m = loose.match(/"type":"tel","value":"([^"]{5,32})"/) || loose.match(/"type":"tel"[^}]{0,120}?"values":\\["([^"]{5,32})"/);
    if (m) return { phone: m[1].trim(), from: 'ssr-payload' };
    return { phone: '', from: '' };
  };

  const one = async (id) => {
    const url = '/hotels/detail/?hotelId=' + id +
      '&checkIn=' + encodeURIComponent(${JSON.stringify(checkin)}) +
      '&checkOut=' + encodeURIComponent(${JSON.stringify(checkout)});
    for (let attempt = 0; attempt <= ${retries}; attempt++) {
      try {
        const r = await fetch(url, { headers: { accept: 'text/html' }, credentials: 'include' });
        if (r.status !== 200) { await sleep(700); continue; }
        const t = await r.text();
        if (t.length < 20000) { await sleep(900); continue; }
        const meta = Array.from(t.matchAll(/hotelOverview-label_item[^>]*>([\\s\\S]{0,60}?)</g)).map(m => strip(m[1]));
        const aria = t.match(/aria-label="([\\d.]+)\\s+([^"]*?显示所有([\\d,]+)条点评)"/) || [];
        const p = pickPhone(t);
        const loose = t.replace(/\\\\+/g, '');
        const tag = (k) => { const mm = loose.match(new RegExp('"type":"' + k + '","value":"([^"]{0,40})"')); return mm ? mm[1].replace(/^[^：:]{1,6}[：:]/, '').trim() : ''; };
        const metaOf = (k) => { const h = meta.find(x => x.startsWith(k)); return h ? h.split(/[：:]/).slice(1).join(':').trim() : ''; };
        return {
          id: String(id),
          name: grab(t, /<h1[^>]*>([\\s\\S]{0,200}?)<\\/h1>/),
          address: grab(t, /hotelAddressBar_hotelOverview_addressDesc[^>]*>([\\s\\S]{0,300}?)</),
          phone: p.phone, phoneFrom: p.from,
          email: grab(t, /hotelContact_descriptionInfo-email[^>]*>[\\s\\S]{0,200}?邮箱：<\\/span><span[^>]*>([\\s\\S]{0,120}?)</),
          star: grab(t, /hotelStarLevel_hotelOverview_starLevel[^"]*" role="img" aria-label="(\\d)"/),
          score: aria[1] || '', scoreDesc: strip(aria[2] || '').replace(/显示所有[\\d,]+条点评/, '').trim(),
          comments: aria[3] || grab(t, /([\\d,]+)条点评/),
          openTime: metaOf('开业') || tag('openTime'),
          decorateTime: metaOf('装修') || tag('renovateTime'),
          roomCount: metaOf('客房数') || tag('roomNum'),
          meta: meta.join(' | '),
          htmlLen: t.length
        };
      } catch (e) { await sleep(600); }
    }
    return { id: String(id), error: 'fetch-failed' };
  };

  const out = new Array(ids.length);
  let idx = 0;
  const worker = async () => {
    while (idx < ids.length) {
      const i = idx++;
      out[i] = await one(ids[i]);
      if (${gapMs} > 0) await sleep(${gapMs});
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, ${workers}) }, worker));
  return out;
})()`;

/* --------------------------------------------------------------- 3) 输出 */

export const HEADERS = ['序号', '酒店名称', '地址', '电话', '星级', '评分', '评语', '点评数', '开业', '装修', '客房数', '城市/地标', '一句话卖点', '列表价', '房态', '酒店ID', '详情链接', '电话来源'];

export function toRow(r, i) {
  return [
    i + 1, r.name, r.address, r.phone || '未公开',
    r.star ? `${r.star}星` : '', r.score, r.scoreDesc, r.comments,
    r.openTime, r.decorateTime, r.roomCount,
    r.position || '', r.tagline || '', (r.listPrice === 0 || r.listPrice) ? r.listPrice : '', r.status || '', r.id, r.url || `https://hotels.ctrip.com/hotels/detail/?hotelId=${r.id}`,
    r.phoneFrom || ''
  ];
}

function csvCell(v) {
  const s = String(v === undefined || v === null ? '' : v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function writeCsv(file, rows) {
  const lines = [HEADERS.map(csvCell).join(',')];
  for (const r of rows) lines.push(r.map(csvCell).join(','));
  fs.writeFileSync(file, '\ufeff' + lines.join('\r\n'), 'utf8');
}

/* 极简 xlsx 写入（OOXML + zip，只用 zlib，不依赖任何库） */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0 ^ -1;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xFF];
  return (c ^ -1) >>> 0;
}
function zipStore(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const data = Buffer.from(f.data, 'utf8');
    const comp = zlib.deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, comp);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(0, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt16LE(0, 30);
    cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34);
    cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + comp.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([Buffer.concat(chunks), centralBuf, end]);
}
const xmlEsc = (s) => String(s === undefined || s === null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
function colName(n) {
  let s = '';
  n += 1;
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
export function writeXlsx(file, rows) {
  const sheetRows = [HEADERS, ...rows];
  const body = sheetRows.map((cells, r) => {
    const tds = cells.map((v, c) => {
      const ref = `${colName(c)}${r + 1}`;
      const isNum = typeof v === 'number' && Number.isFinite(v);
      if (isNum) return `<c r="${ref}"><v>${v}</v></c>`;
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
    }).join('');
    return `<row r="${r + 1}">${tds}</row>`;
  }).join('');
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="1" width="6"/><col min="2" max="2" width="42"/><col min="3" max="3" width="52"/><col min="4" max="4" width="18"/><col min="5" max="11" width="10"/><col min="12" max="13" width="26"/><col min="14" max="15" width="26"/><col min="16" max="16" width="14"/></cols><sheetData>${body}</sheetData></worksheet>`;
  const files = [
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="酒店数据" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>` },
    { name: 'xl/worksheets/sheet1.xml', data: sheet }
  ];
  fs.writeFileSync(file, zipStore(files));
}

/* ------------------------------------------------------------------ main */

async function main() {
  const opt = parseArgs(process.argv.slice(2));

  // 关键词不写死：没传就问
  if (!opt.selfTest && !opt.plan && !opt.findBrowser && !opt.listUrl && !opt.keyword) {
    opt.keyword = await askKeyword();
    if (!opt.keyword) { console.error('必须给一个搜索词，例如 --keyword 河南'); process.exit(2); }
  }

  if (opt.selfTest) {
    const html = fs.readFileSync(opt.selfTest, 'utf8');
    const rec = extractHotel(html, path.basename(opt.selfTest).replace(/\D/g, '') || 'SELF');
    log('自检结果:', JSON.stringify(rec, null, 1));
    const ok = rec.name && rec.address && rec.phone;
    log(ok ? '自检通过：名称/地址/电话均抽到' : '自检失败：有字段为空');
    process.exit(ok ? 0 : 3);
  }

  const outDir = path.resolve(opt.outDir);
  fs.mkdirSync(outDir, { recursive: true });

  if (opt.findBrowser) {
    const list = findChromeList(opt.chrome);
    log('=== 本机找到的浏览器 ===');
    if (!list.length) log('（一个都没找到）');
    for (const p of list) {
      let v = '';
      try { v = execFileSync(p, ['--version'], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* */ }
      log(' ', p, v);
    }
    log('');
    log('脚本会自动按这个顺序尝试；全部失败才会报错。');
    process.exit(list.length ? 0 : 4);
  }

  if (opt.plan) {
    const prov = process.env.CTRIP_PROVINCE_ID || '9';
    const baseUrl = opt.planUrl || opt.listUrl ||
      `https://hotels.ctrip.com/hotels/list?countryId=1&city=-1&provinceId=${prov}` +
      `&checkin=${opt.checkin}&checkout=${opt.checkout}&optionId=${prov}&optionType=Province` +
      `&directSearch=0&crn=1&adult=1&children=0&searchType=P`;
    const urls = planSlices(baseUrl, opt.split === 'none' ? 'auto' : opt.split);
    const file = path.join(outDir, `slices_${(opt.keyword || 'list').replace(/[\\/:*?"<>|]/g, '_')}.txt`);
    fs.writeFileSync(file, urls.join('\r\n') + '\r\n', 'utf8');
    log('切片计划:', urls.length, '片（每片 ≤100 家）->', file);
    for (const u of urls.slice(0, 4)) log('  ', u);
    process.exit(0);
  }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13);
  const base = path.join(outDir, `ctrip_${opt.keyword || 'list'}_${stamp}`);
  // 断点文件用固定名字，换时间再跑也能续采
  const jsonlFile = path.join(outDir, `ctrip_${(opt.keyword || 'list').replace(/[\\/:*?"<>|]/g, '_')}_progress.jsonl`);

  // 断点续采
  const done = new Map();
  if (opt.resume && fs.existsSync(jsonlFile)) {
    for (const line of fs.readFileSync(jsonlFile, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line); if (r.id) done.set(String(r.id), r); } catch { /* */ }
    }
    log('续采：已有', done.size, '条 ->', jsonlFile);
  }
  const checkpoint = (rec) => { done.set(String(rec.id), rec); fs.appendFileSync(jsonlFile, JSON.stringify(rec) + '\n'); };

  let launched;
  try {
    launched = await launchChrome(opt);
  } catch (e) {
    log('');
    log('❌ 启动浏览器失败：', e.message);
    log('   常见原因：');
    log('   1) 安全软件（360/火绒/EDR）拦了 Chrome 的子进程或命名管道');
    log('   2) 机器上没有 Chrome/Edge，或路径不对 → 用 --chrome "浏览器路径" 指定');
    log('   3) 端口被占用 → 加 --port 随便换个数字（如 --port 9555）');
    log('   4) 浏览器被策略管控（企业域环境）→ 换个未受管控的账号/机器试');
    log('   5) 想用外部浏览器/AdsPower 等指纹浏览器跑 → 加 --cdp-url http://127.0.0.1:调试端口 接管');
    log('');
    process.exit(1);
  }
  const { child, cdp, version } = launched;
  const page = await newPage(cdp);
  const { sessionId } = page;

  try {
    // ---- 步骤 0：需要登录就先登录（--login / --login-wait 秒）
    await ensureLogin(cdp, sessionId, opt);

    // ---- 步骤 1：打开首页并在红框输入框里搜关键词
    if (opt.listUrl) {
      log('直接打开列表 URL:', opt.listUrl);
      await goto(cdp, sessionId, opt.listUrl, 4000);
    } else {
      log('打开携程首页 …');
      await goto(cdp, sessionId, 'https://www.ctrip.com/', 5000);
      log(`在目的地输入框搜索「${opt.keyword}」…`);
      // 点搜索会触发页面跳转，执行上下文会被销毁 → CDP 报 -32000，这属于正常现象
      try {
        const r = await evaluate(cdp, sessionId, FILL_AND_SEARCH(opt.keyword));
        log('搜索动作返回:', JSON.stringify(r));
      } catch (e) {
        if (/navigated or closed|Execution context|destroyed|Cannot find context/i.test(e.message)) {
          log('页面已跳转（正常），等待列表页加载 …');
        } else {
          log('搜索时出错（继续尝试）：', e.message);
        }
      }
      // 轮询等待列表页：URL 变成 /hotels/list 且卡片渲染出来
      let url = '';
      let cards = 0;
      for (let i = 0; i < 40; i++) {
        await sleep(500);
        try {
          const st = await evaluate(cdp, sessionId, '({u: location.href, n: document.querySelectorAll(".hotel-card").length})');
          url = st && st.u || '';
          cards = st && st.n || 0;
        } catch { /* 页面还在跳，继续等 */ }
        if (/hotels\/list/.test(url) && cards > 0) break;
      }
      log(`列表页状态：${url.slice(0, 90)}  卡片 ${cards} 张`);
      if (!/hotels\/list/.test(url)) {
        log('未跳转到列表页 → 直接用列表 URL 打开（关键词由页面搜索解析，这里退回省级默认值）');
        const prov = process.env.CTRIP_PROVINCE_ID || '9';
        await goto(cdp, sessionId,
          `https://hotels.ctrip.com/hotels/list?countryId=1&city=-1&provinceId=${prov}` +
          `&checkin=${opt.checkin}&checkout=${opt.checkout}&optionId=${prov}&optionType=Province` +
          `&directSearch=0&crn=1&adult=1&children=0&searchType=P`, 5000);
      }
    }

    // ---- 步骤 2：滚动加载卡片（不登录时单个列表封顶 100 家）
    // --split stars / --urls 文件 时按维度切片，逐片采集后按 hotelId 去重
    const sliceUrls = [];
    const curUrl = await evaluate(cdp, sessionId, 'location.href');
    if (opt.urlsFile) {
      for (const line of fs.readFileSync(opt.urlsFile, 'utf8').split(/\r?\n/)) {
        const u = line.trim();
        if (u && /^https?:\/\//.test(u)) sliceUrls.push(u);
      }
      log('从', opt.urlsFile, '读到', sliceUrls.length, '个切片 URL');
    }
    if (opt.split === 'stars' || opt.split === 'auto') {
      const planned = planSlices(opt.listUrl || curUrl, opt.split);
      sliceUrls.push(...planned);
      log(opt.split === 'auto' ? '自动切片（4 星级 × 8 价格档）:': '星级切片（5/4/3/2 钻）:', planned.length, '片');
    }
    if (!sliceUrls.length) sliceUrls.push(curUrl);

    log('开始滚动加载列表 …（登录状态不封顶；带随机节流 + 访问限制自恢复）');
    const cards = new Map();
    const pageTotals = [];

    if (opt.split === 'adaptive') {
      log('=== 自适应递归切片模式（目标：全部采全，缺口透明）===');
      const { runAdaptive } = await import('./adaptive_slices.mjs');
      const res = await runAdaptive({
        baseUrl: opt.listUrl || curUrl, opt, cards, outDir, log, goto, evaluate, evaluateRetry, sleep,
        COLLECT_CARDS, SCROLL_ONCE, NUDGE_MORE, fn: null,
        cdp, sessionId, fs, path
      });
      pageTotals.push(...res.leaves.map((x) => x.total || 0));
      if (res.declared) pageTotals.push(res.declared);
    }
    const rand = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
    let blockHits = 0;
    for (let s = 0; opt.split !== 'adaptive' && s < sliceUrls.length; s++) {
      if (s > 0 && opt.sliceRest > 0 && s % opt.sliceRest === 0) {
        const rest = opt.restMs + rand(0, Math.floor(opt.restMs / 2));
        log('—— 已采 ' + s + ' 个切片，休息 ' + Math.round(rest / 1000) + 's（防访问限制）');
        await sleep(rest);
      }
      if (s > 0 || sliceUrls[0] !== curUrl) {
        log('—— 切片 ' + (s + 1) + '/' + sliceUrls.length + ' 打开: ' + sliceUrls[s].slice(0, 120) + '…');
        await goto(cdp, sessionId, sliceUrls[s], 4000 + rand(0, 2500));
      }
      const before = cards.size;
      let last = -1, stale = 0, pageTotal = '', round = 0, nudged = 0, blankRounds = 0;
      for (;;) {
        round++;
        if (opt.maxScrollRounds > 0 && round > opt.maxScrollRounds) { log('达到滚动轮数上限 ' + opt.maxScrollRounds + '，停止本切片'); break; }
        const list = await evaluateRetry(cdp, sessionId, COLLECT_CARDS);
        for (const c of list) if (c.id && c.name && !cards.has(c.id)) cards.set(c.id, c);
        const st = await evaluateRetry(cdp, sessionId, SCROLL_ONCE(opt.scrollWait + rand(0, opt.jitter)));
        if (st.total) pageTotal = st.total;

        const blank = st.after === 0;
        if (blank) blankRounds++; else blankRounds = 0;
        if (st.blocked || blankRounds >= 2) {
          blockHits++;
          const backoff = Math.min(300000, 15000 * blockHits) + rand(0, 10000);
          log('⚠ 疑似被限流（第 ' + blockHits + ' 次，卡片 ' + st.after + ' 张）→ 退避 ' + Math.round(backoff / 1000) + 's 后重载本切片');
          await sleep(backoff);
          try { await goto(cdp, sessionId, sliceUrls[s], 5000 + rand(0, 3000)); } catch { /* */ }
          last = -1; stale = 0; blankRounds = 0;
          continue;
        }

        const grew = st.after > last;
        log('第 ' + round + ' 轮: 卡片 ' + st.before + ' → ' + st.after + '，累计去重 ' + cards.size + ' 家' + (st.total ? ('（页面共 ' + st.total + ' 家）') : '') + (st.atEnd ? ' · 已到页脚' : ''));
        if (!grew) {
          stale++;
          if (st.atEnd && stale >= 2) { log('✅ 本列表已到底（最后一张卡片下面是页脚）'); break; }
          if (stale === 6) {
            const nr = await evaluate(cdp, sessionId, NUDGE_MORE).catch(() => null);
            if (nr && nr.clicked) { nudged++; log(`点了「${nr.clicked}」尝试继续加载`); }
          }
          if (stale >= 25) {
            log('连续 25 轮无新卡片 → 重载本切片再确认一次');
            await sleep(rand(3000, 8000));
            try { await goto(cdp, sessionId, sliceUrls[s], 5000); } catch { /* */ }
            await sleep(rand(2000, 5000));
            const again = await evaluateRetry(cdp, sessionId, COLLECT_CARDS).catch(() => []);
            let added = 0;
            for (const c of again) if (c.id && c.name && !cards.has(c.id)) { cards.set(c.id, c); added++; }
            if (added > 0) { log('重载后又捞到 ' + added + ' 家，继续'); last = -1; stale = 0; continue; }
            log('重载后确认没有更多，本列表结束');
            break;
          }
          await sleep(2000);
        } else stale = 0;
        last = st.after;
        // 每 20 轮把已采集的名单落盘，方便看进度 / 断点续采
        if (round % 20 === 0 && cards.size) {
          try {
            const snap = path.join(outDir, `ctrip_${(opt.keyword || 'list').replace(/[\\/:*?"<>|]/g, '_')}_ids.jsonl`);
            fs.writeFileSync(snap, Array.from(cards.values()).map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8');
            log(`  ↳ 名单快照已存 ${cards.size} 家 → ${snap}`);
          } catch { /* */ }
        }
        if (opt.maxHotels > 0 && cards.size >= opt.maxHotels) { log(`达到家数上限 ${opt.maxHotels}，停止`); break; }
      }
      const got = cards.size - before;
      pageTotals.push(Number(String(pageTotal || '').replace(/,/g, '')) || 0);
      log(`本列表拿到 ${got} 家${pageTotal ? `（页面标称 ${pageTotal} 家）` : ''}`);
      if (pageTotal && Number(String(pageTotal).replace(/,/g, '')) > got + 5) {
        log(`⚠ 页面标称 ${pageTotal} 家，只拿到 ${got} 家：多半是未登录或被访问限制，建议 --login 后再跑`);
      }
    }


    const ids = opt.maxHotels > 0 ? Array.from(cards.keys()).slice(0, opt.maxHotels) : Array.from(cards.keys());
    const poolSize = Math.max(0, ...pageTotals);
    if (poolSize) {
      const cov = ((ids.length / poolSize) * 100).toFixed(1);
      log('采集覆盖：去重 ' + ids.length + ' 家 / 页面标称 ' + poolSize + ' 家 = ' + cov + '%');
      if (ids.length / poolSize < 0.8) log('⚠ 覆盖率低于 80%，建议换 --split deep 或按城市分开跑（见 README）');
    }
    log(`共 ${ids.length} 家酒店待取详情（名称/地址/电话）`);

    // ---- 步骤 3：取详情页（页面内并发，一批一次往返；失败自动退避+补采）
    const pending = ids.filter((id) => !done.has(id));
    log(`待取详情 ${pending.length} 家（已缓存 ${done.size} 家），并发 ${opt.workers}，每批 ${opt.batchSize}`);
    let n = 0, fail = 0, retryPass = 0;
    const baseDone = done.size;
    const retryQueue = [];
    for (let i = 0; i < pending.length; i += opt.batchSize) {
      const batch = pending.slice(i, i + opt.batchSize);
      let rows = [];
      try {
        rows = await evaluateRetry(cdp, sessionId, DETAIL_BATCH(batch, opt.checkin, opt.checkout, opt.workers, opt.retries, opt.delay), 2);
      } catch (e) {
        log('本批失败（页面被刷新或被访问限制）:', e.message);
        retryQueue.push(...batch);
        await sleep(8000);
        continue;
      }
      if (!Array.isArray(rows)) { log('本批返回异常，稍后补采'); retryQueue.push(...batch); await sleep(8000); continue; }
      for (let k = 0; k < rows.length; k++) {
        const rec = rows[k];
        n++;
        if (!rec || rec.error || !rec.id) { fail++; if (rec && rec.id) retryQueue.push(String(rec.id)); continue; }
        const card = cards.get(String(rec.id)) || {};
        if (!rec.position) rec.position = card.position || '';
        rec.tagline = card.tagline || '';
        if (rec.listPrice === undefined || rec.listPrice === '') rec.listPrice = card.listPrice;
        rec.status = card.status || rec.status || '';
        checkpoint(rec);
      }
      // 本批没拿到电话的比例高 → 判断被限流，退避越来越久
      const noPhone = rows.filter((r) => !r || !r.phone).length;
      if (rows.length && noPhone / rows.length > 0.3) {
        const pause = Math.min(60000, 10000 + retryPass * 10000);
        log(`⚠ 本批 ${noPhone}/${rows.length} 家没拿到电话，疑似被限流，暂停 ${Math.round(pause / 1000)}s 后继续（会自动补采）`);
        await sleep(pause);
        retryPass++;
      }
      const okNow = done.size - baseDone;
      log(`进度 ${Math.min(i + opt.batchSize, pending.length)}/${pending.length} · 成功 ${okNow} · 失败 ${fail} · 最新: ${rows[rows.length - 1] && rows[rows.length - 1].name || ''}`);
      // 每批刷新 CSV，跑一半崩了也有结果
      try { writeCsv(base + '.csv', Array.from(done.values()).map(toRow)); } catch { /* */ }
      await sleep(opt.delay);
    }

    // ---- 步骤 3b：补采（限流导致没拿到电话的，放慢再跑两轮）
    for (let pass = 1; pass <= 2 && retryQueue.length; pass++) {
      const todo = Array.from(new Set(retryQueue.filter((id) => !done.has(String(id)))));
      retryQueue.length = 0;
      if (!todo.length) break;
      log(`—— 补采第 ${pass} 轮：${todo.length} 家（放慢到并发 2、每批 20）`);
      for (let i = 0; i < todo.length; i += 20) {
        const batch = todo.slice(i, i + 20);
        let rows = [];
        try { rows = await evaluate(cdp, sessionId, DETAIL_BATCH(batch, opt.checkin, opt.checkout, 2, 3, 1500)); } catch { rows = []; }
        for (const rec of rows) {
          if (!rec || rec.error || !rec.id) { if (rec && rec.id) retryQueue.push(String(rec.id)); continue; }
          const card = cards.get(String(rec.id)) || {};
          if (!rec.position) rec.position = card.position || '';
          checkpoint(rec);
        }
        log(`补采 ${Math.min(i + 20, todo.length)}/${todo.length}，累计成功 ${done.size}`);
        await sleep(1200);
      }
    }

    // ---- 步骤 4：输出表格
    const rows = Array.from(done.values()).map(toRow);
    writeCsv(base + '.csv', rows);
    writeXlsx(base + '.xlsx', rows);
    log('');
    log('完成：', rows.length, ' 家，失败/待补', Math.max(0, ids.length - rows.length), ' 家');
    log('CSV :', base + '.csv');
    log('XLSX:', base + '.xlsx');
    log('JSONL(断点):', jsonlFile);
    if (!opt.keepOpen && child) { try { child.kill(); } catch { /* */ } }
  } catch (e) {
    log('出错:', e.message);
    try { child.kill(); } catch { /* */ }
    process.exitCode = 1;
  }
}

const invokedDirectly = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('ctrip_hotel_scraper.mjs');
if (invokedDirectly) main();
