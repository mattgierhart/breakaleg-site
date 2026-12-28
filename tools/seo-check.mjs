#!/usr/bin/env node
// Search page quality check. No dependencies; Node 22+.
//
// Every page written to answer one search is listed in the page manifest with
// the search it answers. This check fails (exit 1) when a page:
//   - answers a search another page already answers, or reads too much like another page;
//   - has no section that only the app can offer (<section data-app-only>), or it is too thin;
//   - is missing basics: title, description, canonical, one h1, sitemap entry, valid JSON-LD;
//   - (care sites) has no cited sources (<section data-sources> with an https link);
//   - makes a claim the site has banned, or is not in the manifest at all.
// Google's spam policy on mass-produced pages applies to the whole site, so the
// gate runs on every pull request, not only when someone remembers.
//
// Usage: node tools/seo-check.mjs [--config path/to/config.json]
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, dirname, relative, resolve } from 'node:path';

const STOP = new Set(('a an and are as at be by can do does for from how i in is it my of on or should the their to ' +
  'what when where which who why with you your often much many').split(' '));

export const norm = (s) => s.toLowerCase().replace(/&amp;/g, '&').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
const stem = (w) => (w.length < 4 ? w : /ies$/.test(w) ? w.slice(0, -3) + 'y' : /(ss|us|is)$/.test(w) ? w : /(xes|ches|shes|sses)$/.test(w) ? w.slice(0, -2) : w.replace(/s$/, ''));
export const queryKey = (q) => [...new Set(norm(q).split(' ').filter((w) => w && !STOP.has(w)).map(stem))].sort().join(' ');

const decode = (s) => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&rsquo;|&lsquo;/g, "'").replace(/&[a-z]+;|&#\d+;/g, ' ');
export const textOf = (html) => decode(html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const words = (t) => (t.match(/[A-Za-z0-9'’]+/g) || []);
const section = (html, attr) => { const m = html.match(new RegExp(`<section[^>]*\\b${attr}\\b[^>]*>([\\s\\S]*?)</section>`, 'i')); return m ? m[1] : null; };
const meta = (html, name) => { const m = html.match(new RegExp(`<meta[^>]+name="${name}"[^>]+content="([^"]*)"`, 'i')); return m ? decode(m[1]) : null; };

function shingles(text, n = 3) {
  const w = words(text.toLowerCase()); const set = new Set();
  for (let i = 0; i + n <= w.length; i++) set.add(w.slice(i, i + n).join(' '));
  return set;
}
export function similarity(a, b) {
  const A = shingles(a), B = shingles(b); if (!A.size || !B.size) return 0;
  let inter = 0; for (const s of A) if (B.has(s)) inter++;
  return inter / (A.size + B.size - inter);
}

export function fileForPath(cfg, urlPath) {
  const p = urlPath.replace(/^\//, '');
  if (cfg.urlStyle === 'dir-index') return join(cfg.root, p.replace(/\/?$/, '/'), 'index.html');
  return join(cfg.root, `${p}.html`); // Cloudflare Pages serves /x from x.html
}

async function walk(dir) {
  let out = [];
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out = out.concat(await walk(p)); else if (e.name.endsWith('.html')) out.push(p);
  }
  return out;
}

export async function check(configPath) {
  const cfgDir = dirname(resolve(configPath));
  const cfg = JSON.parse(await readFile(configPath, 'utf8'));
  const repo = resolve(cfgDir, cfg.repoRoot || '..');
  cfg.root = resolve(repo, cfg.root);
  const manifest = JSON.parse(await readFile(resolve(cfgDir, cfg.manifest || 'pages.json'), 'utf8'));
  const pages = manifest.pages || [];
  const errors = []; const warnings = [];
  const fail = (path, msg) => errors.push(`${path}: ${msg}`);
  const sitemap = await readFile(resolve(repo, cfg.sitemap), 'utf8').catch(() => '');

  if (pages.length > (cfg.maxPages ?? 10)) errors.push(`manifest: ${pages.length} pages, cap is ${cfg.maxPages ?? 10} until the 90-day review`);

  // One search per page.
  const byKey = new Map();
  for (const p of pages) {
    if (!p.path || !p.query) { fail(p.path || '(no path)', 'every page needs a path and the one search it answers'); continue; }
    const k = queryKey(p.query);
    if (byKey.has(k)) fail(p.path, `answers the same search as ${byKey.get(k)} ("${p.query}")`);
    else byKey.set(k, p.path);
  }

  // Every page in a content folder must be in the manifest, so nothing skips the gate.
  const listed = new Set(pages.map((p) => resolve(fileForPath(cfg, p.path))));
  for (const d of cfg.contentDirs || []) {
    for (const f of await walk(resolve(cfg.root, d))) {
      if (cfg.ignore?.some((i) => relative(cfg.root, f) === i)) continue;
      if (!listed.has(resolve(f))) fail(relative(repo, f), 'is in a search-page folder but not in the manifest (add it with the one search it answers)');
    }
  }

  const bodies = [];
  for (const p of pages) {
    const file = fileForPath(cfg, p.path);
    let html;
    try { html = await readFile(file, 'utf8'); } catch { fail(p.path, `file ${relative(repo, file)} not found`); continue; }
    const url = cfg.site.replace(/\/$/, '') + p.path;

    const title = (html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1];
    if (!title) fail(p.path, 'no <title>');
    else {
      const t = decode(title);
      if (t.length > 65) warnings.push(`${p.path}: title is ${t.length} characters; Google usually cuts near 60`);
      const need = queryKey(p.query).split(' ').filter(Boolean);
      const have = new Set(norm(t).split(' ').map(stem));
      const missing = need.filter((w) => !have.has(w));
      if (missing.length > Math.floor(need.length / 3)) fail(p.path, `title leaves out the search's words: ${missing.join(', ')}`);
    }
    const desc = meta(html, 'description');
    if (!desc) fail(p.path, 'no meta description'); else if (desc.length < 70 || desc.length > 170) fail(p.path, `meta description is ${desc.length} characters (want 70 to 170)`);
    const canon = (html.match(/<link rel="canonical" href="([^"]+)"/i) || [])[1];
    if (canon !== url) fail(p.path, `canonical is ${canon || 'missing'}, want ${url}`);
    if (/noindex/i.test(meta(html, 'robots') || '')) fail(p.path, 'is marked noindex');
    const h1s = html.match(/<h1[\s>]/gi) || [];
    if (h1s.length !== 1) fail(p.path, `has ${h1s.length} <h1> elements (want 1)`);
    if (!sitemap.includes(`<loc>${url}</loc>`)) fail(p.path, 'is not in the sitemap');
    const jsonLd = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)];
    if (!jsonLd.length) fail(p.path, 'has no JSON-LD block');
    for (const m of jsonLd) {
      try { JSON.parse(m[1]); } catch (e) { fail(p.path, `JSON-LD does not parse: ${e.message}`); }
    }

    const main = (html.match(/<main[\s\S]*?<\/main>/i) || [html])[0];
    const mainText = textOf(main);
    const n = words(mainText).length;
    if (n < (cfg.minWords ?? 350)) fail(p.path, `only ${n} words in <main> (want at least ${cfg.minWords ?? 350}); thin pages hurt the whole site`);

    const appOnly = section(main, 'data-app-only');
    if (appOnly === null) fail(p.path, 'has no <section data-app-only>: say what only the app can offer this reader');
    else if (words(textOf(appOnly)).length < (cfg.appOnlyMinWords ?? 40)) fail(p.path, `data-app-only section has ${words(textOf(appOnly)).length} words (want ${cfg.appOnlyMinWords ?? 40}+) and must be specific to this page`);
    else if (!/apps\.apple\.com\/app\/id\d+/.test(appOnly)) fail(p.path, 'data-app-only section has no App Store link');

    if (cfg.requireSources) {
      const src = section(main, 'data-sources');
      if (src === null || !/href="https:\/\//.test(src)) fail(p.path, 'care advice needs <section data-sources> with at least one https source (extension service, RHS, ASPCA)');
    }
    const lower = mainText.toLowerCase();
    for (const b of cfg.bannedPhrases || []) if (lower.includes(b.toLowerCase())) fail(p.path, `uses a banned claim: "${b}"`);

    // Similarity is measured on the page's own advice, without the app section and sources.
    let own = main;
    for (const a of ['data-app-only', 'data-sources']) own = own.replace(new RegExp(`<section[^>]*\\b${a}\\b[^>]*>[\\s\\S]*?</section>`, 'i'), ' ');
    bodies.push({ path: p.path, text: textOf(own), appOnly: appOnly ? textOf(appOnly) : '' });
  }

  const max = cfg.similarityMax ?? 0.35;
  for (let i = 0; i < bodies.length; i++) for (let j = i + 1; j < bodies.length; j++) {
    const s = similarity(bodies[i].text, bodies[j].text);
    if (s > max) fail(bodies[j].path, `reads too much like ${bodies[i].path} (similarity ${s.toFixed(2)}, max ${max})`);
    const a = similarity(bodies[i].appOnly, bodies[j].appOnly);
    if (bodies[i].appOnly && a > (cfg.appOnlySimilarityMax ?? 0.6)) fail(bodies[j].path, `app section is nearly the same as ${bodies[i].path}'s (similarity ${a.toFixed(2)}); make it about this page's reader`);
  }
  return { errors, warnings, count: pages.length };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const i = process.argv.indexOf('--config');
  const cfgPath = i > -1 ? process.argv[i + 1] : 'seo/config.json';
  const { errors, warnings, count } = await check(cfgPath);
  for (const w of warnings) console.log(`warning  ${w}`);
  for (const e of errors) console.log(`FAIL     ${e}`);
  console.log(errors.length ? `\n${errors.length} problem(s) across ${count} search page(s).` : `All ${count} search page(s) pass.`);
  process.exit(errors.length ? 1 : 0);
}
