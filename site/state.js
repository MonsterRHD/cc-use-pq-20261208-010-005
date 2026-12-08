import {orderSessions} from '../schedule/program.js';
import {arrange,restorePlan} from '../schedule/itinerary.js';

export function createState(initial,rawPlan) {
  let active = {day:initial.day,version:initial.version,rows:[...initial.rows]};
  let plan = restorePlan(rawPlan);
  let recent = [];
  let groups = Array.isArray(initial.groups) ? [...initial.groups] : [];
  const callbacks = new Set();

  function announce(action) {
    for (const callback of callbacks) callback(action);
  }

  function applyGroupEvent(event) {
    const items = Array.isArray(event.items) ? event.items : [];
    const byId = new Map(items.map(item => [item.id,item]));
    if (items.length === 0 || items.some(item => !active.rows.some(row => row.id === item.id))) {
      return 'gap';
    }
    // One version bump replaces every session in the group in a single state
    // transition: the UI can never render a half-applied swap.
    active = {
      ...active,
      version:event.version,
      rows:orderSessions(active.rows.map(row => {
        const item = byId.get(row.id);
        return item ? item.session : row;
      })),
    };
    recent = [event,...recent].slice(0,6);
    groups = [event,...groups].slice(0,12);
    announce('schedule');
    return 'accepted';
  }

  function receive(event) {
    if (event.version <= active.version) return 'duplicate';
    if (event.version !== active.version + 1) return 'gap';
    if (event.kind === 'group' || Array.isArray(event.items)) {
      return applyGroupEvent(event);
    }
    if (!active.rows.some(row => row.id === event.session?.id)) return 'gap';
    active = {
      ...active,
      version:event.version,
      rows:orderSessions(active.rows.map(row => row.id === event.session.id ? event.session : row)),
    };
    recent = [event,...recent].slice(0,6);
    announce('schedule');
    return 'accepted';
  }

  function replace(next) {
    if (next.day !== active.day || next.version < active.version) return false;
    active = {day:next.day,version:next.version,rows:[...next.rows]};
    recent = recent.filter(event => event.version <= next.version);
    groups = Array.isArray(next.groups) ? [...next.groups] : groups.filter(event => event.version <= next.version);
    announce('schedule');
    return true;
  }

  function choose(id) {
    if (plan.ids.includes(id)) {
      plan = {...plan,ids:plan.ids.filter(value => value !== id)};
    } else {
      if (!active.rows.some(row => row.id === id && row.state === 'scheduled') || plan.ids.length === 24) {
        return false;
      }
      plan = {...plan,ids:[...plan.ids,id]};
    }
    announce('plan');
    return true;
  }

  return {
    receive,replace,choose,
    subscribe(callback) {
      callbacks.add(callback);
      return () => callbacks.delete(callback);
    },
    setStepFree(stepFree) {
      plan = {...plan,stepFree:Boolean(stepFree)};
      announce('plan');
    },
    get() {
      return {...active,ids:[...plan.ids],stepFree:plan.stepFree,recent:[...recent],groups:[...groups]};
    },
    itinerary() {
      return arrange(active.rows,plan.ids,plan.stepFree);
    },
    save() {
      return JSON.stringify(plan);
    },
  };
}
