import test from 'node:test';
import assert from 'node:assert/strict';
import { runLab, fixtureTransport } from './eapi-lab.mjs';
import { inspect } from './eapi-observe.mjs';

const config = { id: 41, baseUrl: 'https://example.invalid', credential: 'private-value',
  settings: { email: 'private-value@example.invalid' } };

test('positive and negative controls plus read-only probes', async () => {
  const rows = await runLab(config, (url, init) => {
    assert.equal(init.redirect, 'manual');
    assert.ok(!url.endsWith('/file'));
    return fixtureTransport(url, init);
  }, true);
  assert.deepEqual(rows.map(row => row.result), Array(4).fill('ok'));
  assert.equal(rows[0].probes.length, 7);
  assert.equal(rows[0].accepted, 1);
  assert.equal(rows[0].raw, 4);
  assert.equal(rows[0].events[1].issues.invalidHash, 1);
  assert.ok(!JSON.stringify(rows).includes('private-value'));
});

for (const [result, reply] of [
  ['both-empty', { success: 1, books: [] }],
  ['all-filtered', { success: 1, books: [{ title: 'private-value' }] }],
  ['response-error', { success: 1, exactMatch: { books: [] } }],
]) {
  test(result, async () => {
    const rows = await runLab(config, (url, init) => url.endsWith('/login')
      ? fixtureTransport(url, init) : Response.json(reply));
    assert.equal(rows[0].result, result);
    assert.ok(!JSON.stringify(rows).includes('private-value'));
  });
}

test('stop after throttle, including during control or exploration', async () => {
  for (const limit of [1, 2, 3, 10]) {
    let calls = 0;
    const rows = await runLab(config, (url, init) => ++calls === limit
      ? new Response('private-value', { status: 429 }) : fixtureTransport(url, init), true);
    assert.equal(calls, limit);
    assert.ok(!JSON.stringify(rows).includes('private-value'));
  }
});

test('schema redacts values and sensitive field names', () => {
  const out = inspect({ books: [{ title: 'private-value', password: 'private-value', user_id: 45 }] });
  assert.deepEqual(out.bookFields, { title: { string: 1 } });
  assert.ok(!JSON.stringify(out).includes('private-value'));
});
