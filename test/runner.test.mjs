import test from 'node:test';
import assert from 'node:assert/strict';
import { runText, mkCtx } from '../src/runner.js';

const memHost = (over = {}) => {
  const h = { logs: [], files: {}, snips: [], slept: [], log(l, t) { this.logs.push(l + ': ' + t); },
    async createFile(p, c) { if (p in this.files) return { path: p, kept: true }; this.files[p] = c; return { path: p, kept: false }; },
    addSnippet(s) { this.snips.push(s); }, sleep(ms) { this.slept.push(ms); }, ...over };
  return h;
};

test('create file sets {file}, never overwrites, and records created files', async () => {
  const h = memHost(), ctx = { ...mkCtx(null), _rec: { files: [], snips: [] } };
  h.files['keep.fscss'] = 'old';
  const ok = await runText('create file keep.fscss with "new"\ncreate file n.fscss with "x"\nsay "{file}"', ctx, h);
  assert.equal(ok, true); assert.equal(h.files['keep.fscss'], 'old');
  assert.deepEqual(ctx._rec.files, ['n.fscss']); assert.ok(h.logs.includes('out: n.fscss'));
});
test('snippets from helpers come from the package signatures', async () => {
  const h = memHost(), ctx = { ...mkCtx({ name: 'p', helperRaw: ['p-a(x:1)', 'p-b'] }), _rec: { files: [], snips: [] } };
  await runText('add snippets for helpers\nadd snippet k "T" as "b {name}"', ctx, h);
  assert.deepEqual(h.snips.map(s => s.key), ['p-a', 'p-b', 'k']);
  assert.equal(h.snips[0].body, '@p-a(${1:1})'); assert.equal(h.snips[2].body, 'b p');
  assert.deepEqual(ctx._rec.snips, ['p-a', 'p-b', 'k']);
});
test('blocked commands stop the script at that line', async () => {
  const h = memHost({ runCommand() { throw new Error('should not run'); } });
  const ok = await runText('say "a"\nrun command "rm x"\nsay "b"', mkCtx(null), h);
  assert.equal(ok, false); assert.ok(h.logs.some(l => /line 2: "rm" is not allowed/.test(l))); assert.ok(!h.logs.includes('out: b'));
});
test('a parse error runs nothing', async () => {
  const h = memHost();
  assert.equal(await runText('say "a"\nbad line', mkCtx(null), h), false);
  assert.ok(!h.logs.includes('out: a')); assert.ok(h.logs.some(l => /line 2/.test(l)));
});
test('unsupported host methods fail with a clear message', async () => {
  const h = memHost();
  assert.equal(await runText('compile', mkCtx(null), h), false);
  assert.ok(h.logs.some(l => /does not support: compile/.test(l)));
});
test('wait uses the host sleep, capped', async () => {
  const h = memHost();
  await runText('wait 50 ms\nwait 99999 ms', mkCtx(null), h);
  assert.deepEqual(h.slept, [50, 3000]);
});
test('dry run wording', async () => {
  const h = memHost({ dryRun: true });
  await runText('create file a.fscss with "x"', mkCtx(null), h);
  assert.ok(h.logs.includes('out: [dry-run] Would create a.fscss'));
});
