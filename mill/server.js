import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {gzipSync} from 'node:zlib';
import {screen} from './screen.js';
import {openRecords,RecordProblem,receipt} from './submissions.js';
import {makeRoll,overview,renderTile} from './pattern.js';
import {readRelease} from '../lab/publish.js';

function send(response,status,content,type,headers={}) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const final = {'Content-Type':type,'Content-Length':body.length,'Cache-Control':'no-store',...headers};
  for (const [key,value] of Object.entries(final)) response.setHeader(key,value);
  response.writeHead(status);
  response.end(body);
}

function json(response,status,value) {
  send(response,status,JSON.stringify(value),'application/json; charset=utf-8');
}

async function input(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    request.resume();
    throw new RecordProblem(415,'仅接收 JSON');
  }
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= 32000) chunks.push(chunk);
    else tooLarge = true;
  }
  if (tooLarge) throw new RecordProblem(413,'请求体过大');
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new RecordProblem(400,'无效的请求数据');
  }
}

function acceptsCompressed(value) {
  return String(value ?? '').split(',').some(part => {
    const [name,...options] = part.split(';');
    return name.trim() === 'gzip' && !options.some(option => /^\s*q=0(?:\.0*)?\s*$/.test(option));
  });
}

function readDelay(value) {
  if (!Number.isInteger(value) || value < 0 || value > 3000) {
    throw new Error('延时工况无效');
  }
  return value;
}

// 等待图块延时；客户端在等待期间放弃（关闭连接）时立即收敛，
// 不再继续渲染或向已销毁的响应写入。
function waitTileDelay(response,ms) {
  return new Promise(resolve => {
    if (ms <= 0) {
      resolve({aborted:false});
      return;
    }
    let timer;
    const onClose = () => {
      if (!response.writableEnded) {
        clearTimeout(timer);
        resolve({aborted:true});
      }
    };
    response.once('close',onClose);
    timer = setTimeout(() => {
      response.removeListener('close',onClose);
      resolve({aborted:false});
    },ms);
  });
}

export async function startMill(folder,options={}) {
  const [manifest,roll] = await Promise.all([readRelease(folder),makeRoll(options)]);
  const records = await openRecords(options.dataDirectory,roll);
  const delay = readDelay(options.tileDelay ?? 0);
  const tileDelays = {};
  if (options.tileDelays !== undefined) {
    const input = options.tileDelays;
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('图块延时工况无效');
    for (const [id,value] of Object.entries(input)) {
      if (!roll.tiles.some(tile => tile.id === id) ||
          !Number.isInteger(value) || value < 0 || value > 3000) {
        throw new Error('图块延时工况无效：' + id);
      }
      tileDelays[id] = value;
    }
  }
  const tileStats = {active:0,maxActive:0,aborted:0};
  const assets = new Map();
  const pixels = new Map();
  for (const [name,asset] of Object.entries(manifest.assets)) {
    const raw = await readFile(path.join(folder,name));
    assets.set('/' + name,{raw,compressed:gzipSync(raw),type:name.endsWith('.css') ?
      'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',sha:asset.sha});
  }
  const requests = [];
  const sockets = new Set();
  async function handle(request,response,uri,row) {
    const route = uri.pathname;
    if (request.method === 'GET') {
      if (route === '/' || route === '/review') {
        send(response,200,screen(manifest,route === '/review' ? 'review' : 'student'),
          'text/html; charset=utf-8',{'X-Loom-Build':manifest.id});
        return;
      }
      if (route === '/api/roll') {
        json(response,200,overview(roll));
        return;
      }
      if (route.startsWith('/tiles/')) {
        const [, , version, id, extra] = route.split('/');
        if (version !== roll.id || extra !== undefined || !roll.tiles.some(tile => tile.id === id)) {
          throw new RecordProblem(404,'找不到该版练习图块');
        }
        row.tile = id;
        tileStats.active += 1;
        tileStats.maxActive = Math.max(tileStats.maxActive,tileStats.active);
        try {
          const delayMs = tileDelays[id] ?? delay;
          if (delayMs) {
            const waited = await waitTileDelay(response,delayMs);
            if (waited.aborted) {
              tileStats.aborted += 1;
              row.aborted = true;
              return;
            }
          }
          if (!pixels.has(id)) pixels.set(id,Buffer.from(renderTile(roll,id)));
          const body = pixels.get(id);
          row.bodyBytes = body.length;
          send(response,200,body,'application/octet-stream',{'Cache-Control':'private, max-age=300'});
          return;
        } finally {
          tileStats.active -= 1;
        }
      }
      if (route === '/api/reviews') {
        json(response,200,records.list(uri.searchParams.get('state')));
        return;
      }
      if (route.startsWith('/api/reviews/')) {
        json(response,200,records.get(decodeURIComponent(route.slice('/api/reviews/'.length))));
        return;
      }
      if (route === '/favicon.ico') {
        response.writeHead(204);
        response.end();
        return;
      }
      const asset = assets.get(route);
      if (asset) {
        const compressed = acceptsCompressed(request.headers['accept-encoding']);
        const headers = {'Cache-Control':'public,max-age=31536000,immutable',Vary:'Accept-Encoding',ETag:'"' + asset.sha + '"'};
        if (compressed) headers['Content-Encoding'] = 'gzip';
        send(response,200,compressed ? asset.compressed : asset.raw,asset.type,headers);
        return;
      }
    } else if (request.method === 'POST') {
      if (route === '/api/submissions') {
        const body = await input(request);
        let item;
        try {
          item = await records.submit(body);
        } catch (error) {
          if (error instanceof RecordProblem) throw error;
          if (/标记|分类/.test(error.message)) throw new RecordProblem(400,error.message);
          throw error;
        }
        json(response,200,receipt(item));
        return;
      }
      if (route.startsWith('/api/reviews/')) {
        const id = decodeURIComponent(route.slice('/api/reviews/'.length));
        const item = await records.review(id,await input(request));
        json(response,200,receipt(item));
        return;
      }
    } else {
      throw new RecordProblem(405,'请求方法不支持');
    }
    throw new RecordProblem(404,'入口不存在');
  }
  const server = createServer(async (request,response) => {
    const row = {path:null,method:request.method,started:performance.now(),elapsed:null,status:null,
      bytes:null,bodyBytes:null,tile:null,aborted:false};
    requests.push(row);
    response.once('finish',() => {
      row.elapsed = performance.now() - row.started;
      row.status = response.statusCode;
      row.bytes = Number(response.getHeader('content-length') ?? 0);
    });
    response.once('close',() => {
      if (row.status === null) {
        row.elapsed = performance.now() - row.started;
        row.status = 'aborted';
      }
    });
    try {
      const uri = new URL(request.url,'http://127.0.0.1');
      row.path = uri.pathname;
      await handle(request,response,uri,row);
    } catch (error) {
      if (response.headersSent) response.destroy(error);
      else if (error instanceof RecordProblem) json(response,error.status,{error:error.message});
      else if (error instanceof URIError) json(response,400,{error:'无效路径'});
      else json(response,500,{error:'无法完成操作'});
    }
  });
  server.on('connection',socket => {
    sockets.add(socket);
    socket.once('close',() => sockets.delete(socket));
  });
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(options.port ?? 0,'127.0.0.1',resolve);
  });
  return {
    url:'http://127.0.0.1:' + server.address().port,manifest,roll,records,requests,tileStats,
    async close() {
      const closing = new Promise(resolve => server.close(resolve));
      for (const socket of sockets) socket.destroy();
      await closing;
    },
  };
}
