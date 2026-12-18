import {
  cleanText, uniqueStrings, extractPhones, idOf,
} from './normalize.mjs';
import { buildAmapUrl } from './sources/amap.mjs';
import { fetchJson, stripTags } from './sources/http.mjs';

const UA = 'HotelLeadCollector/1.2 (local lead enrichment)';

/** 把酒店名压成适合比对的形态：全角转半角，去空白与标点，但保留括号里的门店/分店信息。 */
export function normalizeVenueName(name) {
  return cleanText(name)
    .replace(/（/g, '(').replace(/）/g, ')')
    .replace(/【/g, '[').replace(/】/g, ']')
    .replace(/[\s\-_·•.,，。!！?？:：;；'"“”‘’/\\|&+()\[\]]/g, '')
    .toLowerCase();
}

/**
 * 判断 POI 名与线索名是否够像。返回 'exact' | 'branch' | 'strong' | ''。
 * 宁可漏补，也不要把同城另一家酒店的电话贴过来。
 */
export function venueNameMatch(a, b, { strict = false } = {}) {
  const rawA = cleanText(a).toLowerCase();
  const rawB = cleanText(b).toLowerCase();
  const na = normalizeVenueName(a);
  const nb = normalizeVenueName(b);
  if (!na || !nb) return '';
  if (na === nb) return 'exact';
  if (strict) return '';
  const min = Math.min(na.length, nb.length);
  if (min >= 5 && (rawA.includes(rawB) || rawB.includes(rawA))) {
    if (na.includes(nb) || nb.includes(na)) return 'branch';
  }
  if (min >= 6 && (na.includes(nb) || nb.includes(na))) return 'strong';
  return '';
}

export function localPeerContacts(lead, peers = []) {
  const name = normalizeVenueName(lead.name);
  if (!name) return [];
  const phones = [];
  for (const p of peers) {
    if (!p || p.leadId === lead.leadId) continue;
    if (venueNameMatch(lead.name, p.name, { strict: true }) === '') continue;
    // 有省市信息时要求至少同城/同省，避免同名连锁跨城串号。
    if (lead.city && p.city && cleanText(lead.city).toLowerCase() !== cleanText(p.city).toLowerCase()) continue;
    if (lead.province && p.province && cleanText(lead.province).toLowerCase() !== cleanText(p.province).toLowerCase()) continue;
    phones.push(...(p.phones || []));
  }
  return uniqueStrings(phones);
}

export function contactsFromHtml(html) {
  const text = stripTags(String(html || '').slice(0, 400000));
  return extractPhones(text, String(html || '').match(/(?:tel|phone|mobile)[:/=]+[^"'<> ]{6,30}/gi) || []);
}

export async function sourcePageContacts(lead, { fetchImpl = fetch, timeoutMs = 15000, log = () => {} } = {}) {
  const urls = (lead.sourceUrls || []).filter(Boolean).slice(0, 5);
  const phones = [];
  const usedLinks = [];
  for (const url of urls) {
    if (!/^https?:\/\//i.test(url)) continue;
    try {
      const r = await fetchImpl(url, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
        signal: AbortSignal.timeout(timeoutMs), redirect: 'follow',
      });
      if (!r.ok) continue;
      const html = await r.text();
      const found = contactsFromHtml(html);
      if (found.length) { phones.push(...found); usedLinks.push(r.url || url); }
    } catch (e) {
      log(`来源页联系回查失败（${url}）：${e.message}`);
    }
  }
  return { phones: uniqueStrings(phones), url: usedLinks[0] || '' };
}

export async function nominatimContact(lead, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const q = cleanText([lead.name, lead.city, lead.province, '中国'].filter(Boolean).join(' '));
  const url = `https://nominatim.openstreetmap.org/search?${new URLSearchParams({
    format: 'jsonv2', limit: '3', addressdetails: '1', extratags: '1', q,
  })}`;
  const r = await fetchImpl(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`Nominatim HTTP ${r.status}`);
  const arr = await r.json();
  const phones = [];
  for (const x of Array.isArray(arr) ? arr.slice(0, 3) : []) {
    const tags = x.extratags || {};
    const vals = [tags.phone, tags['contact:phone'], tags['contact:mobile'], tags.mobile, x.display_name];
    phones.push(...extractPhones(vals.filter(Boolean).join(' ')));
  }
  const first = Array.isArray(arr) && arr[0];
  return {
    phones: uniqueStrings(phones),
    url: first ? `https://www.openstreetmap.org/${first.osm_type === 'node' ? 'node' : 'way'}/${first.osm_id}` : '',
  };
}

export async function amapContact(lead, { key = '', strict = false, fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  if (!key) return { phones: [], url: '', skipped: '未配置 AMAP_KEY' };
  const url = buildAmapUrl({
    key, keywords: cleanText(lead.name), city: lead.city || lead.province || '', page: 1, citylimit: Boolean(lead.city), offset: strict?10:1,
  });
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`高德 HTTP ${r.status}`);
  const data = await r.json();
  if (String(data.status) !== '1') throw new Error(`高德接口错误：${data.info || data.infocode || 'unknown'}`);
  const phones = [];
  let hit = '';
  if(strict&&(data.pois||[]).filter(x=>venueNameMatch(x.name,lead.name,{strict})&&cleanText(x.cityname).replace(/市$/,'')===cleanText(lead.city).replace(/市$/,'')).length!==1)return {phones:[]}
  for (const poi of data.pois || []) {
    if(strict&&cleanText(poi.cityname).replace(/市$/,'')!==cleanText(lead.city).replace(/市$/,''))continue
    const name = cleanText(poi.name || '');
    // 只接受名称强相关的 POI，避免把同城其它酒店电话贴错。
    if (!name || venueNameMatch(name, lead.name, {strict}) === '') continue;
    const tel = Array.isArray(poi.tel) ? poi.tel.join(';') : poi.tel;
    const found = extractPhones(tel);
    if (found.length) { phones.push(...found); hit = poi.id ? `https://www.amap.com/place/${poi.id}` : ''; break; }
  }
  return { phones: uniqueStrings(phones), url: hit };
}

export async function baiduContact(lead, { key = '', strict = false, fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  if (!key) return { phones: [], url: '', skipped: '未配置 BAIDU_AK' };
  const qs = new URLSearchParams({
    query: cleanText(lead.name), region: lead.city || lead.province || '', scope: '2', output: 'json', ak: key,
  });
  const r = await fetchImpl(`https://api.map.baidu.com/place/v2/search?${qs}`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`百度地图 HTTP ${r.status}`);
  const data = await r.json();
  if (Number(data.status) !== 0) throw new Error(`百度地图接口错误：${data.message || data.status}`);
  const phones = [];
  let hit = '';
  if(strict&&(data.results||[]).filter(x=>venueNameMatch(x.name,lead.name,{strict})&&cleanText(x.city).replace(/市$/,'')===cleanText(lead.city).replace(/市$/,'')).length!==1)return {phones:[]}
  for (const x of data.results || []) {
    if(strict&&cleanText(x.city).replace(/市$/,'')!==cleanText(lead.city).replace(/市$/,''))continue
    const name = cleanText(x.name || '');
    if (!name || venueNameMatch(name, lead.name, {strict}) === '') continue;
    const found = extractPhones(x.telephone, x.tel, x.phone);
    if (found.length) { phones.push(...found); hit = x.uid ? `https://map.baidu.com/poi/${encodeURIComponent(x.uid)}` : ''; break; }
  }
  return { phones: uniqueStrings(phones), url: hit };
}

function parseProviders(providers) {
  if (Array.isArray(providers)) return providers.map((x) => cleanText(x).toLowerCase()).filter(Boolean);
  return String(providers || '').split(',').map((x) => cleanText(x).toLowerCase()).filter(Boolean);
}

/**
 * 给库内缺少电话的线索补联系方式。
 * 只补电话与来源，不改 isNew / openingCandidate / firstSeenAt，也不覆盖已有电话。
 */
export async function enrichLeads(store, {
  limit = 20, providers = ['source', 'nominatim', 'amap', 'baidu'], force = false,
  amapKey = process.env.AMAP_KEY || '', baiduAk = process.env.BAIDU_AK || process.env.BAIDU_MAP_AK || '',
  runId = '', fetchImpl = fetch, now = new Date(), log = () => {}, delayMs = 1100,
  province = '', city = '',
} = {}) {
  const provs = parseProviders(providers);
  const list = await store.listLeads({ limit: Math.max(Number(limit) * 10, 500), province, city });
  const allLeads = await store.listLeads({ limit: 5000 }).catch(() => list);
  const targets = list.filter((l) => force || !(l.phones && l.phones.length)).slice(0, Math.max(0, Number(limit) || 0));
  const summary = { checked: 0, enriched: 0, phonesAdded: 0, skipped: 0, errors: [], leads: [], localMerged: 0 };
  let externalCall = false;
  for (const lead of targets) {
    summary.checked++;
    const before = new Set(lead.phones || []);
    const added = [];
    const links = [];
    const usedProviders = [];
    const localPhones = localPeerContacts(lead, allLeads).filter((x) => !before.has(x));
    if (localPhones.length) {
      localPhones.forEach((x) => { added.push(x); before.add(x); });
      usedProviders.push('local');
      summary.localMerged++;
    }
    for (const p of provs) {
      if (p === 'local') continue;
      try {
        let res;
        if (p === 'source') res = await sourcePageContacts(lead, { fetchImpl, log });
        else if (p === 'nominatim') {
          if (externalCall && delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          externalCall = true;
          res = await nominatimContact(lead, { fetchImpl });
        } else if (p === 'amap') res = await amapContact(lead, { key: amapKey, fetchImpl });
        else if (p === 'baidu') res = await baiduContact(lead, { key: baiduAk, fetchImpl });
        else { log(`未知回查来源：${p}`); continue; }
        if (res && res.skipped) { summary.skipped++; continue; }
        const fresh = (res && res.phones || []).filter((x) => !before.has(x));
        if (fresh.length) {
          added.push(...fresh);
          fresh.forEach((x) => before.add(x));
          if (res.url) links.push(res.url);
          usedProviders.push(p);
        }
      } catch (e) {
        const msg = `${p}/${lead.name}：${e.message}`;
        summary.errors.push(msg);
        log(`回查失败：${msg}`);
      }
    }
    if (!added.length) continue;
    lead.phones = uniqueStrings([...(lead.phones || []), ...added]);
    lead.sources = uniqueStrings([...(lead.sources || []), 'enrich']);
    lead.sourceUrls = uniqueStrings([...(lead.sourceUrls || []), ...links]);
    await store.updateLead(lead);
    const provider = usedProviders.join('+') || 'enrich';
    const phones = uniqueStrings(added);
    await store.insertObservation({
      obsId: idOf('obs', runId || 'enrich', 'enrich', lead.leadId, provider, phones.join(',')),
      leadId: lead.leadId, runId: runId || '', source: 'enrich',
      sourceItemId: `enrich:${lead.leadId}:${provider}`,
      name: lead.name, city: lead.city || '', province: lead.province || '', address: lead.address || '',
      phones, sourceUrl: links[0] || '', publishedAt: '', observedAt: now.toISOString(),
      snippet: cleanText(`联系方式回查（${provider}）：${phones.join(' / ')}`),
      openingEvidence: '', raw: { provider, leadId: lead.leadId },
    });
    summary.enriched++;
    summary.phonesAdded += phones.length;
    summary.leads.push({ leadId: lead.leadId, name: lead.name, phones, providers: usedProviders });
    log(`已补全 ${lead.name}：${phones.join(' / ')}`);
  }
  return summary;
}

export default {
  contactsFromHtml, sourcePageContacts, nominatimContact, amapContact, baiduContact, enrichLeads,
};
