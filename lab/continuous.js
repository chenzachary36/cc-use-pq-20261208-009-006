import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {compile} from './publish.js';
import {launch,chromiumExecutable} from './journey.js';
import {startMill} from '../mill/server.js';
import {renderTile} from '../mill/pattern.js';
import {analyzePixels} from '../workbench/tools/histogram.js';
import {browserEntries,observe} from './trace.js';

// 两组固定工况：
//  single      —— 快速单次分析，核对原始结果与脚本只传输一次；
//  continuous  —— 连续多次切换，先后覆盖“图块读取尚未完成即切换”和
//                 “分析已经开始即切换”，最后停在真实目标图块完成分析与提交。
export const continuousPlan = Object.freeze({
  rollVersion:'plain',
  rollCount:12,
  slowReadTile:'swatch-02',
  slowReadDelayMs:1500,
  readAbandonWaitMs:260,
  analysisTile:'swatch-03',
  analysisSwitchTile:'swatch-04',
  rapidSequence:['swatch-05','swatch-06','swatch-07','swatch-08'],
  finalTile:'swatch-08',
  threshold:45,
  rerunThreshold:100,
  tailGapMs:70,
  continuousCpu:6,
  continuousLatencyMs:40,
  continuousThroughputKbps:4000,
  singleTile:'swatch-02',
  singleCpu:1,
  singleLatencyMs:20,
  singleThroughputKbps:20000,
  lastSelectionLimitMs:10000,
});

function addCheck(checks,name,passed,detail={}) {
  checks.push({name,passed:Boolean(passed),detail});
  return passed;
}

async function newRig(browser,source,options) {
  const context = await browser.newContext({
    viewport:{width:420,height:840},serviceWorkers:'block',
  });
  await context.route('**/*',route =>
    new URL(route.request().url()).origin === source.url ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const pageErrors = [];
  const requestFailed = [];
  page.on('pageerror',error => pageErrors.push(error.message));
  page.on('requestfailed',request => {
    if (request.url().startsWith(source.url)) {
      requestFailed.push({path:new URL(request.url()).pathname,error:request.failure()?.errorText ?? null});
    }
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions',{
    offline:false,latency:options.latencyMs,
    downloadThroughput:options.throughputKbps * 125,
    uploadThroughput:options.throughputKbps * 125,
  });
  await cdp.send('Emulation.setCPUThrottlingRate',{rate:options.cpu});
  await page.addInitScript(observe);
  await page.goto(source.url,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(() => document.body.dataset.ready === 'true',null,{timeout:20000});
  return {context,page,pageErrors,requestFailed};
}

function waitLabEvent(page,name,filter={}) {
  const {tile,timeout=20000} = filter;
  return page.evaluate(({name,tile,timeout}) => window.__loomLab.waitFor(name,timeout,
    event => tile === undefined || event.tile === tile),{name,tile,timeout});
}

const labEvents = page => page.evaluate(() => window.__loomLab.events.map(event => ({...event})));
const labCounters = page => page.evaluate(() => ({...window.__loomLab.counters}));
const labState = page => page.evaluate(() => window.__loomState());

function tileRequestRows(source) {
  return source.requests.filter(row => row.path?.startsWith('/tiles/')).map(row => ({
    tile:row.tile ?? row.path.split('/')[3],
    path:row.path,method:row.method,status:row.status,elapsedMs:row.elapsed,
    contentLength:row.bytes,bodyBytes:row.bodyBytes ?? null,aborted:Boolean(row.aborted || row.status === 'aborted'),
  }));
}

function scriptRequestRows(source,manifest) {
  const pick = path => source.requests.filter(row => row.path === path)
    .map(row => ({path,status:row.status,bytes:row.bytes,elapsedMs:row.elapsed}));
  return {worker:pick('/' + manifest.worker),analysisChunk:pick('/' + manifest.features.analysis)};
}

function compactResources(raw) {
  return raw.resources
    .filter(item => item.url.includes('/tiles/') || item.url.endsWith('.js'))
    .map(item => ({name:new URL(item.url).pathname.slice(1),at:item.at,elapsedMs:item.elapsed,
      transferSize:item.bytes,decoded:item.decoded,encoded:item.encoded,initiator:item.initiator}));
}

async function runSingleGroup(browser,folder,manifest,plan,checks) {
  const source = await startMill(folder,{version:plan.rollVersion,count:plan.rollCount});
  let rig;
  try {
    rig = await newRig(browser,source,{cpu:plan.singleCpu,latencyMs:plan.singleLatencyMs,
      throughputKbps:plan.singleThroughputKbps});
    const {page} = rig;
    const tileShape = source.roll.tiles.find(tile => tile.id === plan.singleTile);
    await page.locator('#tiles [data-tile="' + plan.singleTile + '"]').click();
    await page.waitForFunction(id => {
      const canvas = document.querySelector('#swatch');
      return canvas.dataset.tile === id && canvas.dataset.ready === 'true';
    },plan.singleTile);
    const expected45 = analyzePixels(renderTile(source.roll,plan.singleTile),
      tileShape.width,tileShape.height,plan.threshold).flagged;

    const analysisStart = await page.evaluate(() => performance.now());
    await page.locator('#analysis-open').click();
    await page.waitForFunction(() => document.querySelector('#analysis-result')?.dataset.ready === 'true');
    const analysisEnd = await page.evaluate(() => performance.now());
    const analysisMs = Math.round((analysisEnd - analysisStart) * 100) / 100;
    const observed45 = Number(await page.locator('#analysis-result').getAttribute('data-flagged'));
    const panelTile45 = await page.locator('#analysis-result').getAttribute('data-tile');
    const histogramBars = await page.locator('.histogram span').count();

    await page.locator('#threshold').fill(String(plan.rerunThreshold));
    await page.locator('#run-analysis').click();
    await page.waitForFunction(() => document.querySelector('#analysis-result')?.dataset.ready === 'true');
    const observed100 = Number(await page.locator('#analysis-result').getAttribute('data-flagged'));

    const raw = await page.evaluate(browserEntries);
    const counters = await labCounters(page);
    const scripts = scriptRequestRows(source,manifest);
    const httpStatuses = source.requests.map(row => row.status);
    const data = {
      name:'quick-single-analysis',
      tile:plan.singleTile,
      threshold:plan.threshold,
      timings:{analysisClickToResultMs:Math.round(analysisMs * 100) / 100},
      observed:{flaggedAt45:observed45,flaggedAt100:observed100,histogramBars,panelTile:panelTile45},
      expected:{flaggedAt45:expected45},
      transfers:{
        workerRequests:scripts.worker.length,workerBytes:scripts.worker.reduce((s,r) => s + (r.bytes ?? 0),0),
        analysisChunkRequests:scripts.analysisChunk.length,
        tileRequests:tileRequestRows(source).length,
      },
      counters,
      httpStatuses,
      resources:compactResources(raw),
      longTasks:raw.tasks,
      pageErrors:rig.pageErrors,
      requestFailed:rig.requestFailed,
    };
    addCheck(checks,'single-result-matches-reference',observed45 === expected45 && expected45 > 300,
      {observed45,expected45});
    addCheck(checks,'single-histogram-16-bins',histogramBars === 16,{histogramBars});
    addCheck(checks,'single-panel-belongs-to-tile',panelTile45 === plan.singleTile,{panelTile45});
    addCheck(checks,'single-higher-threshold-fewer-flagged',observed100 < observed45,
      {observed45,observed100});
    addCheck(checks,'single-worker-script-transferred-once',
      scripts.worker.length === 1 && scripts.worker[0]?.status === 200,scripts.worker);
    addCheck(checks,'single-analysis-script-transferred-once',
      scripts.analysisChunk.length === 1 && scripts.analysisChunk[0]?.status === 200,scripts.analysisChunk);
    addCheck(checks,'single-http-all-success',httpStatuses.every(status => status === 200 || status === 204),
      httpStatuses);
    addCheck(checks,'single-no-request-failures',rig.requestFailed.length === 0,rig.requestFailed);
    addCheck(checks,'single-no-page-errors',rig.pageErrors.length === 0,rig.pageErrors);
    return data;
  } finally {
    try { if (rig) await rig.context.close(); } finally { await source.close(); }
  }
}

async function runContinuousGroup(browser,folder,manifest,plan,checks) {
  const source = await startMill(folder,{
    version:plan.rollVersion,count:plan.rollCount,
    tileDelays:{[plan.slowReadTile]:plan.slowReadDelayMs},
  });
  let rig;
  try {
    rig = await newRig(browser,source,{cpu:plan.continuousCpu,latencyMs:plan.continuousLatencyMs,
      throughputKbps:plan.continuousThroughputKbps});
    const {page} = rig;
    await page.evaluate(() => window.__loomLab.reset());

    // 工况一：慢图块读取尚未完成时切到下一张。
    await page.locator('#tiles [data-tile="' + plan.slowReadTile + '"]').click();
    const slowStart = await waitLabEvent(page,'tile-start',{tile:plan.slowReadTile});
    await page.waitForTimeout(plan.readAbandonWaitMs);
    await page.locator('#tiles [data-tile="' + plan.analysisTile + '"]').click();
    const slowAbort = await waitLabEvent(page,'tile-abort',{tile:plan.slowReadTile});
    await page.waitForFunction(id => {
      const canvas = document.querySelector('#swatch');
      return canvas.dataset.tile === id && canvas.dataset.ready === 'true';
    },plan.analysisTile);

    // 工况二：分析已经在 Worker 中开始，立即切图；取消在页面内原子触发，
    // 避免 Playwright 往返把切换推迟到计算结束之后。
    const episodeAnalysis = await page.evaluate(async ({analysisTile,switchTile}) => {
      const lab = window.__loomLab;
      document.querySelector('#analysis-open').click();
      const started = await lab.waitFor('analysis-worker-started',20000,
        event => event.tile === analysisTile);
      document.querySelector('#tiles [data-tile="' + switchTile + '"]').click();
      const canceled = await lab.waitFor('analysis-canceled',20000,
        event => event.tile === analysisTile);
      return {startedAt:started.t,canceledAt:canceled.t,busyMs:canceled.busyMs ?? null,
        cancelLatencyMs:Math.round((canceled.t - started.t) * 100) / 100};
    },{analysisTile:plan.analysisTile,switchTile:plan.analysisSwitchTile});
    await page.waitForFunction(id => {
      const canvas = document.querySelector('#swatch');
      return canvas.dataset.tile === id && canvas.dataset.ready === 'true';
    },plan.analysisSwitchTile);
    const analysisPanelAfterSwitch = await page.locator('#analysis-result').count();

    // 快速连续切换几张，最后停在真实目标图块。
    const tail = await page.evaluate(async ({sequence,gapMs}) => {
      const lab = window.__loomLab;
      for (const id of sequence) {
        document.querySelector('#tiles [data-tile="' + id + '"]').click();
        await new Promise(resolve => setTimeout(resolve,gapMs));
      }
      const lastChoice = [...lab.events].reverse()
        .find(event => event.name === 'choice' && event.tile === sequence[sequence.length - 1]);
      return {lastChoiceAt:lastChoice?.t ?? null};
    },{sequence:plan.rapidSequence,gapMs:plan.tailGapMs});
    await page.waitForFunction(id => {
      const canvas = document.querySelector('#swatch');
      return canvas.dataset.tile === id && canvas.dataset.ready === 'true';
    },plan.finalTile,{timeout:20000});

    // 对最终真实图块发起分析并测量“最后一次选择 -> 可用结果”。
    await page.locator('#analysis-open').click();
    const finalResultEvent = await waitLabEvent(page,'analysis-result',{tile:plan.finalTile});
    await page.waitForFunction(id => {
      const target = document.querySelector('#analysis-result');
      return target?.dataset.ready === 'true' && target.dataset.tile === id;
    },plan.finalTile);
    const observedFlagged = Number(await page.locator('#analysis-result').getAttribute('data-flagged'));
    const panelTile = await page.locator('#analysis-result').getAttribute('data-tile');
    const finalShape = source.roll.tiles.find(tile => tile.id === plan.finalTile);
    const expectedFlagged = analyzePixels(renderTile(source.roll,plan.finalTile),
      finalShape.width,finalShape.height,plan.threshold).flagged;
    const lastSelectionToResultMs = Math.round((finalResultEvent.t - tail.lastChoiceAt) * 100) / 100;

    // 在最终图块上标记并提交，核对标记归属。
    await page.locator('#classify').selectOption('stain');
    const swatch = page.locator('#swatch');
    await swatch.scrollIntoViewIfNeeded();
    await swatch.click({position:{x:72,y:66}});
    await swatch.click({position:{x:118,y:104}});
    const pageMarks = (await labState(page)).marks;
    await page.locator('#submit').click();
    await page.waitForFunction(() => Boolean(document.querySelector('#status').dataset.receipt));
    const receiptId = await page.locator('#status').getAttribute('data-receipt');
    const record = source.records.get(receiptId);

    const raw = await page.evaluate(browserEntries);
    const events = await labEvents(page);
    const counters = await labCounters(page);
    const tiles = tileRequestRows(source);
    const scripts = scriptRequestRows(source,manifest);
    const abandonedTiles = events.filter(event => event.name === 'tile-abort').map(event => {
      const row = tiles.find(item => item.tile === event.tile);
      const start = events.find(item => item.name === 'tile-start' && item.tile === event.tile);
      const resource = raw.resources.find(item => new URL(item.url).pathname.endsWith('/' + event.tile));
      return {
        kind:'tile-read',tile:event.tile,choice:event.choice,
        clientElapsedMs:start ? Math.round((event.t - start.t) * 100) / 100 : null,
        serverStatus:row?.status ?? null,serverElapsedMs:row?.elapsedMs ?? null,
        declaredBytes:row?.contentLength ?? null,bodyBytesSent:row?.bodyBytes ?? null,
        clientTransferSize:resource?.bytes ?? null,clientEncodedBody:resource?.encoded ?? null,
      };
    });
    const abandonedAnalyses = events.filter(event => event.name === 'analysis-canceled').map(event => ({
      kind:'analysis-compute',id:event.id,tile:event.tile,workerBusyMs:event.busyMs ?? null,
    }));
    const resultSequence = events.filter(event => event.name === 'analysis-result').map(event => ({
      tile:event.tile,flagged:event.flagged,at:event.t,
    }));
    const httpStatuses = source.requests.map(row => row.status);
    const data = {
      name:'continuous-multi-switch',
      plan:continuousPlan,
      sequence:{
        slowRead:slowStart ? {tile:plan.slowReadTile,startAt:slowStart.t,abortAt:slowAbort.t} : null,
        abandonedAnalysis:episodeAnalysis,
        rapidSequence:plan.rapidSequence,
        lastChoiceAt:tail.lastChoiceAt,
      },
      final:{
        tile:plan.finalTile,
        observedFlagged,expectedFlagged,panelTile,
        lastSelectionToResultMs,
      },
      marks:{pageMarks,submissionId:receiptId,savedMarks:record?.marks ?? null,state:record?.state ?? null},
      abandoned:{tiles:abandonedTiles,analyses:abandonedAnalyses},
      bounds:{
        clientCounters:counters,
        serverTileStats:{...source.tileStats},
        analysisPanelCountAfterSwitch:analysisPanelAfterSwitch,
      },
      transfers:{
        workerRequests:scripts.worker.length,workerBytes:scripts.worker.reduce((s,r) => s + (r.bytes ?? 0),0),
        workerRows:scripts.worker,analysisChunkRequests:scripts.analysisChunk.length,
        analysisChunkRows:scripts.analysisChunk,tileRequests:tiles.length,
      },
      resultSequence,
      tileRequests:tiles,
      httpStatuses,
      resources:compactResources(raw),
      longTasks:raw.tasks,
      marksTimeline:raw.marks,
      pageErrors:rig.pageErrors,
      requestFailed:rig.requestFailed,
      events,
    };

    addCheck(checks,'continuous-slow-tile-aborted',
      Boolean(slowAbort) && abandonedTiles.some(item => item.tile === plan.slowReadTile) &&
      tiles.some(row => row.tile === plan.slowReadTile && row.aborted),
      {slowAbort:Boolean(slowAbort),abandonedTiles:abandonedTiles.map(item => item.tile)});
    addCheck(checks,'continuous-started-analysis-canceled',
      abandonedAnalyses.some(item => item.tile === plan.analysisTile && Number.isFinite(item.workerBusyMs)),
      abandonedAnalyses);
    addCheck(checks,'continuous-final-stat-correct',observedFlagged === expectedFlagged,
      {observedFlagged,expectedFlagged});
    addCheck(checks,'continuous-final-panel-identity',panelTile === plan.finalTile &&
      analysisPanelAfterSwitch === 0,{panelTile,analysisPanelAfterSwitch});
    const attributionOk = Array.isArray(record?.marks) && record.marks.length === pageMarks.length &&
      record.marks.every((mark,index) => mark.tile === plan.finalTile &&
        JSON.stringify(mark) === JSON.stringify(pageMarks[index]));
    addCheck(checks,'continuous-marks-belong-to-final-tile',attributionOk,
      {pageMarks,savedMarks:record?.marks});
    addCheck(checks,'continuous-submission-saved',record?.state === 'submitted' && receiptId === record.id,
      {receiptId,state:record?.state});
    addCheck(checks,'continuous-last-selection-latency-measured',
      Number.isFinite(lastSelectionToResultMs) && lastSelectionToResultMs > 0,
      {lastSelectionToResultMs});
    addCheck(checks,'continuous-last-selection-latency-bounded',
      lastSelectionToResultMs <= plan.lastSelectionLimitMs,
      {lastSelectionToResultMs,limit:plan.lastSelectionLimitMs});
    addCheck(checks,'continuous-client-inflight-bounded',
      counters.maxTileActive <= 2 && counters.maxAnalysisActive <= 1,counters);
    addCheck(checks,'continuous-server-inflight-bounded',
      source.tileStats.maxActive <= 3,source.tileStats);
    addCheck(checks,'continuous-worker-script-once',
      scripts.worker.length === 1 && scripts.worker[0]?.status === 200,scripts.worker);
    addCheck(checks,'continuous-analysis-script-once',
      scripts.analysisChunk.length === 1 && scripts.analysisChunk[0]?.status === 200,scripts.analysisChunk);
    addCheck(checks,'continuous-last-result-is-final-tile',
      resultSequence.at(-1)?.tile === plan.finalTile,resultSequence);
    addCheck(checks,'continuous-http-only-success-or-abort',
      httpStatuses.every(status => status === 200 || status === 204 || status === 'aborted'),httpStatuses);
    const deliberateAbortPaths = new Set(abandonedTiles
      .map(item => '/tiles/' + source.roll.id + '/' + item.tile));
    addCheck(checks,'continuous-request-failures-are-tracked-aborts',
      rig.requestFailed.every(item => item.error === 'net::ERR_ABORTED' &&
        deliberateAbortPaths.has(item.path)),rig.requestFailed);
    addCheck(checks,'continuous-no-page-errors',rig.pageErrors.length === 0,rig.pageErrors);
    return data;
  } finally {
    try { if (rig) await rig.context.close(); } finally { await source.close(); }
  }
}

export function summarizeContinuous(report) {
  const lines = ['布面连续阅片与分析执行测量',report.passed ? '全部核对通过' : '存在未通过核对'];
  lines.push('Chromium ' + report.chromium.version + ' @ ' + report.chromium.executable);
  lines.push('构建 ' + report.build.mode + ' ' + report.build.id);
  for (const check of report.checks) {
    lines.push('  ' + (check.passed ? 'PASS ' : 'FAIL ') + check.name);
  }
  const single = report.groups.single;
  lines.push('', '工况一 快速单次分析 ' + single.tile);
  lines.push('  45 阈值统计 ' + single.observed.flaggedAt45 + ' / 参考 ' + single.expected.flaggedAt45 +
    '；100 阈值 ' + single.observed.flaggedAt100);
  lines.push('  点击到可用结果 ' + single.timings.analysisClickToResultMs + ' ms；Worker 请求 ' +
    single.transfers.workerRequests + ' 次（' + single.transfers.workerBytes + ' 字节），分析脚本请求 ' +
    single.transfers.analysisChunkRequests + ' 次');
  const cont = report.groups.continuous;
  lines.push('', '工况二 连续多次切换');
  lines.push('  最后选择 ' + cont.final.tile + ' 到可用结果 ' + cont.final.lastSelectionToResultMs +
    ' ms；最终统计 ' + cont.final.observedFlagged + ' / 参考 ' + cont.final.expectedFlagged);
  const fmtBytes = value => value === null || value === undefined ? '未发出响应体' : value + ' B';
  const abandonedTileTransfer = cont.abandoned.tiles
    .reduce((sum,item) => sum + (Number.isFinite(item.clientTransferSize) ? item.clientTransferSize : 0),0);
  const abandonedBusy = cont.abandoned.analyses
    .reduce((sum,item) => sum + (Number.isFinite(item.workerBusyMs) ? item.workerBusyMs : 0),0);
  lines.push('  放弃的图块读取（客户端观测传输合计 ' + abandonedTileTransfer + ' B）：');
  for (const item of cont.abandoned.tiles) {
    lines.push('    - ' + item.tile + ' 客户端耗时 ' + item.clientElapsedMs + ' ms，服务端 ' +
      item.serverStatus + ' / ' + Math.round(item.serverElapsedMs ?? 0) + ' ms，声明 ' +
      fmtBytes(item.declaredBytes) + '，客户端实收 ' + fmtBytes(item.clientTransferSize));
  }
  lines.push('  放弃的分析计算（Worker 实际忙碌合计 ' + Math.round(abandonedBusy * 100) / 100 + ' ms）：');
  for (const item of cont.abandoned.analyses) {
    lines.push('    - ' + item.tile + ' Worker 实际忙碌 ' + item.workerBusyMs + ' ms');
  }
  lines.push('  在途峰值 客户端图块 ' + cont.bounds.clientCounters.maxTileActive +
    ' / 分析 ' + cont.bounds.clientCounters.maxAnalysisActive +
    '；服务端图块 ' + cont.bounds.serverTileStats.maxActive + '（中止 ' +
    cont.bounds.serverTileStats.aborted + '）');
  lines.push('  Worker 脚本请求 ' + cont.transfers.workerRequests + ' 次，分析脚本请求 ' +
    cont.transfers.analysisChunkRequests + ' 次；提交标记归属 ' +
    (cont.marks.savedMarks ?? []).map(mark => mark.tile).join(','));
  return lines.join('\n') + '\n';
}

async function saveReport(output,report) {
  await fs.mkdir(output,{recursive:true});
  const directory = path.resolve(output,randomUUID());
  const temp = await fs.mkdtemp(path.join(output,'.continuous-'));
  try {
    await fs.writeFile(path.join(temp,'report.json'),JSON.stringify(report,null,2) + '\n');
    await fs.writeFile(path.join(temp,'summary.txt'),summarizeContinuous(report));
    await fs.rename(temp,directory);
    return directory;
  } finally {
    await fs.rm(temp,{recursive:true,force:true});
  }
}

export async function measureContinuous(options={}) {
  const output = options.output ?? 'results/continuous';
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'loom-cont-'));
  let browser;
  const checks = [];
  try {
    const folder = path.join(root,'modular');
    const manifest = await compile(folder,'modular');
    browser = await launch();
    const single = await runSingleGroup(browser,folder,manifest,continuousPlan,checks);
    const continuous = await runContinuousGroup(browser,folder,manifest,continuousPlan,checks);
    const report = {
      schema:1,
      createdAt:new Date().toISOString(),
      tool:'lab/continuous.js',
      chromium:{version:browser.version(),executable:chromiumExecutable},
      build:{id:manifest.id,mode:manifest.mode},
      plan:continuousPlan,
      groups:{single,continuous},
      checks,
      passed:checks.every(check => check.passed),
    };
    const directory = await saveReport(output,report);
    return {report,directory};
  } finally {
    try { if (browser) await browser.close(); } finally { await fs.rm(root,{recursive:true,force:true}); }
  }
}
