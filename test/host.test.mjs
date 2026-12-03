import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NodeHost } from '../src/node-host.js';
import { runText, mkCtx } from '../src/runner.js';
import { tmp, read, exists, tree, fakeCompiler } from './helpers.mjs';

const mk = (dir, o = {}) => { const logs = []; const h = new NodeHost({ root: dir, sink: (l, t) => logs.push(l + ': ' + t), ...o }); h.logs = logs; return h; };

test('creates files, never overwrites, never leaves the workspace', async () => {
  const d = tmp(), h = mk(d);
  assert.equal(await runText('create file a/b.fscss with "one"\ncreate file a/b.fscss with "two"', mkCtx(null), h), true);
  assert.equal(read(d, 'a/b.fscss'), 'one');
  for (const bad of ['../evil.fscss', 'a/../../evil.fscss']) {
    const h2 = mk(d);
    assert.equal(await runText(`create file ${bad} with "x"`, mkCtx(null), h2), false, bad);
    assert.match(h2.logs.join(), /leaves the workspace/);
  }
  assert.equal(exists(path.dirname(d), 'evil.fscss'), false);
  const h3 = mk(d);
  await runText('create file /abs/rooted.fscss with "x"', mkCtx(null), h3);
  assert.equal(exists(d, 'abs/rooted.fscss'), true, 'a leading slash means the workspace root');
});
test('dry run writes nothing but still tracks what it would create', async () => {
  const d = tmp(), h = mk(d, { dryRun: true });
  const ok = await runText('create file x/a.fscss with "1"\nopen file x/a.fscss\nadd snippet k "T" as "b"\nset entry x/a.fscss', mkCtx(null), h);
  assert.equal(ok, true); assert.deepEqual(tree(d), []);
  assert.equal(h.virtual.size >= 2, true);
});
test('snippets go to .vscode/xfcmd.code-snippets and can be removed', async () => {
  const d = tmp(), h = mk(d);
  await runText('add snippet card "Card" as ".card{\\n  x: ${1:y};\\n}"\nadd snippet two "Two" as "b"', mkCtx(null), h);
  const j = JSON.parse(read(d, '.vscode/xfcmd.code-snippets'));
  assert.deepEqual(j.card.body, ['.card{', '  x: ${1:y};', '}']); assert.equal(j.card.prefix, 'card'); assert.equal(j.card.scope, undefined);
  assert.equal(await h.removeSnippets(['card', 'two']), 2);
  assert.equal(exists(d, '.vscode/xfcmd.code-snippets'), false, 'empty snippet file is removed');
  const h2 = mk(d, { snippetScope: 'fscss' });
  await h2.addSnippet({ key: 'k', title: 't', desc: '', body: 'b' });
  assert.equal(JSON.parse(read(d, '.vscode/xfcmd.code-snippets')).k.scope, 'fscss');
});
test('set entry persists to .xfcmd/state.json and needs an existing file', async () => {
  const d = tmp(), h = mk(d);
  fs.writeFileSync(path.join(d, 'm.fscss'), '.m{}');
  assert.equal(await runText('set entry m.fscss', mkCtx(null), h), true);
  assert.equal(JSON.parse(read(d, '.xfcmd/state.json')).entry, 'm.fscss');
  assert.equal(await runText('set entry nope.fscss', mkCtx(null), mk(d)), false);
});
test('add import is idempotent', async () => {
  const d = tmp(), h = mk(d);
  fs.writeFileSync(path.join(d, 'm.fscss'), '.m{}\n');
  await runText('open file m.fscss\nadd import st-core@v2\nadd import st-core@v2', mkCtx(null), h);
  assert.equal(read(d, 'm.fscss'), '@import((*) from st-core@v2)\n.m{}\n');
  assert.ok(h.logs.some(l => /already imported/.test(l)));
});
test('compile: roots only, data URI imports reach the compiler, output in dist/', async () => {
  const d = tmp(), c = fakeCompiler(), h = mk(d, { compiler: c });
  fs.mkdirSync(path.join(d, 'lib'));
  fs.writeFileSync(path.join(d, 'a.fscss'), '@import((*) from ./lib/b.fscss)\n.a{}');
  fs.writeFileSync(path.join(d, 'lib/b.fscss'), '$c: red;');
  assert.equal(await runText('compile all', mkCtx(null), h), true);
  assert.deepEqual(tree(d).filter(f => f.startsWith('dist/')), ['dist/a.css']);
  assert.equal(c.seen.length, 1); assert.match(c.seen[0], /@import\(\(\*\) from data:text\/plain/);
});
test('compile without a compiler warns instead of failing', async () => {
  const d = tmp(), h = mk(d, { compiler: null });
  fs.writeFileSync(path.join(d, 'a.fscss'), '.a{}');
  h.compilerSpec = '/nonexistent/compiler.js';
  assert.equal(await runText('open file a.fscss\ncompile', mkCtx(null), h), true);
  assert.ok(h.logs.some(l => /no FSCSS compiler found/.test(l)));
});
test('compile errors are reported and counted', async () => {
  const d = tmp(), h = mk(d, { compiler: async () => { throw new Error('boom line 2'); } });
  fs.writeFileSync(path.join(d, 'a.fscss'), '.a{}');
  await runText('open file a.fscss\ncompile', mkCtx(null), h);
  assert.equal(h.errors, 1); assert.ok(h.logs.some(l => /a\.fscss: boom/.test(l)));
});
test('run command: ls, routes, deps, resolve, and refuses unsupported ones', async () => {
  const d = tmp(), h = mk(d);
  fs.writeFileSync(path.join(d, 'index.html'), '<a href="about.html">x</a><link rel="stylesheet" href="s.fscss">');
  fs.writeFileSync(path.join(d, 'about.html'), '<p/>'); fs.writeFileSync(path.join(d, 's.fscss'), '.s{}');
  assert.equal(await runText('run command "ls"\nrun command "routes"\nrun command "deps index.html"\nrun command "resolve index.html about"', mkCtx(null), h), true);
  const out = h.logs.join('\n');
  assert.match(out, /index\.html/); assert.match(out, /\/about\.html/); assert.match(out, /html\s+about\.html\s+->\s+about\.html/); assert.match(out, /about\.html$/m);
  assert.equal(await runText('run command "theme dark"', mkCtx(null), mk(d)), true);
});
