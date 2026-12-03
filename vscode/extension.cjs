'use strict';
/* xfcmd for VS Code.
   This file is CommonJS (.cjs) on purpose. The package root is "type": "module" for the CLI, but VS Code's
   extension host loads the entry point with require(), so a .cjs file is the safe choice.

   Everything real happens in the xfcmd CLI. By default the extension runs the CLI bundled in this package
   (VS Code's own Node via ELECTRON_RUN_AS_NODE), so nothing has to be installed. Set xfcmd.command to use
   your own install instead. Arguments are always passed as an array, never through a shell string. */
const vscode = require('vscode');
const cp = require('node:child_process');
const path = require('node:path');

const CLI = path.join(__dirname, '..', 'bin', 'xfcmd.js');
let diagnostics, channel, warnedMissing = false;
const timers = new Map();

const config = () => vscode.workspace.getConfiguration('xfcmd');
const extraArgs = () => (config().get('extraArgs') || []).filter(a => typeof a === 'string');
const trusted = () => vscode.workspace.isTrusted !== false;

/* split a command line into words, honouring "double" and 'single' quotes and \ escapes inside double quotes */
function splitCommand(s) {
  const out = []; let cur = '', quote = null, has = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (quote === '"' && c === '\\' && (s[i + 1] === '"' || s[i + 1] === '\\')) cur += s[++i];
      else cur += c;
    } else if (c === '"' || c === "'") { quote = c; has = true; }
    else if (/\s/.test(c)) { if (cur || has) out.push(cur); cur = ''; has = false; }
    else cur += c;
  }
  if (cur || has) out.push(cur);
  return out;
}
const winQuote = a => /^[\w@%+=:,./\\-]+$/.test(a) ? a : '"' + String(a).replace(/"/g, '\\"') + '"';

/* how to start the CLI for a list of arguments */
function launcher(args, { platform = process.platform, setting = config().get('command') } = {}) {
  const custom = String(setting || '').trim();
  if (!custom) return { command: process.execPath, args: [CLI, ...args], options: { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }, bundled: true };
  const [cmd, ...pre] = splitCommand(custom);
  if (platform === 'win32') return { command: [cmd, ...pre, ...args].map(winQuote).join(' '), args: [], options: { shell: true }, bundled: false };
  return { command: cmd, args: [...pre, ...args], options: {}, bundled: false };
}

/* run the CLI and collect its output. input goes to stdin. onOut and onErr stream chunks. */
function runCli(args, { cwd, input, onOut, onErr } = {}) {
  return new Promise(resolve => {
    const l = launcher(args);
    let out = '', err = '', child, done = false;
    const finish = r => { if (!done) { done = true; resolve(r); } };
    try { child = cp.spawn(l.command, l.args, { cwd, ...l.options }); }
    catch (e) { return finish({ code: -1, out, err: String(e), missing: true }); }
    child.stdout.on('data', d => { out += d; if (onOut) onOut(String(d)); });
    child.stderr.on('data', d => { err += d; if (onErr) onErr(String(d)); });
    child.on('error', e => finish({ code: -1, out, err: String(e), missing: e.code === 'ENOENT' }));
    child.on('close', code => finish({ code, out, err }));
    if (child.stdin) { child.stdin.on('error', () => {}); if (input != null) child.stdin.write(input); child.stdin.end(); }
  });
}

/* run in the workspace folder, or beside the file. Never in an unknown folder. */
const cwdOf = doc => (doc && vscode.workspace.getWorkspaceFolder && vscode.workspace.getWorkspaceFolder(doc.uri))?.uri.fsPath
  || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
  || (doc && doc.fileName ? path.dirname(doc.fileName) : undefined);

function warnMissing() {
  if (warnedMissing) return;
  warnedMissing = true;
  vscode.window.showWarningMessage('xfcmd could not start the command set in xfcmd.command. Check the setting, or clear it to use the bundled CLI.');
}

function toDiagnostics(doc, list) {
  return list.map(d => {
    const i = Math.max(0, Math.min((d.line || 1) - 1, doc.lineCount - 1));
    const len = doc.lineAt(i).text.length;
    const x = new vscode.Diagnostic(new vscode.Range(i, 0, i, len), d.message,
      d.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
    x.source = 'xfcmd';
    return x;
  });
}

/* checking only parses text, so it is safe in untrusted workspaces */
async function lint(doc) {
  if (!doc || doc.languageId !== 'xfcmd') return;
  const r = await runCli(['check', '-', '--json', '--name', doc.fileName], { cwd: cwdOf(doc), input: doc.getText() });
  if (r.missing) return warnMissing();
  let list = [];
  try { list = JSON.parse(r.out || '[]'); } catch { return; }
  diagnostics.set(doc.uri, toDiagnostics(doc, list));
}

function lintSoon(doc) {
  if (!config().get('checkOnType')) return;
  const k = doc.uri.toString();
  clearTimeout(timers.get(k));
  timers.set(k, setTimeout(() => lint(doc), 350));
}

/* run the CLI and stream everything into the xfcmd output channel */
async function runInChannel(args, doc) {
  if (!trusted()) { vscode.window.showWarningMessage('xfcmd does not run scripts in untrusted workspaces. Trust this workspace to run them.'); return null; }
  channel.show(true);
  channel.appendLine('$ xfcmd ' + args.join(' '));
  const r = await runCli(args, { cwd: cwdOf(doc), onOut: s => channel.append(s), onErr: s => channel.append(s) });
  if (r.missing) { warnMissing(); return r; }
  channel.appendLine(r.code === 0 ? '[xfcmd finished]' : '[xfcmd failed, exit code ' + r.code + ']');
  if (r.code === 0) vscode.window.showInformationMessage('xfcmd finished.');
  else vscode.window.showErrorMessage('xfcmd failed (exit code ' + r.code + '). See the xfcmd output.');
  return r;
}

async function runFile(dry) {
  const ed = vscode.window.activeTextEditor;
  if (!ed || ed.document.languageId !== 'xfcmd') return vscode.window.showInformationMessage('Open an .xfcmd file first.');
  if (ed.document.isDirty) await ed.document.save();
  return runInChannel(['run', ed.document.fileName, ...(dry ? ['--dry-run'] : []), ...extraArgs()], ed.document);
}

async function runRegistryCommand() {
  if (!trusted()) return vscode.window.showWarningMessage('xfcmd does not run scripts in untrusted workspaces. Trust this workspace to run them.');
  const doc = vscode.window.activeTextEditor?.document;
  const r = await runCli(['list', '--json', ...extraArgs()], { cwd: cwdOf(doc) });
  if (r.missing) return warnMissing();
  if (r.code !== 0) return vscode.window.showErrorMessage('xfcmd list failed: ' + (r.err || r.out).trim().split('\n').pop());
  let j; try { j = JSON.parse(r.out); } catch { return vscode.window.showErrorMessage('xfcmd list returned unreadable output.'); }
  const items = Object.entries(j.commands || {}).map(([name, c]) => ({ label: name, description: c.about || c.script }));
  const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Run an xfcmd command' });
  if (!pick) return;
  return runInChannel(['run', pick.label, ...extraArgs()], doc);
}

function activate(context) {
  diagnostics = vscode.languages.createDiagnosticCollection('xfcmd');
  channel = vscode.window.createOutputChannel('xfcmd');
  const sub = d => context.subscriptions.push(d);
  sub(diagnostics); sub(channel);
  sub(vscode.commands.registerCommand('xfcmd.runFile', () => runFile(false)));
  sub(vscode.commands.registerCommand('xfcmd.dryRunFile', () => runFile(true)));
  sub(vscode.commands.registerCommand('xfcmd.checkFile', async () => {
    await lint(vscode.window.activeTextEditor?.document);
    vscode.commands.executeCommand('workbench.actions.view.problems');
  }));
  sub(vscode.commands.registerCommand('xfcmd.runRegistryCommand', runRegistryCommand));
  sub(vscode.workspace.onDidOpenTextDocument(lint));
  sub(vscode.workspace.onDidSaveTextDocument(lint));
  sub(vscode.workspace.onDidChangeTextDocument(e => lintSoon(e.document)));
  sub(vscode.workspace.onDidCloseTextDocument(d => {
    clearTimeout(timers.get(d.uri.toString())); timers.delete(d.uri.toString()); diagnostics.delete(d.uri);
  }));
  vscode.workspace.textDocuments.forEach(lint);
}

function deactivate() { for (const t of timers.values()) clearTimeout(t); timers.clear(); }

module.exports = { activate, deactivate, toDiagnostics, runCli, splitCommand, launcher };
