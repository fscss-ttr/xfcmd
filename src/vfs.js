/* vfs.js
   Workspace file system for the FSCSS IDE.
   - path resolving (relative, absolute, ../, extension fallback) and a route table
   - FSCSS imports: local paths are rewritten to data: URIs so impFrom/procImp
     handle selective aliases, *, and exec themselves (no VFS inlining)
   - plain CSS imports (@import "x.css"): local targets are inlined, because the
     result is plain CSS and a data: URI of raw FSCSS would not load as a stylesheet
   - HTML links (css, js, svg images, page links) and JS module imports for the preview
   - reference updates when a file is renamed or moved
   Pure functions over the IDE state S. No DOM access.

   Import matching mirrors lip/functions/impFrom.js + procImp.js:
   - Selective: @import((print as say, hello as hl) from "./hello.fscss")
   - Selective *: @import((*) from "./mod.fscss")
   - Classic:    @import(exec("file.fscss")) / @import(exec(file.fscss))
   - Registry:   @import((x) from flex-control)  -> remote (not local)
   - CSS:        @import "x.css";  @import url(...)

   Note: FSCSS readSource must treat data: as remote (fetch works):
     const isRemote = (s) => /^(?:https?:|data:)/i.test(s);
*/

/* ---- exact patterns from impFrom.js / procImp.js, combined ---- */

// impFrom: @import( [exec] (blocks) from "url"|'url'|`url` )
// blocks allow aliases: "print as say, hello as hl"
const RE_FROM = /@import\((?:\s+)?(?:exec)?\(([\w\d.\@\u2014\-_*\#\$\s,]+)\)(?:\s+)?from(?:\s+)?(?:"([^"]+)"|'([^']+)'|`([^`]+)`|([^\s)"'`]+))(?:\s+)?\)/gi;

// procImp: @import(exec( "url"|'url'|`url`|bare ))
const RE_EXEC = /@import\((?:\s+)?exec\((?:\s+)?(?:"([^"]+)"|'([^']+)'|`([^`]+)`|([^\s)"'`]+))(?:\s+)?\)(?:\s+)?\)/gi;

// Standard CSS @import
const RE_CSS = /@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s"')(;]+))\s*\)?\s*;?/gi;

// Combined for replace / scan (order: selective, classic exec, css)
const IMPORT_RE = new RegExp(
  RE_FROM.source + '|' + RE_EXEC.source + '|' + RE_CSS.source,
  'gi'
);

const HTML_REF = /(\b(?:href|src)\s*=\s*)(["'])(.*?)\2/gi;
const JS_IMP = /(\bimport\b[^;'"`()]*?\bfrom\s*|\bexport\b[^;'"`()]*?\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])([^"'\n]+)\2/g;
const CSS_LINK = /(?:rel\s*=\s*["']?stylesheet|type\s*=\s*["'](?:\w*[\.\/])\s*x?fscss)/i;
const EXTS = ['.fscss', '.xfscss', '.css', '.html', '.js'];
const CSS_TYPES = ['css', 'fscss', 'xfscss'];

const mk = re => new RegExp(re.source, re.flags);
const ext = n => (String(n).split('.').pop() || '').toLowerCase();
const base = n => String(n).split('/').pop();
const dirname = f => f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
const isF = n => ext(n) === 'fscss' || ext(n) === 'xfscss';
const isExternal = r => /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(r);
const enc = s => encodeURIComponent(s).replace(/'/g, '%27').replace(/\(/g, '%28').replace(/\)/g, '%29');
const dataUri = t => 'data:text/plain;charset=utf-8,' + enc(t);
const safe = s => String(s).replace(/<\/(style|script)/gi, '<\\/$1');
/* Host used for references that are not in the workspace. Nothing there should load,
   so a missing file fails visibly instead of resolving against the IDE host. */
const NOT_FOUND_HOST = '//fscss-visual-fs.devtem.org/';
/* replace the target inside a matched import. The target comes last, so use the last occurrence
   (a block name such as "a.css" can never be mistaken for the path). */
const swap = (m0, tgt, rep) => {
  const i = m0.lastIndexOf(tgt);
  return i < 0 ? m0 : m0.slice(0, i) + rep + m0.slice(i + tgt.length);
};
const norm = p => {
  const out = [];
  for (const s of String(p).replace(/\\/g, '/').split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') { out.pop(); continue; }
    out.push(s);
  }
  return out.join('/');
};
const rel = (from, to) => {
  const a = dirname(from).split('/').filter(Boolean), b = to.split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...Array(a.length - i).fill('..'), ...b.slice(i)].join('/');
};

/** True when the specifier looks like a workspace path (relative or absolute). */
function isPathLike(ref) {
  if (!ref) return false;
  if (isExternal(ref)) return false;
  if (/^\.{0,2}\//.test(ref) || ref.startsWith('/') || ref.includes('/')) return true;
  if (/\.(x?fscss|css|html|js)$/i.test(ref)) return true;
  return false;
}

/**
 * Parse one IMPORT_RE match into { form, kind, tgt, blocks }.
 * Capture layout (1-based) after combining RE_FROM | RE_EXEC | RE_CSS:
 *   FROM:  1=blocks, 2="url", 3='url', 4=`url`, 5=bare
 *   EXEC:  6="url", 7='url', 8=`url`, 9=bare
 *   CSS:  10="url", 11='url', 12=bare
 * kind: 'from' (selective), 'exec' (classic) or 'css' (plain CSS @import)
 */
function groups(m) {
  const form = m[1] !== undefined; // selective / from form
  const tgt =
    m[2] ?? m[3] ?? m[4] ?? m[5] ??
    m[6] ?? m[7] ?? m[8] ?? m[9] ??
    m[10] ?? m[11] ?? m[12];
  const kind = form ? 'from' : (m[6] ?? m[7] ?? m[8] ?? m[9]) !== undefined ? 'exec' : 'css';
  return { form, kind, tgt: tgt != null ? String(tgt).trim() : undefined, blocks: m[1] };
}

export function createVFS(S) {
  const has = p => Object.hasOwn(S.files, p);
  const names = () => Object.keys(S.files);

  /* ---------- lookup: path to file ---------- */
  function resolve(from, ref) {
    ref = String(ref || '').split(/[?#]/)[0].trim();
    if (!ref || isExternal(ref)) return null;
    const dir = dirname(from || '');
    const p = norm(ref[0] === '/' ? ref : (dir ? dir + '/' : '') + ref);
    if (!p) return null;
    return [p, ...EXTS.map(e => p + e), p + '/index.html', p + '/index.fscss'].find(has) || null;
  }

  /**
   * Local workspace target only when path-like.
   * Bare registry names (flex-control, fscss:micros, st-core@v2) stay remote.
   */
  function target(file, ref, kind) {
    if (!ref) return null;
    if ((kind === 'fscss' || kind === 'css') && !isPathLike(ref)) return null;
    return resolve(file, ref);
  }

  function importDep(file, tgt) {
    const d = target(file, tgt, 'fscss');
    return d && CSS_TYPES.includes(ext(d)) && d !== file ? d : null;
  }

  /* ---------- routes ---------- */
  const pages = () => names().filter(f => ext(f) === 'html').sort();
  const isPage = f => has(f) && ext(f) === 'html';
  function routes() {
    const r = pages().map(f => ({ route: '/' + f, file: f }));
    if (has('index.html')) r.unshift({ route: '/', file: 'index.html' });
    return r;
  }
  function pickPage(pref) {
    if (pref && isPage(pref)) return pref;
    if (has('index.html')) return 'index.html';
    return pages()[0] || null;
  }

  /* ---------- reference scanning (one place for all file types) ---------- */
  function mapRefs(file, text, fn) {
    const t = ext(file);
    if (CSS_TYPES.includes(t)) {
      return String(text).replace(mk(IMPORT_RE), (...a) => {
        const m = a.slice(0, 13);
        const g = groups(m);
        if (g.tgt === undefined) return m[0];
        const r = fn(g.tgt, g.form ? 'fscss' : 'css');
        return r == null ? m[0] : swap(m[0], g.tgt, r);
      });
    }
    if (t === 'html') {
      return String(text).replace(mk(HTML_REF), (m, a, q, v) => {
        const r = fn(v, 'html');
        return r == null ? m : a + q + r + q;
      });
    }
    if (t === 'js') {
      return String(text).replace(mk(JS_IMP), (m, pre, q, spec) => {
        const r = fn(spec, 'js');
        return r == null ? m : pre + q + r + q;
      });
    }
    return text;
  }

  function deps(file) {
    const list = [];
    if (!has(file)) return list;
    mapRefs(file, S.files[file], (ref, kind) => {
      if (isF(file) && (kind === 'css' || kind === 'fscss')) kind = 'fscss';
      const to = target(file, ref, kind);
      if ((kind === 'fscss' || kind === 'css') && !to && !isPathLike(ref)) kind = 'remote';
      list.push({ ref, kind, to });
      return null;
    });
    return list;
  }

  function refsTo(t) {
    const by = new Set();
    for (const f of names()) {
      if (f === t) continue;
      mapRefs(f, S.files[f], (ref, kind) => {
        if (target(f, ref, kind) === t) by.add(f);
        return null;
      });
    }
    return [...by];
  }

  function importedSet() {
    const s = new Set();
    for (const f of names()) {
      if (!CSS_TYPES.includes(ext(f))) continue;
      const re = mk(IMPORT_RE);
      const text = S.files[f] || '';
      let m;
      while ((m = re.exec(text))) {
        const g = groups(m);
        const d = importDep(f, g.tgt);
        if (d) s.add(d);
      }
    }
    return s;
  }

  /* root = FSCSS file that no other file imports (or the entry file). */
  function roots() {
    const imp = importedSet();
    const all = names().filter(isF);
    const r = all.filter(f => !imp.has(f) || f === S.settings?.entry);
    return r.length ? r : all;
  }
  const isPartial = f => isF(f) && !roots().includes(f);

  /* ---------- import rewrite ----------
     from / exec forms: only the path becomes a data: URI. Blocks and aliases stay,
       so FSCSS (impFrom / procImp) resolves "print as say", "*" and exec by itself.
     css form (@import "x.css"): the target text is inlined (plain CSS output).
     Local targets nested inside a target are rewritten the same way first.
     Remote and registry specs are left unchanged. */
  function expand(file, stack, warn) {
    if (stack.includes(file)) { warn.push('circular import: ' + [...stack, file].join(' > ')); return null; }
    if (stack.length > 30) { warn.push('imports nested too deep at ' + file); return null; }
    return String(S.files[file] ?? '').replace(mk(IMPORT_RE), (...a) => {
      const m = a.slice(0, 13), g = groups(m);
      if (g.tgt === undefined) return m[0];
      const d = importDep(file, g.tgt);
      if (!d) return m[0];
      const inner = expand(d, [...stack, file], warn);
      if (inner == null) return '/* circular or too deep: ' + d + ' */';
      return g.kind === 'css' ? inner : swap(m[0], g.tgt, dataUri(inner));
    });
  }

  /**
   * bundle(name) returns { text, map, deps, warnings }.
   * map[i] says where output line i+1 came from, so compile errors land on the right line.
   * Lines produced by an inlined CSS import all point at the @import line.
   */
  function bundle(name) {
    const warnings = [], dep = [], seen = new Set();

    function collect(file, stack) {
      if (seen.has(file) || stack.includes(file)) return;
      seen.add(file);
      const re = mk(IMPORT_RE), src = String(S.files[file] ?? '');
      let m;
      while ((m = re.exec(src))) {
        const d = importDep(file, groups(m).tgt);
        if (d && !seen.has(d)) { dep.push(d); collect(d, [...stack, file]); }
      }
    }
    collect(name, []);

    const text = String(S.files[name] ?? '');
    const lineAt = i => text.slice(0, i).split('\n').length;
    const seg = [];
    let out = '', nl = 0, last = 0, m;
    const add = (s, src, fixed) => {
      const n = s.split('\n').length;
      seg.push({ a: nl + 1, n, src, fixed });
      out += s;
      nl += n - 1;
    };
    const re = mk(IMPORT_RE);
    while ((m = re.exec(text))) {
      const g = groups(m);
      if (g.tgt === undefined) continue;
      const d = importDep(name, g.tgt);
      if (!d) continue;
      const inner = expand(d, [name], warnings);
      const rep = inner == null
        ? '/* circular or too deep: ' + d + ' */'
        : g.kind === 'css' ? inner : swap(m[0], g.tgt, dataUri(inner));
      add(text.slice(last, m.index), lineAt(last), false);
      add(rep, lineAt(m.index), true);
      last = m.index + m[0].length;
    }
    add(text.slice(last), lineAt(last), false);

    const rows = out.split('\n');
    const map = rows.map((t, i) => ({ t, file: name, line: i + 1 }));
    for (const s of seg) {
      for (let k = 0; k < s.n; k++) {
        const row = map[s.a - 1 + k];
        if (row) row.line = s.fixed ? s.src : s.src + k;
      }
    }
    return { text: out, map, deps: dep, warnings };
  }

  /* ---------- JS modules: relative imports -> data: URLs for sandboxed preview ---------- */
  function moduleSrc(file, stack, warn) {
    if (stack.includes(file)) {
      warn.push('circular js import: ' + [...stack, file].join(' > '));
      return null;
    }
    return String(S.files[file]).replace(mk(JS_IMP), (m, pre, q, spec) => {
      const d = resolve(file, spec);
      if (!d || ext(d) !== 'js') return m;
      const s = moduleSrc(d, [...stack, file], warn);
      return s == null ? m : pre + q + 'data:text/javascript;charset=utf-8,' + enc(s) + q;
    });
  }

  function jsRoots() {
    const imp = new Set();
    for (const f of names().filter(n => ext(n) === 'js')) {
      mapRefs(f, S.files[f], (ref) => {
        const d = resolve(f, ref);
        if (d && ext(d) === 'js') imp.add(d);
        return null;
      });
    }
    return names().filter(n => ext(n) === 'js' && !imp.has(n));
  }

  /* ---------- preview page ---------- */
  function linkedCss(page) {
    const html = page && has(page) ? S.files[page] : '';
    const list = [];
    for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
      if (!CSS_LINK.test(tag)) continue;
      const m = tag.match(/href\s*=\s*(["'])(.*?)\1/i);
      const f = m && resolve(page, m[2]);
      if (f && CSS_TYPES.includes(ext(f))) list.push(f);
    }
    return list;
  }
  const neededFscss = page => {
    const l = linkedCss(page);
    return l.length ? l.filter(isF) : roots();
  };

  function buildPage({ page, css, defaultHtml, bridge, bridgeJs, notFoundHost = NOT_FOUND_HOST }) {
    const warn = [], from = page || '';
    let html = page && has(page) ? S.files[page] : defaultHtml;
    let linkedC = 0, linkedJ = 0;

    const cssOf = f => {
      if (isF(f)) {
        if (css[f] === undefined) warn.push(f + ' is not compiled yet');
        return css[f] ?? '/* ' + f + ' not compiled */';
      }
      const b = bundle(f);
      b.warnings.forEach(w => warn.push(w));
      return b.text;
    };

    html = html.replace(/<link\b[^>]*>/gi, tag => {
      if (!CSS_LINK.test(tag)) return tag;
      const m = tag.match(/href\s*=\s*(["'])(.*?)\1/i);
      const f = m && resolve(from, m[2]);
      if (!f || !CSS_TYPES.includes(ext(f))) return tag;
      linkedC++;
      return '<style data-src="' + f + '">\n' + safe(cssOf(f)) + '\n</style>';
    });

    html = html.replace(/<script\b([^>]*?)\bsrc\s*=\s*(["'])(.*?)\2([^>]*)>\s*<\/script>/gi, (tag, a1, q, src, a2) => {
      const f = resolve(from, src);
      if (!f || ext(f) !== 'js') return tag;
      linkedJ++;
      return '<script' + a1 + a2 + '>\n' + safe(moduleSrc(f, [], warn) ?? S.files[f]) + '\n</script>';
    });

    html = html.replace(/(<(?:img|source)\b[^>]*?\bsrc\s*=\s*)(["'])(.*?)\2/gi, (m, a, q, v) => {
      const f = resolve(from, v);
      return f && ext(f) === 'svg'
        ? a + q + 'data:image/svg+xml;charset=utf-8,' + enc(S.files[f]) + q
        : m;
    });

    const head = (h, add) => /<\/head>/i.test(h) ? h.replace(/<\/head>/i, () => add + '</head>') : add + h;

    if (!linkedC) {
      const imp = importedSet();
      const all = [
        ...roots().map(n => css[n]),
        ...names().filter(n => ext(n) === 'css' && !imp.has(n)).map(n => bundle(n).text)
      ].filter(Boolean).join('\n');
      html = head(html, '<style id="fscss-out">\n' + safe(all) + '\n</style>');
    }

    if (!linkedJ) {
      const sc = jsRoots()
        .map(f => '<script type="module" data-src="' + f + '">\n' + safe(moduleSrc(f, [], warn) ?? '') + '\n</script>')
        .join('\n');
      if (sc) {
        html = /<\/body>/i.test(html)
          ? html.replace(/<\/body>/i, () => sc + '</body>')
          : html + sc;
      }
    }

    if (bridge) {
      const b = '<script>' + bridgeJs + '</script>';
      html = /<head[^>]*>/i.test(html)
        ? html.replace(/<head[^>]*>/i, m => m + b)
        : b + html;
    }

    /* references that are not in the workspace: warn, and send them to the not-found host */
    const missing = new Set();
    mapRefs(from || 'index.html', page && has(page) ? S.files[page] : defaultHtml, ref => {
      const r = ref.split(/[?#]/)[0].trim();
      if (r && !isExternal(r) && !resolve(from, r) && !missing.has(r)) {
        missing.add(r);
        warn.push('not in workspace: ' + r);
      }
      return null;
    });
    if (notFoundHost && !/<base\b/i.test(html)) {
      const bt = '<base href="' + notFoundHost + '">';
      html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => m + bt) : bt + html;
    }

    return { html, warnings: warn, page };
  }

  /* ---------- move or rename: fix references in every file ---------- */
  function moveRefs(oldName, newName) {
    const changed = [];
    const dest = f => (f === oldName ? newName : f);

    for (const f of names()) {
      const next = mapRefs(f, S.files[f], (ref, kind) => {
        const t = target(f, ref, kind);
        if (!t) return null;
        const f2 = dest(f), t2 = dest(t);
        if (f2 === f && t2 === t) return null;
        const suf = (ref.match(/[?#].*$/) || [''])[0];
        let r = ref[0] === '/' ? '/' + t2 : rel(f2, t2);
        if (!/\.\w+$/.test(base(ref.replace(/[?#].*$/, '')))) {
          r = r.replace(/\.[^./]+$/, '');
        }
        if (ref.startsWith('./') && !r.startsWith('.') && r[0] !== '/') r = './' + r;
        return r + suf;
      });
      if (next !== S.files[f]) {
        S.files[f] = next;
        changed.push(f);
      }
    }
    return changed;
  }

  return {
    resolve, norm, pages, isPage, routes, pickPage,
    deps, refsTo, roots, isPartial, bundle, buildPage,
    neededFscss, moveRefs, jsRoots,
    isPathLike, IMPORT_RE
  };
}
