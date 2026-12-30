/**
 * 极简 CDP 客户端（Node 22+ 自带 WebSocket）
 * 供 login_ctrip.mjs / api_run.mjs 共用
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }

  static async connect(url) {
    let wsUrl = url;
    if (!/^wss?:\/\//i.test(url)) {
      let base = url;
      if (!/^https?:\/\//i.test(base)) base = 'http://' + base;
      base = base.replace(/\/+$/, '');
      const r = await fetch(base + '/json/version', { signal: AbortSignal.timeout(5000) });
      const j = await r.json();
      wsUrl = j.webSocketDebuggerUrl;
    }
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error('CDP WebSocket 连接失败: ' + String(wsUrl).slice(0, 60))), { once: true });
      setTimeout(() => rej(new Error('CDP 连接超时')), 15000);
    });
    const cdp = new CDP(ws);
    ws.addEventListener('message', (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && cdp.pending.has(msg.id)) {
        const { resolve, reject } = cdp.pending.get(msg.id);
        cdp.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    });
    return cdp;
  }

  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP 超时: ' + method)); }
      }, 120000);
    });
  }

  async newPage(url = 'about:blank') {
    const { targetId } = await this.send('Target.createTarget', { url });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    await this.send('Page.enable', {}, sessionId);
    await this.send('Runtime.enable', {}, sessionId);
    return { targetId, sessionId };
  }

  async evaluate(sessionId, expression, awaitPromise = true) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, sessionId);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails.exception && r.exceptionDetails.exception.description;
      throw new Error('页面脚本异常: ' + (r.exceptionDetails.text || '') + ' ' + (d || ''));
    }
    return r.result ? r.result.value : undefined;
  }

  /** 在页面里执行一个「函数字符串 + 参数」，避免手拼表达式出错 */
  async call(sessionId, fnSource, ...args) {
    const expr = '(' + fnSource + ')(' + args.map((a) => JSON.stringify(a)).join(',') + ')';
    return this.evaluate(sessionId, expr);
  }

  async clickAt(sessionId, x, y) {
    const base = { x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 };
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: base.x, y: base.y }, sessionId);
    await sleep(80);
    await this.send('Input.dispatchMouseEvent', Object.assign({ type: 'mousePressed' }, base), sessionId);
    await sleep(70);
    await this.send('Input.dispatchMouseEvent', Object.assign({ type: 'mouseReleased' }, base), sessionId);
  }

  async goto(sessionId, url, waitMs = 4000) {
    await this.send('Page.navigate', { url }, sessionId).catch(() => {});
    const t0 = Date.now();
    while (Date.now() - t0 < waitMs) {
      const st = await this.evaluate(sessionId, 'document.readyState').catch(() => '');
      if (st === 'complete') break;
      await sleep(300);
    }
    await sleep(600);
  }
}

export { sleep };
export default CDP;
