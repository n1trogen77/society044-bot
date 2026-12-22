'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { server } = require('../server');

const home = 'https://society044.com/';
const get = path => fetch('http://127.0.0.1:' + server.address().port + path, { redirect: 'manual' });

before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});
after(() => server.close());

test('crawler instructions and sitemap resolve to the one public page', async () => {
  const robots = await get('/robots.txt');
  assert.equal(robots.status, 200);
  assert.match(robots.headers.get('content-type'), /^text\/plain/);
  const rules = await robots.text();
  assert.match(rules, /^Allow: \/$/m);
  assert.match(rules, /^Disallow: \/api\/$/m);
  // Some crawlers stop at the first matching rule.
  assert.ok(rules.indexOf('Disallow: /api/') < rules.indexOf('Allow: /'));
  assert.ok(rules.includes('Sitemap: ' + home + 'sitemap.xml'));

  const sitemap = await get('/sitemap.xml');
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.headers.get('content-type'), /^(application|text)\/xml/);
  const urls = Array.from((await sitemap.text()).matchAll(/<loc>(.*?)<\/loc>/g), m => m[1]);
  assert.deepEqual(urls, [home]);
});

test('public HTML identifies the brand, official channels and crawlable logo without JS', async () => {
  const response = await get('/');
  assert.equal(response.status, 200);
  assert.doesNotMatch(response.headers.get('x-robots-tag') || '', /noindex/);
  const html = await response.text();
  assert.ok(html.includes('<link rel="canonical" href="' + home + '">'));
  assert.match(html, /<title>SOCIETY 044 — [^<]+<\/title>/);
  const data = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  const site = data['@graph'].find(item => item['@type'] === 'WebSite');
  const org = data['@graph'].find(item => item['@type'] === 'Organization');
  assert.equal(site.publisher['@id'], org['@id']);
  for (const entity of [site, org]) {
    assert.equal(entity.url, home);
    assert.equal(entity.name, 'SOCIETY 044');
    assert.equal(entity.alternateName.toLowerCase(), 'society044');
  }
  for (const url of [...org.sameAs, ...org.contactPoint.map(c => c.url)]) {
    assert.ok(html.includes('href="' + url + '"'));
  }
  const logo = new URL(org.logo);
  assert.equal(logo.origin, new URL(home).origin);
  const image = await get(logo.pathname);
  assert.equal(image.status, 200);
  assert.match(image.headers.get('content-type'), /^image\/png/);
});

test('duplicates redirect locally, missing URLs and API responses stay out of search', async () => {
  const redirect = await get('/index.html?utm_source=telegram&ref=044');
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.get('location'), '/?utm_source=telegram&ref=044');
  const missing = await get('/example-missing-page');
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get('x-robots-tag'), /noindex/);
  const api = await get('/api/auth/config');
  assert.equal(api.status, 200);
  assert.match(api.headers.get('x-robots-tag'), /noindex/);
});
