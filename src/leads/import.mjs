import fs from 'node:fs';
import path from 'node:path';
import {
  cleanText, extractPhones, extractHotelName, detectOpeningEvidence,
  openingCandidateFromDate, classifyOpening, idOf,
} from './normalize.mjs';

export function parseCsv(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQ = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQ) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else inQ = false;
      } else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((x) => x !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); if (row.some((x) => x !== '')) rows.push(row); }
  return rows;
}

const ALIASES = {
  id: ['id', 'hotelId', 'hotel_id', '酒店id', '酒店ID', 'sourceItemId'],
  name: ['name', 'hotelName', 'hotel_name', '酒店名称', '酒店/项目名称', '酒店', '项目名称', 'title'],
  city: ['city', 'cityName', 'city_name', '城市', '市'],
  province: ['province', 'provinceName', 'province_name', '省份', '省'],
  address: ['address', '地址'],
  phone: ['phone', 'phones', 'tel', '电话', '联系电话'],
  snippet: ['snippet', 'notes', '摘要', '备注', '说明'],
  sourceUrl: ['url', 'sourceUrl', 'source_url', 'link', '链接', '来源链接'],
  source: ['source', '来源'],
  publishedAt: ['publishedAt', 'published_at', 'pubDate', 'date', '发布时间'],
  openingEvidence: ['openingEvidence', 'opening_evidence', '开业证据'],
  openTime: ['openTime', 'open_time', '开业时间'],
  detailPhone: ['detailPhone', 'phoneFrom', '详情电话'],
};

function pick(obj, key) {
  for (const a of ALIASES[key] || [key]) {
    if (obj[a] !== undefined && obj[a] !== null && obj[a] !== '') return obj[a];
    const lower = Object.keys(obj).find((k) => k.toLowerCase() === String(a).toLowerCase());
    if (lower && obj[lower] !== undefined && obj[lower] !== null && obj[lower] !== '') return obj[lower];
  }
  return '';
}

export function recordsToObservations(records, { now = new Date(), source = '' } = {}) {
  const out = [];
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    const rawSource = cleanText(source || pick(r, 'source') || 'import');
    const id = cleanText(pick(r, 'id'));
    let name = cleanText(pick(r, 'name'));
    if (!name) name = extractHotelName(cleanText(pick(r, 'snippet')));
    if (!name) continue;
    const city = cleanText(pick(r, 'city'));
    const province = cleanText(pick(r, 'province'));
    const address = cleanText(pick(r, 'address'));
    const phones = extractPhones(pick(r, 'phone'), pick(r, 'detailPhone'), name);
    const openTime = cleanText(pick(r, 'openTime'));
    const snippet = cleanText([
      pick(r, 'snippet'), openTime ? `openTime=${openTime}` : '',
      pick(r, 'star') ? `star=${pick(r, 'star')}` : '',
      pick(r, 'price') ? `price=${pick(r, 'price')}` : '',
      pick(r, 'status') ? `status=${pick(r, 'status')}` : '',
    ].filter(Boolean).join(' | ')).slice(0, 500);
    const pickedStatus = cleanText(pick(r, 'openingStatus') || pick(r, 'opening_status'));
    const info = classifyOpening(snippet, { now, explicitDate: openTime });
    let status = pickedStatus || info.status;
    let evidence = cleanText(pick(r, 'openingEvidence'));
    if (!evidence && openTime) evidence = openingCandidateFromDate(openTime, now);
    if (!evidence && !openTime) evidence = detectOpeningEvidence(snippet, { now });
    if (!evidence && info.status !== 'unknown') evidence = info.evidence;
    let sourceUrl = cleanText(pick(r, 'sourceUrl'));
    if (!sourceUrl && /ctrip/i.test(rawSource) && id) sourceUrl = `https://hotels.ctrip.com/hotels/detail/?hotelId=${encodeURIComponent(id)}`;
    out.push({
      source: rawSource,
      sourceItemId: id ? `${rawSource}:${id}` : idOf(rawSource, name, address, city),
      name, city, province, address, phones,
      sourceUrl,
      publishedAt: cleanText(pick(r, 'publishedAt')),
      observedAt: now.toISOString(),
      snippet, openingEvidence: evidence, openingStatus: status,
      openTime: openTime || '',
      raw: r,
    });
  }
  return out;
}

export function readImportRecords(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const text = fs.readFileSync(filePath, 'utf8');
  if (ext === '.json') {
    const data = JSON.parse(text);
    if (Array.isArray(data)) return data;
    if (Array.isArray(data.observations)) return data.observations;
    if (Array.isArray(data.rows)) {
      const details = Array.isArray(data.details) ? data.details : [];
      const byId = new Map(details.map((d) => [String(d.id ?? ''), d]));
      return data.rows.map((r) => ({ ...r, ...(byId.get(String(r.id ?? '')) || {}) }));
    }
    return data.records || [];
  }
  if (ext === '.jsonl' || ext === '.ndjson') {
    return text.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
  }
  const table = parseCsv(text);
  if (!table.length) return [];
  const headers = table[0].map((h) => h.trim());
  return table.slice(1).map((cells) => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = cells[i] ?? ''; });
    return obj;
  });
}

export function loadObservationsFromFile(filePath, { now = new Date(), source = '' } = {}) {
  const records = readImportRecords(filePath);
  return recordsToObservations(records, { now, source });
}
