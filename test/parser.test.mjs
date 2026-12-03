import test from 'node:test';
import assert from 'node:assert/strict';
import { parse, tokenize, fill, cleanName, describe } from '../src/parser.js';
import { helperBody } from '../src/snippets.js';

test('tokenize handles quotes and escapes', () => {
  const t = tokenize('say "a \\"b\\" \\n c" ok');
  assert.equal(t[1].v, 'a "b" \n c'); assert.equal(t[1].q, true); assert.equal(t[2].q, false);
});
test('parse reads every sentence kind', () => {
  const p = parse(`# c
say "hi". 
warn "w"
toast "t" ok
add import st-core@v2
create file a/b.fscss with "x"
open file a/b.fscss
set entry a/b.fscss
compile all
preview
show terminal
add snippet k "Title" as "body \\n two"
add snippets for helpers
run command "ls"
wait 20 ms`);
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.steps.map(s => s.op), ['say', 'warn', 'toast', 'import', 'create', 'open', 'entry', 'compile', 'compile', 'show', 'snippet', 'snips', 'run', 'wait']);
  assert.equal(p.steps[10].body, 'body \n two');
});
test('create file blocks are dedented and keep braces and comments', () => {
  const p = parse('create file a.fscss with:\n  # not a comment\n  .a {\n    x: y;\n  }\nend\nsay "after"');
  assert.deepEqual(p.errors, []);
  assert.equal(p.steps[0].content, '# not a comment\n.a {\n  x: y;\n}\n');
  assert.equal(p.steps[1].op, 'say');
});
test('errors: unknown sentence and unterminated block carry line numbers', () => {
  let p = parse('say "ok"\nfrobnicate now');
  assert.deepEqual(p.errors, [{ line: 2, msg: 'Unknown sentence: frobnicate now' }]);
  p = parse('create file a.fscss with:\n  x');
  assert.equal(p.errors[0].line, 1); assert.match(p.errors[0].msg, /missing "end"/);
});
test('warnings: leaving the workspace, bad view, blocked command, long wait', () => {
  const w = parse('create file ../x.fscss with "a"\nshow nowhere\nrun command "rm -rf x"\nwait 99999 ms').warnings.map(x => x.msg);
  assert.equal(w.length, 4);
  assert.match(w[0], /leaves the workspace/); assert.match(w[1], /unknown view/); assert.match(w[2], /not an allowed command/); assert.match(w[3], /capped/);
});
test('too many sentences is an error', () => {
  const p = parse('say "x"\n'.repeat(201));
  assert.match(p.errors.at(-1).msg, /too long/);
});
test('fill only replaces known variables', () => {
  assert.equal(fill('{name} {x} .a{b} {_hidden}', { name: 'n', _hidden: 'h' }), 'n {x} .a{b} {_hidden}');
});
test('cleanName matches the IDE rules', () => {
  assert.equal(cleanName(' My File '), 'My-File.fscss');
  assert.equal(cleanName('/abs/x.css'), 'abs/x.css');
  assert.equal(cleanName('a//b.js'), 'a/b.js');
});
test('describe summarises a script', () => {
  const p = parse('create file {name}.fscss with "x"\nadd snippets for helpers\ncompile');
  assert.equal(describe(p.steps, { name: 'z' }), 'creates z.fscss; adds snippets; compiles');
});
test('helperBody builds snippet tab stops from signatures', () => {
  assert.equal(helperBody('st-root').body, '@st-root($0)');
  assert.equal(helperBody('siri-wave(st:.siri-wave)').body, '@siri-wave(${1:.siri-wave})');
  assert.equal(helperBody('siri-blob-variant(st, color)').body, '@siri-blob-variant(${1:st}, ${2:color})');
  assert.equal(helperBody('not valid!'), null);
});
