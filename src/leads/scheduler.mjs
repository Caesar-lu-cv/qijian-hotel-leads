/**
 * 串行定时调度：上一轮结束后才等间隔，杜绝同库并发写。
 * runCycle({cycle}) 由 CLI 注入，方便测试；maxCycles<=0 表示常驻。
 */
export async function runScheduler({
  runCycle, intervalMs = 60 * 60 * 1000, maxCycles = 0,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  signal = null, log = () => {},
} = {}) {
  if (typeof runCycle !== 'function') throw new Error('runScheduler 需要 runCycle 函数');
  const waitMs = Math.max(1000, Number(intervalMs) || 0);
  const max = Math.max(0, Number(maxCycles) || 0);
  const results = [];
  let cycle = 0;
  while (true) {
    if (signal && signal.aborted) break;
    cycle++;
    const startedAt = new Date().toISOString();
    try {
      const value = await runCycle({ cycle });
      results.push({ cycle, ok: true, startedAt, value });
      log(`[monitor] 第 ${cycle} 轮完成`);
    } catch (e) {
      results.push({ cycle, ok: false, startedAt, error: e.message });
      log(`[monitor] 第 ${cycle} 轮失败：${e.message}`);
    }
    if (max > 0 && cycle >= max) break;
    if (signal && signal.aborted) break;
    log(`[monitor] 等待 ${Math.round(waitMs / 1000)} 秒后开始下一轮`);
    await sleep(waitMs);
  }
  return { cycles: cycle, results };
}

export default { runScheduler };
