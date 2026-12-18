import test from 'node:test';
import assert from 'node:assert/strict';
import { canonical, survey, summarizeBooks } from './eapi-corpus.mjs';
import { fixtureTransport } from './eapi-lab.mjs';

const config = { id: 51, baseUrl: 'https://example.invalid', credential: 'private-value',
  settings: { email: 'private-value@example.invalid' } };

test('ISBN checksums, X check digit and equivalent editions', () => {
  assert.equal(canonical('0-14-143951-3'), '9780141439518');
  assert.equal(canonical('9780141439518'), '9780141439518');
  assert.equal(canonical('0-8044-2957-X'), '9780804429573');
  assert.equal(canonical('0141439512'), null);
  assert.equal(canonical('9780141439519'), null);
});

test('count distinct identifiers without disclosing values or cover URLs', () => {
  const row = summarizeBooks([{ book: { cover: 'https://example.invalid/private-value?t=secret' },
    release: { isbn: '0141439513; 9780141439518; 9780141439519' } }], config.baseUrl);
  assert.equal(row.invalidChecksums, 1);
  assert.equal(row.multipleIdentifiers, 1);
  assert.equal(row.multipleDistinctIsbns, 0);
  assert.equal(row.covers.restricted, 1);
  assert.ok(!JSON.stringify(row).includes('private-value'));
});

test('one session, distinct records, sparse detail recovery, no file requests', async () => {
  const urls = [];
  const report = await survey(config, (url, init) => {
    urls.push(url);
    assert.equal(init.redirect, 'manual');
    if (url.endsWith('/login')) return fixtureTransport(url, init);
    const book = { id: 99, title: 'private-value', hash: 'abc', series: 'Stormlight Archive', volume: '2', extension: 'epub' };
    if (url.endsWith('/99/abc')) return Response.json({ success: 1, book: { ...book, identifier: '0141439513' } });
    const negative = new URLSearchParams(init.body).get('message').startsWith('zzqx');
    return Response.json({ success: 1, books: negative ? [] : [book] });
  });
  assert.equal(urls.filter(u => u.endsWith('/login')).length, 1);
  assert.equal(urls.length, 17);
  assert.equal(report.rows.length, 15);
  assert.equal(report.rows[3].expectedVolume, 1);
  assert.equal(report.distinctAccepted.records, 1);
  assert.deepEqual(report.details, [{ recovered: ['identifier'] }]);
  assert.ok(!JSON.stringify(report).includes('private-value'));
});

test('rate limit stops the entire survey', async () => {
  const report = await survey(config, (url, init) => url.endsWith('/login')
    ? fixtureTransport(url, init) : new Response('private-value', { status: 429 }));
  assert.equal(report.requests.length, 2);
  assert.equal(report.stopped, true);
  assert.ok(!JSON.stringify(report).includes('private-value'));
});
