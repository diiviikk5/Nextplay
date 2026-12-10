/* Nextplay on Cloudflare Workers.
 * Static files (every page's HTML, the app, images) are served straight from Workers Static Assets
 * without running this script. It only runs when no static file matches:
 *   /data/<route>.json, /<route>.md   read out of the packed bundles (cf/pack.mjs)
 *   /api/md/<path>, /api/md/_catalog  markdown for AI agents (was api/md.js)
 *   /api/sponsor                      sponsor form email alert (api/sponsor.js)
 *   the vercel.json rewrites          /games-like/:slug -> /game/:slug and friends */
import sponsor from '../api/sponsor.js';

const SHARDS = 256;
const shardOf = key => { let h = 0x811c9dc5; for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h % SHARDS; };
const idxCache = new Map();

/* one file out of a pack: fetch the shard's index, then just that byte range of its bundle */
async function unpack(env, origin, kind, key) {
  const n = shardOf(key), name = `${kind}-${n}`;
  let idx = idxCache.get(name);
  if (!idx) {
    const r = await env.ASSETS.fetch(new Request(`${origin}/_pack/${name}.idx.json`));
    if (!r.ok) return null;
    idx = await r.json();
    if (idxCache.size > 600) idxCache.clear();
    idxCache.set(name, idx);
  }
  const hit = idx[key];
  if (!hit) return null;
  const [off, len] = hit;
  const r = await env.ASSETS.fetch(new Request(`${origin}/_pack/${name}.bin`, { headers: { Range: `bytes=${off}-${off + len - 1}` } }));
  if (!r.ok) return null;
  if (r.status === 206) return new Uint8Array(await r.arrayBuffer());
  return new Uint8Array(await r.arrayBuffer()).slice(off, off + len);   /* no range support: cut it out ourselves */
}

const MD = { 'Content-Type': 'text/markdown; charset=utf-8', 'X-Robots-Tag': 'noindex, follow', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' };
const mdMissing = path => `# Not found\n\n> There is no page at /${path}.\n\nSee the site map: [llms.txt](https://nextplaygame.me/llms.txt), or the catalog of every page: https://nextplaygame.me/api/md/_catalog\n`;
const mdReply = (request, status, body, extra = {}) => new Response(request.method === 'HEAD' ? null : body, {
  status,
  headers: { ...MD, 'X-Markdown-Tokens': String(Math.ceil((body.length || body.byteLength || 0) / 4)), 'Cache-Control': status === 200 ? 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400' : 'public, s-maxage=300', ...extra }
});
async function markdown(request, env, origin, path) {
  path = path.replace(/^\/+|\/+$/g, '').replace(/\.md$/, '');
  if (path.includes('..')) return mdReply(request, 404, mdMissing(path));
  let body = path ? await unpack(env, origin, 'md', `${path}.md`) : null;
  if (!body) { const r = await env.ASSETS.fetch(new Request(`${origin}/${path || 'index'}.md`)); if (r.ok) body = new Uint8Array(await r.arrayBuffer()); }
  if (!body) return mdReply(request, 404, mdMissing(path));
  const canonical = `https://nextplaygame.me/${path}`;
  return mdReply(request, 200, body, { 'Content-Location': canonical, Link: `<${canonical}>; rel="canonical"` });
}

/* the Node-style sponsor handler, run with a tiny req/res shim */
async function runSponsor(request, env) {
  globalThis.process = globalThis.process || { env: {} };
  for (const k of ['RESEND_API_KEY', 'SPONSOR_TO', 'SPONSOR_FROM']) if (env[k] != null) process.env[k] = env[k];
  const body = request.method === 'POST' ? await request.text() : '';
  const on = {};
  const req = { method: request.method, url: new URL(request.url).pathname, headers: Object.fromEntries(request.headers), body: undefined,
    on(ev, fn) { on[ev] = fn; if (ev === 'end') queueMicrotask(() => { if (body && on.data) on.data(body); on.end(); }); return req; }, destroy() {} };
  return new Promise(resolve => {
    const headers = new Headers();
    const res = { statusCode: 200, setHeader(k, v) { headers.set(k, String(v)); }, end(c) { resolve(new Response(c ?? null, { status: res.statusCode, headers })); } };
    Promise.resolve(sponsor(req, res)).catch(e => { res.statusCode = 500; res.end(String(e && e.message)); });
  });
}

const REWRITES = [
  [/^\/games-like\/([^/]+)\/?$/, '/game/$1'],
  [/^\/system-requirements\/([^/]+)\/?$/, '/game/$1'],
  [/^\/games\/([^/]+)\/[^/]+\/?$/, '/platform/$1'],
  [/^\/developer\/[^/]+\/?$/, '/developer'],
  [/^\/publisher\/[^/]+\/?$/, '/publisher'],
  [/^\/genre\/[^/]+\/?$/, '/genre']
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url), path = url.pathname, origin = url.origin;
    if (request.method === 'OPTIONS' && (path.startsWith('/api/md') || path.endsWith('.md'))) return new Response(null, { status: 204, headers: { ...MD, 'Access-Control-Max-Age': '86400' } });
    if (path === '/api/sponsor') return runSponsor(request, env);
    if (path === '/api/md/_catalog') return env.ASSETS.fetch(new Request(`${origin}/md-catalog.json`, request));
    if (path.startsWith('/api/md/') || path === '/api/md') return markdown(request, env, origin, path.slice(7));
    if (path.endsWith('.md')) return markdown(request, env, origin, path);
    if (path.startsWith('/data/') && path.endsWith('.json')) {
      const body = await unpack(env, origin, 'json', path.slice(1));
      if (body) return new Response(request.method === 'HEAD' ? null : body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400' } });
      return new Response('{"error":"not found"}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    }
    for (const [re, to] of REWRITES) if (re.test(path)) {
      const r = await env.ASSETS.fetch(new Request(origin + path.replace(re, to) + url.search, request));
      if (r.status !== 404) return r;
    }
    return env.ASSETS.fetch(request);   /* falls through to the 404 page */
  }
};
