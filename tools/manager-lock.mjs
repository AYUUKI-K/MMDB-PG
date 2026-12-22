import {
  openSync, closeSync, readFileSync, writeFileSync, unlinkSync,
  fstatSync, lstatSync, readdirSync, linkSync,
} from 'node:fs';
import {join} from 'node:path';

// The updater replaces individual files. Even a dead PID is insufficient
// evidence that an interrupted staging directory can be discarded.
export function unfinishedUpdate(root) {
  const dir = join(root, '.updates');
  try {
    if (!lstatSync(dir).isDirectory()) return true;
    return readdirSync(dir).some(name => /^stage-/i.test(name));
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}

function snapshot(path) {
  const file = lstatSync(path, {bigint: true});
  if (!file.isFile() || file.size > 512n) return null;
  const text = readFileSync(path, 'utf8');
  return {file, text};
}

function sameFile(a,b) {
  return !!a && !!b && a.file.dev === b.file.dev && a.file.ino === b.file.ino &&
    a.file.mtimeNs === b.file.mtimeNs && a.text === b.text;
}

function processGone(pid) {
  try { process.kill(pid, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  return false;
}

export function managerLockState(root, gone = processGone) {
  const path = join(root,'.manager.lock');
  let item;
  try { item = snapshot(path); }
  catch (error) { return {state: error.code === 'ENOENT' ? 'free' : 'unknown'}; }
  if (!item || item.file.nlink !== 1n) return {state:'unknown'};
  let pid;
  try { const data = JSON.parse(item.text); pid = data?.pid ?? data; }
  catch { return {state:'unknown'}; }
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) return {state:'unknown'};
  const state = !gone(pid) ? 'held' : unfinishedUpdate(root) ? 'interrupted' : 'stale';
  return {state, pid, item};
}

function recover(root, path, lock) {
  // An exclusive hard link serializes competing recoveries and pins the old
  // inode. Failure to link or prove identity always leaves the lock intact.
  const gate = path + '.recover';
  let linked = false;
  try {
    linkSync(path, gate);
    linked = true;
    if (!sameFile(lock.item, snapshot(gate)) || !processGone(lock.pid) || unfinishedUpdate(root)) return false;
    const current = snapshot(path);
    if (!sameFile(lock.item, current) || current.file.nlink !== 2n) return false;
    unlinkSync(path);
    return true;
  } catch { return false; }
  finally { if (linked) unlinkSync(gate); }
}

export async function withManagerLock(root, action, {allowInterrupted=false}={}) {
  const path = join(root, '.manager.lock');
  const acquire = () => openSync(path, 'wx', 0o600);
  let fd;
  try { fd = acquire(); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const lock = managerLockState(root);
    if (lock.state === 'interrupted') throw Error('检测到未完成的更新，已保留 .manager.lock 和 .updates。请先核对更新备份。');
    if (lock.state !== 'stale' || !recover(root, path, lock)) {
      throw Error('已有菜单操作或无法确认 .manager.lock 归属，请等待操作完成，或从主菜单选 6 自检。');
    }
    try { fd = acquire(); }
    catch (failure) {
      if (failure.code === 'EEXIST') throw Error('已有菜单操作，请稍后再试。');
      throw failure;
    }
  }
  const owner = fstatSync(fd, {bigint:true});
  try {
    writeFileSync(fd, String(process.pid));
    if (!allowInterrupted && unfinishedUpdate(root)) {
      throw Error('检测到未完成的更新。请保留原目录，先检查 .updates/stage-* 中的恢复文件。');
    }
    return await action();
  } finally {
    closeSync(fd);
    const current = lstatSync(path, {bigint:true,throwIfNoEntry:false});
    if (current?.dev === owner.dev && current.ino === owner.ino && current.nlink === 1n &&
        current.size < 32n && readFileSync(path,'utf8') === String(process.pid)) unlinkSync(path);
  }
}
