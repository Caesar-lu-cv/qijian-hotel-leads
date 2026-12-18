import { spawnSync } from 'node:child_process';
import { CONFIG_ITEMS, configValue, missingConfig, saveConfig, maskSecret } from './config.mjs';

export function dialogEnabled(env = process.env) {
  if (env.LEADS_NO_DIALOG === '1') return false;
  if (process.platform !== 'win32') return false;
  if (env.LEADS_DIALOG === '1') return true;
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

function runPs(script, timeout = 0) {
  const full = `$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`;
  const encoded = Buffer.from(full, 'utf16le').toString('base64');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', encoded], {
    encoding: 'utf8', timeout: timeout || undefined, windowsHide: false, maxBuffer: 4 * 1024 * 1024,
  });
  return { status: r.status, stdout: String(r.stdout || '').trim(), stderr: String(r.stderr || '').trim(), error: r.error };
}

export function notifyDialog({ title = '酒店采集器', message = '', kind = 'info' } = {}) {
  if (!dialogEnabled()) return { shown: false, reason: 'dialog_disabled' };
  const icon = kind === 'error' ? 'Error' : kind === 'warn' ? 'Warning' : kind === 'question' ? 'Question' : 'Information';
  const payload = Buffer.from(JSON.stringify({ title: String(title), message: String(message) }), 'utf8').toString('base64');
  const script = `
$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(${psQuote(payload)})) | ConvertFrom-Json
Add-Type -AssemblyName System.Windows.Forms
[void][System.Windows.Forms.MessageBox]::Show($p.message, $p.title, [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::${icon})
`;
  const r = runPs(script);
  return { shown: r.status === 0, error: r.stderr || undefined };
}

export function confirmDialog({ title = '酒店采集器', message = '' } = {}) {
  if (!dialogEnabled()) return false;
  const payload = Buffer.from(JSON.stringify({ title: String(title), message: String(message) }), 'utf8').toString('base64');
  const script = `
$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(${psQuote(payload)})) | ConvertFrom-Json
Add-Type -AssemblyName System.Windows.Forms
$r = [System.Windows.Forms.MessageBox]::Show($p.message, $p.title, [System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Question)
if ($r -eq [System.Windows.Forms.DialogResult]::Yes) { Write-Output 'YES' } else { Write-Output 'NO' }
`;
  const r = runPs(script);
  return r.status === 0 && /YES/.test(r.stdout);
}

export function askDialog({ title = '酒店采集器', prompt = '', defaultValue = '', secret = false } = {}) {
  if (!dialogEnabled()) return { ok: false, cancelled: true, reason: 'dialog_disabled' };
  const payload = Buffer.from(JSON.stringify({
    title: String(title), prompt: String(prompt), defaultValue: String(defaultValue || ''), secret: Boolean(secret),
  }), 'utf8').toString('base64');
  const script = `
$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(${psQuote(payload)})) | ConvertFrom-Json
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName Microsoft.VisualBasic
if ($p.secret) {
  $form = New-Object System.Windows.Forms.Form
  $form.Text = $p.title
  $form.Width = 520; $form.Height = 180
  $form.StartPosition = 'CenterScreen'; $form.TopMost = $true
  $label = New-Object System.Windows.Forms.Label
  $label.Text = $p.prompt; $label.Left = 14; $label.Top = 12; $label.Width = 470; $label.Height = 40
  $tb = New-Object System.Windows.Forms.TextBox
  $tb.Left = 14; $tb.Top = 56; $tb.Width = 470; $tb.UseSystemPasswordChar = $true; $tb.Text = $p.defaultValue
  $ok = New-Object System.Windows.Forms.Button
  $ok.Text = '确定'; $ok.Left = 300; $ok.Top = 92; $ok.Width = 80; $ok.DialogResult = [System.Windows.Forms.DialogResult]::OK
  $cancel = New-Object System.Windows.Forms.Button
  $cancel.Text = '取消'; $cancel.Left = 390; $cancel.Top = 92; $cancel.Width = 80; $cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
  $form.Controls.AddRange(@($label, $tb, $ok, $cancel))
  $form.AcceptButton = $ok; $form.CancelButton = $cancel
  if ($form.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Out.Write('__OK__' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($tb.Text)))
  } else {
    [Console]::Out.Write('__CANCEL__')
  }
} else {
  $r = [Microsoft.VisualBasic.Interaction]::InputBox($p.prompt, $p.title, $p.defaultValue)
  if ($r -eq '') { [Console]::Out.Write('__CANCEL__') } else { [Console]::Out.Write('__OK__' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($r))) }
}
`;
  const r = runPs(script);
  const out = r.stdout || '';
  if (out.includes('__OK__')) {
    const b64 = out.slice(out.indexOf('__OK__') + 6).trim();
    return { ok: true, value: Buffer.from(b64, 'base64').toString('utf8') };
  }
  return { ok: false, cancelled: true };
}

export function configureWithDialogs(cfg, { keys = null, ask = askDialog, save = true } = {}) {
  const wanted = keys ? new Set(keys) : new Set(CONFIG_ITEMS.map((x) => x.key));
  const patch = {};
  for (const item of CONFIG_ITEMS) {
    if (!wanted.has(item.key)) continue;
    const current = configValue(cfg, item.key);
    const ans = ask({
      title: `配置：${item.label}`,
      prompt: `${item.prompt}\n留空表示跳过，不修改已有值。${current ? `\n当前值：${item.secret ? maskSecret(current) : current}` : ''}`,
      defaultValue: '',
      secret: item.secret,
    });
    if (!ans.ok) break;
    const v = String(ans.value || '').trim();
    if (v) patch[item.key] = v;
  }
  if (Object.keys(patch).length) {
    Object.assign(cfg, patch);
    if (save) saveConfig(cfg);
  }
  return patch;
}

export async function ensureConfigForRun({ cfg, sources = [], hasCity = false, enrichProviders = [], purpose = '采集', log = () => {} } = {}) {
  const missing = missingConfig({ sources, cfg, hasCity, enrichProviders });
  if (!missing.length) return { configured: false, missing };
  const required = missing.filter((m) => !m.optional);
  const lines = missing.map((m) => `- ${m.label}（${m.reason}）${m.optional ? ' [可选]' : ''}`);
  const message = `检测到以下配置缺失：\n${lines.join('\n')}\n\n现在填写吗？\n（选“否”将继续运行；相关源或回查会被跳过/使用已有回退）`;
  log(`配置缺失：${missing.map((m) => m.key).join(', ')}`);
  if (!dialogEnabled()) return { configured: false, missing };
  const yes = confirmDialog({ title: `酒店采集器 · ${purpose}配置`, message });
  if (!yes) return { configured: false, missing, skipped: true };
  const keys = missing.filter((m) => !m.optional || required.length === 0).map((m) => m.key);
  const patch = configureWithDialogs(cfg, { keys });
  const after = missingConfig({ sources, cfg, hasCity, enrichProviders });
  if (after.length) {
    notifyDialog({
      title: '酒店采集器 · 配置仍不完整',
      message: `仍缺少：\n${after.map((m) => `- ${m.label}`).join('\n')}\n\n本次运行会按缺失情况跳过相关源或回退，不会中断已配置的源。`,
      kind: 'warn',
    });
  }
  return { configured: Object.keys(patch).length > 0, missing: after, patch };
}

export default {
  dialogEnabled, notifyDialog, confirmDialog, askDialog, configureWithDialogs, ensureConfigForRun,
};
