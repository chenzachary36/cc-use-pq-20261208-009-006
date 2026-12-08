import {element,control} from '../view.js';
import {labBus} from '../lab-bus.js';

// 全页唯一的分析 Worker 连接：脚本只随 Worker 启动传输一次，
// 切换图块/重新打开面板都复用它；过时任务通过 AbortSignal + 取消协议中止，
// 不 terminate Worker，避免重复传输分析脚本。
let worker;
let serial = 0;
const pending = new Map();

function cancelError() {
  return new DOMException('分析已取消','AbortError');
}

function rejectAll(error) {
  for (const request of pending.values()) {
    request.cleanup?.();
    labBus.gauge('analysisActive',-1);
    request.reject(error);
  }
  pending.clear();
}

function connect(workerUrl) {
  if (worker) return worker;
  const current = new Worker(workerUrl,{type:'module',name:'loom-analysis'});
  worker = current;
  labBus.emit('analysis-worker-create',{url:workerUrl});
  current.onmessage = event => {
    const message = event.data;
    const request = pending.get(message.id);
    if (!request) return;
    if (message.type === 'started') {
      labBus.emit('analysis-worker-started',{id:message.id,tile:request.tile});
      return;
    }
    pending.delete(message.id);
    request.cleanup?.();
    labBus.gauge('analysisActive',-1);
    if (message.type === 'result') {
      labBus.emit('analysis-worker-result',{id:message.id,tile:request.tile,busyMs:message.busyMs});
      request.resolve({result:message.result,busyMs:message.busyMs});
    } else if (message.type === 'canceled') {
      labBus.counters.analysisCanceled += 1;
      labBus.emit('analysis-canceled',{id:message.id,tile:request.tile,busyMs:message.busyMs});
      if (!request.abandoned) request.reject(cancelError());
    } else {
      labBus.counters.analysisFailed += 1;
      labBus.emit('analysis-worker-error',{id:message.id,tile:request.tile,message:message.error});
      request.reject(new Error(message.error ?? '分析工具返回错误'));
    }
  };
  current.onerror = () => {
    current.terminate();
    if (worker === current) worker = undefined;
    rejectAll(new Error('分析工具意外退出'));
  };
  return current;
}

export function runAnalysis({workerUrl,tile,pixels,threshold,signal,onEvent}) {
  const connection = connect(workerUrl);
  const id = ++serial;
  labBus.counters.analysisStarted += 1;
  labBus.gauge('analysisActive',1);
  const buffer = pixels.slice().buffer;
  return new Promise((resolve,reject) => {
    const request = {id,tile:tile.id,resolve,reject,abandoned:false,cleanup:null};
    pending.set(id,request);
    const onAbort = () => {
      if (!pending.has(id)) return;
      request.abandoned = true;
      try {
        connection.postMessage({id,type:'cancel'});
      } catch { /* Worker 已不可用，等待其错误回调收敛 */ }
      labBus.emit('analysis-cancel-request',{id,tile:tile.id});
      reject(cancelError());
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort',onAbort,{once:true});
      request.cleanup = () => signal.removeEventListener('abort',onAbort);
    }
    try {
      connection.postMessage(
        {id,type:'analyze',buffer,width:tile.width,height:tile.height,threshold},[buffer]);
      labBus.emit('analysis-start',{id,tile:tile.id,threshold});
    } catch (error) {
      pending.delete(id);
      request.cleanup?.();
      labBus.gauge('analysisActive',-1);
      reject(error);
    }
  });
}

function draw(result,target) {
  const bars = element('div','',{class:'histogram','aria-label':'灰度分布'});
  const largest = Math.max(...result.histogram);
  for (const count of result.histogram) {
    const bar = element('span','',{title:String(count)});
    bar.style.height = (8 + 72 * count / largest) + 'px';
    bars.append(bar);
  }
  const middle = element('p','平均灰度 ' + result.mean + '，异常亮度像素 ' + result.flagged);
  const bands = element('ul','',{id:'analysis-bands'});
  for (const row of result.rows.filter(row => row.extreme > 0)) {
    bands.append(element('li',row.start + '–' + row.end + ' 行，' + row.extreme + ' 个偏差像素'));
  }
  target.replaceChildren(middle,bars,bands);
  target.dataset.flagged = String(result.flagged);
}

export function mountAnalysis(container,{workerUrl,tile,pixels}) {
  const threshold = element('input','',{id:'threshold',type:'number',value:45,min:1,max:110,
    'aria-label':'亮度偏差阈值'});
  const label = element('label','亮度偏差阈值 ');
  label.append(threshold);
  const run = control('重新计算','run-analysis');
  const retry = control('重试分析','analysis-retry');
  retry.hidden = true;
  const target = element('div','',{id:'analysis-result',role:'status'});
  target.dataset.ready = 'false';
  container.replaceChildren(label,run,target,retry);

  let disposed = false;
  let activeController = null;

  function showFailure(message) {
    target.replaceChildren();
    target.textContent = message;
    target.dataset.ready = 'error';
    delete target.dataset.tile;
    retry.hidden = false;
  }

  async function refresh() {
    if (disposed) return;
    const controller = new AbortController();
    activeController = controller;
    run.disabled = true;
    retry.hidden = true;
    target.dataset.ready = 'false';
    delete target.dataset.tile;
    performance.mark('analysis-compute-start');
    labBus.emit('analysis-run',{tile:tile.id,threshold:Number(threshold.value)});
    try {
      const {result} = await runAnalysis({
        workerUrl,tile,pixels,threshold:Number(threshold.value),signal:controller.signal,
      });
      if (disposed || controller.signal.aborted) return;
      performance.mark('analysis-compute-end');
      draw(result,target);
      target.dataset.ready = 'true';
      target.dataset.tile = tile.id;
      labBus.emit('analysis-result',{tile:tile.id,flagged:result.flagged,mean:result.mean});
    } catch (error) {
      if (disposed || controller.signal.aborted || error?.name === 'AbortError') return;
      labBus.emit('analysis-error',{tile:tile.id,message:error.message});
      showFailure(error.message);
    } finally {
      if (activeController === controller) run.disabled = false;
    }
  }

  run.addEventListener('click',refresh);
  retry.addEventListener('click',refresh);
  void refresh();

  return {
    dispose() {
      disposed = true;
      activeController?.abort();
    },
  };
}
