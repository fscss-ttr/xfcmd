import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';

export const here = path.dirname(fileURLToPath(import.meta.url));
export const FIX = path.join(here, 'fixtures');
export const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xfcmd-'));
export const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
export const exists = (...p) => fs.existsSync(path.join(...p));
export const tree = dir => { const o = []; const w = d => fs.readdirSync(d, { withFileTypes: true }).forEach(e => e.isDirectory() ? w(path.join(d, e.name)) : o.push(path.relative(dir, path.join(d, e.name)).split(path.sep).join('/'))); w(dir); return o.sort(); };

/* mock GitHub: st-core repo from the fixtures, a module with one @define per helper, and libs.json */
export function mockFetch() {
  const pkg = JSON.parse(read(FIX, 'st-core/package.json'));
  const mod = pkg.file.usage.helpers.map(h => '@define ' + h + '{ }').join('\n');
  const calls = [];
  const f = async url => {
    url = String(url); calls.push(url);
    const ok = t => ({ ok: true, status: 200, text: async () => t, json: async () => JSON.parse(t) });
    const no = { ok: false, status: 404, text: async () => '', json: async () => ({}) };
    if (url.endsWith('/assets/scripts/libs.json')) return ok(JSON.stringify({ remotes: ['https://github.com/fscss-ttr/st-core.fscss'] }));
    const m = url.match(/st-core\.fscss\/(?:main|master)\/(.+)$/);
    if (m) {
      const p = decodeURIComponent(m[1]);
      if (p === 'st-core@v2.fscss') return ok(mod);
      const file = path.join(FIX, 'st-core', p);
      if (fs.existsSync(file)) return ok(fs.readFileSync(file, 'utf8'));
    }
    return no;
  };
  f.calls = calls;
  return f;
}

/* run the CLI with captured output */
export async function cli(args, opts = {}) {
  let out = '', err = '';
  const code = await main(args, {
    stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } },
    stdin: opts.stdin || { isTTY: false, async *[Symbol.asyncIterator]() {} },
    fetch: opts.fetch, compiler: opts.compiler, cwd: opts.cwd
  });
  return { code, out, err };
}
export const fakeCompiler = () => { const seen = []; const fn = async t => { seen.push(t); return '/* css */\n' + t.split('\n').length; }; fn.seen = seen; return fn; };
export const stdinOf = text => ({ isTTY: false, async *[Symbol.asyncIterator]() { yield Buffer.from(text); } });
