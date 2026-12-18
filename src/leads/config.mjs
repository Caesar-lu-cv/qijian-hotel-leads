import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanText } from './normalize.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CONFIG_PATH = process.env.QJ_CONFIG || path.join(ROOT, 'config', 'leads.json');
export const EXAMPLE_CONFIG_PATH = path.join(ROOT, 'config', 'leads.example.json');

export const CONFIG_ITEMS = [
  { key: 'defaultProvince', label: '默认省份', prompt: '默认省份（留空不设置）', secret: false },
  { key: 'defaultCity', label: '默认城市', prompt: '默认城市（留空不设置）', secret: false },
  { key: 'amapKey', label: '高德 Web 服务 key', prompt: '高德 Web 服务 key（AMAP_KEY，可选）', secret: true },
  { key: 'baiduAk', label: '百度地图 AK', prompt: '百度地图开放平台 AK（BAIDU_AK，可选）', secret: true },
  { key: 'webhookUrl', label: 'Webhook 通知地址', prompt: 'Webhook URL（留空不启用）', secret: false },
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
  ROOT, CONFIG_PATH, EXAMPLE_CONFIG_PATH, CONFIG_ITEMS, defaultConfig, loadConfig, saveConfig, configValue, missingConfig, maskSecret, mergeConfig,
};
