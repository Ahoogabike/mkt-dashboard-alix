// Document store on D1. Mirrors the small part of Claude's artifact database the modules use.

export class StoreError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

const SEG = /^[A-Za-z0-9_.@:+-]{1,200}$/;

// Create the tables on first use, so a plain `wrangler deploy` (as Workers Builds runs it) is enough.
// Same statements as migrations/0001_init.sql; all idempotent.
let schemaReady = null;
export function ensureSchema(db) {
  schemaReady ||= db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS docs (
      module TEXT NOT NULL, path TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL,
      data TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, updated_by TEXT,
      PRIMARY KEY (module, path))`),
    db.prepare('CREATE INDEX IF NOT EXISTS docs_by_collection ON docs (module, collection, updated_at)'),
    db.prepare('CREATE TABLE IF NOT EXISTS module_clock (module TEXT PRIMARY KEY, changed_at TEXT NOT NULL)'),
  ]).catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

export function parsePath(path, { doc = true } = {}) {
  if (typeof path !== 'string') throw new StoreError('invalid_argument', 'path must be a string');
  const parts = path.split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => !SEG.test(p))) throw new StoreError('invalid_argument', `invalid path "${path}"`);
  if (doc && parts.length % 2 !== 0) throw new StoreError('invalid_argument', `"${path}" is not a document path (collection/id)`);
  if (!doc && parts.length % 2 !== 1) throw new StoreError('invalid_argument', `"${path}" is not a collection path`);
  return doc ? { path: parts.join('/'), collection: parts.slice(0, -1).join('/'), id: parts.at(-1) } : { collection: parts.join('/') };
}

const now = () => new Date().toISOString();
const row = (r) => r && { id: r.id, path: r.path, data: JSON.parse(r.data), version: r.version, updatedAt: r.updated_at, updatedBy: r.updated_by };

async function touch(db, module, at) {
  return db.prepare('INSERT INTO module_clock (module, changed_at) VALUES (?1, ?2) ON CONFLICT(module) DO UPDATE SET changed_at = ?2').bind(module, at);
}

export async function clock(db, module) {
  const r = await db.prepare('SELECT changed_at FROM module_clock WHERE module = ?1').bind(module).first();
  return r?.changed_at || null;
}

export async function getDoc(db, module, path) {
  const p = parsePath(path);
  return row(await db.prepare('SELECT * FROM docs WHERE module = ?1 AND path = ?2').bind(module, p.path).first());
}

export async function listDocs(db, module, collection, { limit = 1000, offset = 0, since = null } = {}) {
  const c = parsePath(collection, { doc: false });
  limit = Math.min(Math.max(1, Number(limit) || 1000), 5000);
  offset = Math.max(0, Number(offset) || 0);
  const q = since
    ? db.prepare('SELECT * FROM docs WHERE module = ?1 AND collection = ?2 AND updated_at > ?3 ORDER BY id LIMIT ?4 OFFSET ?5').bind(module, c.collection, since, limit + 1, offset)
    : db.prepare('SELECT * FROM docs WHERE module = ?1 AND collection = ?2 ORDER BY id LIMIT ?3 OFFSET ?4').bind(module, c.collection, limit + 1, offset);
  const { results } = await q.all();
  const more = results.length > limit;
  return { docs: results.slice(0, limit).map(row), nextOffset: more ? offset + limit : null };
}

function checkSize(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new StoreError('invalid_argument', 'data must be a JSON object');
  const s = JSON.stringify(data);
  if (s.length > 900_000) throw new StoreError('invalid_argument', 'document is larger than 900 KB');
  return s;
}

// set: replace (or merge into) a document, creating it if needed.
export async function setDoc(db, module, path, data, { merge = false, by = null } = {}) {
  const p = parsePath(path);
  let next = data;
  if (merge) { const cur = await getDoc(db, module, p.path); next = { ...(cur?.data || {}), ...data }; }
  const s = checkSize(next), at = now();
  await db.batch([
    db.prepare(`INSERT INTO docs (module, path, collection, id, data, version, updated_at, updated_by)
      VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7)
      ON CONFLICT(module, path) DO UPDATE SET data = ?5, version = docs.version + 1, updated_at = ?6, updated_by = ?7`)
      .bind(module, p.path, p.collection, p.id, s, at, by),
    await touch(db, module, at),
  ]);
  return getDoc(db, module, p.path);
}

// update: shallow-merge into an existing document; fails if it does not exist.
export async function updateDoc(db, module, path, patch, { by = null } = {}) {
  const cur = await getDoc(db, module, path);
  if (!cur) throw new StoreError('not_found', `no document at "${path}"`, 404);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new StoreError('invalid_argument', 'patch must be a JSON object');
  const next = { ...cur.data };
  for (const [k, v] of Object.entries(patch)) {
    if (k.includes('.')) { // dotted field path, as in "fix.newValue"
      const keys = k.split('.'); let o = next;
      for (const kk of keys.slice(0, -1)) { o[kk] = o[kk] && typeof o[kk] === 'object' ? { ...o[kk] } : {}; o = o[kk]; }
      o[keys.at(-1)] = v;
    } else next[k] = v;
  }
  const s = checkSize(next), at = now();
  await db.batch([
    db.prepare('UPDATE docs SET data = ?3, version = version + 1, updated_at = ?4, updated_by = ?5 WHERE module = ?1 AND path = ?2')
      .bind(module, cur.path, s, at, by),
    await touch(db, module, at),
  ]);
  return getDoc(db, module, cur.path);
}

export async function deleteDoc(db, module, path) {
  const p = parsePath(path), at = now();
  await db.batch([
    db.prepare('DELETE FROM docs WHERE module = ?1 AND path = ?2').bind(module, p.path),
    await touch(db, module, at),
  ]);
  return { deleted: p.path };
}

export async function bulkSet(db, module, docs, { by = null } = {}) {
  if (!Array.isArray(docs) || !docs.length) throw new StoreError('invalid_argument', 'docs must be a non-empty array');
  if (docs.length > 200) throw new StoreError('invalid_argument', 'at most 200 documents per call');
  const at = now();
  const stmts = docs.map((d) => {
    const p = parsePath(d.path), s = checkSize(d.data);
    return db.prepare(`INSERT INTO docs (module, path, collection, id, data, version, updated_at, updated_by)
      VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7)
      ON CONFLICT(module, path) DO UPDATE SET data = ?5, version = docs.version + 1, updated_at = ?6, updated_by = ?7`)
      .bind(module, p.path, p.collection, p.id, s, at, by);
  });
  stmts.push(await touch(db, module, at));
  await db.batch(stmts);
  return { written: docs.length };
}

export async function collections(db, module) {
  const { results } = await db.prepare('SELECT collection, COUNT(*) AS n, MAX(updated_at) AS last FROM docs WHERE module = ?1 GROUP BY collection ORDER BY collection').bind(module).all();
  return results;
}
