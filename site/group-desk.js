import {stages,kinds,clock,parseClock} from '../schedule/program.js';
import {node,labelled,json} from './dom.js';

const GROUP_REASON_MAX = 140;

function optionEl(value,text,selected=false) {
  const option = node('option',text,{value});
  option.selected = selected;
  return option;
}

function sessionOptions(state,selectedId) {
  const view = state.get();
  const select = node('select','',{'data-group-session':''});
  for (const row of view.rows) {
    const stageName = stages.find(stage => stage.id === row.stage)?.name ?? row.stage;
    const option = optionEl(row.id,
      row.title + '（' + kinds[row.kind] + ' · ' + stageName + ' ' + clock(row.start) + '–' + clock(row.end) + '）',
      row.id === selectedId);
    select.append(option);
  }
  return select;
}

function stageOptions(selected) {
  const select = node('select','',{'data-group-stage':''});
  for (const stage of stages) select.append(optionEl(stage.id,stage.name + '（容量 ' + stage.capacity + '）',stage.id === selected));
  return select;
}

function stateOptions(selected) {
  const select = node('select','',{'data-group-state':''});
  select.append(optionEl('scheduled','正常刊登',selected === 'scheduled'));
  select.append(optionEl('cancelled','取消',selected === 'cancelled'));
  return select;
}

function timeInput(name,value) {
  return node('input','',{type:'time',['data-group-' + name]:'',value,required:'required'});
}

function rowFactsText(seed) {
  const stage = stages.find(item => item.id === seed.stage);
  return clock(seed.start) + '–' + clock(seed.end) + ' · ' + (stage?.name ?? seed.stage) +
    ' · 人数 ' + seed.size + '/' + (stage?.capacity ?? '?');
}

function createRow(state,seed,onChange,onRemove) {
  const rowEl = node('div','',{class:'group-row','data-group-row':''});
  const session = sessionOptions(state,seed.id);
  const stage = stageOptions(seed.stage);
  const start = timeInput('start',clock(seed.start));
  const end = timeInput('end',clock(seed.end));
  const condition = stateOptions(seed.state ?? 'scheduled');
  const facts = node('p',rowFactsText(seed),{class:'group-row-facts','data-group-facts':''});
  const remove = node('button','移除该项',{type:'button',class:'group-remove','data-group-remove':''});
  remove.addEventListener('click',() => { onRemove(rowEl); });

  function syncFromSession() {
    const current = state.get();
    const picked = current.rows.find(item => item.id === session.value);
    if (!picked) return;
    stage.value = picked.stage;
    start.value = clock(picked.start);
    end.value = clock(picked.end);
    condition.value = picked.state;
    facts.textContent = rowFactsText(picked);
    onChange();
  }
  function refreshFacts() {
    const stageInfo = stages.find(item => item.id === stage.value);
    let text;
    try {
      text = clock(parseClock(start.value)) + '–' + clock(parseClock(end.value)) +
        ' · ' + (stageInfo?.name ?? stage.value) + ' · 容量 ' + (stageInfo?.capacity ?? '?');
    } catch {
      text = '时间格式无效';
    }
    facts.textContent = text;
    onChange();
  }
  session.addEventListener('change',syncFromSession);
  for (const control of [stage,start,end,condition]) control.addEventListener('change',refreshFacts);
  start.addEventListener('input',refreshFacts);
  end.addEventListener('input',refreshFacts);

  rowEl.append(
    labelled('场次',session),
    labelled('最终场馆',stage),
    labelled('开始',start),
    labelled('结束',end),
    labelled('对外状态',condition),
    facts,remove,
  );
  return rowEl;
}

function readItems(rowsBox) {
  return [...rowsBox.querySelectorAll('[data-group-row]')].map((rowEl,index) => {
    const id = rowEl.querySelector('[data-group-session]').value;
    const stage = rowEl.querySelector('[data-group-stage]').value;
    const startText = rowEl.querySelector('[data-group-start]').value;
    const endText = rowEl.querySelector('[data-group-end]').value;
    const stateValue = rowEl.querySelector('[data-group-state]').value;
    if (!startText || !endText) throw new Error('第 ' + (index + 1) + ' 项需要填写开始与结束时间');
    return {id,stage,start:parseClock(startText),end:parseClock(endText),state:stateValue};
  });
}

function renderIssues(box,issues) {
  box.replaceChildren();
  if (!issues.length) return false;
  const list = node('ul','',{class:'group-issue-list'});
  for (const item of issues) {
    const entry = node('li',item.message,{
      'data-group-issue':'',
      'data-code':item.code ?? '',
      'data-id':item.id ?? '',
      class:'group-issue group-issue-' + (item.code ?? 'invalid'),
    });
    list.append(entry);
  }
  box.append(node('p','本组有 ' + issues.length + ' 项问题，整组不能发布：',{class:'group-issue-title'}),list);
  return true;
}

function renderPreview(box,data) {
  box.dataset.ready = 'true';
  box.dataset.valid = String(Boolean(data.valid) && !data.stale);
  box.dataset.stale = String(Boolean(data.stale));
  box.replaceChildren();
  const head = node('p','',{class:'group-preview-head'});
  head.append(document.createTextNode('服务端当前版本 v' + data.version + '，表单基准版本 v' + data.baseVersion));
  if (data.stale) head.append(node('strong',' 版本已过期，提交会被拒绝，请先重新载入。',{class:'group-stale'}));
  box.append(head);

  const slots = node('ul','',{class:'group-slot-list'});
  for (const slot of data.slots) {
    const entry = node('li','',{'data-group-slot':'','data-id':slot.id,'data-valid':String(slot.to && slot.to.capacity !== null)});
    const change = slot.changed ? '变更后' : '未改动';
    entry.append(node('strong','第 ' + (slot.index + 1) + ' 项 · ' + slot.title + '（' + slot.id + '）'));
    entry.append(node('p',change + '：' + slot.from.stageName + ' ' + slot.from.label + ' → ' +
      slot.to.stageName + ' ' + slot.to.label + '（' + (slot.to.state === 'cancelled' ? '取消' : '正常') +
      '，规模 ' + slot.to.size + '/' + slot.to.capacity + '）',{class:'group-slot-line'}));
    if (slot.roommates?.length) {
      entry.append(node('p','该场馆最终同时段其他场次：' +
        slot.roommates.map(room => room.title + ' ' + room.label).join('；'),{class:'group-roommates'}));
    }
    slots.append(entry);
  }
  box.append(slots);

  if (data.stale) {
    const reload = node('button','重新载入最新赛程并重置本组',{id:'group-reload',type:'button'});
    box.append(reload);
  }
  if (data.issues.length) {
    renderIssues(box,data.issues);
  } else {
    box.append(node('p','✓ 整组最终时段、场馆容量与同馆冲突全部通过，可以一起发布。',{class:'group-ok','data-group-ok':''}));
  }
  return !data.issues.length && !data.stale;
}

export function mountGroup(root,state) {
  const initial = state.get();
  const seedRows = ['hands','patterns']
    .map(id => initial.rows.find(row => row.id === id))
    .filter(Boolean)
    .map(row => ({id:row.id,stage:row.stage,start:row.start,end:row.end,state:row.state}));
  while (seedRows.length < 2) {
    const row = initial.rows[seedRows.length];
    seedRows.push({id:row.id,stage:row.stage,start:row.start,end:row.end,state:row.state});
  }

  const wrap = node('div','',{id:'group-desk'});
  const hint = node('p','把需要同时生效的调整组成一组（例如两场互换场馆）。系统先按整组的最终时段、场馆容量和同馆冲突校验；' +
    '任一项不成立、表单版本过期或存档写入失败，整组都不会公开改变。',{class:'group-hint'});
  const rowsBox = node('div','',{id:'group-rows'});
  const add = node('button','＋ 添加调整项',{id:'group-add',type:'button'});
  const reason = node('input','',{id:'group-reason',maxlength:String(GROUP_REASON_MAX),
    placeholder:'必填：本组变更缘由，例如「竞赛实操与纹样分享互换场馆」',required:'required'});
  const previewBtn = node('button','校验本组 · 预览占用时段',{id:'group-preview',type:'button'});
  const submit = node('button','整组一起发布',{id:'group-submit',type:'submit'});
  const result = node('p','',{id:'group-result',role:'status'});
  const previewBox = node('div','',{id:'group-preview-result','aria-live':'polite'});
  const form = node('form','',{id:'group-form'});
  const actions = node('div','',{class:'group-actions'});
  actions.append(previewBtn,submit);
  form.append(hint,rowsBox,add,labelled('整组变更原因（写入存档，并随每场保留；重连或重启后仍可查看）',reason),actions,result,previewBox);
  wrap.append(form);
  root.replaceChildren(wrap);

  let disposed = false;
  let previewSeq = 0;
  let busy = false;

  function addRow(seed) {
    const rowEl = createRow(state,seed ?? {id:initial.rows[0].id,stage:initial.rows[0].stage,
      start:initial.rows[0].start,end:initial.rows[0].end,state:initial.rows[0].state},
      () => { /* local facts only; preview runs on demand */ },
      removed => {
        removed.remove();
        updateAddVisibility();
      });
    rowsBox.append(rowEl);
    updateAddVisibility();
  }
  function updateAddVisibility() {
    add.disabled = rowsBox.querySelectorAll('[data-group-row]').length >= 12;
  }
  for (const seed of seedRows) addRow(seed);
  add.addEventListener('click',() => addRow());

  async function runPreview() {
    const seq = ++previewSeq;
    let items;
    try {
      items = readItems(rowsBox);
    } catch (error) {
      previewBox.dataset.ready = 'true';
      previewBox.dataset.valid = 'false';
      previewBox.dataset.stale = 'false';
      previewBox.replaceChildren(node('p',error.message,{class:'group-issue'}));
      return false;
    }
    const baseVersion = state.get().version;
    previewBox.dataset.ready = 'loading';
    previewBox.replaceChildren(node('p','正在按整组最终安排校验…',{class:'group-preview-loading'}));
    try {
      const response = await fetch('/api/group/preview',{method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({version:baseVersion,reason:reason.value,items})});
      const data = await response.json();
      if (disposed || seq !== previewSeq) return false;
      if (!response.ok) {
        previewBox.dataset.ready = 'true';
        previewBox.dataset.valid = 'false';
        previewBox.dataset.stale = 'false';
        previewBox.replaceChildren(node('p',data.error || '预览校验失败',{class:'group-issue'}));
        return false;
      }
      return renderPreview(previewBox,data);
    } catch (error) {
      if (disposed || seq !== previewSeq) return false;
      previewBox.dataset.ready = 'true';
      previewBox.dataset.valid = 'false';
      previewBox.replaceChildren(node('p','预览请求失败：' + error.message,{class:'group-issue'}));
      return false;
    }
  }

  async function reloadLatest() {
    try {
      const snap = await json('/api/program');
      state.replace(snap);
      result.dataset.error = '';
      result.textContent = '已载入最新赛程版本 v' + state.get().version + '，请按当前安排重新填写本组。';
      // Reset each row to the current values of its selected session.
      for (const rowEl of rowsBox.querySelectorAll('[data-group-row]')) {
        const id = rowEl.querySelector('[data-group-session]').value;
        const currentRow = state.get().rows.find(row => row.id === id);
        if (!currentRow) continue;
        rowEl.querySelector('[data-group-stage]').value = currentRow.stage;
        rowEl.querySelector('[data-group-start]').value = clock(currentRow.start);
        rowEl.querySelector('[data-group-end]').value = clock(currentRow.end);
        rowEl.querySelector('[data-group-state]').value = currentRow.state;
        rowEl.querySelector('[data-group-facts]').textContent = rowFactsText(currentRow);
      }
      await runPreview();
    } catch (error) {
      result.textContent = '重新载入失败：' + error.message;
    }
  }

  previewBtn.addEventListener('click',() => { void runPreview(); });
  previewBox.addEventListener('click',event => {
    if (event.target.closest('#group-reload')) void reloadLatest();
  });

  form.addEventListener('submit',async event => {
    event.preventDefault();
    if (busy) return;
    let items;
    try {
      items = readItems(rowsBox);
    } catch (error) {
      result.dataset.published = '';
      result.dataset.error = '400';
      result.textContent = error.message;
      return;
    }
    const groupReason = reason.value.trim();
    if (!groupReason) {
      result.dataset.published = '';
      result.dataset.error = '400';
      result.textContent = '请填写整组变更缘由。';
      reason.focus();
      return;
    }
    if (groupReason.length > GROUP_REASON_MAX) {
      result.dataset.error = '400';
      result.textContent = '变更缘由最长 140 字。';
      return;
    }
    busy = true;
    submit.disabled = true;
    previewBtn.disabled = true;
    result.dataset.published = '';
    result.dataset.error = '';
    result.dataset.state = 'submitting';
    result.textContent = '正在校验整组并写入存档…';
    const startedAt = performance.now();
    performance.mark('group-submit-begin');
    try {
      const response = await fetch('/api/group',{method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({version:state.get().version,reason:groupReason,items})});
      const data = await response.json().catch(() => ({error:'服务暂不可用'}));
      performance.mark('group-submit-end');
      if (disposed) return;
      if (!response.ok) {
        result.dataset.state = 'error';
        result.dataset.error = String(response.status);
        result.textContent = data.error || '整组发布失败，赛程未改变。';
        if (Array.isArray(data.issues)) renderIssues(previewBox,data.issues);
        if (response.status === 409) {
          const stale = node('button','版本已过期：重新载入最新赛程',{id:'group-stale-reload',type:'button'});
          stale.addEventListener('click',() => void reloadLatest());
          result.append(document.createTextNode(' '),stale);
        }
        return;
      }
      // One atomic group event updates every affected card and the plan.
      state.receive(data);
      result.dataset.state = 'published';
      result.dataset.published = String(data.version);
      result.dataset.groupId = data.groupId;
      result.textContent = '整组已发布：版本 v' + data.version + '，' + data.items.length +
        ' 个场次一起生效（组号 ' + data.groupId + '）。公众页面将同时更新，不会出现临时取消。';
      reason.value = '';
      previewBox.dataset.ready = 'true';
      previewBox.dataset.valid = 'true';
      previewBox.dataset.stale = 'false';
      previewBox.replaceChildren(node('p','本组已随版本 v' + data.version + ' 发布；可继续组织下一组调整。',
        {class:'group-ok','data-group-ok':''}));
    } catch (error) {
      if (!disposed) {
        result.dataset.state = 'error';
        result.dataset.error = 'network';
        result.textContent = '网络或服务异常：' + error.message + '；请重试，整组未公开改变。';
      }
    } finally {
      busy = false;
      submit.disabled = false;
      previewBtn.disabled = false;
      if (disposed) return;
      // Expose the real client-side completion timing for acceptance probes.
      result.dataset.submitMs = String(Math.round(performance.now() - startedAt));
    }
  });

  previewBox.dataset.ready = 'idle';
  previewBox.append(node('p','填好本组各项后点击「校验本组 · 预览占用时段」：这里会列出整组最终占用的时段、场馆容量，以及具体是哪一项导致无法发布。',
    {class:'group-preview-placeholder'}));

  return () => { disposed = true; previewSeq++; };
}