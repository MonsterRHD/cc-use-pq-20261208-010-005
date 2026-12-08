import {findStage,clock,verifyProgram,stages} from './program.js';
import {ScheduleError} from './errors.js';

export const GROUP_LIMIT = 12;

const ITEM_KEYS = new Set(['id','stage','start','end','state','reason']);

function itemId(raw,index) {
  const id = raw.id ?? raw.sessionId ?? raw.session;
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,45}$/.test(id)) {
    throw new ScheduleError(400,'第 ' + (index + 1) + ' 项场次身份无效');
  }
  return id;
}

/**
 * Normalize a group submission. A group is one atomic published version:
 * every item is applied to the same base version and the whole final
 * programme is validated before anything is committed.
 */
export function normalizeGroupInput(input,{requireReason=true} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ScheduleError(400,'整组调整内容无效');
  }
  if (!Number.isInteger(input.version)) throw new ScheduleError(400,'需要当前赛程版本');
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (requireReason && (!reason || reason.length > 140)) {
    throw new ScheduleError(400,'请填写整组变更缘由（1–140 字）');
  }
  if (reason.length > 140) throw new ScheduleError(400,'整组变更缘由最长 140 字');
  const rawItems = Array.isArray(input.items) ? input.items
    : Array.isArray(input.changes) ? input.changes : null;
  if (!Array.isArray(rawItems) || rawItems.length < 1 || rawItems.length > GROUP_LIMIT) {
    throw new ScheduleError(400,'整组需要 1–' + GROUP_LIMIT + ' 个调整项');
  }
  const items = rawItems.map((raw,index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ScheduleError(400,'第 ' + (index + 1) + ' 项格式无效');
    }
    const unknown = Object.keys(raw).filter(key => !ITEM_KEYS.has(key));
    if (unknown.length) throw new ScheduleError(400,'第 ' + (index + 1) + ' 项包含不受支持的字段');
    const id = itemId(raw,index);
    const item = {id};
    if (raw.stage !== undefined) {
      if (typeof raw.stage !== 'string' || !findStage(raw.stage)) {
        throw new ScheduleError(400,'第 ' + (index + 1) + ' 项场馆无效');
      }
      item.stage = raw.stage;
    }
    for (const key of ['start','end']) {
      if (raw[key] !== undefined) {
        if (!Number.isInteger(raw[key])) throw new ScheduleError(400,'第 ' + (index + 1) + ' 项时间格式无效');
        item[key] = raw[key];
      }
    }
    if (raw.state !== undefined) {
      if (!['scheduled','cancelled'].includes(raw.state)) {
        throw new ScheduleError(400,'第 ' + (index + 1) + ' 项对外状态无效');
      }
      item.state = raw.state;
    }
    if (typeof raw.reason === 'string') {
      const itemReason = raw.reason.trim();
      if (itemReason) item.reason = itemReason.slice(0,140);
    }
    return item;
  });
  if (new Set(items.map(item => item.id)).size !== items.length) {
    throw new ScheduleError(400,'同一组内不能重复调整同一场次');
  }
  return {version:input.version,reason,items};
}

function issue(index,id,code,message,extra={}) {
  return {index,id,code,message,...extra};
}

function slotLabel(row) {
  return clock(row.start) + '–' + clock(row.end);
}

/**
 * Evaluate a group against the current committed rows without mutating them.
 * Returns the candidate programme, per-item before/after records and an
 * attributed issue list (capacity, time, conflict, missing, unchanged).
 */
export function evaluateGroup(rows,group) {
  const byId = new Map(rows.map(row => [row.id,row]));
  const entries = [];
  const candidate = rows.map(row => ({...row}));
  const candidateIndex = new Map(rows.map((row,index) => [row.id,index]));
  const issues = [];

  group.items.forEach((item,index) => {
    const original = byId.get(item.id);
    if (!original) {
      issues.push(issue(index,item.id,'missing','场次不存在：' + item.id));
      return;
    }
    const next = {...original};
    if (item.stage !== undefined) next.stage = item.stage;
    if (item.start !== undefined) next.start = item.start;
    if (item.end !== undefined) next.end = item.end;
    if (item.state !== undefined) next.state = item.state;
    next.reason = item.reason || group.reason || original.reason;
    const changed = ['stage','start','end','state'].some(key => next[key] !== original[key]);
    const entry = {index,id:item.id,title:original.title,kind:original.kind,
      original:structuredClone(original),next:structuredClone(next),changed};
    entries.push(entry);
    candidate[candidateIndex.get(item.id)] = next;

    const stage = findStage(next.stage);
    if (!stage) {
      issues.push(issue(index,item.id,'stage','第 ' + (index + 1) + ' 项「' + original.title + '」的场馆无效'));
    } else {
      if (!Number.isInteger(next.start) || !Number.isInteger(next.end) ||
          next.start < 0 || next.end > 1439 || next.end <= next.start) {
        const startLabel = Number.isInteger(next.start) ? clock(next.start) : '??';
        const endLabel = Number.isInteger(next.end) ? clock(next.end) : '??';
        issues.push(issue(index,item.id,'time',
          '第 ' + (index + 1) + ' 项「' + original.title + '」的最终时段无效：' +
          startLabel + '–' + endLabel));
      }
      if (!Number.isInteger(next.size) || next.size < 1 || next.size > stage.capacity) {
        issues.push(issue(index,item.id,'capacity',
          '第 ' + (index + 1) + ' 项「' + original.title + '」容量不允许：' + next.size +
          ' 人超过「' + stage.name + '」容量 ' + stage.capacity + ' 人',
          {size:next.size,capacity:stage.capacity,stage:stage.id}));
      }
    }
    if (!changed) {
      issues.push(issue(index,item.id,'unchanged','第 ' + (index + 1) + ' 项「' + original.title +
        '」与当前安排完全相同'));
    }
  });

  // Whole-programme interval conflicts in the FINAL arrangement, attributed
  // to the group item that moves into (or within) the occupied venue.
  const entryByid = new Map(entries.map(entry => [entry.id,entry]));
  const occupied = new Map(stages.map(stage => [stage.id,[]]));
  for (const row of candidate) {
    if (row.state === 'scheduled') occupied.get(row.stage)?.push(row);
  }
  for (const [stageId,scene] of occupied) {
    const sorted = [...scene].sort((a,b) => a.start - b.start || a.end - b.end || a.id.localeCompare(b.id));
    for (let i = 1; i < sorted.length; i++) {
      const before = sorted[i - 1];
      const after = sorted[i];
      if (after.start >= before.end) continue;
      const stage = findStage(stageId);
      const groupSide = entryByid.has(after.id) ? after : entryByid.has(before.id) ? before : null;
      const other = groupSide === after ? before : after;
      const index = groupSide ? entryByid.get(groupSide.id).index : 0;
      issues.push(issue(index,groupSide ? groupSide.id : after.id,'conflict',
        '「' + stage.name + '」时段冲突：' + before.id + '（' + slotLabel(before) + '）与 ' +
        after.id + '（' + slotLabel(after) + '）重叠',
        {stage:stageId,stageName:stage.name,a:before.id,b:after.id,
          aSlot:slotLabel(before),bSlot:slotLabel(after)}));
    }
  }

  // Safety net: the canonical verifier must accept the candidate whenever
  // the board is about to commit it.
  try {
    verifyProgram(candidate);
  } catch (error) {
    if (!issues.some(item => item.code === 'conflict' || item.code === 'capacity' ||
        item.code === 'time' || item.code === 'stage')) {
      const firstEntry = entries[0];
      issues.push(issue(firstEntry?.index ?? 0,firstEntry?.id,'invalid',error.message));
    }
  }

  const slots = entries.map(entry => {
    const fromStage = findStage(entry.original.stage);
    const toStage = findStage(entry.next.stage);
    const roommates = candidate
      .filter(row => row.state === 'scheduled' && row.stage === entry.next.stage && row.id !== entry.id)
      .sort((a,b) => a.start - b.start)
      .map(row => ({id:row.id,title:row.title,start:row.start,end:row.end,label:slotLabel(row)}));
    return {
      index:entry.index,id:entry.id,title:entry.title,kind:entry.kind,changed:entry.changed,
      reason:entry.next.reason,
      from:{stage:entry.original.stage,stageName:fromStage?.name ?? entry.original.stage,
        start:entry.original.start,end:entry.original.end,label:slotLabel(entry.original),
        state:entry.original.state},
      to:{stage:entry.next.stage,stageName:toStage?.name ?? entry.next.stage,
        start:entry.next.start,end:entry.next.end,label:slotLabel(entry.next),
        state:entry.next.state,size:entry.next.size,capacity:toStage?.capacity ?? null},
      roommates,
    };
  });

  return {candidate,entries,issues,slots,valid:issues.length === 0};
}

export function previewGroup(rows,currentVersion,input) {
  const group = normalizeGroupInput(input,{requireReason:false});
  const evaluation = evaluateGroup(rows,group);
  return {
    ok:true,
    valid:evaluation.valid,
    version:currentVersion,
    baseVersion:group.version,
    stale:group.version !== currentVersion,
    reason:group.reason,
    items:group.items,
    slots:evaluation.slots,
    issues:evaluation.issues,
  };
}
