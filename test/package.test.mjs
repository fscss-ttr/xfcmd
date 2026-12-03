import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const has = p => fs.existsSync(path.join(root, p));

test('every file the manifest points at exists', () => {
  assert.ok(has(pkg.bin.xfcmd)); assert.ok(has(pkg.main)); assert.ok(has(pkg.icon));
  for (const t of Object.values(pkg.exports)) assert.ok(has(t), t);
  for (const f of pkg.files) assert.ok(has(f), f);
});
test('version is semver and the CLI reports it', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(execFileSync(process.execPath, [path.join(root, pkg.bin.xfcmd), '--version'], { encoding: 'utf8' }).trim(), pkg.version);
});
test('the library entry exports the public API', async () => {
  const m = await import('xfcmd');
  for (const k of ['parse', 'runText', 'NodeHost', 'PkgClient', 'createVFS', 'helperBody', 'reportLines']) assert.equal(typeof m[k], 'function', k);
});
test('the npm tarball has the CLI, library and extension, and none of the tests', () => {
  const j = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' }));
  const files = j[0].files.map(f => f.path);
  for (const need of ['package.json', 'README.md', 'LICENSE', 'xf.png', 'bin/xfcmd.js', 'src/cli.js', 'src/vfs.js', 'vscode/extension.cjs', 'vscode/syntaxes/xfcmd.tmLanguage.json', 'vscode/snippets/xfcmd.json', 'vscode/language-configuration.json']) assert.ok(files.includes(need), 'missing ' + need);
  assert.deepEqual(files.filter(f => f.startsWith('test/') || f.startsWith('.github/')), []);
});
