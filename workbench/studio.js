import {element,control,optionList,api,post,position,paint,tileBytes} from './view.js';
import {labBus} from './lab-bus.js';

const root = document.querySelector('main');
const output = document.querySelector('#status');
const state = {
  roll:null,
  current:null,
  pixels:null,
  marks:[],
  choice:0,             // 最近一次学生显式选择的图块序号；重试沿用同一序号
  tileController:null,// 当前图块读取的 AbortController
  toolHandle:null,    // 当前挂载的分析/复核工具句柄
  toolOpening:false,
  submission:null,
};
const canvas = element('canvas','',{id:'swatch','aria-label':'练习布面'});
const tiles = element('nav','',{id:'tiles','aria-label':'练习图块'});
const classify = optionList('classify',[['break','断纱'],['stain','污点'],['knot','结节']]);
const controls = element('section','',{class:'controls'});
const analysis = control('亮度分析','analysis-open');
const remove = control('撤销最后标记','undo');
const submit = control('提交复核','submit');
const review = control('教师复核','review-open');
const feedback = element('section','',{id:'workspace-tools'});
const tileError = element('section','',{id:'tile-error',role:'alert'});
const tileErrorMessage = element('p','',{id:'tile-error-message'});
const tileRetry = control('重试读取该图块','tile-retry');
tileError.append(tileErrorMessage,tileRetry);
tileError.hidden = true;
const student = element('input','',{id:'student',value:'student-demo',maxlength:60,'aria-label':'学生编号'});
const summary = element('output','标记 0 处',{id:'mark-count'});
const picture = element('section','',{class:'picture'});
picture.append(canvas);
controls.append(classify,analysis,remove,student,submit,summary);
if (document.body.dataset.station === 'review') controls.append(review);
root.append(tiles,controls,picture,tileError,feedback);

// 供固定 Chromium 测量与排查读取当前真实选择与标记归属。
globalThis.__loomState = () => ({
  choice:state.choice,
  current:state.current?.id ?? null,
  ready:canvas.dataset.ready ?? '',
  tileAttribute:canvas.dataset.tile ?? null,
  pixels:state.pixels ? state.pixels.length : 0,
  marks:state.marks.map(mark => ({...mark})),
  submission:state.submission ? {id:state.submission.request,sending:Boolean(state.submission.sending)} : null,
});

function redraw() {
  if (state.current && state.pixels) {
    paint(canvas,state.current,state.pixels,state.marks.filter(mark => mark.tile === state.current.id));
  }
  summary.textContent = '标记 ' + state.marks.length + ' 处';
  summary.dataset.amount = state.marks.length;
  remove.disabled = !state.marks.length || Boolean(state.submission?.sending);
  submit.disabled = Boolean(state.submission?.sending);
}

function hideTileError() {
  tileError.hidden = true;
  tileErrorMessage.textContent = '';
}

// 等待当前选择的图块进入成功/失败终态（快速切换期间旧载入会被中止，
// 其终态不代表当前选择）。
function waitForTileSettled() {
  return new Promise(resolve => {
    const check = () => {
      if (canvas.dataset.ready === 'true' || canvas.dataset.ready === 'error') resolve();
      else setTimeout(check,30);
    };
    check();
  });
}

function disposeTool() {
  state.toolHandle?.dispose();
  state.toolHandle = null;
}

// 载入一次图块。choice 标识本次选择；AbortController 让被新选择取代的下载
// 真正中止（而不只是界面忽略迟到结果）。返回是否成功显示。
async function loadTile(choice,tile) {
  const controller = new AbortController();
  state.tileController = controller;
  performance.mark('tile-begin');
  labBus.counters.tileRequests += 1;
  labBus.gauge('tileActive',1);
  labBus.emit('tile-start',{choice,tile:tile.id});
  try {
    const pixels = await tileBytes(state.roll.id,tile,controller.signal);
    if (choice !== state.choice || controller.signal.aborted) return false;
    state.pixels = pixels;
    redraw();
    canvas.dataset.ready = 'true';
    canvas.dataset.tile = tile.id;
    analysis.disabled = false;
    hideTileError();
    if (document.body.dataset.ready === 'error') document.body.dataset.ready = 'true';
    output.textContent = '图块 ' + tile.id + ' 可标注';
    performance.mark('tile-end');
    labBus.emit('tile-ok',{choice,tile:tile.id,bytes:pixels.length});
    return true;
  } catch (error) {
    if (error?.name === 'AbortError' || controller.signal.aborted) {
      labBus.counters.tileAborted += 1;
      labBus.emit('tile-abort',{choice,tile:tile.id});
      return false;
    }
    if (choice !== state.choice) return false;
    canvas.dataset.ready = 'error';
    output.textContent = error.message;
    tileErrorMessage.textContent = '图块 ' + tile.id + ' 读取失败：' + error.message;
    tileError.hidden = false;
    labBus.emit('tile-error',{choice,tile:tile.id,message:error.message});
    return false;
  } finally {
    labBus.gauge('tileActive',-1);
  }
}

async function selectTile(tile) {
  const choice = ++state.choice;
  // 明确处置过时工作：中止上一张图块的在途读取，并取消已挂载工具的后台任务。
  state.tileController?.abort();
  state.tileController = null;
  disposeTool();
  state.current = tile;
  state.pixels = null;
  canvas.dataset.ready = 'false';
  delete canvas.dataset.tile;
  hideTileError();
  feedback.replaceChildren();
  analysis.disabled = true;
  for (const button of tiles.querySelectorAll('button')) {
    button.setAttribute('aria-pressed',String(button.dataset.tile === tile.id));
  }
  output.textContent = '正在载入 ' + tile.id;
  labBus.emit('choice',{choice,tile:tile.id});
  return loadTile(choice,tile);
}

tileRetry.addEventListener('click',() => {
  if (!state.current) return;
  // 重试保留当前选择与 choice 序号，只重新发起同一图块的读取。
  hideTileError();
  canvas.dataset.ready = 'false';
  output.textContent = '正在重新载入 ' + state.current.id;
  labBus.emit('tile-retry',{choice:state.choice,tile:state.current.id});
  void loadTile(state.choice,state.current);
});

canvas.addEventListener('click',event => {
  if (!state.pixels || state.submission?.sending) return;
  const mark = {tile:state.current.id,kind:classify.value,
    ...position(canvas,event.clientX,event.clientY)};
  if (state.marks.length >= 120) {
    output.textContent = '每份练习最多 120 个标记';
    return;
  }
  if (!state.marks.some(item => item.tile === mark.tile && item.x === mark.x &&
      item.y === mark.y && item.kind === mark.kind)) {
    state.marks.push(mark);
    state.submission = null;
    redraw();
    labBus.emit('mark-add',{tile:mark.tile,kind:mark.kind,x:mark.x,y:mark.y,total:state.marks.length});
  }
});

remove.addEventListener('click',() => {
  if (state.submission?.sending) return;
  const removed = state.marks.pop();
  state.submission = null;
  redraw();
  if (removed) labBus.emit('mark-undo',{tile:removed.tile,total:state.marks.length});
});

function showToolLoadFailure(message,retry) {
  feedback.replaceChildren();
  const note = element('p',message,{id:'tool-load-error',role:'alert'});
  const again = control('重试加载工具','tool-load-retry');
  again.addEventListener('click',() => void retry());
  feedback.append(note,again);
}

async function openAnalysis() {
  if (!state.pixels || !state.current || state.toolOpening) return;
  const choice = state.choice;
  disposeTool();
  state.toolOpening = true;
  performance.mark('analysis-begin');
  labBus.emit('analysis-open-click',{choice,tile:state.current.id});
  try {
    // 动态导入只发生一次；之后复用已载入的分析功能模块与常驻 Worker。
    const tool = await import('./tools/analysis.js');
    if (choice !== state.choice) return;
    const handle = tool.mountAnalysis(feedback,{
      workerUrl:document.body.dataset.worker,
      tile:state.current,
      pixels:state.pixels,
    });
    if (choice !== state.choice) {
      handle.dispose();
      return;
    }
    state.toolHandle = handle;
  } catch (error) {
    if (choice !== state.choice) return;
    showToolLoadFailure('分析功能载入失败：' + (error.message ?? error),openAnalysis);
  } finally {
    state.toolOpening = false;
  }
}
analysis.addEventListener('click',() => void openAnalysis());

async function openReview() {
  if (!state.roll || state.toolOpening) return;
  const choice = state.choice;
  disposeTool();
  state.toolOpening = true;
  performance.mark('review-begin');
  try {
    const tool = await import('./tools/reviewer.js');
    if (choice !== state.choice) return;
    state.toolHandle = tool.mountReview(feedback,state.roll);
  } catch (error) {
    if (choice !== state.choice) return;
    showToolLoadFailure('教师复核入口载入失败：' + (error.message ?? error),openReview);
  } finally {
    state.toolOpening = false;
  }
}
review.addEventListener('click',() => void openReview());

student.addEventListener('change',() => {
  if (!state.submission?.sending) state.submission = null;
});

submit.addEventListener('click',async () => {
  if (!state.roll || state.submission?.sending) return;
  if (!state.submission) {
    state.submission = {request:crypto.randomUUID(),student:student.value,roll:state.roll.id,marks:[...state.marks]};
  }
  const current = state.submission;
  current.sending = true;
  student.disabled = true;
  redraw();
  delete output.dataset.receipt;
  performance.mark('submit-begin');
  labBus.emit('submit-begin',{request:current.request,marks:current.marks.length});
  try {
    const receipt = await post('/api/submissions',{
      request:current.request,student:current.student,roll:current.roll,marks:current.marks,
    });
    output.dataset.receipt = receipt.id;
    output.textContent = '已提交 ' + receipt.marked + ' 个标记';
    performance.mark('submit-end');
    labBus.emit('submit-ok',{id:receipt.id,marked:receipt.marked});
  } catch (error) {
    output.textContent = error.message;
    labBus.emit('submit-error',{message:error.message});
  } finally {
    current.sending = false;
    student.disabled = false;
    redraw();
  }
});

async function boot() {
  try {
    state.roll = await api('/api/roll');
    document.querySelector('#roll-title').textContent = state.roll.title;
    for (const tile of state.roll.tiles) {
      const choice = control(tile.id);
      choice.dataset.tile = tile.id;
      choice.addEventListener('click',() => void selectTile(tile));
      tiles.append(choice);
    }
    redraw();
    await selectTile(state.roll.tiles[0]);
    // 学生可能在首张图块载入期间就切换了选择；以当前选择的终态作为就绪判据。
    await waitForTileSettled();
    if (canvas.dataset.ready !== 'true') throw new Error('首张图块无法显示');
    document.body.dataset.ready = 'true';
    performance.mark('studio-ready');
    labBus.emit('studio-ready',{roll:state.roll.id});
  } catch (error) {
    output.textContent = error.message;
    document.body.dataset.ready = 'error';
  }
}
void boot();
