#!/usr/bin/env node
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  AppError, VERSION, resolvePaths, resolveCity, importFile, resumeTask,
  loadTasks, summarizeTask, exportReport, getStats, createDiagnostic,
} from './core.mjs';

const LIVE_DISABLED = '未配置授权数据源，联网采集入口已关闭。请使用 [1] 新建任务或 [2] 导入已有结果导入本地 JSONL，然后导出。';
const LIVE_KEYS = new Set(['A', 'P', 'M', 'F', 'B', 'LIVE']);

function parseGlobal(argv) {
  let dataDir = null;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data-dir') {
      dataDir = argv[++i];
      if (!dataDir) throw new AppError('--data-dir 缺少目录参数', 'BAD_ARGS', 2);
    } else {
      rest.push(argv[i]);
    }
  }
  return {
    dataDir: path.resolve(dataDir || process.env.HOTEL_COLLECTOR_DATA_DIR || path.join(process.cwd(), 'data')),
    rest,
  };
}

function printHelp() {
  console.log(`酒店数据采集器（离线版）v${VERSION}

用法：
  run_api_v2.bat                          打开交互菜单
  run_api_v2.bat D                        导出全量表（CSV + XLSX）
  run_api_v2.bat I                        导出近期上架（--fit-id 规则）
  run_api_v2.bat N                        导出近 6 个月新开业/新装修
  run_api_v2.bat C                        查看统计
  run_api_v2.bat import <文件> [--type auto|list|detail] [--city 郑州]
  run_api_v2.bat resume [任务ID]          恢复中断任务
  run_api_v2.bat export [--fit-id] [--only-new 6] [--min-id N] [--out-base 基础路径]
  run_api_v2.bat tasks                    查看任务
  run_api_v2.bat diag                     生成诊断包
  run_api_v2.bat help

可选参数：--data-dir <目录>（也可用环境变量 HOTEL_COLLECTOR_DATA_DIR）
当前版本为离线导入导出客户端；联网实时采集入口默认关闭。`);
}

function scopeLine(city) {
  return `任务范围：城市=${city || '全部'}；数据源=本地 JSONL；模式=离线导入（不联网）`;
}

export function printTaskResult(result) {
  const task = result.task;
  const statusText = task.status === 'completed' ? '已完成' : task.status === 'in_progress' ? '进行中' : task.status === 'failed' ? '失败' : task.status;
  const prefix = result.duplicate
    ? (result.resumed ? '重复导入：继续已有中断任务，未新增批次。' : '重复导入：同一文件与范围已存在完成任务，未重复追加。')
    : '';
  if (prefix) console.log(prefix);
  console.log(`任务 ID：${task.taskId}`);
  console.log(`状态：${statusText}`);
  console.log(`进度：已落盘 ${task.doneUnits.length} 个单元${task.totalUnits != null ? ` / 共 ${task.totalUnits} 个` : ''}`);
  console.log(`名单 ${task.counts.listRows} 条；详情 ${task.counts.detailRows} 条；坏行 ${task.counts.badRows} 条；范围外跳过 ${task.counts.skippedRows} 条`);
}

function runImport(dataDir, file, { type = 'auto', city = '' } = {}) {
  if (!file) throw new AppError('缺少导入文件路径。', 'BAD_ARGS', 2);
  const canonicalCity = resolveCity(city);
  console.log(scopeLine(canonicalCity));
  console.log(`输入文件：${path.resolve(file)}`);
  const result = importFile(file, { dataDir, type, city: canonicalCity });
  printTaskResult(result);
  return 0;
}

function runResume(dataDir, taskId = null) {
  const paths = resolvePaths(dataDir);
  if (taskId) {
    const result = resumeTask(taskId, { dataDir });
    if (result.alreadyCompleted) console.log(`任务 ${taskId} 已完成，无需恢复。`);
    else printTaskResult(result);
    return 0;
  }
  const pending = loadTasks(paths).filter((t) => t.status !== 'completed');
  if (!pending.length) {
    console.log('没有中断任务。');
    return 0;
  }
  let code = 0;
  for (const t of pending) {
    try {
      const result = resumeTask(t.taskId, { dataDir });
      printTaskResult(result);
    } catch (err) {
      console.log(`任务 ${t.taskId} 恢复失败：${err.message}`);
      code = 1;
    }
  }
  return code;
}

function runExport(dataDir, { fitId = false, onlyNew = 0, minId = null, outBase = null } = {}) {
  console.log(scopeLine('全部'));
  const result = exportReport({ dataDir, fitId, onlyNew, minId, outBase });
  if (result.fitInfo) {
    console.log(`编号阈值自动拟合：ID ≥ ${result.fitInfo.threshold}（依据 ${result.fitInfo.basedOn} 年开业 ${result.fitInfo.sample} 家样本）`);
  } else if (result.minId) {
    console.log(`编号阈值：ID ≥ ${result.minId}`);
  }
  if (result.onlyNew) console.log(`时间窗口：近 ${result.onlyNew} 个月开业或装修`);
  console.log(`导出完成：${result.rows} 行；唯一酒店 ${result.uniqueHotelsInExport} 家。`);
  for (const f of result.files) console.log(`文件：${f}`);
  if (result.warning) console.log(`提示：${result.warning}`);
  return 0;
}

function resumePendingInteractive(dataDir) {
  return runResume(dataDir);
}

function printStats(dataDir) {
  const s = getStats(dataDir);
  console.log(`名单行数：${s.listRows}`);
  console.log(`唯一酒店数：${s.uniqueHotels}`);
  console.log(`详情记录数：${s.detailRows}`);
  console.log(`详情有值酒店数：${s.detailWithValues}`);
  console.log(`详情电话有值酒店数：${s.detailWithPhone}`);
  console.log(`坏行数：${s.badRows}`);
  console.log(`范围外跳过行数：${s.skippedRows}`);
  console.log(`批次数：${s.batches}`);
  console.log(`任务数：${s.tasks}（完成 ${s.completedTasks}，中断/失败 ${s.interruptedTasks}）`);
  return 0;
}

function printTasks(dataDir) {
  const tasks = loadTasks(resolvePaths(dataDir)).map(summarizeTask);
  if (!tasks.length) {
    console.log('暂无任务。');
    return 0;
  }
  for (const t of tasks) {
    console.log(`${t.taskId} | ${t.status} | 城市=${t.city || '全部'} | ${t.inputType} | 名单=${t.counts.listRows} 详情=${t.counts.detailRows} 坏行=${t.counts.badRows} | 单元=${t.unitsCommitted}${t.totalUnits != null ? '/' + t.totalUnits : ''}`);
  }
  return 0;
}

function runDiag(dataDir) {
  const result = createDiagnostic(dataDir);
  console.log(`诊断包：${result.zipPath}`);
  const s = result.diag.stats;
  console.log(`摘要：名单 ${s.listRows} 行；唯一酒店 ${s.uniqueHotels}；详情 ${s.detailRows}；坏行 ${s.badRows}；任务 ${s.tasks}`);
  return 0;
}

function parseExportFlags(rest) {
  const opts = { fitId: false, onlyNew: 0, minId: null, outBase: null };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--fit-id') opts.fitId = true;
    else if (a === '--only-new') {
      opts.onlyNew = Number(rest[++i]);
      if (!Number.isFinite(opts.onlyNew) || opts.onlyNew < 0) throw new AppError('--only-new 需要非负月数', 'BAD_ARGS', 2);
    } else if (a === '--min-id') {
      opts.minId = Number(rest[++i]);
      if (!Number.isFinite(opts.minId)) throw new AppError('--min-id 需要数字', 'BAD_ARGS', 2);
    } else if (a === '--out-base') {
      opts.outBase = rest[++i];
      if (!opts.outBase) throw new AppError('--out-base 缺少路径', 'BAD_ARGS', 2);
    } else {
      throw new AppError(`未知参数：${a}`, 'BAD_ARGS', 2);
    }
  }
  return opts;
}

export function runCli(argv, dataDir) {
  const rest = argv.slice();
  if (!rest.length) return null;
  const raw = rest[0];
  const cmd = raw.toLowerCase();
  if (cmd === 'help' || cmd === '--help' || cmd === '-h' || cmd === 'h' || cmd === '?') {
    printHelp();
    return 0;
  }
  if (cmd === '--version' || cmd === '-v') {
    console.log(`酒店数据采集器（离线版）v${VERSION}`);
    return 0;
  }
  if (cmd === 'd') return runExport(dataDir, {});
  if (cmd === 'i') return runExport(dataDir, { fitId: true });
  if (cmd === 'n') return runExport(dataDir, { onlyNew: 6 });
  if (cmd === 'c' || cmd === 'stats') return printStats(dataDir);
  if (cmd === 'tasks' || cmd === 'list') return printTasks(dataDir);
  if (cmd === 'diag') return runDiag(dataDir);
  if (LIVE_KEYS.has(raw.toUpperCase()) || cmd === 'live' || cmd === '采集') {
    console.log(LIVE_DISABLED);
    return 2;
  }
  if (cmd === 'import') {
    const file = rest[1];
    let type = 'auto';
    let city = '';
    for (let i = 2; i < rest.length; i++) {
      if (rest[i] === '--type') type = rest[++i];
      else if (rest[i] === '--city') city = rest[++i];
      else throw new AppError(`未知参数：${rest[i]}`, 'BAD_ARGS', 2);
    }
    if (!file) throw new AppError('缺少导入文件路径。', 'BAD_ARGS', 2);
    return runImport(dataDir, file, { type, city });
  }
  if (cmd === 'resume') {
    return runResume(dataDir, rest[1] || null);
  }
  if (cmd === 'export') {
    return runExport(dataDir, parseExportFlags(rest.slice(1)));
  }
  if (cmd === 'q' || cmd === 'quit' || cmd === 'exit') return 0;
  console.log(`未知命令：${raw}`);
  printHelp();
  return 2;
}

function menuText() {
  return `
请选择：
  [1] 新建任务（导入本地 JSONL）
  [2] 导入已有结果
  [3] 恢复中断任务
  [4] 导出表格（D 全量 / I 近期上架 / N 近6个月新开业）
  [5] 查看诊断
  [6] 任务与统计
  [D] 一键导出全量表
  [I] 近期上架
  [N] 近 6 个月新开业
  [C] 查看统计
  [H] 帮助
  [Q] 退出`;
}

async function runMenu(dataDir) {
  console.log(`酒店数据采集器（离线版）v${VERSION}`);
  console.log(`数据目录：${resolvePaths(dataDir).root}`);
  console.log('实时数据源：未配置授权数据源（本期只支持本地导入与导出）');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const it = rl[Symbol.asyncIterator]();
  const nextLine = async () => {
    const r = await it.next();
    return r.done ? null : r.value;
  };
  rl.on('SIGINT', () => { rl.close(); process.exit(0); });
  try {
    while (true) {
      console.log(menuText());
      process.stdout.write('请选择：');
      const ans = await nextLine();
      if (ans === null) {
        console.log('\n已退出。');
        return 0;
      }
      const choice = ans.trim().toUpperCase();
      if (!choice) continue;
      if (choice === 'Q' || choice === '0') {
        console.log('已退出。');
        return 0;
      }
      if (choice === 'H') { printHelp(); continue; }
      if (choice === 'D') { safeAction(() => runExport(dataDir, {})); continue; }
      if (choice === 'I') { safeAction(() => runExport(dataDir, { fitId: true })); continue; }
      if (choice === 'N') { safeAction(() => runExport(dataDir, { onlyNew: 6 })); continue; }
      if (choice === 'C') { safeAction(() => printStats(dataDir)); continue; }
      if (LIVE_KEYS.has(choice)) { console.log(LIVE_DISABLED); continue; }
      if (choice === '1' || choice === '2') {
        process.stdout.write('数据文件路径（可直接粘贴完整路径）：');
        const p = await nextLine();
        if (p === null) { console.log('\n已退出。'); return 0; }
        const file = p.trim().replace(/^"(.*)"$/, '$1');
        process.stdout.write('数据类型 [1] 自动 [2] 名单 [3] 详情（默认 1）：');
        const t = await nextLine();
        if (t === null) { console.log('\n已退出。'); return 0; }
        const type = t.trim() === '2' ? 'list' : t.trim() === '3' ? 'detail' : 'auto';
        process.stdout.write('城市范围（留空=全部；示例：郑州）：');
        const c = await nextLine();
        if (c === null) { console.log('\n已退出。'); return 0; }
        const city = c.trim();
        let canonicalCity = '';
        try {
          canonicalCity = resolveCity(city);
        } catch (err) {
          console.log(`未完成：${err.message}`);
          continue;
        }
        console.log(scopeLine(canonicalCity));
        console.log(`输入文件：${path.resolve(file)}`);
        process.stdout.write('按回车开始导入（Ctrl+C 退出）：');
        const go = await nextLine();
        if (go === null) { console.log('\n已退出。'); return 0; }
        safeAction(() => runImport(dataDir, file, { type, city: canonicalCity }));
        continue;
      }
      if (choice === '3') {
        safeAction(() => resumePendingInteractive(dataDir));
        continue;
      }
      if (choice === '4') {
        console.log(`\n导出表格：
  [D] 全量表
  [I] 近期上架（自动拟合编号阈值）
  [N] 近 6 个月新开业/新装修
  [0] 返回`);
        process.stdout.write('请选择：');
        const sub = await nextLine();
        if (sub === null) { console.log('\n已退出。'); return 0; }
        const sc = sub.trim().toUpperCase();
        if (sc === 'D') safeAction(() => runExport(dataDir, {}));
        else if (sc === 'I') safeAction(() => runExport(dataDir, { fitId: true }));
        else if (sc === 'N') safeAction(() => runExport(dataDir, { onlyNew: 6 }));
        else if (sc !== '0' && sc !== '') console.log('无效选项。');
        continue;
      }
      if (choice === '5') { safeAction(() => runDiag(dataDir)); continue; }
      if (choice === '6') {
        safeAction(() => printStats(dataDir));
        safeAction(() => printTasks(dataDir));
        continue;
      }
      console.log('无效选项。');
    }
  } finally {
    rl.close();
  }
}

function safeAction(fn) {
  try {
    fn();
  } catch (err) {
    console.log(`未完成：${err.message}`);
    if (err instanceof AppError && err.code) {
      // Error code is already shown by message; keep menu alive.
    }
  }
}

export async function main(argv = process.argv.slice(2)) {
  let dataDir;
  let rest;
  try {
    const parsed = parseGlobal(argv);
    dataDir = parsed.dataDir;
    rest = parsed.rest;
  } catch (err) {
    console.log(`未完成：${err.message}`);
    return err.exitCode || 2;
  }
  if (!rest.length) {
    try {
      return await runMenu(dataDir);
    } catch (err) {
      console.log(`未完成：${err.message}`);
      return err.exitCode || 1;
    }
  }
  try {
    return runCli(rest, dataDir);
  } catch (err) {
    console.log(`未完成：${err.message}`);
    return err.exitCode || 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().then((code) => { process.exitCode = code; });
}
