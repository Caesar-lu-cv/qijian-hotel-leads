import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanText } from './normalize.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CONFIG_PATH = process.env.QJ_CONFIG || path.join(ROOT, 'config', 'leads.json');
export const EXAMPLE_CONFIG_PATH = path.join(ROOT, 'config', 'leads.example.json');

let _appVersion = '';
/**
 * 运行时读取应用版本号（package.json 的 version），界面/CLI 不再写死版本号。
 * 兼容开发目录（ROOT/package.json）与打包后（ROOT=resources/app.asar.unpacked → ../app.asar/package.json，
 * 在 Electron 的 Node 模式 / 主进程里可直接读 asar）；也支持 QJ_APP_VERSION 环境变量覆盖。
 */
export function readAppVersion({ fresh = false } = {}) {
  if (_appVersion && !fresh) return _appVersion;
  const env = String(process.env.QJ_APP_VERSION || '').trim();
  if (env) { _appVersion = env; return env; }
  const candidates = [
    path.join(ROOT, 'package.json'),
    path.join(ROOT, '..', 'app.asar', 'package.json'),
    path.join(ROOT, '..', 'package.json'),
  ];
  for (const p of candidates) {
    try {
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (raw && typeof raw.version === 'string' && raw.version.trim()) {
        _appVersion = raw.version.trim();
        return _appVersion;
      }
    } catch { /* 试下一个位置 */ }
  }
  return '';
}

export const CONFIG_ITEMS = [
  { key: 'defaultProvince', label: '默认省份', prompt: '默认省份（留空不设置）', secret: false },
  { key: 'defaultCity', label: '默认城市', prompt: '默认城市（留空不设置）', secret: false },
  { key: 'amapKey', label: '高德 Web 服务 key', prompt: '高德 Web 服务 key（AMAP_KEY）', secret: true },
  { key: 'baiduAk', label: '百度地图 AK', prompt: '百度地图开放平台 AK（BAIDU_AK，可选）', secret: true },
  { key: 'webhookUrl', label: 'Webhook 通知地址', prompt: 'Webhook URL（留空不启用）', secret: false },
  { key: 'bossCityCode', label: 'BOSS 城市编码', prompt: 'BOSS 直聘城市编码（如 101210100）', secret: false },
  { key: 'bossQuery', label: 'BOSS 搜索词', prompt: 'BOSS 搜索词（默认：酒店）', secret: false },
  { key: 'bossCookie', label: 'BOSS Cookie', prompt: 'BOSS 直聘人工登录后的 Cookie', secret: true },
  { key: 'fliggyUrl', label: '飞猪列表页 URL', prompt: '飞猪酒店列表页 URL', secret: false },
  { key: 'fliggyCookie', label: '飞猪 Cookie', prompt: '飞猪人工登录后的 Cookie', secret: true },
  { key: 'dianpingUrl', label: '大众点评列表页 URL', prompt: '大众点评酒店列表页 URL', secret: false },
  { key: 'dianpingCookie', label: '大众点评 Cookie', prompt: '大众点评人工登录后的 Cookie', secret: true },
  { key: 'ctripCookie', label: '携程 Cookie', prompt: '携程人工登录后的 Cookie', secret: true },
  { key: 'ctripUrl', label: '携程列表 URL', prompt: '携程列表 URL（留空按省市自动解析）', secret: false },
  { key: 'ctripProvinceUrl', label: '携程省级 URL', prompt: '携程省级列表 URL（可选）', secret: false },
  { key: 'ctripCityId', label: '携程 cityId', prompt: '携程 cityId（可选）', secret: false },
  { key: 'ctripProvinceId', label: '携程 provinceId', prompt: '携程 provinceId（可选）', secret: false },
  { key: 'ctripCityConfig', label: '携程城市配置', prompt: '携程城市清单 JSON 路径（可选）', secret: false },
  { key: 'chrome', label: 'Chrome 路径', prompt: 'Chrome/Edge 路径（可选，留空自动查找）', secret: false },
];

/** 随包模板里的默认值（不含用户私有配置）；覆盖写入后也不影响模板。 */
export function defaultConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(EXAMPLE_CONFIG_PATH, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const clean = { ...raw };
    delete clean._说明;
    return clean;
  } catch {
    return {};
  }
}

export function loadConfig() {
  let user = {};
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) user = raw;
  } catch { /* 首次运行没有 leads.json，使用模板默认值 */ }
  return { ...defaultConfig(), ...user };
}

export function saveConfig(cfg) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const clean = {};
  for (const [k, v] of Object.entries(cfg || {})) {
    if (k.startsWith('_')) continue;
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') { if (v.trim() !== '') clean[k] = v.trim(); }
    else clean[k] = v;
  }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(clean, null, 2) + '\n', 'utf8');
  return clean;
}

function envValue(key) {
  return ({
    amapKey: process.env.AMAP_KEY || '',
    baiduAk: process.env.BAIDU_AK || process.env.BAIDU_MAP_AK || '',
    webhookUrl: process.env.LEADS_WEBHOOK_URL || '',
    bossCookie: process.env.BOSS_COOKIE || '',
    fliggyUrl: process.env.FLIGGY_URL || '',
    fliggyCookie: process.env.FLIGGY_COOKIE || '',
    dianpingUrl: process.env.DIANPING_URL || '',
    dianpingCookie: process.env.DIANPING_COOKIE || '',
    ctripCookie: process.env.CTRIP_COOKIE || '',
  })[key] || '';
}

export function configValue(cfg, key) {
  return cleanText((cfg && cfg[key]) || envValue(key) || '');
}

export function missingConfig({ sources = [], cfg = {}, hasCity = false, enrichProviders = [] } = {}) {
  const list = Array.isArray(sources) ? sources : String(sources || '').split(',');
  const src = new Set(list.map((s) => cleanText(s).toLowerCase()).filter(Boolean));
  const provs = Array.isArray(enrichProviders) ? enrichProviders : String(enrichProviders || '').split(',');
  const pset = new Set(provs.map((s) => cleanText(s).toLowerCase()).filter(Boolean));
  const items = [];
  const seen = new Set();
  const add = (key, reason, optional = false) => {
    if (seen.has(key)) return;
    seen.add(key);
    const item = CONFIG_ITEMS.find((x) => x.key === key) || { key, label: key, prompt: key, secret: false };
    items.push({ ...item, reason, optional });
  };
  if (src.has('amap') && !configValue(cfg, 'amapKey')) add('amapKey', '高德源需要', false);
  if (src.has('boss')) {
    if (!configValue(cfg, 'bossCookie')) add('bossCookie', 'BOSS 接口若要求登录会需要', false);
    if (!configValue(cfg, 'bossCityCode') && !hasCity) add('bossCityCode', '当前范围没有具体城市，需要城市编码', false);
  }
  if (src.has('fliggy')) {
    if (!configValue(cfg, 'fliggyCookie')) add('fliggyCookie', '飞猪登录墙需要人工登录 Cookie', false);
  }
  if (src.has('dianping')) {
    if (!configValue(cfg, 'dianpingCookie')) add('dianpingCookie', '大众点评登录墙需要人工登录 Cookie', false);
  }
  if (src.has('ctrip')) {
    if (!configValue(cfg, 'ctripCookie')) add('ctripCookie', '携程登录态需要人工登录 Cookie', false);
  }
  if (pset.has('amap') && !configValue(cfg, 'amapKey')) add('amapKey', '联系方式回查可选高德 provider 需要', true);
  if (pset.has('baidu') && !configValue(cfg, 'baiduAk')) add('baiduAk', '联系方式回查可选百度 provider 需要', true);
  return items;
}

export function maskSecret(v) {
  const s = String(v || '');
  if (!s) return '';
  if (s.length <= 6) return '***';
  return `${s.slice(0, 2)}***${s.slice(-2)}`;
}

export function mergeConfig(target, patch) {
  return Object.assign(target || {}, patch || {});
}

export default {
  ROOT, CONFIG_PATH, EXAMPLE_CONFIG_PATH, CONFIG_ITEMS, defaultConfig, loadConfig, saveConfig, configValue, missingConfig, maskSecret, mergeConfig, readAppVersion,
};
