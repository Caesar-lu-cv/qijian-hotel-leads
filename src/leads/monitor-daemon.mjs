import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export function monitorPaths(dataDir) {
  const dir = path.join(dataDir, 'monitor');
  return { dir, pidFile: path.join(dir, 'monitor.json'), logFile: path.join(dir, 'monitor.log') };
}

export function readMonitorState(dataDir) {
  const { pidFile } = monitorPaths(dataDir);
  try {
    const state = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    return state && typeof state === 'object' ? state : null;
  } catch {
    return null;
  }
}

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

function optionArgs(opts = {}) {
  const out = [];
  const skip = new Set(['_', 'start', 'stop', 'status', 'daemon', 'daemon-child']);
  for (const [k, v] of Object.entries(opts)) {
    if (skip.has(k) || v === undefined || v === null || v === false) continue;
    if (v === true) { out.push(`--${k}`); continue; }
    if (Array.isArray(v)) {
      for (const x of v) if (x !== undefined && x !== null && x !== '') out.push(`--${k}`, String(x));
      continue;
    }
    if (String(v).trim() === '') continue;
    out.push(`--${k}`, String(v));
  }
  return out;
}

export function startMonitor({
  dataDir, scriptPath, opts = {}, cwd = process.cwd(), env = process.env, spawnImpl = spawn, nodePath = process.execPath,
} = {}) {
  const paths = monitorPaths(dataDir);
  const current = readMonitorState(dataDir);
  if (current && isPidAlive(current.pid)) {
    throw new Error(`后台监控已在运行（pid=${current.pid}，启动于 ${current.startedAt}）`);
  }
  fs.mkdirSync(paths.dir, { recursive: true });
  const logFd = fs.openSync(paths.logFile, 'a');
  // 子进程必须拿到与父进程一致的绝对数据目录，避免从不同 cwd 启动时读写两套库。
  const childOpts = { ...opts, 'data-dir': path.resolve(dataDir) };
  const args = [scriptPath, 'monitor', '--daemon-child', ...optionArgs(childOpts)];
  let child;
  try {
    child = spawnImpl(nodePath, args, {
      cwd, detached: true, windowsHide: true,
      stdio: ['ignore', logFd, logFd],
      env: { ...env, LEADS_NO_DIALOG: '1' },
    });
    if (!child || !child.pid) throw new Error('后台监控进程启动失败');
    child.unref();
  } finally {
    try { fs.closeSync(logFd); } catch {}
  }
  const state = {
    pid: child.pid,
    startedAt: new Date().toISOString(),
    cwd,
    everyMin: Number(opts.every ?? opts.interval) || 60,
    cycles: Number(opts.cycles) || 0,
    rotate: Boolean(opts.rotate || (opts['rotate-cities'] && String(opts['rotate-cities']).trim()) ||
      (opts['rotate-provinces'] && String(opts['rotate-provinces']).trim())),
    args,
    logFile: paths.logFile,
  };
  fs.writeFileSync(paths.pidFile, JSON.stringify(state, null, 2) + '\n', 'utf8');
  return state;
}

export function stopMonitor({ dataDir, killImpl = process.kill } = {}) {
  const paths = monitorPaths(dataDir);
  const state = readMonitorState(dataDir);
  if (!state) return { stopped: false, reason: 'not_running' };
  const alive = isPidAlive(state.pid);
  if (alive) {
    try { killImpl(state.pid, 'SIGTERM'); } catch (e) {
      if (e && e.code === 'ESRCH') { /* already gone */ } else throw e;
    }
  }
  try { fs.unlinkSync(paths.pidFile); } catch {}
  return { stopped: alive, pid: state.pid, reason: alive ? '' : 'not_running' };
}

export function monitorStatus({ dataDir, tailLines = 12 } = {}) {
  const paths = monitorPaths(dataDir);
  const state = readMonitorState(dataDir);
  const running = Boolean(state && isPidAlive(state.pid));
  let logTail = [];
  try {
    const txt = fs.readFileSync(paths.logFile, 'utf8');
    logTail = txt.split(/\r?\n/).filter(Boolean).slice(-Math.max(1, tailLines));
  } catch {}
  return { running, state, pidFile: paths.pidFile, logFile: paths.logFile, logTail };
}

export function clearMonitorStateIfOwner(dataDir, pid = process.pid) {
  const state = readMonitorState(dataDir);
  if (state && Number(state.pid) === Number(pid)) {
    try { fs.unlinkSync(monitorPaths(dataDir).pidFile); } catch {}
  }
}

export default {
  monitorPaths, readMonitorState, isPidAlive, startMonitor, stopMonitor, monitorStatus, clearMonitorStateIfOwner,
};
