'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const ROOT = path.resolve(__dirname, '../..');
const REG = path.join(ROOT, 'test/fixtures/registry');

/* ---- a fake of the vscode API. The CLI behind it is the real one. ---- */
const settings = { command: '', checkOnType: true, extraArgs: [] };
const reg = { commands: {}, handlers: {} }, shown = { warn: [], info: [], error: [] };
const state = { ws: os.tmpdir(), trusted: true, active: null };
const channels = [];
const fake = {
  Diagnostic: class { constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; } },
  Range: class { constructor(a, b, c, d) { this.start = { line: a, character: b }; this.end = { line: c, character: d }; } },
  DiagnosticSeverity: { Error: 0, Warning: 1 },
  languages: { createDiagnosticCollection: () => { const m = new Map(); const c = { set: (u, d) => m.set(u.toString(), d), delete: u => m.delete(u.toString()), get: u => m.get(u.toString()), dispose() {} }; fake._diag = c; return c; } },
  commands: { registerCommand: (id, fn) => { reg.commands[id] = fn; return { dispose() {} }; }, executeCommand: async () => {} },
  workspace: {
    getConfiguration: () => ({ get: k => settings[k] }),
    get isTrusted() { return state.trusted; },
    get workspaceFolders() { return [{ uri: { fsPath: state.ws } }]; },
    getWorkspaceFolder: () => ({ uri: { fsPath: state.ws } }), textDocuments: [],
    onDidOpenTextDocument: f => { reg.handlers.open = f; return { dispose() {} }; }, onDidSaveTextDocument: f => { reg.handlers.save = f; return { dispose() {} }; },
    onDidChangeTextDocument: f => { reg.handlers.change = f; return { dispose() {} }; }, onDidCloseTextDocument: f => { reg.handlers.close = f; return { dispose() {} }; }
  },
  window: {
    get activeTextEditor() { return state.active; },
    showWarningMessage: m => shown.warn.push(m), showInformationMessage: m => shown.info.push(m), showErrorMessage: m => shown.error.push(m),
    showQuickPick: async items => items[0],
    createOutputChannel: () => { const c = { text: '', append(s) { this.text += s; }, appendLine(s) { this.text += s + '\n'; }, show() {}, clear() {}, dispose() {} }; channels.push(c); return c; }
  }
};
const orig = Module._resolveFilename;
Module._resolveFilename = function (req, ...a) { return req === 'vscode' ? 'vscode' : orig.call(this, req, ...a); };
require.cache['vscode'] = { id: 'vscode', filename: 'vscode', loaded: true, exports: fake };
const ext = require('../../vscode/extension.cjs');
ext.activate({ subscriptions: [] });

const doc = (text, name) => ({
  languageId: 'xfcmd', fileName: name, uri: { toString: () => 'file://' + name, fsPath: name }, isDirty: false, save: async () => {},
  getText: () => text, lineCount: text.split('\n').length, lineAt: i => ({ text: text.split('\n')[i] })
});
const ws = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xfcmd-ws-'));
const out = () => channels[0].text;
const reset = () => { channels[0].text = ''; shown.warn.length = shown.info.length = shown.error.length = 0; settings.command = ''; settings.extraArgs = []; state.trusted = true; };

/* ---- manifest and wiring ---- */
test('the extension entry is CommonJS even though the package is ESM', () => {
  const m = require('../../package.json');
  assert.equal(m.type, 'module'); assert.equal(m.main, './vscode/extension.cjs');
  assert.ok(fs.existsSync(path.join(ROOT, m.main)));
});
test('every command in the manifest is registered, and every path in contributes exists', () => {
  const m = require('../../package.json');
  assert.deepEqual(Object.keys(reg.commands).sort(), m.contributes.commands.map(c => c.command).sort());
  for (const f of [m.contributes.grammars[0].path, m.contributes.snippets[0].path, m.contributes.languages[0].configuration, m.icon]) assert.ok(fs.existsSync(path.join(ROOT, f)), f);
  for (const menu of Object.values(m.contributes.menus)) for (const i of menu) assert.ok(reg.commands[i.command], i.command);
});
test('settings that choose what gets executed cannot be set by a workspace', () => {
  const p = require('../../package.json').contributes.configuration.properties;
  assert.equal(p['xfcmd.command'].scope, 'machine'); assert.equal(p['xfcmd.extraArgs'].scope, 'machine');
  assert.equal(require('../../package.json').capabilities.untrustedWorkspaces.supported, 'limited');
});

/* ---- command line handling ---- */
test('splitCommand honours quotes', () => {
  assert.deepEqual(ext.splitCommand('npx xfcmd'), ['npx', 'xfcmd']);
  assert.deepEqual(ext.splitCommand('"C:\\Program Files\\node\\node.exe" cli.js'), ['C:\\Program Files\\node\\node.exe', 'cli.js']);
  assert.deepEqual(ext.splitCommand("node '/my dir/cli.js'  --x"), ['node', '/my dir/cli.js', '--x']);
  assert.deepEqual(ext.splitCommand('a "b \\"c\\" d"'), ['a', 'b "c" d']);
  assert.deepEqual(ext.splitCommand(''), []);
});
test('launcher: bundled by default, array arguments, quoted for the Windows shell', () => {
  const b = ext.launcher(['run', 'a b.xfcmd'], { setting: '' });
  assert.equal(b.bundled, true); assert.equal(b.command, process.execPath); assert.equal(b.args.at(-2), 'run'); assert.equal(b.args.at(-1), 'a b.xfcmd');
  assert.equal(b.options.env.ELECTRON_RUN_AS_NODE, '1'); assert.ok(b.args[0].endsWith(path.join('bin', 'xfcmd.js')));
  const c = ext.launcher(['run', 'a b.xfcmd'], { setting: 'npx xfcmd', platform: 'linux' });
  assert.deepEqual([c.command, c.args], ['npx', ['xfcmd', 'run', 'a b.xfcmd']]);
  const w = ext.launcher(['run', 'a b.xfcmd'], { setting: 'npx xfcmd', platform: 'win32' });
  assert.equal(w.command, 'npx xfcmd run "a b.xfcmd"'); assert.equal(w.options.shell, true);
});

/* ---- diagnostics from the real CLI ---- */
test('diagnostics come from the CLI and use the unsaved buffer', async () => {
  reset();
  const d = doc('say "ok"\nfrobnicate now\nshow nowhere', path.join(state.ws, 't.xfcmd'));
  await reg.handlers.save(d);
  const got = fake._diag.get(d.uri);
  assert.deepEqual(got.map(x => [x.range.start.line, x.severity, x.source]), [[1, 0, 'xfcmd'], [2, 1, 'xfcmd']]);
  assert.match(got[0].message, /Unknown sentence: frobnicate now/);
  assert.equal(got[0].range.end.character, 'frobnicate now'.length);
  await reg.handlers.save(doc('say "fine"', d.fileName));
  assert.deepEqual(fake._diag.get(d.uri), [], 'a fixed script clears its problems');
  reg.handlers.close(d); assert.equal(fake._diag.get(d.uri), undefined);
});
test('non xfcmd documents are ignored', async () => {
  const d = Object.assign(doc('x', '/tmp/a.txt'), { languageId: 'plaintext' });
  await reg.handlers.save(d); assert.equal(fake._diag.get(d.uri), undefined);
});
test('a custom command that does not exist warns once and never throws', async () => {
  reset(); settings.command = 'definitely-not-installed-xfcmd';
  await reg.handlers.save(doc('say "x"', '/tmp/a.xfcmd')); await reg.handlers.save(doc('say "y"', '/tmp/b.xfcmd'));
  assert.equal(shown.warn.length, 1); assert.match(shown.warn[0], /xfcmd\.command/);
});

/* ---- running scripts: the real CLI creates real files ---- */
test('run creates files in the workspace and streams output to the channel', async () => {
  reset(); state.ws = ws();
  const f = path.join(state.ws, 's.xfcmd');
  fs.writeFileSync(f, 'create file out/a.fscss with ".a{}"\nsay "done"');
  state.active = { document: doc(fs.readFileSync(f, 'utf8'), f) };
  await reg.commands['xfcmd.runFile']();
  assert.equal(fs.readFileSync(path.join(state.ws, 'out/a.fscss'), 'utf8'), '.a{}');
  assert.match(out(), /Created out\/a\.fscss/); assert.match(out(), /\[xfcmd finished\]/); assert.deepEqual(shown.info, ['xfcmd finished.']);
});
test('dry run changes nothing', async () => {
  reset(); state.ws = ws();
  const f = path.join(state.ws, 's.xfcmd'); fs.writeFileSync(f, 'create file out/a.fscss with "x"');
  state.active = { document: doc(fs.readFileSync(f, 'utf8'), f) };
  await reg.commands['xfcmd.dryRunFile']();
  assert.equal(fs.existsSync(path.join(state.ws, 'out')), false); assert.match(out(), /\[dry-run\]/);
});
test('file names with spaces and quotes survive, because nothing goes through a shell', async () => {
  reset(); state.ws = ws();
  const f = path.join(state.ws, `my "odd" $name; script.xfcmd`); fs.writeFileSync(f, 'create file ok.fscss with "x"');
  state.active = { document: doc('', f) };
  await reg.commands['xfcmd.runFile']();
  assert.ok(fs.existsSync(path.join(state.ws, 'ok.fscss')));
});
test('a failing script reports the exit code', async () => {
  reset(); state.ws = ws();
  const f = path.join(state.ws, 'bad.xfcmd'); fs.writeFileSync(f, 'say "a"\nfrob');
  state.active = { document: doc('', f) };
  await reg.commands['xfcmd.runFile']();
  assert.match(out(), /\[xfcmd failed, exit code 1\]/); assert.match(shown.error[0], /exit code 1/);
});
test('untrusted workspaces never run scripts', async () => {
  reset(); state.ws = ws(); state.trusted = false;
  const f = path.join(state.ws, 's.xfcmd'); fs.writeFileSync(f, 'create file out/a.fscss with "x"');
  state.active = { document: doc('', f) };
  await reg.commands['xfcmd.runFile'](); await reg.commands['xfcmd.runRegistryCommand']();
  assert.equal(fs.existsSync(path.join(state.ws, 'out')), false); assert.equal(shown.warn.length, 2); assert.match(shown.warn[0], /untrusted/);
});
test('run does nothing outside an xfcmd file', async () => {
  reset(); state.active = { document: Object.assign(doc('x', '/tmp/a.txt'), { languageId: 'plaintext' }) };
  await reg.commands['xfcmd.runFile'](); assert.match(shown.info.at(-1), /Open an \.xfcmd file/);
});
test('registry commands are listed by the CLI and run in the workspace', async () => {
  reset(); state.ws = ws(); settings.extraArgs = ['--registry', REG];
  state.active = { document: doc('say "x"', path.join(state.ws, 'x.xfcmd')) };
  await reg.commands['xfcmd.runRegistryCommand']();       // the fake picker chooses the first command
  assert.match(out(), /\$ xfcmd run hello --registry/); assert.match(out(), /\[xfcmd finished\]/);
});

/* ---- grammar: every regex compiles and matches what it should ---- */
const g = require('../../vscode/syntaxes/xfcmd.tmLanguage.json');
const rx = s => new RegExp(s.replace(/^\(\?i\)/, ''), /^\(\?i\)/.test(s) ? 'i' : '');
const walk = (o, f) => { if (Array.isArray(o)) o.forEach(x => walk(x, f)); else if (o && typeof o === 'object') { f(o); Object.values(o).forEach(x => walk(x, f)); } };
test('grammar: all regexes are valid', () => {
  let n = 0; walk(g, o => { for (const k of ['match', 'begin', 'end']) if (typeof o[k] === 'string') { rx(o[k]); n++; } });
  assert.ok(n > 20, 'checked ' + n);
});
test('grammar: verbs, unknown sentences, blocks, strings and variables', () => {
  const top = g.patterns, by = name => top.find(p => p.name === name);
  assert.ok(rx(by('comment.line.xfcmd').match).test('  # note') && rx(by('comment.line.xfcmd').match).test('// note'));
  assert.ok(rx(by('keyword.control.xfcmd').match).test('  SAY "x"'));
  const bad = rx(by('invalid.illegal.unknown-sentence.xfcmd').match);
  assert.ok(bad.test('frobnicate now') && bad.test('end') && !bad.test('say "x"') && !bad.test('compile all'));
  const begins = top.filter(p => p.begin).map(p => [p.contentName, rx(p.begin), rx(p.end)]);
  const which = line => begins.filter(([, b]) => b.test(line)).map(([n]) => n);
  assert.deepEqual(which('create file a/b.fscss with:'), ['meta.embedded.block.fscss.xfcmd']);
  assert.deepEqual(which('create file a.css with:'), ['meta.embedded.block.css.xfcmd']);
  assert.deepEqual(which('create file a.html with:'), ['meta.embedded.block.html.xfcmd']);
  assert.deepEqual(which('create file a.js with'), ['meta.embedded.block.js.xfcmd']);
  assert.deepEqual(which('create file a.txt with:'), ['meta.embedded.block.text.xfcmd']);
  assert.deepEqual(which('create file a.fscss with "inline"'), []);
  assert.deepEqual(which('create file a.txt with'), ['meta.embedded.block.text.xfcmd']);
  assert.deepEqual(which('create file a.md with:'), ['meta.embedded.block.markdown.xfcmd']);
  assert.deepEqual(which('create file a.json with:'), ['meta.embedded.block.json.xfcmd']);
  assert.ok(begins.every(([, , e]) => e.test('  end') && !e.test('  endx')));
  assert.ok(rx(g.repository.vars.match).test('{name}') && !rx(g.repository.vars.match).test('{other}'));
});
