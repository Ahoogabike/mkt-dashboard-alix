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
ok(tools.data?.result?.tools?.length === 9, `MCP tools/list (${tools.data?.result?.tools?.length})`);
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

// Live modules (plug-in connector)
const PAGE = '<!doctype html><html><head><title>Smoke tool</title></head><body><script>window.claude.use("db")</script>Hello</body></html>';
const add = await j('POST', '/api/modules', { title: 'Smoke tool', id: 'smoke-tool', icon: 'chart', description: 'test', html: PAGE });
ok(add.status === 200 && add.data.id === 'smoke-tool', `POST /api/modules -> ${add.status}`);
const dup = await j('POST', '/api/modules', { title: 'Smoke tool', id: 'smoke-tool', html: PAGE });
ok(dup.status === 409, 'adding same id again -> 409');
const clash = await j('POST', '/api/modules', { title: 'X', id: 'site-fixer', html: PAGE });
ok(clash.status === 409, 'built-in id refused');
const reg = await j('GET', '/api/modules');
ok(reg.data.modules.some((m) => m.id === 'smoke-tool' && m.origin === 'live'), 'registry lists live tool');
const pg = await fetch(BASE + '/m/smoke-tool/'); const pgText = await pg.text();
ok(pg.status === 200 && pgText.includes('/shared/claude-shim.js') && pgText.includes('Hello'), 'live page served with shim');
const redir = await fetch(BASE + '/m/smoke-tool', { redirect: 'manual' });
ok(redir.status === 302, '/m/<id> redirects to /m/<id>/');
const docw = await j('PUT', '/api/m/smoke-tool/doc', { path: 'things/a', data: { n: 1 } });
ok(docw.status === 200, 'live tool gets its own data namespace');
const meta = await j('PUT', '/api/modules/smoke-tool', { title: 'Smoke tool 2', icon: 'list', keepHtml: true });
ok(meta.status === 200 && meta.data.replaced, 'metadata edit keeps page');
const pg2 = await (await fetch(BASE + '/m/smoke-tool/')).text();
ok(pg2.includes('Hello'), 'page kept after metadata edit');
const linkAdd = await rpc('tools/call', { name: 'add_module', arguments: { title: 'Smoke link', id: 'smoke-link', url: 'https://example.com/' } });
ok(!linkAdd.data?.result?.isError, 'MCP add_module (url)');
const badHtml = await rpc('tools/call', { name: 'add_module', arguments: { title: 'Bad', html: 'just text' } });
ok(badHtml.data?.result?.isError === true, 'MCP add_module rejects non-page');
const lm2 = JSON.parse((await rpc('tools/call', { name: 'list_modules', arguments: {} })).data.result.content[0].text);
ok(lm2.length === 5 && lm2.find((m) => m.id === 'smoke-link')?.kind === 'url', 'MCP list_modules includes live tools');
const rmBuilt = await j('DELETE', '/api/modules/site-fixer');
ok(rmBuilt.status === 403, 'built-in tool cannot be removed');
await j('DELETE', '/api/m/smoke-tool/doc?path=things/a');
const rm1 = await j('DELETE', '/api/modules/smoke-tool');
const rm2 = await rpc('tools/call', { name: 'remove_module', arguments: { id: 'smoke-link' } });
ok(rm1.status === 200 && !rm2.data?.result?.isError, 'remove live tools');
const gone = await fetch(BASE + '/m/smoke-tool/');
ok(gone.status === 404, 'removed page -> 404');

console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
