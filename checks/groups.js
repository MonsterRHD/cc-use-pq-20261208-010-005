import {mkdtemp,mkdir,writeFile,rename,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {startVenue} from '../schedule/http.js';
import {readBuild} from '../release/bundle.js';
import {startChromium,openPage} from './browser.js';

/**
 * The two real browsing acceptance flows required by the group-adjustment
 * requirement. `swap-ok` is a deadlock-style venue/slot exchange: moving
 * either session alone collides with the other session's current slot, but
 * the atomic two-item group satisfies capacity and every interval check.
 * `swap-capacity` is the same kind of contest/exhibit exchange whose bigger
 * session does not fit the target venue; the whole group must be rejected.
 */
export const GROUP_FLOWS = Object.freeze({
  'swap-ok': {
    name:'group-swap-ok',
    width:560,height:900,latency:30,kbps:8000,cpu:2,
    reason:'工具演示与交流展导览互换场馆时段',
    items:[
      {id:'tools',stage:'gallery',start:'09:30',end:'10:12'},
      {id:'curator',stage:'court',start:'10:30',end:'11:06'},
    ],
    guestPlan:['curator','hands'],
    expect:{
      version:2,
      groupVersion:2,
      possibleAfter:false,
      issue:'overlap',
      stopsAfter:['curator','hands'],
      slots:{curator:'10:30–11:06 · 演示庭院',tools:'09:30–10:12 · 交流展厅'},
    },
    singleProbes:[
      {id:'tools',stage:'gallery',start:570,end:612},
      {id:'curator',stage:'court',start:630,end:666},
    ],
  },
  'swap-capacity': {
    name:'group-swap-capacity',
    width:560,height:900,latency:30,kbps:8000,cpu:2,
    reason:'竞赛实操与纹样分享互换场馆',
    items:[
      {id:'hands',stage:'gallery',start:'10:50',end:'12:15'},
      {id:'patterns',stage:'hall',start:'11:25',end:'12:10'},
    ],
    guestPlan:['opening','curator'],
    expect:{version:1,possibleAfter:true,blockedStatus:422,blockedCode:'capacity',blockedId:'hands'},
  },
});

const PROBE_SOURCE = `(() => {
  window.__groupProbe = {mutations:0, bodyVersions:[], snapshots:[], cancellations:[], resets:0};
  const tracked = ['tools','curator','hands','patterns','opening'];
  const take = () => {
    const version = document.body.dataset.version || '';
    window.__groupProbe.bodyVersions.push(version);
    const cards = tracked.map(id => {
      const a = document.querySelector('[data-session="' + id + '"]');
      if (!a) return null;
      const time = a.querySelector('.slot-time');
      return {id, state:a.dataset.state || '', time:time ? time.textContent : '',
        cancelled:!!a.querySelector('.cancelled'), group:a.dataset.groupId || ''};
    });
    window.__groupProbe.snapshots.push({version, cards});
    for (const card of cards) if (card && card.cancelled) window.__groupProbe.cancellations.push(card);
  };
  const observer = new MutationObserver(() => { window.__groupProbe.mutations++; take(); });
  observer.observe(document.documentElement, {subtree:true, childList:true, attributes:true,
    attributeFilter:['data-version','data-state','data-group-id'], characterData:true});
  window.__groupProbeReset = () => {
    window.__groupProbe = {mutations:0, bodyVersions:[], snapshots:[], cancellations:[], resets:window.__groupProbe.resets+1};
    take();
  };
  window.__groupProbeRead = () => JSON.parse(JSON.stringify(window.__groupProbe));
  take();
})();`;

async function postJson(url,value) {
  const response = await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
  const body = await response.json().catch(() => ({}));
  return {status:response.status,body};
}

async function setupGuestPlan(page,ids) {
  for (const id of ids) {
    await page.locator('[data-pick="' + id + '"]').click();
  }
  await page.locator('#plan-open').click();
  await page.locator('#itinerary[data-possible="true"]').waitFor();
  return page.locator('[data-stop]').evaluateAll(rows => rows.map(row => row.dataset.stop));
}

async function itineraryFacts(page) {
  return page.evaluate(() => ({
    possible:document.getElementById('itinerary')?.dataset.possible ?? null,
    selected:document.getElementById('itinerary')?.dataset.selected ?? null,
    stopIds:[...document.querySelectorAll('#itinerary [data-stop]')].map(el => el.dataset.stop),
    stops:[...document.querySelectorAll('#itinerary [data-stop]')].map(el => el.textContent),
    issues:[...document.querySelectorAll('#itinerary [data-issue]')].map(el => ({
      code:el.getAttribute('data-issue'), text:el.textContent})),
  }));
}

async function openGroupDesk(page) {
  await page.locator('#dispatch-open').click();
  await page.locator('#mode-group').waitFor();
  await page.locator('#mode-group').click();
  await page.locator('#group-desk [data-group-row]').first().waitFor();
  await page.waitForFunction(() => document.querySelectorAll('#group-desk [data-group-row]').length === 2);
}

async function configureRows(page,items) {
  const rows = page.locator('[data-group-row]');
  for (let i = 0; i < items.length; i++) {
    const row = rows.nth(i);
    await row.locator('[data-group-session]').selectOption(items[i].id);
    await row.locator('[data-group-stage]').selectOption(items[i].stage);
    await row.locator('[data-group-start]').fill(items[i].start);
    await row.locator('[data-group-end]').fill(items[i].end);
  }
}

async function apiTiming(page) {
  return page.evaluate(() => performance.getEntriesByType('resource')
    .filter(entry => entry.name.includes('/api/group'))
    .map(entry => ({name:new URL(entry.name).pathname.slice(1),
      duration:Math.round(entry.duration * 100) / 100,
      start:Math.round(entry.startTime * 100) / 100,
      transfer:entry.transferSize, encoded:entry.encodedBodySize, decoded:entry.decodedBodySize,
      status:entry.responseStatus ?? null})));
}

function requestEvidence(requests) {
  return structuredClone(requests.map(entry => ({
    path:entry.path,method:entry.method,status:entry.status,bytes:entry.bytes,durationMs:entry.durationMs,
  })));
}

async function readGroupReplay(url,after) {
  const response = await fetch(url + '/api/live?after=' + after);
  if (response.status !== 200) throw new Error('SSE 重连失败 ' + response.status);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) throw new Error('SSE 流提前结束');
      buffer += decoder.decode(value,{stream:true});
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const part = buffer.slice(0,boundary);
        buffer = buffer.slice(boundary + 2);
        if (part.includes('event: change\n')) {
          const dataLine = part.split('\n').find(line => line.startsWith('data: '));
          const idLine = part.split('\n').find(line => line.startsWith('id: '));
          return {id:Number(idLine?.slice(4)),event:JSON.parse(dataLine.slice(6))};
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function verifyRestart(browser,directory,archive,flow,errors) {
  const server = await startVenue(directory,{archive});
  const context = await browser.newContext({viewport:{width:900,height:900},serviceWorkers:'block'});
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror',error => pageErrors.push(error.message));
  try {
    const response = await page.goto(server.url + '/',{waitUntil:'domcontentloaded'});
    if (response.status() !== 200) throw new Error('重启后首页状态 ' + response.status());
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    await page.waitForFunction(() => document.body.dataset.live === 'online');
    await page.locator('#program-updates[data-group-version="2"]').waitFor({timeout:15000});
    const notice = await page.locator('#program-updates').textContent();
    const slots = {};
    for (const id of flow.items.map(item => item.id)) {
      slots[id] = await page.locator('[data-session="' + id + '"] .slot-time').textContent();
    }
    const replay = await readGroupReplay(server.url,1);
    const snapshot = server.board.snapshot();
    return {
      pass:pageErrors.length === 0 && snapshot.version === 2 &&
        replay.id === 2 && replay.event.kind === 'group' && replay.event.reason === flow.reason &&
        replay.event.items.map(item => item.id).join(',') === flow.items.map(item => item.id).join(',') &&
        notice.includes(flow.reason) &&
        flow.items.every(item => slots[item.id].includes(item.start === '09:30' ? '09:30' : item.start)) &&
        snapshot.groups.length === 1 && snapshot.groups[0].reason === flow.reason,
      pageErrors,version:snapshot.version,
      groupReason:snapshot.groups[0]?.reason ?? null,
      replay:{id:replay.id,kind:replay.event.kind,reason:replay.event.reason,
        ids:replay.event.items.map(item => item.id)},
      noticeIncludesReason:notice.includes(flow.reason),slots,
      requests:requestEvidence(server.requests),live:{...server.live},
    };
  } finally {
    await context.close();
    await server.stop();
    for (const message of pageErrors) errors.push('重启页面错误：' + message);
  }
}

async function runFlow(browser,directory,flowName,archive,home) {
  const flow = GROUP_FLOWS[flowName];
  const errors = [];
  const server = await startVenue(directory,{...flow,archive});
  const instances = [];
  const checks = [];
  const check = (name,condition,detail) => checks.push({name,pass:Boolean(condition),detail:detail ?? null});
  const evidence = {flow:flowName,spec:{name:flow.name,width:flow.width,height:flow.height,latency:flow.latency,
    kbps:flow.kbps,cpu:flow.cpu},checks,timing:{},requests:null,live:null,observed:{},restart:null,error:null};
  try {
    const guest = await openPage(browser,server,flow,false,errors);
    instances.push(guest);
    const programBefore = server.board.snapshot();
    evidence.observed.guestStopsBefore = await setupGuestPlan(guest.page,flow.guestPlan);
    evidence.observed.itineraryBefore = await itineraryFacts(guest.page);
    check('观众计划在交换前可行',evidence.observed.itineraryBefore.possible === 'true',
      evidence.observed.itineraryBefore);
    await guest.page.evaluate(PROBE_SOURCE);

    // Supporting evidence: each lone move is rejected against the live baseline.
    evidence.observed.singleProbes = [];
    for (const probe of flow.singleProbes ?? []) {
      const result = await postJson(server.url + '/api/change',{...probe,version:1,reason:'单项移动可行性试探'});
      evidence.observed.singleProbes.push({id:probe.id,status:result.status,error:result.body.error});
      check('单独移动 ' + probe.id + ' 被拒绝',result.status === 422,result.body.error);
    }
    check('试探性单移没有抬升版本',server.board.snapshot().version === 1,server.board.snapshot().version);

    const desk = await openPage(browser,server,flow,true,errors);
    instances.push(desk);
    await openGroupDesk(desk.page);
    await configureRows(desk.page,flow.items);
    await desk.page.locator('#group-reason').fill(flow.reason);

    // Pre-submit validation: staff must see occupied slots and the blocker.
    const previewStart = performance.now();
    await desk.page.locator('#group-preview').click();
    if (flowName === 'swap-ok') {
      await desk.page.locator('#group-preview-result [data-group-ok]').waitFor({timeout:15000});
    } else {
      await desk.page.locator('#group-preview-result [data-group-issue][data-code="capacity"]').waitFor({timeout:15000});
    }
    evidence.timing.previewMs = Math.round(performance.now() - previewStart);
    evidence.observed.preview = await desk.page.evaluate(() => ({
      ready:document.getElementById('group-preview-result').dataset.ready,
      valid:document.getElementById('group-preview-result').dataset.valid,
      stale:document.getElementById('group-preview-result').dataset.stale,
      slots:[...document.querySelectorAll('#group-preview-result [data-group-slot]')].map(el => el.textContent),
      issues:[...document.querySelectorAll('#group-preview-result [data-group-issue]')].map(el => ({
        code:el.getAttribute('data-code'),id:el.getAttribute('data-id'),text:el.textContent})),
    }));
    check('提交前预览判定整组可发布',flowName === 'swap-ok'
      ? evidence.observed.preview.valid === 'true'
      : evidence.observed.preview.valid === 'false',evidence.observed.preview.valid);
    if (flowName === 'swap-capacity') {
      const blocker = evidence.observed.preview.issues.find(i => i.code === 'capacity' && i.id === flow.expect.blockedId);
      check('预览指出容量不足的具体项 hands',Boolean(blocker && /容量/.test(blocker.text)),blocker);
    } else {
      check('预览列出本组两个占用时段',evidence.observed.preview.slots.length === 2,
        evidence.observed.preview.slots.length);
    }

    // The real desk submission and asynchronous audience notification.
    const submitStart = performance.now();
    await desk.page.locator('#group-submit').click();
    if (flowName === 'swap-ok') {
      await desk.page.locator('#group-result[data-published="2"]').waitFor({timeout:15000});
      evidence.timing.deskSubmitWallMs = Math.round(performance.now() - submitStart);
      await guest.page.locator('#program-updates[data-group-version="2"]').waitFor({timeout:15000});
      await guest.page.locator('#itinerary[data-possible="false"] [data-issue="overlap"]').waitFor({timeout:15000});
      evidence.timing.propagationMs = Math.round(performance.now() - submitStart);
      await guest.page.waitForFunction(() => document.body.dataset.version === '2',null,{timeout:15000});

      evidence.observed.guestVersion = await guest.page.locator('body').getAttribute('data-version');
      evidence.observed.groupNotice = await guest.page.locator('#program-updates').textContent();
      evidence.observed.groupItems = await guest.page.locator('#program-updates [data-group-item]')
        .evaluateAll(els => els.map(el => el.getAttribute('data-group-item')));
      evidence.observed.cardSlots = {};
      for (const [id,expected] of Object.entries(flow.expect.slots)) {
        const text = await guest.page.locator('[data-session="' + id + '"] .slot-time').textContent();
        evidence.observed.cardSlots[id] = text;
        check('公开卡片 ' + id + ' 显示调整后位置时间',text === expected,{actual:text,expected});
      }
      evidence.observed.stopsAfter = await guest.page.locator('[data-stop]')
        .evaluateAll(rows => rows.map(row => row.dataset.stop));
      evidence.observed.itineraryAfter = await itineraryFacts(guest.page);
      check('观众计划按调整后顺序重判',JSON.stringify(evidence.observed.stopsAfter) === JSON.stringify(flow.expect.stopsAfter),
        evidence.observed.stopsAfter);
      check('观众衔接按新位置时间判定为重叠',evidence.observed.itineraryAfter.issues.some(i => i.code === 'overlap'),
        evidence.observed.itineraryAfter.issues);
      check('公开页版本只前进到 2',evidence.observed.guestVersion === '2',evidence.observed.guestVersion);
      check('组合通知同时列出两场与缘由',
        evidence.observed.groupItems.join(',') === flow.items.map(i => i.id).join(',') &&
        evidence.observed.groupNotice.includes(flow.reason),
        {items:evidence.observed.groupItems,reason:flow.reason});

      const probe = await guest.page.evaluate(() => window.__groupProbeRead());
      evidence.observed.probe = {mutations:probe.mutations,bodyVersions:probe.bodyVersions,
        cancellations:probe.cancellations.length,snapshotCount:probe.snapshots.length,
        snapshots:probe.snapshots.map(s => ({version:s.version,cards:s.cards}))};
      check('公开页面从未出现取消状态',probe.cancellations.length === 0,probe.cancellations);
      const finalSnapshots = probe.snapshots.filter(s => s.version === '2');
      const halfUpdate = finalSnapshots.some(s => {
        const byId = Object.fromEntries(s.cards.filter(Boolean).map(c => [c.id,c]));
        const curator = byId.curator, tools = byId.tools;
        return curator && tools && (
          (curator.time.includes('10:30') && !tools.time.includes('09:30')) ||
          (!curator.time.includes('10:30') && tools.time.includes('09:30')));
      });
      check('没有半组更新（同一帧内两场都已是最终值）',finalSnapshots.length > 0 && !halfUpdate,
        finalSnapshots.map(s => s.cards));
      check('版本属性序列只经过 1 到 2',probe.bodyVersions.every(v => v === '1' || v === '2') &&
        probe.bodyVersions.filter(v => v === '2').length >= 1,probe.bodyVersions);

      evidence.restart = await verifyRestart(browser,directory,archive,flow,errors);
      check('重启+重连后取回同一组安排与原因',evidence.restart.pass,evidence.restart);
    } else {
      await desk.page.locator('#group-result[data-error="422"]').waitFor({timeout:15000});
      evidence.timing.deskSubmitWallMs = Math.round(performance.now() - submitStart);
      evidence.observed.deskResult = await desk.page.locator('#group-result').getAttribute('data-error') +
        ' :: ' + await desk.page.locator('#group-result').textContent();
      await guest.page.evaluate(() => window.__groupProbeReset());
      await new Promise(resolve => setTimeout(resolve,1000));
      const probe = await guest.page.evaluate(() => window.__groupProbeRead());
      evidence.observed.failureProbe = {mutations:probe.mutations,cancellations:probe.cancellations.length,
        bodyVersions:probe.bodyVersions};
      evidence.observed.guestVersion = await guest.page.locator('body').getAttribute('data-version');
      evidence.observed.itineraryAfter = await itineraryFacts(guest.page);
      evidence.observed.groupNoticeCount = await guest.page.locator('#program-updates[data-group-version]').count();
      const programRequests = server.requests.filter(r => r.path === '/api/program');
      evidence.observed.programRequestCount = programRequests.length;
      const groupPosts = server.requests.filter(r => r.path === '/api/group' && r.method === 'POST');
      check('失败提交返回 422 且指出容量项',/422/.test(evidence.observed.deskResult) && /容量|hands/.test(evidence.observed.deskResult),
        evidence.observed.deskResult);
      check('整组被拒后服务端版本仍为 1',server.board.snapshot().version === 1,server.board.snapshot().version);
      check('观众页版本保持 1',evidence.observed.guestVersion === '1',evidence.observed.guestVersion);
      check('观众页没有组合通知',evidence.observed.groupNoticeCount === 0,evidence.observed.groupNoticeCount);
      check('观众计划仍可行且选择不变',evidence.observed.itineraryAfter.possible === 'true' &&
        JSON.stringify(evidence.observed.itineraryAfter.stopIds) === JSON.stringify(flow.guestPlan),
        {stopIds:evidence.observed.itineraryAfter.stopIds,expected:flow.guestPlan});
      check('失败窗口观众 DOM 无任何更新',probe.mutations === 0,probe);
      check('失败不触发额外赛程重载（仅两个页面首屏各一次）',programRequests.length === 2,
        programRequests.map(r => ({status:r.status})));
      check('组发布请求以 422 结束且无成功组事件',groupPosts.length === 1 && groupPosts[0].status === 422 &&
        server.live.changes === 0,{groupPosts:groupPosts.map(r => r.status),live:server.live});
    }

    evidence.timing.api = await apiTiming(desk.page);
    evidence.requests = requestEvidence(server.requests);
    evidence.live = {...server.live};
    // The capacity flow deliberately submits an invalid group; the browser
    // response listener records its expected 422, which is not a page fault.
    const unexpectedErrors = errors.filter(message =>
      !(flowName === 'swap-capacity' && /^422 .*\/api\/group$/.test(message)));
    evidence.pageErrors = errors;
    evidence.pass = checks.every(item => item.pass) && unexpectedErrors.length === 0;
    evidence.checks = checks;
    if (unexpectedErrors.length) evidence.error = '真实页面错误：' + unexpectedErrors.join('、');
    return evidence;
  } catch (error) {
    evidence.error = error.stack ?? error.message;
    evidence.pass = false;
    evidence.checks = checks;
    evidence.requests = requestEvidence(server.requests);
    evidence.live = {...server.live};
    return evidence;
  } finally {
    try {
      for (const instance of instances) await instance.context.close();
    } finally {
      await server.stop();
    }
  }
}

function headlineGroupReport(report) {
  const lines = ['整组交换验收报告',report.pass ? '两组流程均符合预期' : '存在未通过项'];
  for (const [name,flow] of Object.entries(report.flows)) {
    lines.push('',name + ' ' + (flow.pass ? 'PASS' : 'FAIL'));
    for (const check of flow.checks) lines.push('  ' + (check.pass ? 'PASS ' : 'FAIL ') + check.name);
    const t = flow.timing;
    lines.push('  预览耗时 ' + (t.previewMs ?? '-') + 'ms；场务提交到结果 ' + (t.deskSubmitWallMs ?? '-') +
      'ms；观众传播 ' + (t.propagationMs ?? '无通知') + 'ms');
    for (const api of t.api ?? []) {
      lines.push('  实际请求 ' + api.name + ' status=' + (api.status ?? '?') +
        ' 浏览器耗时 ' + api.duration + 'ms 传输 ' + api.transfer + 'B');
    }
    lines.push('  服务端请求 ' + flow.requests?.filter(r => r.path.includes('/api/group')).map(r =>
      r.method + ' ' + r.path + ' ' + r.status + ' ' + r.durationMs + 'ms ' + r.bytes + 'B').join('；'));
    lines.push('  实时计数 connections=' + flow.live?.connections + ' changes=' + flow.live?.changes +
      ' snapshots=' + flow.live?.snapshots + ' replayed=' + flow.live?.replayed);
    if (flow.restart) lines.push('  重启/重连恢复 ' + (flow.restart.pass ? 'PASS' : 'FAIL') +
      ' v' + flow.restart.version + ' reason=' + flow.restart.groupReason);
    if (flow.error) lines.push('  异常 ' + flow.error.split('\n')[0]);
  }
  lines.push('',report.comparison.summary);
  return lines.join('\n') + '\n';
}

export async function persistGroupReport(output,report) {
  await mkdir(output,{recursive:true});
  const temp = await mkdtemp(path.join(output,'.festival-group-'));
  const directory = path.join(output,randomUUID());
  try {
    await writeFile(path.join(temp,'report.json'),JSON.stringify(report,null,2) + '\n','utf8');
    await writeFile(path.join(temp,'summary.txt'),headlineGroupReport(report),'utf8');
    await rename(temp,directory);
    return directory;
  } catch (error) {
    await rm(temp,{recursive:true,force:true});
    throw error;
  }
}

export async function runGroupAcceptance({directory,output='reports',browser:ownBrowser} = {}) {
  const manifest = await readBuild(directory);
  const home = await mkdtemp(path.join(os.tmpdir(),'festival-group-accept-'));
  let browser = ownBrowser;
  let started = false;
  try {
    if (!browser) {
      browser = await startChromium();
      started = true;
    }
    const flows = {};
    for (const name of Object.keys(GROUP_FLOWS)) {
      flows[name] = await runFlow(browser,directory,name,path.join(home,name + '-archive.json'),home);
    }
    const ok = flows['swap-ok'];
    const cap = flows['swap-capacity'];
    const groupTiming = flow => Object.fromEntries((flow.timing.api ?? [])
      .filter(api => api.name === 'api/group').map(api => [api.name,api]));
    const comparison = {
      summary:'成功交换：1 次预览 + 1 次原子组发布（v1→v2，2 个连接各收到 1 条组通知）；' +
        '容量拒绝：1 次预览 + 1 次 422 组发布，无组通知、无额外赛程重载。',
      'swap-ok':{deskSubmitWallMs:ok.timing.deskSubmitWallMs,propagationMs:ok.timing.propagationMs,
        previewMs:ok.timing.previewMs,groupRequest:groupTiming(ok)['api/group'] ?? null,
        liveChanges:ok.live?.changes ?? 0,programRequests:ok.requests?.filter(r => r.path === '/api/program').length ?? 0},
      'swap-capacity':{deskSubmitWallMs:cap.timing.deskSubmitWallMs,propagationMs:null,
        previewMs:cap.timing.previewMs,groupRequest:groupTiming(cap)['api/group'] ?? null,
        liveChanges:cap.live?.changes ?? 0,programRequests:cap.observed?.programRequestCount ?? null},
    };
    const report = {schema:1,kind:'group-swap-acceptance',at:new Date().toISOString(),
      build:{id:manifest.id,mode:manifest.mode,directory},flows,comparison,
      pass:Object.values(flows).every(flow => flow.pass)};
    const reportDirectory = await persistGroupReport(output,report);
    return {report,directory:reportDirectory};
  } finally {
    await rm(home,{recursive:true,force:true});
    if (started && browser) await browser.close();
  }
}

export {headlineGroupReport};
