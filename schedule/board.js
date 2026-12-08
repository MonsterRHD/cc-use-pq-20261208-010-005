import {day,verifyProgram} from './program.js';
import {ScheduleError} from './errors.js';
import {normalizeGroupInput,evaluateGroup} from './group.js';

export {ScheduleError} from './errors.js';

export function createBoard(initial,historySize=24) {
  let rows = verifyProgram(structuredClone(initial));
  let version = 1;
  const history = [];
  const listeners = new Set();
  const snapshot = () => ({
    day,version,rows:structuredClone(rows),
    groups:structuredClone(history.filter(event => event.kind === 'group')),
  });
  function fanout(event) {
    for (const listener of listeners) {
      try {
        listener(structuredClone(event));
      } catch {
        listeners.delete(listener);
      }
    }
  }
  function apply(input) {
    if (!input || typeof input !== 'object' || !Number.isInteger(input.version)) {
      throw new ScheduleError(400,'需要当前赛程版本');
    }
    if (input.version !== version) throw new ScheduleError(409,'赛程已更新，请加载新版本');
    const original = rows.find(row => row.id === input.id);
    if (!original) throw new ScheduleError(404,'场次不存在');
    const keys = new Set(['version','id','stage','start','end','state','reason']);
    if (Object.keys(input).some(key => !keys.has(key))) throw new ScheduleError(400,'修改字段不受支持');
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length > 140) throw new ScheduleError(400,'请填写变更缘由');
    const change = {stage:input.stage ?? original.stage,start:input.start ?? original.start,
      end:input.end ?? original.end,state:input.state ?? original.state};
    if (Object.entries(change).every(([key,value]) => value === original[key])) {
      throw new ScheduleError(400,'没有时段或状态变化');
    }
    const replacement = {...original,...change,reason};
    let next;
    try {
      next = verifyProgram(rows.map(row => row.id === input.id ? replacement : row));
    } catch (error) {
      throw new ScheduleError(422,error.message);
    }
    rows = next;
    const event = {version:++version,session:structuredClone(replacement),previous:structuredClone(original)};
    history.push(event);
    while (history.length > historySize) history.shift();
    fanout(event);
    return structuredClone(event);
  }
  function applyGroup(input) {
    if (!input || typeof input !== 'object' || !Number.isInteger(input.version)) {
      throw new ScheduleError(400,'需要当前赛程版本');
    }
    if (input.version !== version) throw new ScheduleError(409,'赛程已更新，请加载新版本');
    const group = normalizeGroupInput(input);
    // Validate the WHOLE final arrangement against the committed rows first.
    // Nothing is mutated, archived or broadcast when any item is invalid.
    const evaluation = evaluateGroup(rows,group);
    if (!evaluation.entries.some(entry => entry.changed)) {
      throw new ScheduleError(400,'本组没有时段或状态变化');
    }
    if (evaluation.issues.length) {
      const first = evaluation.issues[0];
      throw new ScheduleError(422,first.message,{issues:evaluation.issues});
    }
    const groupId = 'g' + (version + 1);
    const stamped = new Map(evaluation.entries.map(entry => [entry.id,{...entry.next,group:groupId}]));
    let next;
    try {
      next = verifyProgram(rows.map(row => stamped.get(row.id) ?? row));
    } catch (error) {
      throw new ScheduleError(422,error.message);
    }
    rows = next;
    const event = {
      version:++version,
      kind:'group',
      groupId,
      reason:group.reason,
      items:evaluation.entries.map(entry => ({
        id:entry.id,
        previous:structuredClone(entry.original),
        session:structuredClone(stamped.get(entry.id)),
      })),
      sessions:evaluation.entries.map(entry => structuredClone(stamped.get(entry.id))),
    };
    history.push(event);
    while (history.length > historySize) history.shift();
    fanout(event);
    return structuredClone(event);
  }
  function updateFrom(after) {
    if (!Number.isInteger(after) || after < 1 || after > version ||
        (after < version && !history.some(event => event.version === after + 1))) {
      return {snapshot:snapshot(),events:[]};
    }
    return {snapshot:null,events:structuredClone(history.filter(event => event.version > after))};
  }
  if (!Number.isInteger(historySize) || historySize < 1 || historySize > 128) throw new Error('历史容量无效');
  return {
    snapshot,apply,applyGroup,updateFrom,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
