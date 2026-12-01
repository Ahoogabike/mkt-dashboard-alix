// Ahooga dashboard: one Worker serving the module pages, their data API (D1) and an MCP endpoint.
import * as store from './lib/store.js';
import { currentUser, canWrite, displayName, safeEqual } from './lib/auth.js';
import { sample } from './lib/sample.js';
import { handleMcp } from './lib/mcp.js';

let registryCache = null;
async function registry(env, url) {
  if (registryCache && Date.now() - registryCache.at < 60_000) return registryCache;
  const res = await env.ASSETS.fetch(new Request(new URL('/modules.json', url)));
  const list = res.ok ? (await res.json()).modules || [] : [];
  registryCache = { at: Date.now(), list, ids: new Set(list.map((m) => m.id)) };
  return registryCache;
}

const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { 'cache-control': 'no-store', ...headers } });
const err = (code, message, status) => json({ error: { code, message } }, status);

async function body(request) {
  try { return await request.json(); } catch { throw new store.StoreError('invalid_argument', 'body must be JSON'); }
}

async function api(request, env, url, user) {
  const path = url.pathname;
  const writer = canWrite(user.email, env);

  if (path === '/api/me') return json({ email: user.email, name: displayName(user.email), canWrite: writer, dev: !!user.dev });

  if (path === '/api/profiles' && request.method === 'POST') {
    const { ids = [] } = await body(request);
    return json(Object.fromEntries(ids.slice(0, 200).map((id) => [id, { name: id === 'engine' || id === 'claude-connector' ? 'Claude' : displayName(id) }])));
  }

  if (path === '/api/sample' && request.method === 'POST') {
    if (!writer) return err('permission_denied', 'Only editors can ask Claude from the dashboard.', 403);
    const b = await body(request);
    try { return json(await sample(env, { prompt: b.prompt, json: !!b.json, maxTokens: b.maxTokens })); }
    catch (e) { return err(e.code || 'error', e.message, e.code === 'rate_limited' ? 429 : e.code === 'invalid_argument' ? 400 : e.code === 'not_granted' ? 503 : 502); }
  }

  const m = path.match(/^\/api\/m\/([a-z0-9-]+)\/(clock|docs|doc)$/);
  if (!m) return err('not_found', 'No such API route', 404);
  const [, module, what] = m;
  if (!(await registry(env, url)).ids.has(module)) return err('not_found', `Unknown module "${module}"`, 404);

  if (what === 'clock') return json({ changedAt: await store.clock(env.DB, module) });

  if (what === 'docs') {
    const r = await store.listDocs(env.DB, module, url.searchParams.get('collection'), {
      limit: url.searchParams.get('limit'), offset: url.searchParams.get('offset'),
    });
    return json({ ...r, changedAt: await store.clock(env.DB, module) });
  }

  // what === 'doc'
  if (request.method === 'GET') {
    const d = await store.getDoc(env.DB, module, url.searchParams.get('path'));
    return json(d ? { exists: true, ...d } : { exists: false });
  }
  if (!writer) return err('permission_denied', 'You can view this dashboard but not change it.', 403);
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) return err('permission_denied', 'Cross-origin write refused', 403);
  if (request.method === 'PUT') {
    const b = await body(request);
    return json(await store.setDoc(env.DB, module, b.path, b.data, { merge: !!b.merge, by: user.email }));
  }
  if (request.method === 'PATCH') {
    const b = await body(request);
    return json(await store.updateDoc(env.DB, module, b.path, b.patch, { by: user.email }));
  }
  if (request.method === 'DELETE') return json(await store.deleteDoc(env.DB, module, url.searchParams.get('path')));
  return err('method_not_allowed', 'Method not allowed', 405);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      // MCP endpoint: authenticated by the secret in the URL, not by Access.
      const mcp = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
      if (mcp) {
        if (!env.MCP_TOKEN || env.MCP_TOKEN.length < 24 || !safeEqual(mcp[1], env.MCP_TOKEN)) return new Response('Not found', { status: 404 });
        await store.ensureSchema(env.DB);
        return handleMcp(request, { db: env.DB, registry: (await registry(env, url)).list, modules: (await registry(env, url)).ids });
      }

      const user = await currentUser(request, env);
      if (!user) {
        if (url.pathname.startsWith('/api/')) return err('unauthenticated', 'Sign in through Cloudflare Access.', 401);
        return new Response('Sign in required. Open this dashboard through its Cloudflare Access URL.', { status: 401, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      if (url.pathname.startsWith('/api/')) { await store.ensureSchema(env.DB); return await api(request, env, url, user); }

      const res = await env.ASSETS.fetch(request);
      const h = new Headers(res.headers);
      h.set('X-Content-Type-Options', 'nosniff');
      h.set('Referrer-Policy', 'same-origin');
      if (url.pathname.endsWith('.json') || url.pathname.startsWith('/shared/')) h.set('cache-control', 'no-cache');
      return new Response(res.body, { status: res.status, headers: h });
    } catch (e) {
      if (e instanceof store.StoreError) return err(e.code, e.message, e.status);
      console.error(e);
      return err('internal', 'Something went wrong on the server.', 500);
    }
  },
};
