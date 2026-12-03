// Module registry: the tools in public/modules.json (shipped with the code) plus tools
// plugged in at runtime (stored in D1, added from the dashboard's "Manage tools" page or
// through the MCP connector). Runtime tools need no redeploy.
import { StoreError } from './store.js';

export const ICONS = ['wrench', 'radar', 'route', 'chart', 'list', 'grid'];
export const SUPPORTED_USES = ['db', 'user', 'sample', 'downloads'];
const ID = /^[a-z0-9][a-z0-9-]{1,40}$/;
const RESERVED = new Set(['admin', 'api', 'mcp', 'shared', 'm', 'new']);
const MAX_HTML = 1_900_000; // D1 stores values up to 2 MB
const SHIM = '<script src="/shared/claude-shim.js"></script>';

let schemaReady = null;
export function ensureModulesSchema(db) {
  schemaReady ||= db.prepare(`CREATE TABLE IF NOT EXISTS modules (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', icon TEXT NOT NULL DEFAULT 'grid',
      kind TEXT NOT NULL DEFAULT 'html', html TEXT, url TEXT, source TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT)`).run()
    .catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

let staticCache = null;
async function staticModules(env, url) {
  if (staticCache && Date.now() - staticCache.at < 60_000) return staticCache.list;
  const res = await env.ASSETS.fetch(new Request(new URL('/modules.json', url)));
  const list = res.ok ? ((await res.json()).modules || []).map((m) => ({ ...m, kind: 'html', origin: 'code' })) : [];
  staticCache = { at: Date.now(), list };
  return list;
}

const meta = (r) => ({ id: r.id, title: r.title, description: r.description, icon: r.icon, kind: r.kind,
  ...(r.kind === 'url' ? { url: r.url } : {}), source: r.source || null, origin: 'live', updatedAt: r.updated_at, updatedBy: r.updated_by });

// Full list: modules from code first (they win on an id clash), then live ones by title.
export async function registry(env, url) {
  await ensureModulesSchema(env.DB);
  const fixed = await staticModules(env, url);
  const ids = new Set(fixed.map((m) => m.id));
  const { results } = await env.DB.prepare('SELECT id, title, description, icon, kind, url, source, updated_at, updated_by FROM modules ORDER BY title COLLATE NOCASE').all();
  const live = results.filter((r) => !ids.has(r.id)).map(meta);
  const list = [...fixed, ...live];
  return { list, ids: new Set(list.map((m) => m.id)) };
}

export function usesIn(html) {
  return [...new Set([...String(html).matchAll(/claude\.use\(\s*['"]([a-z]+)['"]/g)].map((m) => m[1]))];
}

export function injectShim(html) {
  if (html.includes('/shared/claude-shim.js')) return html;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => `${m}\n${SHIM}`);
  if (/<script/i.test(html)) return html.replace(/<script/i, `${SHIM}\n<script`);
  return SHIM + '\n' + html;
}

export function slugify(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

// Create or replace a live module. input: {id?, title, description?, icon?, html? | url?, source?, replace?}
export async function saveModule(env, url, input, by) {
  input = { ...input };
  const title = String(input.title || '').trim();
  if (!title) throw new StoreError('invalid_argument', 'title is required');
  const id = input.id ? String(input.id).trim() : slugify(title);
  if (!ID.test(id) || RESERVED.has(id)) throw new StoreError('invalid_argument', `id "${id}" must be 2-41 lowercase letters, digits or dashes (and not ${[...RESERVED].join(', ')})`);
  const icon = ICONS.includes(input.icon) ? input.icon : 'grid';
  const description = String(input.description || '').trim().slice(0, 300);
  const source = input.source ? String(input.source).slice(0, 500) : null;

  let kind, html = null, link = null;
  if (input.keepHtml && !input.html && !input.url && input.replace) {
    await ensureModulesSchema(env.DB);
    const cur = await env.DB.prepare("SELECT html FROM modules WHERE id = ?1 AND kind = 'html'").bind(id).first();
    if (!cur) throw new StoreError('not_found', `no live page for "${id}" to keep`, 404);
    input = { ...input, html: cur.html };
  }
  if (input.html && input.url) throw new StoreError('invalid_argument', 'give html or url, not both');
  if (input.html) {
    kind = 'html'; html = String(input.html);
    if (!/<html|<body|<script|<div|<!doctype/i.test(html)) throw new StoreError('invalid_argument', 'html does not look like a web page');
    if (html.length > MAX_HTML) throw new StoreError('invalid_argument', `page is ${Math.round(html.length / 1000)} KB; the limit is 1900 KB. Add it to the code with npm run add-module instead.`);
  } else if (input.url) {
    kind = 'url';
    try { const u = new URL(String(input.url)); if (u.protocol !== 'https:') throw 0; link = u.href; }
    catch { throw new StoreError('invalid_argument', 'url must be an https:// address'); }
  } else throw new StoreError('invalid_argument', 'give the page html or a url');

  const { list } = await registry(env, url);
  const existing = list.find((m) => m.id === id);
  if (existing?.origin === 'code') throw new StoreError('already_exists', `"${id}" is a built-in tool (in the code). Pick another id.`, 409);
  if (existing && !input.replace) throw new StoreError('already_exists', `A tool "${id}" already exists. Set replace to update it.`, 409);

  const at = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO modules (id, title, description, icon, kind, html, url, source, created_at, updated_at, updated_by)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?10)
      ON CONFLICT(id) DO UPDATE SET title = ?2, description = ?3, icon = ?4, kind = ?5, html = ?6, url = ?7,
        source = COALESCE(?8, modules.source), updated_at = ?9, updated_by = ?10`)
    .bind(id, title, description, icon, kind, html, link, source, at, by).run();

  const unsupported = kind === 'html' ? usesIn(html).filter((u) => !SUPPORTED_USES.includes(u)) : [];
  return {
    id, title, kind, replaced: !!existing, path: `/#/${id}`,
    ...(unsupported.length ? { warning: `The page asks for ${unsupported.join(', ')}, which the dashboard does not provide; those parts will show as unavailable.` } : {}),
    ...(kind === 'url' ? { note: 'Shown in a frame. Sites that refuse framing (most sign-in pages, claude.ai) will appear blank; use the page HTML instead.' } : {}),
  };
}

export async function removeModule(env, url, id) {
  const { list } = await registry(env, url);
  const m = list.find((x) => x.id === id);
  if (!m) throw new StoreError('not_found', `no tool "${id}"`, 404);
  if (m.origin === 'code') throw new StoreError('permission_denied', `"${id}" is in the code; remove it from public/modules.json instead.`, 403);
  await env.DB.prepare('DELETE FROM modules WHERE id = ?1').bind(id).run();
  return { removed: id, note: 'Its data was kept. Add a tool with the same id to get it back.' };
}

// The page for a live module, with the shim added. null if there is none.
export async function livePage(env, id) {
  await ensureModulesSchema(env.DB);
  const r = await env.DB.prepare("SELECT html FROM modules WHERE id = ?1 AND kind = 'html'").bind(id).first();
  return r?.html ? injectShim(r.html) : null;
}
