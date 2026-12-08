// 连续阅片/分析的执行观测总线：记录任务生命周期与在途计数，
// 供固定 Chromium 测量脚本核对取消、归属与等待。业务逻辑不依赖它。
const MAX_EVENTS = 1200;
const listeners = new Set();

function now() {
  return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
}

export const labBus = {
  events: [],
  counters: {
    tileActive: 0,
    maxTileActive: 0,
    analysisActive: 0,
    maxAnalysisActive: 0,
    tileRequests: 0,
    tileAborted: 0,
    analysisStarted: 0,
    analysisCanceled: 0,
    analysisFailed: 0,
  },
  emit(name, detail = {}) {
    const event = {name, t: now(), ...detail};
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    for (const listener of [...listeners]) {
      try { listener(event); } catch { /* 观测监听不得影响业务 */ }
    }
    return event;
  },
  gauge(key, delta) {
    const next = Math.max(0, (this.counters[key] ?? 0) + delta);
    this.counters[key] = next;
    const maxKey = 'max' + key.charAt(0).toUpperCase() + key.slice(1);
    if (next > (this.counters[maxKey] ?? 0)) this.counters[maxKey] = next;
    return next;
  },
  waitFor(name, timeoutMs = 20000, predicate) {
    const match = event => event.name === name && (!predicate || predicate(event));
    const existing = this.events.find(match);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(onEvent);
        reject(new Error('等待观测事件超时：' + name));
      }, timeoutMs);
      function onEvent(event) {
        if (!match(event)) return;
        clearTimeout(timer);
        listeners.delete(onEvent);
        resolve(event);
      }
      listeners.add(onEvent);
    });
  },
  reset() {
    this.events.length = 0;
    for (const key of Object.keys(this.counters)) this.counters[key] = 0;
  },
};

if (typeof globalThis !== 'undefined') {
  globalThis.__loomLab = labBus;
}
