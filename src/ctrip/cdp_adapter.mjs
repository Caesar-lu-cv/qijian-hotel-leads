/**
 * CDP 适配器
 * ------------------------------------------------------------------
 * 背景：ctrip_hotel_scraper.mjs 内部自带的 CDP 类（管道模式 / 端口模式）
 * 只暴露 send(method, params, sessionId)，而采集逻辑需要 cdp_lite 风格的
 * newPage / evaluate / call / goto。客户机器上曾出现
 *   TypeError: r.cdp.newPage is not a function
 * 因此统一在这一层做适配，两种启动模式共用。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function adaptCdp(raw) {
  const base = raw || {};
  const send = (method, params = {}, sessionId) => base.send(method, params, sessionId);

  const api = {
    raw: base,
    send,

    /** 新建标签页并附加 session，返回 { targetId, sessionId } */
    async newPage(url = 'about:blank') {
      const { targetId } = await send('Target.createTarget', { url });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      await send('Page.enable', {}, sessionId).catch(() => {});
      await send('Runtime.enable', {}, sessionId).catch(() => {});
      return { targetId, sessionId };
    },

    /** 在页面里执行表达式，返回 JS 值；页面抛错时抛中文异常 */
    async evaluate(sessionId, expression, awaitPromise = true) {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, sessionId);
      if (r && r.exceptionDetails) {
        const d = r.exceptionDetails.exception && r.exceptionDetails.exception.description;
        throw new Error('页面脚本异常: ' + (r.exceptionDetails.text || '') + ' ' + (d || ''));
      }
      return r && r.result ? r.result.value : undefined;
    },

    /** 执行「函数字符串 + 参数」 */
    async call(sessionId, fnSource, ...args) {
      const expr = '(' + fnSource + ')(' + args.map((a) => JSON.stringify(a)).join(',') + ')';
      return api.evaluate(sessionId, expr);
    },

    /** 导航并等 document 就绪 */
    async goto(sessionId, url, waitMs = 4000) {
      await send('Page.navigate', { url }, sessionId).catch(() => {});
      const t0 = Date.now();
      while (Date.now() - t0 < waitMs) {
        const st = await api.evaluate(sessionId, 'document.readyState').catch(() => '');
        if (st === 'complete') break;
        await sleep(300);
      }
      await sleep(600);
    },
  };

  return api;
}

export default adaptCdp;
