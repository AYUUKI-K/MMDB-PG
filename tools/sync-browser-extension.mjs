// Keep runtime-manager/browser-extension synchronized with the single source of truth in browser-extension/.
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const EXTENSION_FILES = Object.freeze([
  'README.md',
  'capture.mjs',
  'connect.css',
  'connect.html',
  'connect.mjs',
  'manifest.json',
  'protocol.mjs',
  'worker.mjs',
]);

function assertSafeTarget(path) {
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    throw Error(`拒绝写入符号链接路径: ${path}`);
  }
}

export function syncBrowserExtension(root = fileURLToPath(new URL('../', import.meta.url))) {
  const sourceDir = join(root, 'browser-extension');
  const managerDir = join(root, 'runtime-manager');
  const targetDir = join(managerDir, 'browser-extension');
  if (!existsSync(join(sourceDir, 'manifest.json')) || !existsSync(join(managerDir, 'package.json'))) {
    return false;
  }
  assertSafeTarget(sourceDir);
  assertSafeTarget(managerDir);
  assertSafeTarget(targetDir);
  mkdirSync(targetDir, { recursive: true });

  let changed = false;
  for (const name of EXTENSION_FILES) {
    const src = join(sourceDir, name);
    const dst = join(targetDir, name);
    assertSafeTarget(src);
    assertSafeTarget(dst);
    const content = readFileSync(src, 'utf8').replaceAll('\r\n', '\n');
    const current = existsSync(dst) ? readFileSync(dst, 'utf8') : null;
    if (current === content) continue;
    const temp = `${dst}.${randomUUID()}.tmp`;
    writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx' });
    renameSync(temp, dst);
    changed = true;
  }
  return changed;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  syncBrowserExtension();
} else if (!process.env.MMDB_SKIP_AUTO_SYNC) {
  syncBrowserExtension();
}
