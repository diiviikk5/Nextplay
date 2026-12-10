// Stage dist/ for Cloudflare Workers Static Assets (free plan: 20,000 files per deploy).
//
//   node cf/pack.mjs            dist/ -> cfdist/
//
// Every route has three files (index.html, data/<route>.json, <route>.md): ~46k files. The HTML
// stays as plain static files (served free, no Worker run). The per-route .json and .md files are
// packed into SHARDS bundles each (a .bin of the files back to back, plus a small .idx.json of
// key -> [offset, length]); cf/worker.js reads one entry out of a bundle with a Range request.
// Also writes _redirects (from vercel.json) and _headers.
import { readdirSync, statSync, mkdirSync, rmSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, dirname, sep } from 'node:path';

const root = join(dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '..');
const DIST = join(root, 'dist'), OUT = join(root, 'cfdist');
export const SHARDS = 256;
/* FNV-1a, the same in cf/worker.js */
export const shardOf = key => { let h = 0x811c9dc5; for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h % SHARDS; };

const walk = d => readdirSync(d).flatMap(n => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
const kindOf = rel => {
  if (rel.startsWith('data/') && rel.endsWith('.json') && rel.split('/').length > 2) return 'json';   // data/<dir>/... (top-level data/*.json stay plain)
  if (rel.endsWith('.md') && rel.includes('/')) return 'md';                                            // per-route markdown (root .md files stay plain)
  return null;
};

rmSync(OUT, { recursive: true, force: true });
const packs = { json: [...Array(SHARDS)].map(() => []), md: [...Array(SHARDS)].map(() => []) };
let plain = 0;
for (const f of walk(DIST)) {
  const rel = relative(DIST, f).split(sep).join('/'), kind = kindOf(rel);
  if (kind) { packs[kind][shardOf(rel)].push([rel, f]); continue; }
  const to = join(OUT, rel); mkdirSync(dirname(to), { recursive: true }); copyFileSync(f, to); plain++;
}
mkdirSync(join(OUT, '_pack'), { recursive: true });
let packed = 0;
for (const [kind, shards] of Object.entries(packs)) shards.forEach((list, i) => {
  const idx = {}, bufs = []; let off = 0;
  for (const [rel, f] of list) { const b = readFileSync(f); idx[rel] = [off, b.length]; bufs.push(b); off += b.length; packed++; }
  writeFileSync(join(OUT, '_pack', `${kind}-${i}.bin`), Buffer.concat(bufs));
  writeFileSync(join(OUT, '_pack', `${kind}-${i}.idx.json`), JSON.stringify(idx));
});

/* vercel.json redirects -> _redirects (Cloudflare syntax: * and :splat, :name placeholders) */
const v = JSON.parse(readFileSync(join(root, 'vercel.json'), 'utf8'));
const lines = [];
for (const r of v.redirects || []) {
  const code = r.permanent === false ? 302 : 301;
  const m = r.source.match(/:(\w+)\(([^)]+)\)/);
  if (m) {
    /* a regex parameter, e.g. :quarter(q[1-4]-2026): expand the alternatives it allows */
    const alts = m[2].match(/^q\[1-4\]-(\d{4})$/) ? [1, 2, 3, 4].map(q => `q${q}-${m[2].slice(-4)}`) : null;
    if (!alts) { console.warn('skipped redirect (unsupported pattern):', r.source); continue; }
    for (const a of alts) lines.push(`${r.source.replace(m[0], a)} ${r.destination.replace(':' + m[1], a)} ${code}`);
    continue;
  }
  const src = r.source.replace(/\/:\w+\*$/, '/*'), dst = r.destination.replace(/:\w+\*/, ':splat');
  lines.push(`${src} ${dst} ${code}`);
}
writeFileSync(join(OUT, '_redirects'), lines.join('\n') + '\n');

/* headers for the static files (the Worker sets its own) */
writeFileSync(join(OUT, '_headers'), `/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  X-Frame-Options: SAMEORIGIN
  Link: <https://nextplaygame.me/llms.txt>; rel="describedby"; type="text/plain", <https://nextplaygame.me/llms-full.txt>; rel="describedby"; type="text/plain", <https://nextplaygame.me/ai.txt>; rel="describedby"; type="text/plain"
/widget/*
  ! X-Frame-Options
/assets/*
  Cache-Control: public, max-age=31536000, immutable
/data/*
  Cache-Control: public, max-age=300, s-maxage=3600, stale-while-revalidate=86400
/index.md
  Content-Type: text/markdown; charset=utf-8
  X-Robots-Tag: noindex, follow
  Access-Control-Allow-Origin: *
`);
console.log(`cfdist: ${plain} plain files + ${SHARDS * 4} pack files (${packed} packed) = ${plain + SHARDS * 4} files; ${lines.length} redirects`);
