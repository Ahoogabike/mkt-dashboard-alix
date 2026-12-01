#!/usr/bin/env node
// Add a tool to the dashboard from a saved HTML page (for example a Claude artifact you downloaded).
//
//   npm run add-module -- path/to/page.html my-tool "My tool" [--icon chart] [--description "What it does"]
//
// It copies the page to public/m/<id>/index.html, loads the compatibility layer
// (/shared/claude-shim.js) before the page's own scripts, and adds the tool to public/modules.json.
import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf('--' + name); if (i === -1) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
const icon = flag('icon') || 'grid';
const description = flag('description') || '';
const force = args.includes('--force'); if (force) args.splice(args.indexOf('--force'), 1);
const [src, id, title] = args;

if (!src || !id || !title) {
  console.error('Usage: npm run add-module -- <page.html> <id> "<Title>" [--icon wrench|radar|route|chart|list|grid] [--description "..."] [--force]');
  process.exit(1);
}
if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(id)) { console.error('id must be lowercase letters, digits and dashes, e.g. "dealer-map"'); process.exit(1); }

const registryPath = join(root, 'public', 'modules.json');
const registry = JSON.parse(await readFile(registryPath, 'utf8'));
const exists = registry.modules.some((m) => m.id === id);
if (exists && !force) { console.error(`A module "${id}" already exists. Use --force to replace its page.`); process.exit(1); }

let html = await readFile(src, 'utf8');
const SHIM = '<script src="/shared/claude-shim.js"></script>';
if (!html.includes('/shared/claude-shim.js')) {
  if (/<head[^>]*>/i.test(html)) html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${SHIM}`);
  else if (/<script/i.test(html)) html = html.replace(/<script/i, `${SHIM}\n<script`);
  else html = SHIM + '\n' + html;
}

const outDir = join(root, 'public', 'm', id);
await mkdir(outDir, { recursive: true });
const outFile = join(outDir, 'index.html');
try { await access(outFile); if (!force) throw new Error('exists'); } catch (e) { if (e.message === 'exists') { console.error(`${outFile} exists. Use --force.`); process.exit(1); } }
await writeFile(outFile, html);

if (exists) registry.modules = registry.modules.map((m) => (m.id === id ? { ...m, title, icon, ...(description ? { description } : {}) } : m));
else registry.modules.push({ id, title, description, icon });
await writeFile(registryPath, JSON.stringify(registry, null, 2) + '\n');

const uses = [...html.matchAll(/claude\.use\(\s*['"]([a-z]+)['"]/g)].map((m) => m[1]);
const unsupported = [...new Set(uses)].filter((u) => !['db', 'user', 'sample', 'downloads'].includes(u));
console.log(`Added "${title}" at /m/${id}/ and in modules.json.`);
if (unsupported.length) console.log(`Note: the page asks for ${unsupported.map((u) => `"${u}"`).join(', ')}, which the dashboard does not provide. Those parts will show as unavailable.`);
console.log('Next: npm run dev to check it, then commit and push to deploy.');
