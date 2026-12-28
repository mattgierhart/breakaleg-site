// Search page gate (marketing plan M32): a page that repeats another page's search or lacks
// something only the app can offer fails. The check itself is tools/seo-check.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check } from '../tools/seo-check.mjs';

const repo = new URL('..', import.meta.url).pathname;
const config = join(repo, 'tools/seo/config.json');

async function fixture(mutate) {
  const dir = await mkdtemp(join(tmpdir(), 'seo-'));
  for (const p of ['line-learning-app', 'tools/seo', 'sitemap.xml']) await cp(join(repo, p), join(dir, p), { recursive: true });
  const manifest = JSON.parse(await readFile(join(dir, 'tools/seo/pages.json'), 'utf8'));
  await mutate(dir, manifest);
  await writeFile(join(dir, 'tools/seo/pages.json'), JSON.stringify(manifest));
  return check(join(dir, 'tools/seo/config.json'));
}
const page = () => readFile(join(repo, 'line-learning-app/index.html'), 'utf8');

test('search pages as committed pass', async () => {
  assert.deepEqual((await check(config)).errors, []);
});

test('a second page for the same search fails', async () => {
  const r = await fixture(async (dir, m) => {
    await mkdir(join(dir, 'app-for-learning-lines'));
    await writeFile(join(dir, 'app-for-learning-lines/index.html'), (await page()).replaceAll('line-learning-app/', 'app-for-learning-lines/'));
    m.pages.push({ path: '/app-for-learning-lines/', query: 'app for learning lines' });
  });
  assert.ok(r.errors.some((e) => e.includes('answers the same search')), r.errors.join('\n'));
});

test('a page without an app-only section fails', async () => {
  const r = await fixture(async (dir) => {
    const html = (await page()).replace(/<section class="callout" data-app-only>[\s\S]*?<\/section>/, '');
    await writeFile(join(dir, 'line-learning-app/index.html'), html);
  });
  assert.ok(r.errors.some((e) => e.includes('no <section data-app-only>')), r.errors.join('\n'));
});

test('a page without JSON-LD fails', async () => {
  const r = await fixture(async (dir) => {
    const html = (await page()).replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, '');
    await writeFile(join(dir, 'line-learning-app/index.html'), html);
  });
  assert.ok(r.errors.some((e) => e.includes('no JSON-LD')), r.errors.join('\n'));
});

test('a page left out of the manifest fails, wherever it is', async () => {
  const r = await fixture(async (dir) => {
    await writeFile(join(dir, 'line-learning-app/duplicate.html'), await page());
    await mkdir(join(dir, 'learn-lines'));
    await writeFile(join(dir, 'learn-lines/index.html'), await page());
  });
  assert.equal(r.errors.filter((e) => e.includes('not in the manifest')).length, 2, r.errors.join('\n'));
});
