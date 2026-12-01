// Smoke test against a running `npm run dev` (http://localhost:8787).
//   MCP_TOKEN must match .dev.vars. Run: npm test
const BASE = process.env.BASE || 'http://localhost:8787';
const TOKEN = process.env.MCP_TOKEN || 'local-test-token-0123456789abcdef';
let failed = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) failed++; };
const j = async (method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  let data = null; try { data = await r.json(); } catch {}
  return { status: r.status, data };
};
const rpc = (method, params, id = 1) => j('POST', `/mcp/${TOKEN}`, { jsonrpc: '2.0', id, method, params });

// Pages
for (const p of ['/', '/modules.json', '/shared/claude-shim.js', '/m/site-fixer/', '/m/mention-radar/', '/m/journey-tracker/']) {
  const r = await fetch(BASE + p); ok(r.status === 200, `GET ${p} -> ${r.status}`);
}
const me = await j('GET', '/api/me');
ok(me.status === 200 && me.data.email && me.data.canWrite === true, `/api/me -> ${me.data?.email} editor=${me.data?.canWrite}`);

// Document API
const M = '/api/m/journey-tracker';
const put = await j('PUT', `${M}/doc`, { path: 'items/smoke-1', data: { title: 'Smoke', run: '2026-12-01', status: 'todo', verdict: 'Pilot' } });
ok(put.status === 200 && put.data.version === 1, 'PUT creates doc v1');
const patch = await j('PATCH', `${M}/doc`, { path: 'items/smoke-1', patch: { status: 'done', 'howto.kpi': 'x' } });
ok(patch.status === 200 && patch.data.data.status === 'done' && patch.data.data.howto.kpi === 'x' && patch.data.version === 2, 'PATCH merges, dotted keys, bumps version');
const miss = await j('PATCH', `${M}/doc`, { path: 'items/nope', patch: { a: 1 } });
ok(miss.status === 404, 'PATCH on missing doc -> 404');
const list = await j('GET', `${M}/docs?collection=items`);
ok(list.status === 200 && list.data.docs.some((d) => d.id === 'smoke-1') && list.data.changedAt, 'list returns doc and clock');
const bad = await j('PUT', `${M}/doc`, { path: 'items', data: {} });
ok(bad.status === 400, 'collection path rejected as doc path');
const unknown = await j('GET', '/api/m/not-a-module/docs?collection=x');
ok(unknown.status === 404, 'unknown module -> 404');
const xorigin = await fetch(BASE + `${M}/doc`, { method: 'PATCH', headers: { 'content-type': 'application/json', Origin: 'https://evil.example' }, body: JSON.stringify({ path: 'items/smoke-1', patch: { a: 1 } }) });
ok(xorigin.status === 403, 'cross-origin write refused');
const del = await j('DELETE', `${M}/doc?path=items/smoke-1`);
ok(del.status === 200, 'DELETE');

// Claude sample without key
const s = await j('POST', '/api/sample', { prompt: 'hi', json: true });
ok(s.status !== 200 ? ['not_granted', 'upstream_error'].includes(s.data?.error?.code) : true, `sample -> ${s.status} ${s.data?.error?.code || 'ok'}`);

// MCP
const wrong = await fetch(`${BASE}/mcp/wrong-token-wrong-token-wrong`, { method: 'POST', body: '{}' });
ok(wrong.status === 404, 'MCP wrong token -> 404');
const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
ok(init.data?.result?.serverInfo?.name === 'mkt-dashboard-alix', 'MCP initialize');
const notif = await fetch(`${BASE}/mcp/${TOKEN}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
ok(notif.status === 202, 'MCP notification -> 202');
const tools = await rpc('tools/list', {});
ok(tools.data?.result?.tools?.length === 7, `MCP tools/list (${tools.data?.result?.tools?.length})`);
const bulk = await rpc('tools/call', { name: 'bulk_set', arguments: { module: 'mention-radar', docs: [
  { path: 'mentions/smoke-a', data: { title: 'A', status: 'new', channel: 'web', url: 'https://example.com/a', published: '2026-11-30', outlet: 'Example' } },
  { path: 'radar/state', data: { last_run: '2026-12-01T06:00:00Z', last_found: 1 } }] } });
ok(!bulk.data?.result?.isError && JSON.parse(bulk.data.result.content[0].text).written === 2, 'MCP bulk_set');
const ld = await rpc('tools/call', { name: 'list_docs', arguments: { module: 'mention-radar', collection: 'mentions' } });
ok(JSON.parse(ld.data.result.content[0].text).docs.length >= 1, 'MCP list_docs');
const lm = await rpc('tools/call', { name: 'list_modules', arguments: {} });
ok(JSON.parse(lm.data.result.content[0].text).length === 3, 'MCP list_modules');
const badmod = await rpc('tools/call', { name: 'get_doc', arguments: { module: 'nope', path: 'a/b' } });
ok(badmod.data?.result?.isError === true, 'MCP unknown module -> isError');
await rpc('tools/call', { name: 'delete_doc', arguments: { module: 'mention-radar', path: 'mentions/smoke-a' } });
await rpc('tools/call', { name: 'delete_doc', arguments: { module: 'mention-radar', path: 'radar/state' } });

console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
