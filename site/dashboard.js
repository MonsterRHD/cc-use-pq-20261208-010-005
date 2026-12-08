import {clock,findStage,filterSessions,kinds} from '../schedule/program.js';
import {node,button,selector,labelled,json} from './dom.js';
import {createState} from './state.js';

const status = document.getElementById('live-status');
const cards = document.getElementById('sessions');
const updates = document.getElementById('program-updates');
const controls = document.getElementById('view-buttons');
const tool = document.getElementById('tool');
const category = selector('category',[['','全部'],...Object.entries(kinds)],'');
const search = node('input','',{id:'search',type:'search',placeholder:'名称或场馆'});
const form = node('form');
form.append(labelled('活动类别',category),labelled('查找',search),
  node('button','筛选',{id:'filter',type:'submit'}));
document.getElementById('filters').append(form);
let state;
let generation = 0;
let mounted;
let stream;
let synchronize;
let lastFilter = {kind:'',query:''};

function localPreference() {
  try { return sessionStorage.getItem('festival-plan'); } catch { return null; }
}

function storePreference() {
  try { sessionStorage.setItem('festival-plan',state.save()); } catch {
    // Browsing and publishing are still available when session storage is restricted.
  }
}

function summary(row) {
  return clock(row.start) + '–' + clock(row.end) + ' · ' + findStage(row.stage).name;
}

function groupSummaryLine(item) {
  const row = item.session;
  return clock(row.start) + '–' + clock(row.end) + ' · ' + findStage(row.stage).name +
    (row.state === 'cancelled' ? ' · 已取消' : '');
}

function renderGroupNotice(event) {
  updates.replaceChildren();
  updates.dataset.version = event.version;
  updates.dataset.groupVersion = event.version;
  updates.dataset.groupId = event.groupId;
  const head = node('strong','整组调整 · 版本 ' + event.version + ' · ' + event.items.length + ' 场一起变化');
  const reason = node('p',event.reason,{'data-group-reason':''});
  const list = node('ul','',{class:'group-notice-items'});
  for (const item of event.items) {
    const before = item.previous;
    const after = item.session;
    const entry = node('li','',{'data-group-item':item.id});
    entry.append(node('span',after.title + '（' + item.id + '）',{class:'group-item-title'}));
    entry.append(node('span',groupSummaryLine(item),{class:'group-item-slot'}));
    const from = clock(before.start) + '–' + clock(before.end) + ' · ' + findStage(before.stage).name;
    if (from !== groupSummaryLine(item)) {
      entry.append(node('span','原安排：' + from,{class:'group-item-from'}));
    }
    list.append(entry);
  }
  updates.append(head,reason,list);
}

function renderSingleNotice(event) {
  updates.replaceChildren(node('strong',event.session.title + ' · ' +
    (event.session.state === 'cancelled' ? '已取消' : summary(event.session))),
    node('p',event.session.reason));
  updates.dataset.version = event.version;
  delete updates.dataset.groupVersion;
  delete updates.dataset.groupId;
}

function render() {
  const current = state.get();
  const list = node('div','',{class:'session-grid'});
  const rows = filterSessions(current.rows,lastFilter);
  const latestGroup = current.recent[0]?.kind === 'group' ? current.recent[0] : (current.groups[0] ?? null);
  const groupIds = new Set(latestGroup?.items.map(item => item.id) ?? []);
  for (const row of rows) {
    const entry = node('article','',{'data-session':row.id,'data-state':row.state,'data-stage':row.stage});
    if (row.group) entry.dataset.groupId = row.group;
    if (groupIds.has(row.id) && latestGroup) entry.dataset.latestGroup = latestGroup.groupId;
    entry.append(node('p',kinds[row.kind],{class:'kind'}),
      node('h2',row.title),node('p',summary(row),{class:'slot-time'}));
    if (groupIds.has(row.id) && latestGroup) {
      entry.append(node('p','与本组其他 ' + (latestGroup.items.length - 1) + ' 场一起调整 · ' + latestGroup.reason,
        {class:'group-badge','data-group-badge':latestGroup.groupId}));
    } else if (row.group && row.reason) {
      entry.append(node('p','整组调整 ' + row.group + '：' + row.reason,{class:'group-badge'}));
    }
    if (row.state === 'cancelled') entry.append(node('p','已取消 · ' + row.reason,{class:'cancelled'}));
    const selected = current.ids.includes(row.id);
    const pick = button(selected ? '移出计划' : '加入计划');
    pick.dataset.pick = row.id;
    pick.setAttribute('aria-pressed',String(selected));
    pick.disabled = row.state === 'cancelled' && !selected;
    entry.append(pick);
    list.append(entry);
  }
  if (!rows.length) list.append(node('p','没有符合条件的场次'));
  cards.replaceChildren(list);
  cards.dataset.total = rows.length;
  document.body.dataset.version = current.version;
  document.getElementById('plan-open').textContent = '我的计划（' + current.ids.length + '）';
  const newest = current.recent[0];
  if (newest?.kind === 'group') renderGroupNotice(newest);
  else if (newest) renderSingleNotice(newest);
  else if (latestGroup) renderGroupNotice(latestGroup);
  else updates.replaceChildren();
}

function closeTool() {
  generation++;
  mounted?.();
  mounted = null;
  tool.hidden = true;
  tool.replaceChildren();
  delete tool.dataset.feature;
}

async function openTool(name) {
  closeTool();
  const token = generation;
  const origin = controls.querySelector(name === 'plan' ? '#plan-open' : '#dispatch-open');
  tool.dataset.feature = 'loading';
  tool.hidden = false;
  tool.replaceChildren(node('p','正在加载功能',{role:'status'}));
  performance.mark(name + '-begin');
  try {
    const feature = name === 'plan' ? await import('./planner.js') : await import('./dispatch.js');
    if (token !== generation) return;
    const close = button('关闭','tool-close');
    close.addEventListener('click',() => {
      closeTool();
      origin.focus();
    });
    tool.replaceChildren(close);
    const content = node('div');
    tool.append(content);
    mounted = feature.mount(content,state);
    tool.dataset.feature = name;
    performance.mark(name + '-ready');
  } catch (error) {
    if (token !== generation) return;
    tool.dataset.feature = 'error';
    tool.replaceChildren(node('p',error.message,{role:'alert'}));
  }
}

function connect() {
  stream = new EventSource('/api/live?after=' + state.get().version);
  stream.onopen = () => {
    status.textContent = '赛程实时更新';
    document.body.dataset.live = 'online';
  };
  stream.onerror = () => {
    status.textContent = '实时更新暂不可用，正在重新连接';
    document.body.dataset.live = 'retrying';
  };
  stream.addEventListener('snapshot',event => state.replace(JSON.parse(event.data)));
  stream.addEventListener('change',event => {
    const changed = JSON.parse(event.data);
    if (state.receive(changed) === 'gap' && !synchronize) {
      synchronize = json('/api/program').then(value => state.replace(value)).catch(() => {
        stream.close();
        setTimeout(connect,350);
      }).finally(() => { synchronize = null; });
    }
  });
}

async function boot() {
  try {
    state = createState(await json('/api/program'),localPreference());
    const plan = button('我的计划','plan-open');
    plan.addEventListener('click',() => openTool('plan'));
    controls.append(plan);
    if (document.body.dataset.desk === 'true') {
      const dispatch = button('发布变更','dispatch-open');
      dispatch.addEventListener('click',() => openTool('dispatch'));
      controls.append(dispatch);
    }
    form.addEventListener('submit',event => {
      event.preventDefault();
      lastFilter = {kind:category.value,query:search.value};
      render();
    });
    cards.addEventListener('click',event => {
      const id = event.target.closest('[data-pick]')?.dataset.pick;
      if (id) state.choose(id);
    });
    state.subscribe(action => {
      if (action === 'plan') storePreference();
      render();
    });
    render();
    connect();
    document.body.dataset.ready = 'true';
    performance.mark('program-ready');
  } catch (error) {
    status.textContent = error.message;
    document.body.dataset.ready = 'error';
  }
}
void boot();
