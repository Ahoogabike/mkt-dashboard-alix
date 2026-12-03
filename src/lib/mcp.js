// Minimal MCP server (Streamable HTTP, JSON responses) so Claude scheduled tasks and chats
// can read and write module data. Add it in claude.ai as a custom connector:
//   https://<your-host>/mcp/<MCP_TOKEN>
import * as store from './store.js';
import * as mods from './modules.js';

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const BY = 'claude-connector';

const TOOLS = [
  { name: 'add_module', description: 'Plug a page into the dashboard as a new tool, live at once (no redeploy). To bring in a Claude artifact: read its HTML (read_artifact) and pass it whole as html, with the artifact link as source. The page keeps working: its window.claude db/user/sample/downloads calls go to the dashboard, with data namespaced under the module id. Then move its data with bulk_set if it had any. url instead of html shows an external https page in a frame (only works if that site allows framing). replace=true updates an existing live tool.',
    inputSchema: { type: 'object', required: ['title'], properties: {
      id: { type: 'string', description: 'lowercase-dashes id, e.g. "dealer-map". Defaults to the title slug.' },
      title: { type: 'string' }, description: { type: 'string', description: 'One line shown on the overview card.' },
      icon: { type: 'string', enum: mods.ICONS }, html: { type: 'string', description: 'The complete page HTML.' },
      url: { type: 'string' }, source: { type: 'string', description: 'Where the page came from, e.g. the claude.ai artifact link.' },
      replace: { type: 'boolean' } } } },
  { name: 'remove_module', description: 'Remove a live tool from the dashboard. Its data is kept. Tools that ship in the code cannot be removed here.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, annotations: { destructiveHint: true } },
  { name: 'list_modules', description: 'List the dashboard modules (tools): origin "code" (shipped with the Worker) or "live" (plugged in), and the collections each one holds, with document counts and last change.',
    inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'list_docs', description: 'List documents in a module collection, e.g. module "mention-radar", collection "mentions". Use offset/nextOffset to page. updated_since (ISO time) returns only documents changed after it.',
    inputSchema: { type: 'object', required: ['module', 'collection'], properties: {
      module: { type: 'string' }, collection: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 1000 },
      offset: { type: 'integer', minimum: 0 }, updated_since: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  { name: 'get_doc', description: 'Read one document by path ("collection/id").',
    inputSchema: { type: 'object', required: ['module', 'path'], properties: { module: { type: 'string' }, path: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  { name: 'set_doc', description: 'Create or replace a document. merge=true keeps fields not in data.',
    inputSchema: { type: 'object', required: ['module', 'path', 'data'], properties: {
      module: { type: 'string' }, path: { type: 'string' }, data: { type: 'object' }, merge: { type: 'boolean' } } } },
  { name: 'update_doc', description: 'Change fields of an existing document (shallow merge; dotted keys like "fix.newValue" set nested fields). Fails if the document does not exist.',
    inputSchema: { type: 'object', required: ['module', 'path', 'patch'], properties: { module: { type: 'string' }, path: { type: 'string' }, patch: { type: 'object' } } } },
  { name: 'bulk_set', description: 'Create or replace up to 200 documents in one call: docs = [{path, data}]. Use for imports and migrations.',
    inputSchema: { type: 'object', required: ['module', 'docs'], properties: { module: { type: 'string' },
      docs: { type: 'array', items: { type: 'object', required: ['path', 'data'], properties: { path: { type: 'string' }, data: { type: 'object' } } } } } } },
  { name: 'delete_doc', description: 'Delete one document by path. Cannot be undone.',
    inputSchema: { type: 'object', required: ['module', 'path'], properties: { module: { type: 'string' }, path: { type: 'string' } } }, annotations: { destructiveHint: true } },
];

async function callTool(name, args, ctx) {
  const { db, modules } = ctx;
  const mod = (m) => {
    if (!modules.has(m)) throw new store.StoreError('invalid_argument', `unknown module "${m}". Known: ${[...modules].join(', ')}`);
    return m;
  };
  switch (name) {
    case 'list_modules': {
      const out = [];
      for (const m of ctx.registry) out.push({ id: m.id, title: m.title, description: m.description || '', origin: m.origin, kind: m.kind, ...(m.source ? { source: m.source } : {}), collections: await store.collections(db, m.id) });
      return out;
    }
    case 'list_docs': return store.listDocs(db, mod(args.module), args.collection, { limit: args.limit, offset: args.offset, since: args.updated_since });
    case 'get_doc': return (await store.getDoc(db, mod(args.module), args.path)) || { exists: false };
    case 'set_doc': return store.setDoc(db, mod(args.module), args.path, args.data, { merge: !!args.merge, by: BY });
    case 'update_doc': return store.updateDoc(db, mod(args.module), args.path, args.patch, { by: BY });
    case 'bulk_set': return store.bulkSet(db, mod(args.module), args.docs, { by: BY });
    case 'delete_doc': return store.deleteDoc(db, mod(args.module), args.path);
    case 'add_module': return mods.saveModule(ctx.env, ctx.url, args, BY);
    case 'remove_module': return mods.removeModule(ctx.env, ctx.url, args.id);
    default: throw new store.StoreError('invalid_argument', `unknown tool "${name}"`);
  }
}

async function handleOne(msg, ctx) {
  const { id, method, params = {} } = msg || {};
  const isNotification = id === undefined || id === null;
  const reply = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result });
  const fail = (code, message) => (isNotification ? null : { jsonrpc: '2.0', id, error: { code, message } });
  if (!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string') return fail(-32600, 'Invalid request');
  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'mkt-dashboard-alix', version: '0.1.0' },
        instructions: 'Data store behind the Ahooga dashboard. Each module (tool) keeps documents in collections. Call list_modules first to see modules and collections. To plug a Claude artifact into the dashboard, read its HTML and call add_module.',
      });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call':
      try {
        const out = await callTool(params.name, params.arguments || {}, ctx);
        return reply({ content: [{ type: 'text', text: JSON.stringify(out) }] });
      } catch (e) {
        return reply({ isError: true, content: [{ type: 'text', text: `${e.code || 'error'}: ${e.message}` }] });
      }
    default:
      if (method.startsWith('notifications/')) return null;
      return fail(-32601, `Method not found: ${method}`);
  }
}

export async function handleMcp(request, ctx) {
  if (request.method === 'GET' || request.method === 'DELETE') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  let body;
  try { body = await request.json(); } catch { return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 }); }
  const batch = Array.isArray(body);
  const results = (await Promise.all((batch ? body : [body]).map((m) => handleOne(m, ctx)))).filter(Boolean);
  if (!results.length) return new Response(null, { status: 202 });
  return Response.json(batch ? results : results[0]);
}
