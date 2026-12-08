import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,chmod,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import {build} from '../release/bundle.js';
import {startVenue} from '../schedule/http.js';
import {makeProgram} from '../schedule/program.js';
import {createBoard} from '../schedule/board.js';
import {openBoard} from '../schedule/archive.js';
import {previewGroup} from '../schedule/group.js';
import {createState} from '../site/state.js';
import {startChromium} from '../checks/browser.js';
import {runGroupAcceptance} from '../checks/groups.js';

const base = makeProgram();
const swapOk = {
  version:1,reason:'工具演示与交流展导览互换场馆时段',
  items:[
    {id:'tools',stage:'gallery',start:570,end:612},
    {id:'curator',stage:'court',start:630,end:666},
  ],
};
const swapCapacity = {
  version:1,reason:'竞赛实操与纹样分享互换场馆',
  items:[
    {id:'hands',stage:'gallery',start:650,end:735},
    {id:'patterns',stage:'hall',start:685,end:730},
  ],
};

function request(url,{method='GET',headers={},body}={}) {
  return new Promise((resolve,reject) => {
    const req = http.request(url,{method,headers},res => {
      const parts = [];
      res.on('data',part => parts.push(part));
      res.on('end',() => resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(parts)}));
    });
    req.on('error',reject);
    if (body) req.end(body);
    else req.end();
  });
}
function post(server,route,value) {
  return request(server.url + route,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify(value)}).then(res => ({status:res.status,json:JSON.parse(res.body.toString())}));
}
async function liveChange(url,after) {
  const response = await fetch(url + '/api/live?after=' + after);
  assert.equal(response.status,200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) throw new Error('stream closed');
      buffer += decoder.decode(value,{stream:true});
      const end = buffer.indexOf('\n\n');
      if (end !== -1) {
        const part = buffer.slice(0,end);
        buffer = buffer.slice(end + 2);
        if (part.includes('event: change\n')) {
          const id = Number(part.split('\n').find(line => line.startsWith('id: ')).slice(4));
          const data = JSON.parse(part.split('\n').find(line => line.startsWith('data: ')).slice(6));
          return {id,data};
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

let folder,browser;
before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(),'festival-group-test-'));
  await build(path.join(folder,'split'));
  browser = await startChromium();
});
after(async () => {
  await browser.close();
  await rm(folder,{recursive:true,force:true});
});

test('group preview attributes every blocker and board commits one atomic group version',() => {
  const okPreview = previewGroup(base,1,swapOk);
  assert.equal(okPreview.valid,true);
  assert.deepEqual(okPreview.issues,[]);
  assert.equal(okPreview.slots.length,2);
  assert.equal(okPreview.slots[0].to.stageName,'交流展厅');

  const capPreview = previewGroup(base,1,swapCapacity);
  assert.equal(capPreview.valid,false);
  assert.equal(capPreview.issues[0].code,'capacity');
  assert.equal(capPreview.issues[0].id,'hands');
  assert.match(capPreview.issues[0].message,/容量/);

  const board = createBoard(base);
  const seen = [];
  board.subscribe(event => seen.push(event));
  const event = board.applyGroup(swapOk);
  assert.equal(event.version,2);
  assert.equal(event.kind,'group');
  assert.equal(event.groupId,'g2');
  assert.deepEqual(event.items.map(item => item.id),['tools','curator']);
  assert.equal(seen.length,1,'group must fan out exactly one notification');
  assert.equal(seen[0].kind,'group');
  const snapshot = board.snapshot();
  assert.equal(snapshot.version,2);
  assert.equal(snapshot.groups.length,1);
  assert.equal(snapshot.groups[0].reason,swapOk.reason);
  const tools = snapshot.rows.find(row => row.id === 'tools');
  const curator = snapshot.rows.find(row => row.id === 'curator');
  assert.deepEqual([tools.stage,tools.start,tools.end,tools.group],['gallery',570,612,'g2']);
  assert.deepEqual([curator.stage,curator.start,curator.end,curator.group],['court',630,666,'g2']);
  assert.equal(tools.reason,swapOk.reason);

  assert.throws(() => board.applyGroup({...swapOk,version:1}),error => error.status === 409);
  assert.equal(board.snapshot().version,2);

  const fresh = createBoard(base);
  const freshSeen = [];
  fresh.subscribe(event => freshSeen.push(event));
  assert.throws(() => fresh.applyGroup(swapCapacity),error => error.status === 422 &&
    error.details.issues[0].code === 'capacity');
  assert.equal(fresh.snapshot().version,1);
  assert.deepEqual(fresh.snapshot().rows,base);
  assert.deepEqual(freshSeen,[]);

  assert.throws(() => createBoard(base).applyGroup({version:1,reason:'x',items:[]}),{status:400});
  assert.throws(() => createBoard(base).applyGroup({version:1,reason:'',items:[{id:'tools'}]}),{status:400});
  assert.throws(() => createBoard(base).applyGroup({version:1,reason:'x',
    items:[{id:'tools'},{id:'tools'}]}),{status:400});
  assert.throws(() => createBoard(base).applyGroup({version:1,reason:'x',
    items:[{id:'tools',stage:'gallery',start:570,end:612}]}),error => error.status === 422);
  assert.throws(() => createBoard(base).applyGroup({version:1,reason:'x',
    items:[{id:'tools',stage:'court',start:630,end:666}]}),{status:400});
  assert.throws(() => createBoard(base).applyGroup({version:1,reason:'x',
    items:[{id:'tools',stage:'court',start:630,end:666},{id:'curator',stage:'court',start:630,end:666}]}),
    error => error.status === 422 && /相同/.test(error.message));
});

test('archive writes the group first and restores the same group, reason and replay',async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(),'festival-group-archive-'));
  const filename = path.join(dir,'events.json');
  try {
    const board = await openBoard(base,{historySize:24,filename});
    const event = await board.applyGroup(swapOk);
    assert.equal(event.version,2);
    const stored = JSON.parse(await readFile(filename,'utf8'));
    assert.equal(stored.schema,1);
    assert.equal(stored.log.length,1);
    assert.ok(Array.isArray(stored.log[0].items));
    assert.equal(stored.checksum,createHash('sha256')
      .update(JSON.stringify(stored.log)).digest('hex'));

    const reopened = await openBoard(base,{historySize:24,filename});
    const snapshot = reopened.snapshot();
    assert.equal(snapshot.version,2);
    assert.equal(snapshot.rows.find(row => row.id === 'tools').stage,'gallery');
    assert.equal(snapshot.rows.find(row => row.id === 'curator').stage,'court');
    assert.equal(snapshot.groups[0].groupId,'g2');
    assert.equal(snapshot.groups[0].reason,swapOk.reason);
    const replayed = reopened.updateFrom(1);
    assert.equal(replayed.events[0].kind,'group');
    assert.equal(replayed.events[0].items.length,2);

    // Archive write failure must block the public group entirely.
    const blockedDir = await mkdtemp(path.join(os.tmpdir(),'festival-group-io-'));
    const blockedFile = path.join(blockedDir,'arch','events.json');
    const blocked = await openBoard(base,{filename:blockedFile});
    await chmod(path.dirname(blockedFile),0o555);
    try {
      await assert.rejects(blocked.applyGroup(swapOk),/EACCES|permission|拒绝/);
    } finally {
      await chmod(path.dirname(blockedFile),0o755);
    }
    assert.equal(blocked.snapshot().version,1);
    assert.equal(blocked.snapshot().rows.find(row => row.id === 'tools').stage,'court');
    await rm(blockedDir,{recursive:true,force:true});
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('group HTTP endpoints preview, publish, reject stale/capacity and replay over SSE',async () => {
  const server = await startVenue(path.join(folder,'split'));
  try {
    const previewCap = await post(server,'/api/group/preview',swapCapacity);
    assert.equal(previewCap.status,200);
    assert.equal(previewCap.json.valid,false);
    assert.equal(previewCap.json.issues[0].code,'capacity');

    const previewOk = await post(server,'/api/group/preview',swapOk);
    assert.equal(previewOk.status,200);
    assert.equal(previewOk.json.valid,true);
    assert.equal(previewOk.json.stale,false);

    const published = await post(server,'/api/group',swapOk);
    assert.equal(published.status,200);
    assert.equal(published.json.version,2);
    assert.equal(published.json.kind,'group');

    const stale = await post(server,'/api/group',swapOk);
    assert.equal(stale.status,409);

    const capOnV2 = await post(server,'/api/group',{...swapCapacity,version:2});
    assert.equal(capOnV2.status,422);
    assert.equal(capOnV2.json.issues[0].id,'hands');
    assert.equal(server.board.snapshot().version,2);

    const replay = await liveChange(server.url,1);
    assert.equal(replay.id,2);
    assert.equal(replay.data.kind,'group');
    assert.equal(replay.data.reason,swapOk.reason);
    assert.deepEqual(replay.data.items.map(item => item.id),['tools','curator']);

    const badRoute = await request(server.url + '/api/group',{method:'PUT'});
    assert.equal(badRoute.status,405);
  } finally {
    await server.stop();
  }
});

test('/api/change accepts a batch body as one atomic group',async () => {
  const server = await startVenue(path.join(folder,'split'));
  try {
    const result = await post(server,'/api/change',{version:1,reason:'批量入口别名',
      changes:[{id:'workshop',stage:'court',start:750,end:790}]});
    assert.equal(result.status,200);
    assert.equal(result.json.kind,'group');
    assert.equal(result.json.version,2);
    assert.deepEqual(result.json.items.map(item => item.id),['workshop']);
    assert.equal(server.board.snapshot().rows.find(row => row.id === 'workshop').stage,'court');
  } finally {
    await server.stop();
  }
});

test('browser state applies a group event atomically and preserves the personal plan',() => {
  const snapshot = createBoard(base).snapshot();
  const state = createState(snapshot,'{"ids":["curator","hands"],"stepFree":false}');
  const notices = [];
  state.subscribe(action => notices.push(action));
  assert.equal(state.itinerary().possible,true);
  const event = createBoard(base).applyGroup(swapOk);
  assert.equal(state.receive(event),'accepted');
  assert.equal(state.get().version,2);
  assert.deepEqual(state.get().ids,['curator','hands']);
  assert.equal(state.get().groups[0].groupId,'g2');
  assert.equal(state.itinerary().possible,false);
  assert.equal(state.itinerary().failures[0].code,'overlap');
  assert.deepEqual(notices,['schedule']);
  assert.equal(state.receive(event),'duplicate');
  assert.equal(state.receive({...event,version:5}),'gap');

  const reloadBoard = createBoard(base);
  const reloadEvent = reloadBoard.applyGroup(swapOk);
  const reloaded = createState(createBoard(base).snapshot(),null);
  assert.equal(reloaded.replace(reloadBoard.snapshot()),true);
  assert.equal(reloaded.get().version,2);
  assert.equal(reloaded.get().groups.length,1);
  assert.equal(reloaded.get().groups[0].groupId,reloadEvent.groupId);
  assert.equal(reloaded.get().rows.find(row => row.id === 'curator').stage,'court');
});

test('desk group submission rejects a stale base version and reloads the latest',{timeout:90000},async () => {
  const server = await startVenue(path.join(folder,'split'));
  const context = await browser.newContext({viewport:{width:960,height:1100},serviceWorkers:'block'});
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror',error => pageErrors.push(error.message));
  // The desk's live stream is unavailable, so its in-page version stays at v1
  // while another publisher moves the server to v2.
  await page.route('**/api/live**',route => route.abort());
  try {
    await page.goto(server.url + '/desk',{waitUntil:'domcontentloaded'});
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    await page.locator('#dispatch-open').click();
    await page.locator('#mode-group').click();
    await page.locator('#group-desk [data-group-row]').first().waitFor();
    const rows = page.locator('[data-group-row]');
    const cfg = [
      {id:'tools',stage:'gallery',start:'09:30',end:'10:12'},
      {id:'curator',stage:'court',start:'10:30',end:'11:06'},
    ];
    for (let i = 0; i < cfg.length; i++) {
      const row = rows.nth(i);
      await row.locator('[data-group-session]').selectOption(cfg[i].id);
      await row.locator('[data-group-stage]').selectOption(cfg[i].stage);
      await row.locator('[data-group-start]').fill(cfg[i].start);
      await row.locator('[data-group-end]').fill(cfg[i].end);
    }
    await page.locator('#group-reason').fill('过期版本提交演练');
    server.board.apply({version:1,id:'closing',start:960,end:1000,reason:'他人先发布的闭场调整'});
    assert.equal(server.board.snapshot().version,2);

    await page.locator('#group-submit').click();
    await page.locator('#group-result[data-error="409"]').waitFor({timeout:15000});
    assert.match(await page.locator('#group-result').textContent(),/版本已更新|新版本|过期/);
    assert.equal(server.board.snapshot().version,2,'stale group must not publish');
    assert.equal(server.board.snapshot().rows.find(row => row.id === 'tools').stage,'court');

    await page.locator('#group-stale-reload').click();
    await page.locator('#group-result').filter({hasText:'已载入最新赛程版本 v2'}).waitFor({timeout:15000});
    assert.equal(pageErrors.length,0,pageErrors.join('、'));
  } finally {
    await page.unroute('**/api/live**').catch(() => {});
    await context.close();
    await server.stop();
  }
});

test('two real Chromium flows verify swappable and capacity-blocked groups',{timeout:240000},async () => {
  const output = path.join(folder,'group-reports');
  const result = await runGroupAcceptance({directory:path.join(folder,'split'),output,browser});
  assert.equal(result.report.pass,true,JSON.stringify(result.report.flows,null,2));
  const ok = result.report.flows['swap-ok'];
  const cap = result.report.flows['swap-capacity'];
  assert.ok(ok.checks.every(check => check.pass));
  assert.ok(cap.checks.every(check => check.pass));
  assert.equal(ok.observed.probe.cancellations,0);
  assert.equal(ok.observed.probe.snapshots.some(snapshot => snapshot.version === '2'),true);
  assert.equal(ok.restart.pass,true);
  assert.equal(ok.live.changes,2);
  assert.equal(cap.live.changes,0);
  assert.equal(cap.observed.programRequestCount,2);
  assert.equal(cap.observed.failureProbe.mutations,0);
  assert.ok(ok.timing.propagationMs > 0);
  assert.ok(result.report.comparison['swap-capacity'].propagationMs === null);
});
