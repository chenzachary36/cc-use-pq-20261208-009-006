import {analyzePixelsAsync} from './histogram.js';

// 协议：
// 主线程 -> Worker：{id,type:'analyze',buffer,width,height,threshold} / {id,type:'cancel'}
// Worker -> 主线程：{id,type:'started'} / {id,type:'result',result,busyMs}
//                   / {id,type:'canceled',busyMs} / {id,type:'error',error,busyMs}
// 单个常驻 Worker 复用同一份脚本与上下文；过时分析通过取消令牌在分带边界中止，
// 不终止 Worker，因此分析脚本不会因切换图块而重复传输。
const cancelled = new Set();

function busySince(startedAt) {
  return Math.round((performance.now() - startedAt) * 100) / 100;
}

self.addEventListener('message',async event => {
  const input = event.data;
  if (!input || typeof input !== 'object') return;
  if (input.type === 'cancel') {
    cancelled.add(input.id);
    return;
  }
  if (input.type !== 'analyze') return;
  const startedAt = performance.now();
  self.postMessage({id:input.id,type:'started'});
  try {
    const pixels = new Uint8Array(input.buffer);
    const result = await analyzePixelsAsync(pixels,input.width,input.height,input.threshold,
      () => cancelled.has(input.id));
    if (cancelled.has(input.id)) {
      self.postMessage({id:input.id,type:'canceled',busyMs:busySince(startedAt)});
    } else {
      self.postMessage({id:input.id,type:'result',result,busyMs:busySince(startedAt)});
    }
  } catch (error) {
    if (error?.code === 'ANALYSIS_CANCELLED' || cancelled.has(input.id)) {
      self.postMessage({id:input.id,type:'canceled',busyMs:busySince(startedAt)});
    } else {
      self.postMessage({id:input.id,type:'error',error:error.message,busyMs:busySince(startedAt)});
    }
  } finally {
    cancelled.delete(input.id);
  }
});
