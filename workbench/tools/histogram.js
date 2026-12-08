export function analyzePixels(pixels,width,height,threshold,shouldCancel) {
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1 ||
      pixels.length !== width * height || !Number.isInteger(threshold) || threshold < 1 || threshold > 110) {
    throw new Error('无法分析图块或阈值无效');
  }
  const {histogram,mean} = histogramOf(pixels);
  const rows = [];
  let flagged = 0;
  for (const band of rowBands(height)) {
    if (typeof shouldCancel === 'function' && shouldCancel()) {
      const error = new Error('分析已取消');
      error.code = 'ANALYSIS_CANCELLED';
      throw error;
    }
    const row = analyzeBand(pixels,width,mean,threshold,band);
    rows.push(row);
    flagged += row.extreme;
  }
  return {histogram,mean:Math.round(mean * 100) / 100,flagged,rows};
}

export function histogramOf(pixels) {
  const histogram = Array(16).fill(0);
  let sum = 0;
  for (const pixel of pixels) {
    histogram[pixel >> 4]++;
    sum += pixel;
  }
  return {histogram,mean:sum / pixels.length};
}

export function rowBands(height) {
  const stride = Math.max(8,Math.floor(height / 12));
  const bands = [];
  for (let start = 0; start < height; start += stride) {
    bands.push({start,end:Math.min(height,start + stride)});
  }
  return bands;
}

export function analyzeBand(pixels,width,mean,threshold,band) {
  let difference = 0;
  let extreme = 0;
  for (let y = band.start; y < band.end; y++) {
    for (let x = 0; x < width; x++) {
      const delta = Math.abs(pixels[y * width + x] - mean);
      difference += delta;
      if (delta >= threshold) extreme++;
    }
  }
  return {
    start:band.start,end:band.end,extreme,
    averageDelta:Math.round(difference / ((band.end - band.start) * width) * 100) / 100,
  };
}

function yieldToEventLoop() {
  return new Promise(resolve => setTimeout(resolve,0));
}

// 分带异步分析：每个行带之间让出事件循环，使取消消息可以被 Worker 处理，
// 过时分析不会占住 Worker 线程把新图块的计算堵在队列里。结果与同步版完全一致。
export async function analyzePixelsAsync(pixels,width,height,threshold,isCancelled) {
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1 ||
      pixels.length !== width * height || !Number.isInteger(threshold) || threshold < 1 || threshold > 110) {
    throw new Error('无法分析图块或阈值无效');
  }
  const {histogram,mean} = histogramOf(pixels);
  const rows = [];
  let flagged = 0;
  for (const band of rowBands(height)) {
    // 让出事件循环：切换图块时发出的取消消息只能在暂停点被处理，
    // 从而在分带边界及时中止，而不是让整段同步计算跑完。
    await yieldToEventLoop();
    if (typeof isCancelled === 'function' && isCancelled()) {
      const error = new Error('分析已取消');
      error.code = 'ANALYSIS_CANCELLED';
      throw error;
    }
    const row = analyzeBand(pixels,width,mean,threshold,band);
    rows.push(row);
    flagged += row.extreme;
  }
  return {histogram,mean:Math.round(mean * 100) / 100,flagged,rows};
}
