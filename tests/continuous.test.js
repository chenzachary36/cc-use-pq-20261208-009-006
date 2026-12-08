import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {compile} from '../lab/publish.js';
import {startMill} from '../mill/server.js';
import {launch} from '../lab/journey.js';
import {measureContinuous} from '../lab/continuous.js';
import {makeRoll,renderTile} from '../mill/pattern.js';
import {analyzePixels,analyzePixelsAsync} from '../workbench/tools/histogram.js';

let measureDir;

after(async () => {
  if (measureDir) await rm(measureDir,{recursive:true,force:true});
});

test('cancellable async analysis matches the synchronous reference and stops on cancel',async () => {
  const roll = makeRoll({version:'plain',count:8});
  const tile = roll.tiles[1];
  const pixels = renderTile(roll,tile.id);
  const reference = analyzePixels(pixels,tile.width,tile.height,45);
  const asynchronous = await analyzePixelsAsync(pixels,tile.width,tile.height,45,() => false);
  assert.deepEqual(asynchronous,reference);
  let checks = 0;
  await assert.rejects(
    analyzePixelsAsync(pixels,tile.width,tile.height,45,() => (checks += 1) >= 1),
    /取消/,
  );
  assert.ok(checks >= 1);
  const quiet = makeRoll({version:'dense',count:8}).tiles[0];
  const clean = renderTile(makeRoll({version:'dense',count:8}),quiet.id);
  assert.equal((await analyzePixelsAsync(clean,quiet.width,quiet.height,45,() => false)).flagged,0);
});

test('fixed Chromium measurement covers single analysis and continuous switching with cancellation evidence',async () => {
  measureDir = await mkdtemp(path.join(os.tmpdir(),'loom-cont-test-'));
  const {report,directory} = await measureContinuous({output:path.join(measureDir,'reports')});
  if (!report.passed) {
    throw new Error('测量核对未通过：' + JSON.stringify(report.checks.filter(item => !item.passed),null,2));
  }
  assert.equal(report.schema,1);
  assert.equal(report.chromium.executable,'/ms-playwright/chromium-1194/chrome-linux/chrome');
  const byName = Object.fromEntries(report.checks.map(item => [item.name,item]));
  for (const name of [
    'single-result-matches-reference','single-worker-script-transferred-once',
    'single-analysis-script-transferred-once',
    'continuous-slow-tile-aborted','continuous-started-analysis-canceled',
    'continuous-final-stat-correct','continuous-final-panel-identity',
    'continuous-marks-belong-to-final-tile','continuous-submission-saved',
    'continuous-last-selection-latency-measured','continuous-last-selection-latency-bounded',
    'continuous-client-inflight-bounded','continuous-server-inflight-bounded',
    'continuous-worker-script-once','continuous-analysis-script-once',
    'continuous-last-result-is-final-tile','continuous-http-only-success-or-abort',
  ]) {
    assert.ok(byName[name]?.passed,name + ' 应通过');
  }
  const single = report.groups.single;
  assert.equal(single.observed.flaggedAt45,single.expected.flaggedAt45);
  assert.ok(single.observed.flaggedAt45 > 300);
  assert.ok(single.observed.flaggedAt100 < single.observed.flaggedAt45);
  assert.equal(single.transfers.workerRequests,1);
  assert.equal(single.transfers.analysisChunkRequests,1);

  const cont = report.groups.continuous;
  assert.equal(cont.final.observedFlagged,cont.final.expectedFlagged);
  assert.ok(cont.final.lastSelectionToResultMs > 0);
  assert.ok(cont.final.lastSelectionToResultMs <= report.plan.lastSelectionLimitMs);
  assert.ok(cont.abandoned.tiles.some(item => item.tile === 'swatch-02' && item.serverStatus === 'aborted'));
  assert.ok(cont.abandoned.tiles.some(item => item.tile !== 'swatch-02' && item.clientTransferSize >= 0));
  assert.ok(cont.abandoned.analyses.some(item => item.tile === 'swatch-03' && Number.isFinite(item.workerBusyMs)));
  assert.ok(cont.bounds.clientCounters.maxTileActive <= 2);
  assert.ok(cont.bounds.clientCounters.maxAnalysisActive <= 1);
  assert.ok(cont.bounds.serverTileStats.maxActive <= 3);
  assert.equal(cont.transfers.workerRequests,1);
  assert.equal(cont.transfers.analysisChunkRequests,1);
  assert.deepEqual(cont.marks.savedMarks.map(mark => mark.tile),['swatch-08','swatch-08']);
  assert.equal(cont.marks.state,'submitted');

  const stored = JSON.parse(await readFile(path.join(directory,'report.json'),'utf8'));
  assert.deepEqual(stored,report);
  const summary = await readFile(path.join(directory,'summary.txt'),'utf8');
  assert.match(summary,/快速单次分析/);
  assert.match(summary,/连续多次切换/);
});

test('tile read failure and analysis failure retry while keeping the selected tile',async () => {
  const root = await mkdtemp(path.join(os.tmpdir(),'loom-retry-'));
  const browser = await launch();
  let service;
  try {
    await compile(path.join(root,'modular'));
    service = await startMill(path.join(root,'modular'));
    const context = await browser.newContext({viewport:{width:420,height:760}});
    const page = await context.newPage();
    let swatch02Failures = 1;
    await page.route('**/tiles/**/swatch-02',route => {
      if (swatch02Failures > 0) {
        swatch02Failures -= 1;
        return route.abort('failed');
      }
      return route.continue();
    });
    await page.goto(service.url);
    await page.waitForFunction(() => document.body.dataset.ready === 'true');

    await page.locator('#tiles [data-tile="swatch-02"]').click();
    await page.waitForFunction(() => document.querySelector('#tile-error')?.hidden === false);
    assert.equal(await page.locator('#tile-retry').count(),1);
    assert.equal(await page.evaluate(() => window.__loomState().current),'swatch-02');
    assert.equal(await page.locator('#swatch').getAttribute('data-ready'),'error');

    await page.locator('#tile-retry').click();
    await page.waitForFunction(() => {
      const canvas = document.querySelector('#swatch');
      return canvas.dataset.tile === 'swatch-02' && canvas.dataset.ready === 'true';
    });
    assert.equal(await page.locator('#tile-error').isHidden(),true);
    assert.equal(swatch02Failures,0);

    await page.locator('#classify').selectOption('stain');
    await page.locator('#swatch').click({position:{x:52,y:42}});
    assert.equal(await page.locator('#mark-count').getAttribute('data-amount'),'1');
    await page.locator('#submit').click();
    await page.waitForFunction(() => Boolean(document.querySelector('#status').dataset.receipt));
    const receiptId = await page.locator('#status').getAttribute('data-receipt');
    assert.deepEqual(service.records.get(receiptId).marks.map(mark => mark.tile),['swatch-02']);

    await page.locator('#analysis-open').click();
    await page.waitForFunction(() => document.querySelector('#analysis-result')?.dataset.ready === 'true');
    const goodFlagged = Number(await page.locator('#analysis-result').getAttribute('data-flagged'));
    assert.ok(goodFlagged > 300);

    await page.locator('#threshold').fill('200');
    await page.locator('#run-analysis').click();
    await page.waitForFunction(() => document.querySelector('#analysis-result')?.dataset.ready === 'error');
    assert.equal(await page.locator('#analysis-retry').count(),1);
    assert.equal(await page.locator('#analysis-result').getAttribute('data-tile'),null);

    await page.locator('#threshold').fill('45');
    await page.locator('#analysis-retry').click();
    await page.waitForFunction(() => document.querySelector('#analysis-result')?.dataset.ready === 'true');
    const recovered = Number(await page.locator('#analysis-result').getAttribute('data-flagged'));
    assert.equal(recovered,goodFlagged);
    assert.equal(await page.locator('#analysis-result').getAttribute('data-tile'),'swatch-02');
    assert.equal(await page.locator('#analysis-retry').isHidden(),true);
    await context.close();
  } finally {
    await browser.close();
    if (service) await service.close();
    await rm(root,{recursive:true,force:true});
  }
});
