import fs from 'node:fs';
import path from 'node:path';
import { buildXlsx } from '../core.mjs';
import { buildZip } from '../zip.mjs';

export const LEAD_HEADERS = [
  '线索ID', '酒店/项目名称', '省', '市', '地址', '电话', '状态',
  '是否新发现', '是否新开业候选', '开业阶段', '开业证据', '来源', '来源链接',
  '首次发现时间', '最近发现时间', '出现次数', '备注',
];

export const NEW_RUN_HEADER = '本次新增轮次';

export function newDataHeaders() {
  return LEAD_HEADERS.map((h) => (h === '是否新发现' ? '本次新增' : h)).concat(NEW_RUN_HEADER);
}

function newDataRow(lead, runId) {
  const row = leadToRow(lead);
  if (runId) {
    // 新增导出不再复用粘性的 is_new 字段，而是按本轮 run_leads.change_type='created' 的集合标为本次新增
    row[7] = '是';
    row.push(runId);
  }
  return row;
}

export function openingStatusLabel(status) {
  return ({
    opened: '近期已开业', upcoming: '即将开业/筹备中（未计入候选）',
    signal: '开业信号（待核实）', unknown: '未知',
  })[status] || status || '';
}

export function leadToRow(lead) {
  return [
    lead.leadId,
    lead.name,
    lead.province || '',
    lead.city || '',
    lead.address || '',
    (lead.phones || []).join(' / '),
    lead.status || '',
    lead.isNew ? '是' : '否',
    lead.isNewOpening ? '是' : '否',
    openingStatusLabel(lead.openingStatus),
    lead.openingEvidence || '',
    (lead.sources || []).join(' / '),
    (lead.sourceUrls || []).join(' / '),
    lead.firstSeenAt || '',
    lead.lastSeenAt || '',
    Number(lead.seenCount) || 0,
    lead.notes || '',
  ];
}

export function csvEscape(v) {
  let s = String(v == null ? '' : v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function leadsCsv(leads, options = {}) {
  const runId = options.runId || '';
  const headers = runId ? newDataHeaders() : LEAD_HEADERS;
  const lines = [headers.map(csvEscape).join(',')];
  for (const l of leads) {
    lines.push(newDataRow(l, runId).map(csvEscape).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function exportLeads(leads, outDir, stem = '酒店线索', options = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const base = path.join(outDir, stem);
  const runId = options.runId || '';
  const headers = runId ? newDataHeaders() : LEAD_HEADERS;
  const rows = leads.map((l) => newDataRow(l, runId));
  const csvPath = `${base}.csv`;
  const xlsxPath = `${base}.xlsx`;
  fs.writeFileSync(csvPath, leadsCsv(leads, runId ? { runId } : {}), 'utf8');
  const xlsx = buildXlsx(rows, headers, runId ? '新增数据' : '酒店线索');
  fs.writeFileSync(xlsxPath, buildZip(xlsx.entries, { level: 6 }));
  return { files: [csvPath, xlsxPath], csvPath, xlsxPath, rows: leads.length };
}

export function formatStats(stats) {
  const lines = [
    `线索总数：${stats.leads}（新发现 ${stats.newLeads}，有电话 ${stats.withPhone}）`,
    `开业候选：${stats.openingCandidates}（其中新店候选 ${stats.newOpenings}）`,
    `观察记录：${stats.observations}；来源 ${stats.sources} 个；采集轮次 ${stats.runs}`,
  ];
  if (stats.lastRun) {
    lines.push(`最近轮次：${stats.lastRun.runId} | ${stats.lastRun.source || '-'} | ${stats.lastRun.status} | ${stats.lastRun.startedAt}`);
  }
  return lines.join('\n');
}
