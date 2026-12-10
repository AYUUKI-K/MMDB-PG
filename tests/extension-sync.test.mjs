import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTENSION_FILES, syncBrowserExtension } from '../tools/sync-browser-extension.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('browser-extension and runtime-manager/browser-extension remain identical', () => {
  syncBrowserExtension(root);
  const srcDir = join(root, 'browser-extension');
  const dstDir = join(root, 'runtime-manager', 'browser-extension');
  const srcNames = readdirSync(srcDir).sort();
  const dstNames = readdirSync(dstDir).sort();
  assert.deepEqual(srcNames, [...EXTENSION_FILES].sort());
  assert.deepEqual(dstNames, srcNames);
  for (const name of EXTENSION_FILES) {
    assert.ok(existsSync(join(dstDir, name)));
    const expected = readFileSync(join(srcDir, name), 'utf8').replaceAll('\r\n', '\n');
    const actual = readFileSync(join(dstDir, name), 'utf8').replaceAll('\r\n', '\n');
    assert.equal(actual, expected, `${name} drifted between root and runtime-manager`);
  }
});
