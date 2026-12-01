/* Stand-in for the window.claude.use() API that Claude artifacts use, backed by the dashboard Worker.
 * Load it before a module's own scripts:  <script src="/shared/claude-shim.js"></script>
 * Supported: use('db'), use('user'), use('sample'), use('downloads'). Anything else returns null,
 * which artifacts already treat as "not available here".
 * Data is namespaced per module: the module id is the folder name in /m/<module-id>/.
 */
(() => {
  const MODULE = (location.pathname.match(/^\/m\/([a-z0-9-]+)/) || [])[1];
  const POLL_MS = 8000;

  class ShimError extends Error { constructor(code, message) { super(message || code); this.code = code; } }

  async function call(method, url, payload) {
    let res;
    try {
      res = await fetch(url, { method, credentials: 'same-origin', headers: payload ? { 'content-type': 'application/json' } : {}, body: payload ? JSON.stringify(payload) : undefined });
    } catch (e) { throw new ShimError('unavailable', 'Network error'); }
    let out = null; try { out = await res.json(); } catch {}
    if (!res.ok) throw new ShimError(out?.error?.code || 'http_' + res.status, out?.error?.message || 'HTTP ' + res.status);
    return out;
  }

  const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
  const normPath = (p) => String(p).split('/').filter(Boolean).join('/');

  /* ---------- db ---------- */
  const base = () => '/api/m/' + MODULE;
  const listeners = new Set();
  let lastClock = null, timer = null;

  async function fetchCollection(path) {
    const all = []; let offset = 0;
    for (let i = 0; i < 50; i++) {
      const r = await call('GET', `${base()}/docs?collection=${encodeURIComponent(path)}&limit=1000&offset=${offset}`);
      all.push(...r.docs);
      if (r.nextOffset == null) break; offset = r.nextOffset;
    }
    return all;
  }
  async function fetchDoc(path) { return call('GET', `${base()}/doc?path=${encodeURIComponent(path)}`); }

  function cmp(field, dir) {
    const get = (d) => field.split('.').reduce((o, k) => (o == null ? o : o[k]), d.data);
    return (a, b) => {
      const x = get(a), y = get(b);
      if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1;
      const r = x < y ? -1 : x > y ? 1 : 0; return dir === 'desc' ? -r : r;
    };
  }

  function docSnap(raw, path) {
    const exists = !!raw && raw.exists !== false;
    const id = path.split('/').pop();
    return { id, exists, ref: docRef(path), metadata: { fromCache: false, hasPendingWrites: false }, data: () => (exists ? clone(raw.data) : undefined), get: (k) => (exists ? raw.data?.[k] : undefined) };
  }

  async function runQuery(q) {
    let docs = await fetchCollection(q.path);
    for (const [f, d] of [...q.order].reverse()) docs.sort(cmp(f, d));
    if (q.max) docs = docs.slice(0, q.max);
    const snaps = docs.map((d) => docSnap({ exists: true, data: d.data }, d.path));
    return { docs: snaps, size: snaps.length, empty: !snaps.length, metadata: { fromCache: false }, forEach: (fn) => snaps.forEach(fn), _sig: JSON.stringify(docs.map((d) => [d.path, d.version])) };
  }

  async function refresh(force) {
    if (!listeners.size) return;
    if (!force) {
      try { const c = await call('GET', `${base()}/clock`); if (c.changedAt === lastClock) return; lastClock = c.changedAt; } catch { return; }
    }
    await Promise.all([...listeners].map(async (l) => {
      try {
        if (l.kind === 'col') {
          const s = await runQuery(l.q);
          if (s._sig !== l.sig) { l.sig = s._sig; l.cb(s); }
        } else {
          const raw = await fetchDoc(l.path);
          const sig = JSON.stringify([raw.exists, raw.version]);
          if (sig !== l.sig) { l.sig = sig; l.cb(docSnap(raw, l.path)); }
        }
      } catch (e) { l.err && l.err(e); }
    }));
  }

  function startPolling() {
    if (timer) return;
    timer = setInterval(() => { if (document.visibilityState === 'visible') refresh(false); }, POLL_MS);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh(false); });
  }

  function listen(entry) {
    listeners.add(entry); startPolling();
    (async () => {
      try {
        if (entry.kind === 'col') { const s = await runQuery(entry.q); entry.sig = s._sig; entry.cb(s); }
        else { const raw = await fetchDoc(entry.path); entry.sig = JSON.stringify([raw.exists, raw.version]); entry.cb(docSnap(raw, entry.path)); }
        if (lastClock == null) { try { lastClock = (await call('GET', `${base()}/clock`)).changedAt; } catch {} }
      } catch (e) { entry.err && entry.err(e); }
    })();
    return () => listeners.delete(entry);
  }

  const afterWrite = (p) => p.then((r) => { lastClock = null; refresh(true); return r; });

  function query(path, order = [], max = 0) {
    return {
      path,
      orderBy: (field, dir = 'asc') => query(path, [...order, [field, dir]], max),
      limit: (n) => query(path, order, n),
      doc: (id) => docRef(path + '/' + (id || crypto.randomUUID().replace(/-/g, '').slice(0, 20))),
      add: async (data) => { const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20); await docRef(path + '/' + id).set(data); return docRef(path + '/' + id); },
      get: () => runQuery({ path, order, max }),
      onSnapshot: (cb, err) => listen({ kind: 'col', q: { path, order, max }, cb, err }),
    };
  }

  function docRef(path) {
    path = normPath(path);
    return {
      id: path.split('/').pop(), path,
      collection: (name) => query(path + '/' + normPath(name)),
      get: async () => docSnap(await fetchDoc(path), path),
      set: (data, opts = {}) => afterWrite(call('PUT', `${base()}/doc`, { path, data, merge: !!opts.merge })),
      update: (patch) => afterWrite(call('PATCH', `${base()}/doc`, { path, patch })),
      delete: () => afterWrite(call('DELETE', `${base()}/doc?path=${encodeURIComponent(path)}`)),
      onSnapshot: (cb, err) => listen({ kind: 'doc', path, cb, err }),
    };
  }

  const db = { collection: (p) => query(normPath(p)), doc: (p) => docRef(p) };

  /* ---------- user ---------- */
  let mePromise = null;
  const me = () => (mePromise ||= call('GET', '/api/me'));
  const user = {
    id: async () => (await me()).email,
    name: async () => (await me()).name,
    email: async () => (await me()).email,
    can: async (perm) => (perm === 'data.write' || perm === 'write' ? (await me()).canWrite : true),
    profiles: (ids) => call('POST', '/api/profiles', { ids: [...new Set(ids || [])].filter(Boolean) }),
  };

  /* ---------- sample (Claude) ---------- */
  const sample = {
    json: async (prompt, opts = {}) => (await call('POST', '/api/sample', { prompt, json: true, maxTokens: opts.maxTokens })).json,
    text: async (prompt, opts = {}) => (await call('POST', '/api/sample', { prompt, json: false, maxTokens: opts.maxTokens })).text,
  };
  sample.complete = sample.text;

  /* ---------- downloads ---------- */
  const downloads = {
    save: async ({ filename, data, mimeType }) => {
      const blob = data instanceof Blob ? data : new Blob([data], { type: mimeType || 'text/plain;charset=utf-8' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename || 'download';
      document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      return true;
    },
  };

  const services = { db, user, sample, downloads };
  window.claude = {
    use: async (name) => {
      if (!MODULE && name === 'db') { console.warn('claude-shim: page is not under /m/<module>/, no db'); return null; }
      return services[name] || null;
    },
  };

  // Keep the dashboard shell's tab title in step with the module page.
  try { window.parent !== window && window.parent.postMessage({ type: 'module-title', module: MODULE, title: document.title }, location.origin); } catch {}
})();
