/* node-host.js
   Runs .xfcmd scripts against a real folder.
   - create file writes under the workspace root only (never overwrites, refuses ../ and absolute paths)
   - add snippet writes .vscode/xfcmd.code-snippets, which VS Code loads on its own
   - compile uses an installed FSCSS compiler (npm i fscss) and writes dist/<name>.css
   - --dry-run changes nothing and reports what would happen */
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createVFS } from './vfs.js';
import { cleanName } from './parser.js';

const SKIP = new Set(['node_modules', '.git', '.xfcmd', 'dist', '.vscode', '.idea']);
const TEXT = /\.(x?fscss|css|html|js|mjs|json|md|txt|svg|xfcmd)$/i;
const isF = n => /\.x?fscss$/i.test(n);
const posix = p => p.split(path.sep).join('/');

export class NodeHost {
  constructor({ root = process.cwd(), dryRun = false, sink, editor = '', compiler, snippetScope = '', onLibs } = {}) {
    this.root = path.resolve(root);
    this.dryRun = dryRun;
    this.sink = sink || ((level, text) => (level === 'out' ? console.log : console.error)(level === 'out' ? text : level + ': ' + text));
    this.editor = editor;
    this.compilerSpec = compiler;
    this.snippetScope = snippetScope;
    this.onLibs = onLibs;
    this.errors = 0;
    this.virtual = new Map();     // files a dry run pretends to have created
    this.active = null;
    this.state = null;
    this.created = [];
  }

  log(level, text) { if (level === 'error') this.errors++; this.sink(level, text); }
  toast(text) { this.log('out', text); }

  /* ---------- paths ---------- */
  rel(p) {
    const clean = String(p).replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean || clean.split('/').includes('..') || /^[a-z]:/i.test(clean)) throw new Error('path leaves the workspace: ' + p);
    return clean;
  }
  abs(p) {
    const a = path.resolve(this.root, this.rel(p));
    if (a !== this.root && !a.startsWith(this.root + path.sep)) throw new Error('path leaves the workspace: ' + p);
    return a;
  }
  async exists(p) {
    if (this.virtual.has(p)) return true;
    try { await fs.access(this.abs(p)); return true; } catch { return false; }
  }
  async read(p) { return this.virtual.has(p) ? this.virtual.get(p) : fs.readFile(this.abs(p), 'utf8'); }
  async write(p, text) {
    if (this.dryRun) { this.virtual.set(p, text); return; }
    const a = this.abs(p);
    await fs.mkdir(path.dirname(a), { recursive: true });
    await fs.writeFile(a, text);
  }
  async writeJson(p, obj) { await this.write(p, JSON.stringify(obj, null, 2) + '\n'); }
  async readJson(p, fallback) { try { return JSON.parse(await this.read(p)); } catch { return fallback; } }

  /* ---------- state: entry file and enabled packages ---------- */
  async loadState() {
    if (!this.state) this.state = await this.readJson('.xfcmd/state.json', {});
    this.state.packages ||= {};
    return this.state;
  }
  async saveState() { if (this.state && !this.dryRun) await this.writeJson('.xfcmd/state.json', this.state); }

  /* ---------- workspace scan, shared with the IDE file system module ---------- */
  async scan() {
    const files = {}; let n = 0;
    const walk = async dir => {
      for (const e of await fs.readdir(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (!SKIP.has(e.name)) await walk(p); }
        else if (TEXT.test(e.name)) {
          if ((await fs.stat(p)).size > 1e6) continue;
          if (++n > 3000) throw new Error('too many files to scan (3000)');
          files[posix(path.relative(this.root, p))] = await fs.readFile(p, 'utf8');
        }
      }
    };
    await walk(this.root);
    for (const [k, v] of this.virtual) files[k] = v;
    return files;
  }
  async vfs() {
    const st = await this.loadState();
    const S = { files: await this.scan(), settings: { entry: st.entry || '' }, css: {} };
    return { S, V: createVFS(S) };
  }

  /* ---------- host API used by the runner ---------- */
  async createFile(p, content) {
    this.rel(p);
    if (await this.exists(p)) return { path: p, kept: true };
    await this.write(p, content);
    this.created.push(p);
    return { path: p, kept: false };
  }
  async openFile(p) {
    p = this.rel(p);
    if (!(await this.exists(p))) throw new Error('no such file: ' + p);
    this.active = p;
    if (this.editor && !this.dryRun) {
      const [cmd, ...args] = this.editor.split(/\s+/);
      try { spawn(cmd, [...args, this.abs(p)], { stdio: 'ignore', detached: true, shell: process.platform === 'win32' }).on('error', () => {}).unref(); } catch { /* editor not available */ }
    }
  }
  async setEntry(p) {
    p = this.rel(p);
    if (!(await this.exists(p))) throw new Error('no such file: ' + p);
    (await this.loadState()).entry = p;
    await this.saveState();
  }
  async addImport(name) {
    const st = await this.loadState();
    const t = this.active && isF(this.active) ? this.active : st.entry;
    if (!t || !isF(t)) throw new Error('no FSCSS file to add the import to. Use open file or set entry first');
    const text = await this.read(t);
    if (new RegExp('from\\s+' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\)').test(text)) { this.log('warn', name + ' is already imported in ' + t); return; }
    await this.write(t, '@import((*) from ' + name + ')\n' + text);
    this.log('out', (this.dryRun ? '[dry-run] ' : '') + 'Added import ' + name + ' to ' + t);
  }

  /* ---------- snippets: VS Code reads .vscode/*.code-snippets without an extension ---------- */
  async addSnippet({ key, title, desc, body }) {
    const f = '.vscode/xfcmd.code-snippets', all = await this.readJson(f, {});
    all[key] = { prefix: key, body: String(body).split('\n'), description: title + (desc ? ' (' + desc + ')' : '') };
    if (this.snippetScope) all[key].scope = this.snippetScope;
    await this.writeJson(f, all);
  }
  async removeSnippets(keys) {
    const f = '.vscode/xfcmd.code-snippets', all = await this.readJson(f, null);
    if (!all) return 0;
    let n = 0; for (const k of keys) if (k in all) { delete all[k]; n++; }
    if (Object.keys(all).length) await this.writeJson(f, all);
    else if (!this.dryRun) await fs.rm(this.abs(f), { force: true });
    return n;
  }

  /* ---------- compile ---------- */
  async getCompiler() {
    if (this._c !== undefined) return this._c;
    const spec = this.compilerSpec;
    if (typeof spec === 'function') return this._c = { process: spec };
    if (spec && typeof spec === 'object' && typeof spec.process === 'function') return this._c = spec;
    const req = createRequire(path.join(this.root, 'noop.js'));
    const tries = spec ? [spec] : ['fscss/esm.min.js', 'fscss'];
    for (const s of tries) {
      try {
        const resolved = s.startsWith('.') || path.isAbsolute(s) ? path.resolve(this.root, s) : req.resolve(s);
        const m = await import(pathToFileURL(resolved).href), x = m.default || m;
        if (typeof x?.process === 'function') return this._c = x;
      } catch { /* try next */ }
    }
    return this._c = null;
  }
  async compile(mode) {
    const { S, V } = await this.vfs();
    let targets;
    if (mode === 'all') targets = V.roots();
    else { const t = this.active && isF(this.active) ? this.active : S.settings.entry; targets = t && isF(t) ? [t] : []; }
    if (mode === 'preview') this.log('out', 'preview is only in the IDE, compiling instead');
    if (!targets.length) { this.log('warn', 'nothing to compile. Use open file or set entry first'); return; }
    const c = await this.getCompiler();
    if (!c) { this.log('warn', 'no FSCSS compiler found, skipped compile. Install one with: npm i fscss'); return; }
    for (const t of targets) {
      const b = V.bundle(t);
      b.warnings.forEach(w => this.log('warn', t + ': ' + w));
      const t0 = Date.now();
      try {
        const css = (await c.process(b.text)) || '';
        const out = 'dist/' + t.replace(/\.x?fscss$/i, '') + '.css';
        await this.write(out, css);
        this.log('out', (this.dryRun ? '[dry-run] ' : '') + 'Compiled ' + t + ' -> ' + out + ' (' + css.length + ' bytes, ' + (Date.now() - t0) + ' ms)');
      } catch (e) { this.log('error', t + ': ' + (e && e.message || e)); }
    }
  }

  /* ---------- run command "..." ---------- */
  async runCommand(cmd) {
    const [w, ...a] = cmd.trim().split(/\s+/), c = w.toLowerCase();
    if (c === 'ls') { const f = await this.scan(); Object.keys(f).sort().forEach(n => this.log('out', n + '  ' + f[n].length + ' B')); return; }
    if (c === 'compile' || c === 'run') return this.compile('');
    if (c === 'all') return this.compile('all');
    if (c === 'preview') return this.compile('preview');
    if (c === 'open') return this.openFile(a[0] || '');
    if (c === 'new') { const n = cleanName(a[0] || ''); if (!n) throw new Error('Usage: new <file>'); const r = await this.createFile(n, ''); this.log('out', (r.kept ? 'Kept existing ' : 'Created ') + r.path); return; }
    if (c === 'routes') { const { V } = await this.vfs(); const r = V.routes(); r.length ? r.forEach(x => this.log('out', x.route.padEnd(22) + x.file)) : this.log('out', 'No html pages yet'); return; }
    if (c === 'deps') {
      const { S, V } = await this.vfs(), f = a[0] || this.active;
      if (!f || !(f in S.files)) throw new Error('Usage: deps <file>');
      const d = V.deps(f);
      d.length ? d.forEach(x => this.log('out', x.kind.padEnd(7) + x.ref + '  ->  ' + (x.to || (x.kind === 'remote' ? 'remote library' : 'not in workspace')))) : this.log('out', 'No references in ' + f);
      const by = V.refsTo(f); if (by.length) this.log('out', 'Referenced by: ' + by.join(', '));
      return;
    }
    if (c === 'resolve') { const { V } = await this.vfs(); this.log('out', V.resolve(a[0], a[1]) || 'not found'); return; }
    if (c === 'libs') { if (this.onLibs) return this.onLibs(a[0]); this.log('warn', 'libs is not available here'); return; }
    if (c === 'clear' || c === 'theme') return;   // editor-only commands
    throw new Error('"' + c + '" is not supported by the CLI');
  }
}
