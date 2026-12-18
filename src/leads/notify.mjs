import fs from 'node:fs';
import path from 'node:path';

export function buildNotification({ runId, source, stats, leads = [], files = [], now = new Date() }) {
  const fresh = leads.filter((l) => l.firstRunId === runId);
  const newLeads = fresh.filter((l) => Number(l.isNew) === 1);
  const newOpenings = newLeads.filter((l) => Number(l.isNewOpening) === 1);
  return {
    title: newOpenings.length
      ? `酒店线索提醒：新增 ${newLeads.length} 条，新开业候选 ${newOpenings.length} 条`
      : `酒店线索提醒：新增 ${newLeads.length} 条`,
    generatedAt: now.toISOString(),
    runId,
    source,
    stats,
    files,
    newLeads: newLeads.map((l) => ({
      leadId: l.leadId, name: l.name, city: l.city, province: l.province,
      phones: l.phones || [], address: l.address || '',
      openingEvidence: l.openingEvidence || '', sources: l.sources || [],
      sourceUrls: l.sourceUrls || [], status: l.status,
    })),
    newOpenings: newOpenings.map((l) => ({
      leadId: l.leadId, name: l.name, city: l.city, phones: l.phones || [],
      openingEvidence: l.openingEvidence || '', sourceUrls: l.sourceUrls || [],
      status: l.status,
    })),
  };
}

export async function notifyRun({
  store, runId, source = '', stats = {}, leads = [], files = [], dataDir,
  webhookUrl = process.env.LEADS_WEBHOOK_URL || '', fetchImpl = fetch, now = new Date(),
  retries = 2, retryDelayMs = 800, sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const payload = buildNotification({ runId, source, stats, leads, files, now });
  const runCreated = await store.listLeads({ limit: 5000, runId });
  payload.newLeads = runCreated.filter((l) => l.firstRunId === runId)
    .filter((l) => Number(l.isNew) === 1)
    .map((l) => ({
      leadId: l.leadId, name: l.name, city: l.city, province: l.province,
      phones: l.phones || [], address: l.address || '', openingEvidence: l.openingEvidence || '',
      sources: l.sources || [], sourceUrls: l.sourceUrls || [], status: l.status,
    }));
  payload.newOpenings = runCreated.filter((l) => l.firstRunId === runId)
    .filter((l) => Number(l.isNewOpening) === 1)
    .map((l) => ({
      leadId: l.leadId, name: l.name, city: l.city, phones: l.phones || [],
      openingEvidence: l.openingEvidence || '', sourceUrls: l.sourceUrls || [], status: l.status,
    }));
  payload.title = payload.newOpenings.length
    ? `酒店线索提醒：新增 ${payload.newLeads.length} 条，新开业候选 ${payload.newOpenings.length} 条`
    : `酒店线索提醒：新增 ${payload.newLeads.length} 条`;
  const notifyDir = path.join(dataDir || '.', 'notifications');
  fs.mkdirSync(notifyDir, { recursive: true });
  const file = path.join(notifyDir, `${runId}.json`);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
  let webhook = { sent: false, skipped: true, status: 0, error: '', attempts: 0 };
  if (webhookUrl && (payload.newLeads.length || payload.newOpenings.length)) {
    const maxAttempts = Math.max(1, Number(retries) + 1);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const r = await fetchImpl(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(15000),
        });
        webhook = {
          sent: Boolean(r.ok), skipped: false, status: r.status,
          error: r.ok ? '' : `HTTP ${r.status}`, attempts: attempt,
        };
        if (r.ok) break;
      } catch (e) {
        webhook = { sent: false, skipped: false, status: 0, error: e.message, attempts: attempt };
      }
      if (attempt < maxAttempts && retryDelayMs > 0) await sleepImpl(retryDelayMs * attempt);
    }
  }
  return { file, payload, webhook };
}
