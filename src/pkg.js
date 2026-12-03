/* pkg.js
   Load, check and find scripts for FSCSS component packages.
   Works anywhere fetch exists (Node 18+, browsers). Registry source and fetch are injected. */
import { parse } from './parser.js';

export const LIBS_URL = 'https://raw.githubusercontent.com/fscss-ttr/FSCSS/refs/heads/main/assets/scripts/libs.json';
export const REG_BASE = 'https://raw.githubusercontent.com/fscss-ttr/FSCSS/refs/heads/main/xfcmds/';
const FALLBACK_REMOTES = ['https://github.com/fscss-ttr/st-core.fscss', 'https://github.com/Figsh/Circle-progress.fscss', 'https://github.com/Figsh/counterx.fscss'];
export const DEFAULT_ENABLE = 'say "Enabling {name}@{version} by {author}"\nadd snippets for helpers\nsay "Import it with: @import((*) from {import})"\n';

const bytes = n => n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB';
const reEsc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* ---------- tiny semver: ^ ~ >= <= > < =, || ---------- */
const pv = s => String(s).replace(/^[^\d]*/, '').split('.').map(n => parseInt(n) || 0);
const cmp = (a, b) => { a = pv(a); b = pv(b); for (let i = 0; i < 3; i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) return d; } return 0; };
export function satisfies(v, range) {
  range = String(range || '').trim();
  if (!range || range === '*') return true;
  return range.split('||').some(part => part.trim().split(/\s+/).every(c => {
    const m = c.match(/^(>=|<=|>|<|\^|~|=)?v?(\d[\w.\-]*)$/);
    if (!m) return true;
    const op = m[1] || '=', r = m[2], rv = pv(r);
    if (op === '^') { const hi = rv[0] > 0 ? [rv[0] + 1, 0, 0] : rv[1] > 0 ? [0, rv[1] + 1, 0] : [0, 0, rv[2] + 1]; return cmp(v, r) >= 0 && cmp(v, hi.join('.')) < 0; }
    if (op === '~') return cmp(v, r) >= 0 && cmp(v, [rv[0], rv[1] + 1, 0].join('.')) < 0;
    const d = cmp(v, r);
    return op === '>=' ? d >= 0 : op === '<=' ? d <= 0 : op === '>' ? d > 0 : op === '<' ? d < 0 : d === 0;
  }));
}

export const parseGH = u => {
  const m = String(u).trim().match(/github\.com\/([^\/]+)\/([^\/\s]+?)(?:\.git)?\/?$/i);
  return m ? { owner: m[1], repo: m[2] } : null;
};

/* ---------- registries ---------- */
export function createRemoteRegistry(fetchImpl = globalThis.fetch, base = REG_BASE) {
  base = base.endsWith('/') ? base : base + '/';
  const get = async f => { try { const r = await fetchImpl(base + f); return r.ok ? await r.text() : null; } catch { return null; } };
  return { kind: 'remote', base, async json() { const t = await get('cmd.json'); try { return t ? JSON.parse(t) : null; } catch { return null; } }, script: get };
}
export async function createDirRegistry(dir) {
  const fs = await import('node:fs/promises'), path = await import('node:path');
  const get = async f => { try { return await fs.readFile(path.join(dir, f), 'utf8'); } catch { return null; } };
  return { kind: 'dir', base: dir, async json() { const t = await get('cmd.json'); try { return t ? JSON.parse(t) : null; } catch { return null; } }, script: get };
}

/* ---------- package.json normalizer ---------- */
export function norm(v) {
  const k = v.pkg, f = k.file || {}, u = f.usage || {};
  const str = x => typeof x === 'string' ? x : x?.name || x?.url || '';
  const mods = [...(Array.isArray(f.modules) ? f.modules : [])];
  if (f.remote && !mods.includes(f.remote)) mods.push(f.remote);
  const raw = Array.isArray(u.helpers) ? u.helpers.map(String) : [];
  const main = f.remote || mods[0] || '';
  return {
    name: k.name || v.repo, version: String(k.version ?? '?'), description: k.description || '', author: str(k.author) || v.owner,
    license: k.license || 'unknown', repo: str(k.repository) || v.repoUrl, bugs: str(k.bugs),
    keywords: Array.isArray(k.keywords) ? k.keywords : [], extension: k.extension || '', fscssRange: k.fscss_version || '',
    blocked: Array.isArray(k.blocked_methods) ? k.blocked_methods : [], directive: u.directive || '',
    helperRaw: raw, helpers: raw.map(h => h.split('(')[0].trim()), modules: mods, main,
    imp: main ? main.split('/').pop().replace(/\.x?fscss$/, '') : (k.name || v.repo), xfcmd: k.xfcmd || f.xfcmd || null
  };
}
const helperFound = (src, h) => new RegExp('@define\\s+' + reEsc(h) + '(?![\\w-])').test(src) || new RegExp('(^|[^\\w-])' + reEsc(h) + '\\s*\\(').test(src);

export class PkgClient {
  constructor({ fetch = globalThis.fetch, registry, fscssVersion = '1.2.6' } = {}) {
    this.fetch = fetch; this.fscssVersion = fscssVersion;
    this.registry = registry || createRemoteRegistry(fetch);
    this.pkgCache = new Map(); this.modCache = new Map(); this.regCache = null;
  }

  async getRegistryJson(force) {
    if (this.regCache && !force) return this.regCache;
    return this.regCache = (await this.registry.json()) || { commands: {}, packages: {}, _missing: true };
  }

  async fetchPkg(repoUrl) {
    if (this.pkgCache.has(repoUrl)) return this.pkgCache.get(repoUrl);
    const p = parseGH(repoUrl);
    if (!p) throw new Error('Not a GitHub repo URL: ' + repoUrl);
    for (const br of ['main', 'master']) {
      const base = `https://raw.githubusercontent.com/${p.owner}/${p.repo}/${br}/`;
      let r; try { r = await this.fetch(base + 'package.json'); } catch (e) { throw new Error('Network error: ' + e.message); }
      if (!r.ok) continue;
      let pkg; try { pkg = await r.json(); } catch { throw new Error('package.json is not valid JSON'); }
      const v = { repoUrl, owner: p.owner, repo: p.repo, branch: br, base, pkg };
      this.pkgCache.set(repoUrl, v); return v;
    }
    throw new Error('No package.json found on main or master of ' + repoUrl);
  }

  async loadModule(v, path) {
    const url = v.base + encodeURI(String(path).replace(/^\.\//, ''));
    if (this.modCache.has(url)) return this.modCache.get(url);
    const t0 = Date.now(), res = { url, path, ok: false };
    try { const r = await this.fetch(url); res.status = r.status; if (r.ok) { res.text = await r.text(); res.ok = true; res.size = Buffer.byteLength ? Buffer.byteLength(res.text) : res.text.length; } }
    catch (e) { res.err = e.message; }
    res.ms = Date.now() - t0; this.modCache.set(url, res); return res;
  }

  /** list every component in the public libs.json. cache = { get(), set(obj) } is optional. */
  async loadLibs({ cache, force = false, ttl = 18e5 } = {}) {
    const c = !force && cache?.get?.();
    if (c && Date.now() - c.t < ttl) return c.list;
    let remotes = FALLBACK_REMOTES;
    try { const r = await this.fetch(LIBS_URL); if (r.ok) { const j = await r.json(); if (Array.isArray(j.remotes) && j.remotes.length) remotes = j.remotes; } } catch { /* use fallback */ }
    const list = await Promise.all(remotes.map(async u => {
      const stub = { repoUrl: u, repo: parseGH(u)?.repo || u, name: parseGH(u)?.repo || u, description: '', version: null, author: null, keywords: [] };
      try { const i = norm(await this.fetchPkg(u)); return { ...stub, name: i.name, version: i.version, description: i.description, author: i.author, keywords: i.keywords, imp: i.imp }; }
      catch { return stub; }
    }));
    cache?.set?.({ t: Date.now(), list });
    return list;
  }

  /** name, name@v2, owner/repo or a github url -> repo url, or null. fscss: names are built in. */
  resolve(q, libs = []) {
    q = String(q).trim();
    if (/^fscss:/i.test(q)) return { builtin: q };
    if (/github\.com\//i.test(q)) return { repoUrl: q };
    if (/^[\w.-]+\/[\w.-]+$/.test(q)) return { repoUrl: 'https://github.com/' + q };
    const key = q.replace(/@.*$/, '').toLowerCase().replace(/\.fscss$/, '');
    const l = libs.find(x => [x.name, x.repo].some(n => String(n || '').toLowerCase().replace(/\.fscss$/, '') === key));
    return l ? { repoUrl: l.repoUrl } : null;
  }

  /** package script: package.json "xfcmd" field, then the registry, then (enable only) a default */
  async findScript(info, v, trigger) {
    if (info.xfcmd) {
      const rel = typeof info.xfcmd === 'string' ? (trigger === 'enable' ? info.xfcmd : null) : info.xfcmd[trigger];
      if (rel) {
        try { const r = await this.fetch(v.base + encodeURI(String(rel).replace(/^\.\//, ''))); if (r.ok) return { text: await r.text(), from: 'package.json' }; } catch { /* next */ }
      }
    }
    const e = (await this.getRegistryJson()).packages?.[info.name];
    if (e?.[trigger]) { const t = await this.registry.script(e[trigger]); if (t != null) return { text: t, from: 'xfcmds/' + e[trigger] }; }
    return trigger === 'enable' ? { text: DEFAULT_ENABLE, from: 'built-in default' } : null;
  }

  /** load and check a package. Throws when it cannot be found. */
  async inspect(q, libs = []) {
    const r = this.resolve(q, libs);
    if (!r) throw new Error('No component named "' + q + '". Run: xfcmd libs');
    if (r.builtin) return { builtin: r.builtin };
    const v = await this.fetchPkg(r.repoUrl), info = norm(v), checks = [], add = (lvl, msg) => checks.push({ lvl, msg });
    v.pkg.name ? add('ok', 'name: ' + info.name) : add('warn', 'package.json has no "name", using the repo name');
    v.pkg.version != null ? add('ok', 'version: ' + info.version) : add('warn', 'package.json has no "version"');
    if (!info.description) add('warn', 'no description');
    info.extension === 'fscss' ? add('ok', 'extension: fscss') : add('warn', 'extension should be "fscss"' + (info.extension ? ', found "' + info.extension + '"' : ''));
    const cv = this.fscssVersion;
    if (info.fscssRange) satisfies(cv, info.fscssRange) ? add('ok', 'needs fscss ' + info.fscssRange + ', compiler is ' + cv) : add('warn', 'needs fscss ' + info.fscssRange + ' but the compiler is ' + cv);
    else add('warn', 'no fscss_version range');
    if (info.directive) {
      const pre = info.directive.replace('*', ''), bad = info.helpers.filter(h => !h.startsWith(pre));
      bad.length ? add('warn', 'helpers outside directive ' + info.directive + ': ' + bad.join(', ')) : add('ok', 'directive ' + info.directive + ' matches all helpers');
    }
    if (!info.modules.length) add('fail', 'file.modules and file.remote are missing');
    const mods = [];
    for (const p of info.modules) {
      const m = await this.loadModule(v, p); mods.push(m);
      m.ok ? add('ok', 'module ' + p + ': ' + bytes(m.size) + ' in ' + m.ms + ' ms') : add('fail', 'module ' + p + ': ' + (m.status ? 'HTTP ' + m.status : m.err));
    }
    const src = mods.filter(m => m.ok).map(m => m.text).join('\n');
    if (src && info.helpers.length) {
      const miss = info.helpers.filter(h => !helperFound(src, h));
      miss.length ? add('warn', 'helpers not found in modules: ' + miss.join(', ')) : add('ok', 'all ' + info.helpers.length + ' helpers found in modules');
    } else if (!info.helpers.length) add('warn', 'no helpers listed in file.usage.helpers');
    const used = src ? info.blocked.filter(b => new RegExp('(^|[^\\w-])' + reEsc(b) + '\\s*\\(').test(src)) : [];
    if (used.length) add('warn', 'modules use blocked methods: ' + used.join(', '));
    const sc = await this.findScript(info, v, 'enable'), ps = parse(sc.text);
    ps.errors.forEach(e => add('fail', 'xfcmd (' + sc.from + ') line ' + e.line + ': ' + e.msg));
    if (!ps.errors.length) add('ok', 'xfcmd from ' + sc.from + ': ' + ps.steps.length + ' sentences');
    return { v, info, checks, steps: ps.steps, from: sc.from, failed: checks.some(c => c.lvl === 'fail') };
  }
}

/** a printable report: [{ level: 'out'|'warn'|'error', text }] */
export function reportLines(d) {
  const i = d.info, L = [], o = t => L.push({ level: 'out', text: t });
  o(i.name + '@' + i.version + '  by ' + i.author + '  (' + i.license + ')');
  if (i.description) o('  ' + i.description);
  o('  repo      ' + i.repo);
  if (i.bugs) o('  issues    ' + i.bugs);
  o('  import    @import((*) from ' + i.imp + ')');
  if (i.directive) o('  directive ' + i.directive);
  o('  helpers   ' + (i.helperRaw.length ? i.helperRaw.join(', ') : 'none listed'));
  if (i.keywords.length) o('  keywords  ' + i.keywords.join(', '));
  o('Checks:');
  for (const c of d.checks) L.push({ level: c.lvl === 'ok' ? 'out' : c.lvl === 'warn' ? 'warn' : 'error', text: '  [' + c.lvl + '] ' + c.msg });
  const n = l => d.checks.filter(c => c.lvl === l).length;
  o(n('ok') + ' passed, ' + n('warn') + ' warnings, ' + n('fail') + ' failed');
  return L;
}
