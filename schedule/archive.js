import {readFile,open,mkdir,rename,rm} from 'node:fs/promises';
import {randomUUID,createHash} from 'node:crypto';
import path from 'node:path';
import {createBoard,ScheduleError} from './board.js';

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

async function replaceFile(filename,value) {
  const stage = filename + '.' + randomUUID();
  let handle;
  try {
    handle = await open(stage,'wx',0o600);
    await handle.writeFile(JSON.stringify(value) + '\n','utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(stage,filename);
  } finally {
    if (handle) await handle.close();
    await rm(stage,{force:true});
  }
}

function isGroupCommand(command) {
  return Boolean(command && typeof command === 'object' &&
    (Array.isArray(command.items) || Array.isArray(command.changes)));
}

function reproduce(rows,changes,historySize) {
  const board = createBoard(rows,historySize);
  for (const command of changes) {
    if (isGroupCommand(command)) board.applyGroup(command);
    else board.apply(command);
  }
  return board;
}

export async function openBoard(rows,{historySize,filename} = {}) {
  if (!filename) {
    return createBoard(rows,historySize);
  }
  filename = path.resolve(filename);
  const dir = path.dirname(filename);
  await mkdir(dir,{recursive:true});
  const foundation = fingerprint(rows);
  let log = [];
  try {
    const stored = JSON.parse(await readFile(filename,'utf8'));
    if (stored.schema !== 1 || stored.foundation !== foundation || !Array.isArray(stored.log) ||
        stored.log.length > 1000 || stored.checksum !== fingerprint(stored.log)) {
      throw new Error('历史存档校验失败');
    }
    log = stored.log;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const board = reproduce(rows,log,historySize);
  let pending = Promise.resolve();
  function commit(command,publish) {
    const result = pending.then(async () => {
      if (log.length >= 1000) throw new ScheduleError(507,'历史存档已到容量边界');
      // Re-validate against a shadow board rebuilt from the durable log so a
      // corrupted or conflicting command can never reach the public board.
      const shadow = reproduce(rows,log,historySize);
      if (isGroupCommand(command)) shadow.applyGroup(command);
      else shadow.apply(command);
      const additions = [...log,command];
      // Archive first (atomic temp file + fsync + rename); only then publish.
      // If the archive write fails, the public board and its listeners stay
      // untouched and the whole group is rejected.
      await replaceFile(filename,{schema:1,foundation,log:additions,checksum:fingerprint(additions)});
      const published = publish(command);
      log = additions;
      return published;
    });
    pending = result.then(() => {},() => {});
    return result;
  }
  return {
    snapshot:board.snapshot,
    subscribe:board.subscribe,
    updateFrom:board.updateFrom,
    apply(input) {
      const command = structuredClone(input);
      return commit(command,current => board.apply(current));
    },
    applyGroup(input) {
      const command = structuredClone(input);
      return commit(command,current => board.applyGroup(current));
    },
  };
}
