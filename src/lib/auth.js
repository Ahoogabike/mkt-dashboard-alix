// Cloudflare Access: verify the signed JWT Access adds to every request it lets through.
// https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/

let certCache = { at: 0, keys: null, team: null };

const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (c) => c.charCodeAt(0));
const decodeJson = (s) => JSON.parse(new TextDecoder().decode(b64url(s)));

async function getKeys(team) {
  if (certCache.keys && certCache.team === team && Date.now() - certCache.at < 3600_000) return certCache.keys;
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs: HTTP ${res.status}`);
  const { keys } = await res.json();
  certCache = { at: Date.now(), keys, team };
  return keys;
}

async function verifyJwt(token, env) {
  const [h, p, sig] = token.split('.');
  if (!h || !p || !sig) return null;
  const header = decodeJson(h), payload = decodeJson(p);
  if (header.alg !== 'RS256') return null;
  const jwk = (await getKeys(env.ACCESS_TEAM_DOMAIN)).find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(sig), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) return null;
  const nowS = Math.floor(Date.now() / 1000);
  if (payload.exp && payload.exp < nowS) return null;
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.ACCESS_AUD)) return null;
  if (payload.iss && payload.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) return null;
  return payload;
}

function isLocal(request) {
  const h = new URL(request.url).hostname;
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
}

// Returns { email } or null.
export async function currentUser(request, env) {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    return env.DEV_USER_EMAIL && isLocal(request) ? { email: env.DEV_USER_EMAIL.toLowerCase(), dev: true } : null;
  }
  const token = request.headers.get('Cf-Access-Jwt-Assertion')
    || (request.headers.get('Cookie') || '').match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1];
  if (!token) return null;
  try {
    const payload = await verifyJwt(token, env);
    return payload?.email ? { email: String(payload.email).toLowerCase() } : null;
  } catch { return null; }
}

export function canWrite(email, env) {
  const rules = String(env.EDITOR_EMAILS || '*').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return rules.some((r) => r === '*' || r === email || (r.startsWith('*@') && email.endsWith(r.slice(1))));
}

export function displayName(email) {
  const local = String(email || '').split('@')[0] || 'Someone';
  return local.split(/[._-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

// Constant-time string compare for the MCP token.
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
