import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import plugin from './index.mjs';
import { summarize } from './live-validate.mjs';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const host = {
  buildSearchText: (query) => [query.title, query.author].filter(Boolean).join(' '),
  logger: { log() {}, warn() {} },
  fail: (failure, message) => Object.assign(new Error(message), { failure }),
  fetch: () => { throw new Error('offline plugin must not fetch'); },
};
const config = { id: 1, settings: { provider: 'mock' } };

assert.equal(plugin.apiVersion, 1);
assert.equal(plugin.type, 'zlib');
assert.match(plugin.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
assert.equal(plugin.label, 'Z-Library');
assert.equal(plugin.defaultBaseUrl, 'https://z-lib.sk');
assert.equal(plugin.settingsFields.find((field) => field.key === 'provider').default, 'eapi');
assert.equal(plugin.requiresCredential, true);
assert.deepEqual(plugin.mediaKinds, ['ebook']);
assert.equal(plugin.supportsIsbnSearch, true);
const isbnPreference = plugin.settingsFields.find((field) => field.key === 'isbnFirst');
assert.equal(isbnPreference.default, false);
assert.equal(isbnPreference.label, 'Prefer ISBN matches');
assert.match(isbnPreference.hint, /Search by ISBN/);
assert.deepEqual(plugin.settingsFields.find((field) => field.key === 'ebookFormats').options, ['epub', 'azw3', 'mobi', 'pdf']);

for (const name of ['search-isbn.json', 'search-title.json', 'empty.json']) {
  const { query, expectedGuids } = fixture(name);
  const results = await plugin.search(query, config, host);
  assert.deepEqual(results.map((result) => result.guid), expectedGuids, name);
  for (const result of results) {
    assert.equal(result.title, 'Pride and Prejudice');
    assert.equal(result.author, 'Jane Austen');
    assert.equal(result.isbn, '9780141439518');
    assert.equal(result.format, 'epub');
    assert.equal(result.seeders, null);
    assert.equal(result.leechers, null);
    assert.equal(result.primaryFileCount, 1);
  }
}

assert.equal((await plugin.test(config, host)).success, true);
const [release] = await plugin.search(fixture('search-title.json').query, config, host);
const file = await plugin.resolveFile(release, config, host);
assert.deepEqual(file, {
  url: 'https://www.gutenberg.org/ebooks/1342.epub3.images',
  fileName: 'Pride and Prejudice.epub', sizeBytes: null, format: 'epub',
});
await assert.rejects(plugin.resolveFile({ ...release, guid: 'unknown' }, config, host), { failure: 'error' });
assert.deepEqual(await plugin.search(fixture('search-title.json').query,
  { id: 1, settings: { provider: 'mock', ebookFormats: 'pdf' } }, host), []);

let nextId = 100;
function eapiCase(searchReplies, loginReply = fixture('eapi-login.json'), loginHeaders = {}, loginStatus = 200) {
  const calls = [];
  const logs = [];
  const config = {
    id: nextId++, baseUrl: 'https://example.invalid', credential: 'fixture-password',
    settings: { provider: 'eapi', email: 'fixture@example.invalid', ebookFormats: 'epub,azw3,mobi,pdf', languages: 'english' },
  };
  const testHost = {
    ...host,
    logger: { log: (message) => logs.push(message), warn: (message) => logs.push(message) },
    fetch: async (url, init) => {
      calls.push({ url, ...init });
      const login = url.endsWith('/user/login');
      const next = login ? loginReply : searchReplies.shift();
      if (next instanceof Response) return next;
      const reply = next && Object.hasOwn(next, 'body') && Object.hasOwn(next, 'status') ? next : { body: next, status: 200 };
      return Response.json(reply.body,
        { status: login ? loginStatus : reply.status, headers: login ? loginHeaders : {} });
    },
  };
  return { calls, logs, config, testHost };
}
const titleQuery = fixture('search-title.json').query;
// BookOrbit shares one deadline across the ISBN, title/author and title-only attempts.
for (const isbnFirst of [false, true]) {
  const setup = eapiCase([fixture('eapi-empty.json'), fixture('eapi-empty.json'), fixture('eapi-text.json')]);
  setup.config.settings.isbnFirst = isbnFirst;
  const signal = new AbortController().signal;
  const search = query => plugin.search(query, { ...setup.config }, setup.testHost, signal);
  assert.deepEqual(await search({ ...titleQuery, isbn13: '9780141439518' }), []);
  assert.deepEqual(await search(titleQuery), []);
  assert.equal((await search({ ...titleQuery, author: null })).length, 2);
  assert.deepEqual(setup.calls.slice(1).map(call => new URLSearchParams(call.body).get('message')),
    ['9780141439518', 'Pride and Prejudice Jane Austen', 'Pride and Prejudice']);
}
for (const change of ['deadline', 'limit', 'language', 'format', 'forget', 'no signal']) {
  const setup = eapiCase([fixture('eapi-empty.json'), fixture('eapi-empty.json'), fixture('eapi-text.json')]);
  const signal = change === 'no signal' ? undefined : new AbortController().signal;
  const { config, testHost } = setup;
  await plugin.search({ ...titleQuery, isbn13: '9780141439518' }, config, testHost, signal);
  const next = { ...titleQuery };
  if (change === 'limit') next.limit++;
  if (change === 'language') config.settings.languages = 'french';
  if (change === 'format') config.settings.ebookFormats = 'epub';
  if (change === 'forget') plugin.forget(config.id);
  const results = await plugin.search(next, config, testHost, change === 'deadline' ? new AbortController().signal : signal);
  assert.ok(results.length, change);
}
const searchPath = '/eapi/book/search';
assert.equal(plugin.settingsFields.find(field => field.key === 'enhancedTitles').default, false);
const cdn = 'https://s3proxy-alp2-covers.cdn-zlib.sk';
const sampleBook = { ...fixture('eapi-isbn.json').books[0], publisher: 'Penguin Classics', year: 2003,
  edition: 'Abridged Volume 2', cover: cdn + '/books/123.jpg' };
for (const enhancedTitles of [false, true]) {
  const setup = eapiCase([{ success: 1, books: [sampleBook] }, fixture('eapi-file-success.json')]);
  setup.config.settings.enhancedTitles = enhancedTitles;
  const [row] = await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.equal(row.title, sampleBook.title + (enhancedTitles ? ' (Penguin Classics, 2003)' : ''));
  assert.equal(row.bookTitle, sampleBook.title);
  assert.equal(row.coverUrl, sampleBook.cover);
  assert.equal(setup.calls.length, 2, 'no eager image fetch');
  const file = await plugin.resolveFile(row, setup.config, setup.testHost);
  assert.equal(file.fileName, 'Pride and Prejudice - Jane Austen.epub');
}
for (const [publisher, year, suffix] of [
  ['[FRA] Abridged', '2003', ' (2003)'], ['Volume 2', 0, ''], ['Pride', 'bad', ''],
  ['Éditions  du Seuil', null, ' (Éditions du Seuil)'], ['Private URL https://example.invalid', 2000, ' (2000)'],
]) {
  const setup = eapiCase([{ success: 1, books: [{ ...sampleBook, publisher, year }] }]);
  setup.config.settings.enhancedTitles = true;
  const [row] = await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.equal(row.title, sampleBook.title + suffix);
}
for (const cover of [null, '/local', cdn + '.example.invalid/a', cdn + '/a?t=private', cdn + '/a#token',
  cdn + '/a/../b', cdn.replace('https:', 'http:') + '/a', cdn.replace('//', '//user@') + '/a', 'https://127.0.0.1/a']) {
  const setup = eapiCase([{ success: 1, books: [{ ...sampleBook, cover }] }]);
  const [row] = await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.equal(row.coverUrl, undefined);
  assert.equal(await plugin.fetchCover({ coverUrl: cover }, setup.config, setup.testHost), null);
  assert.equal(setup.calls.length, 2);
}
{
  const headers = { 'content-type': 'image/jpeg' };
  const bytes = Uint8Array.of(255, 216, 255, 217);
  const replies = [new Response(bytes, { headers }), new Response(null, { status: 302, headers: { location: 'https://example.invalid' } }),
    new Response('html'), new Response(bytes, { headers: { ...headers, 'content-length': '2097153' } }),
    new Response(new Uint8Array(2097153), { headers }), new Response(null, { headers }), new Error('private detail')];
  const setup = eapiCase([]);
  let calls = 0;
  setup.testHost.fetch = async (url, init) => {
    assert.equal(url, sampleBook.cover);
    assert.deepEqual(init, { method: 'GET', redirect: 'manual' });
    const reply = replies[calls++];
    if (reply instanceof Error) throw reply;
    return reply;
  };
  const load = () => plugin.fetchCover({ coverUrl: sampleBook.cover }, setup.config, setup.testHost);
  const image = await load();
  assert.equal(image.contentType, 'image/jpeg');
  assert.deepEqual([...image.bytes], [...bytes]);
  for (let i = 1; i < replies.length; i++) assert.equal(await load(), null);
  assert.equal(calls, replies.length);
  assert.deepEqual(setup.logs, []);
}
for (const [reply, message] of [
  [fixture('eapi-empty.json'), /sample search returned no books/],
  [{ success: 1, books: [{ ...sampleBook, extension: 'pdf' }] }, /none of the sample results/],
  [{ success: 1, books: [{ ...sampleBook, hash: '' }] }, /none of the sample results/],
  [{ success: 1, books: null }, /valid list of books/],
]) {
  const setup = eapiCase([reply]);
  setup.config.settings.ebookFormats = 'epub';
  const outcome = await plugin.test(setup.config, setup.testHost);
  assert.equal(outcome.success, false);
  assert.match(outcome.error, message);
  assert.equal(setup.calls.length, 2);
}
const loginPath = '/eapi/user/login';
const challenge = (headers = { location: searchPath, 'set-cookie': 'challenge=fixture-token; Path=/; HttpOnly' },
  status = 307) => new Response('fixture redirect body', { status, headers });
{
  const redirect = challenge();
  const setup = eapiCase([redirect, fixture('eapi-text.json')]);
  const fetch = setup.testHost.fetch;
  setup.testHost.fetch = (url, init) => {
    if (setup.calls.length === 2) assert.equal(redirect.bodyUsed, true, 'discard the first body before retrying');
    return fetch(url, init);
  };
  const results = await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.equal(results[0].title, 'Pride and Prejudice');
  assert.deepEqual(setup.calls.map((call) => new URL(call.url).pathname), [loginPath, searchPath, searchPath]);
  const [, first, retry] = setup.calls;
  assert.equal(first.method, 'POST');
  assert.equal(first.redirect, 'manual');
  assert.deepEqual(retry, {
    ...first, headers: { ...first.headers, Cookie: `${first.headers.Cookie}; challenge=fixture-token` },
  });
}
for (const [status, error] of [
  [307, { failure: 'error', message: 'EAPI returned HTTP 307' }],
  [429, { failure: 'throttled', message: /temporarily limiting searches .*429.*multiple users/ }],
]) {
  const setup = eapiCase([challenge(), challenge(undefined, status)]);
  await assert.rejects(plugin.search(titleQuery, setup.config, setup.testHost), error);
  assert.deepEqual(setup.calls.map((call) => new URL(call.url).pathname), [loginPath, searchPath, searchPath]);
}
for (const [reason, location, cookie = 'challenge=fixture-token', status = 307] of [
  ['no Location', null],
  ['empty Location', ' '],
  ['malformed URL', 'https://['],
  ['malformed absolute URL', 'https:' + searchPath],
  ['empty authority', '///example.invalid' + searchPath],
  ['malformed relative URL', '\\eapi\\book\\search'],
  ['different host', 'https://other.example.invalid' + searchPath],
  ['different scheme', 'http://example.invalid' + searchPath],
  ['different port', 'https://example.invalid:8443' + searchPath],
  ['different path', '/eapi/book/other'],
  ['different query', searchPath + '?page=1'],
  ['different fragment', searchPath + '#fragment'],
  ['URL userinfo', 'https://fixture@example.invalid' + searchPath],
  ['different redirect status', searchPath, 'challenge=fixture-token', 308],
  ['no Set-Cookie', searchPath, null],
  ['bad cookie name', searchPath, 'bad name=fixture-token'],
  ['bad cookie value', searchPath, 'challenge=bad value'],
  ['different cookie path', searchPath, 'challenge=fixture-token; Path=/eapi/book/searc'],
  ['different cookie domain', searchPath, 'challenge=fixture-token; Domain=other.example.invalid'],
  ['expired cookie date', searchPath, 'challenge=fixture-token; Expires=Thu, 01 Jan 1970 00:00:00 GMT'],
  ['expired max age takes precedence', searchPath, 'challenge=fixture-token; Max-Age=0; Expires=Wed, 21 Oct 2099 07:28:00 GMT'],
  ['invalid host cookie prefix', searchPath, '__Host-challenge=fixture-token; Secure; Path=/eapi'],
  ['auth cookie alone', searchPath, 'REMIX_USERID=wrong-id; Path=/'],
]) {
  const headers = new Headers();
  if (location !== null) headers.set('location', location);
  if (cookie !== null) headers.set('set-cookie', cookie);
  const setup = eapiCase([challenge(headers, status)]);
  await assert.rejects(plugin.search(titleQuery, setup.config, setup.testHost),
    { failure: 'error', message: `EAPI returned HTTP ${status}` }, reason);
  assert.deepEqual(setup.calls.map((call) => new URL(call.url).pathname), [loginPath, searchPath], reason);
}
for (const fieldMode of ['separate', 'combined', 'fallback']) {
  const cookies = [
    'challenge=fixture-token; Path=/eapi; Expires=Wed, 21 Oct 2099 07:28:00 GMT',
    'route="fixture-route=="; Domain=.example.invalid; Path=/eapi; Secure; HttpOnly',
    'remix_userkey=wrong-key; Path=/',
    'Remix_UserId=wrong-id; Path=/',
    'ignore=outside-path; Path=/eapi/other',
  ];
  const headers = new Headers({ location: 'https://example.invalid' + searchPath });
  const fields = {
    separate: cookies,
    combined: [cookies.slice(0, 2).join(', ')],
    fallback: [cookies.join(', ')],
  }[fieldMode];
  for (const field of fields) headers.append('set-cookie', field);
  const redirect = challenge(headers);
  if (fieldMode === 'fallback') Object.defineProperty(redirect.headers, 'getSetCookie', { value: undefined });
  else assert.deepEqual(redirect.headers.getSetCookie(), fields, 'native headers preserve the original field boundaries');
  const setup = eapiCase([redirect, fixture('eapi-text.json')]);
  const results = await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.equal(results[0].title, 'Pride and Prejudice', fieldMode);
  assert.deepEqual(setup.calls.map((call) => new URL(call.url).pathname), [loginPath, searchPath, searchPath], fieldMode);
  const [, first, retry] = setup.calls;
  assert.deepEqual(retry, {
    ...first, headers: { ...first.headers, Cookie: `${first.headers.Cookie}; challenge=fixture-token; route="fixture-route=="` },
  }, fieldMode + ' sends both eligible cookies and preserves the original POST and authentication');
}
for (const [reason, cookies, expectedCookies] of [
  ['same-scope deletion', [
    'route=fixture-route',
    'route=; Domain=.SEARCH.EXAMPLE.INVALID; Path=/eapi/book; Max-Age=0',
  ], []],
  ['more specific path first', [
    'route=fixture-root; Path=/',
    'route=fixture-specific',
  ], ['route=fixture-specific', 'route=fixture-root']],
  ['deletion leaves the other path', [
    'route=fixture-root; Path=/',
    'route=fixture-specific; Path=/eapi/book',
    'route=; Max-Age=0',
  ], ['route=fixture-root']],
  ['same-scope replacement keeps creation order', [
    'route=fixture-original',
    'other=fixture-second; Path=/eapi/book',
    'route=fixture-replacement; Domain=search.example.invalid; Path=/eapi/book',
  ], ['route=fixture-replacement', 'other=fixture-second']],
  ['deletion leaves the other domain', [
    'route=fixture-host',
    'route=fixture-parent; Domain=example.invalid',
    'route=; Domain=.EXAMPLE.INVALID; Max-Age=0',
  ], ['route=fixture-host']],
]) {
  const headers = new Headers({ location: searchPath });
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  const setup = eapiCase([challenge(headers), fixture('eapi-text.json')]);
  setup.config.baseUrl = 'https://search.example.invalid';
  const search = plugin.search(titleQuery, setup.config, setup.testHost);
  if (expectedCookies.length === 0) {
    await assert.rejects(search, { failure: 'error', message: 'EAPI returned HTTP 307' }, reason);
    assert.deepEqual(setup.calls.map((call) => new URL(call.url).pathname), [loginPath, searchPath], reason);
  } else {
    const results = await search;
    assert.equal(results[0].title, 'Pride and Prejudice', reason);
    assert.deepEqual(setup.calls.map((call) => new URL(call.url).pathname), [loginPath, searchPath, searchPath], reason);
    const [, first, retry] = setup.calls;
    assert.ok(retry.headers.Cookie === [first.headers.Cookie, ...expectedCookies].join('; '), reason);
  }
}
{
  const setup = eapiCase([]);
  const authCookie = 'remix_userid=42; remix_userkey=fixture-session-key';
  const isbn = '9780141439518';
  const title = host.buildSearchText(titleQuery);
  const fetch = setup.testHost.fetch;
  const searches = new Map();
  const searchOrder = [];
  setup.testHost.fetch = async (url, init) => {
    if (url.endsWith(loginPath)) return fetch(url, init);
    const message = new URLSearchParams(init.body).get('message');
    searchOrder.push(message);
    const cookie = message === isbn ? 'challenge=fixture-isbn' : 'challenge=fixture-title';
    const requests = searches.get(message) ?? [];
    searches.set(message, requests);
    requests.push(init.headers.Cookie);
    if (requests.length === 1) return challenge({ location: searchPath, 'set-cookie': cookie });
    return Response.json(fixture('eapi-text.json'));
  };
  const results = await plugin.search({ ...titleQuery, isbn13: isbn }, setup.config, setup.testHost);
  assert.equal(results[0].title, 'Pride and Prejudice');
  assert.deepEqual(searchOrder.slice(0, 2), [isbn, title], 'both searches start before either retries');
  await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.deepEqual(searches.get(isbn), [authCookie, authCookie + '; challenge=fixture-isbn']);
  assert.deepEqual(searches.get(title), [authCookie, authCookie + '; challenge=fixture-title', authCookie]);
  assert.deepEqual(setup.calls.map((call) => new URL(call.url).pathname), [loginPath]);
}
{
  const setup = eapiCase([], fixture('eapi-login.json'),
    { location: loginPath, 'set-cookie': 'challenge=fixture-token' }, 307);
  await assert.rejects(plugin.search(titleQuery, setup.config, setup.testHost),
    { failure: 'error', message: 'EAPI returned HTTP 307' });
  assert.deepEqual(setup.calls.map((call) => new URL(call.url).pathname), [loginPath]);
  assert.equal(setup.calls[0].method, 'POST');
  assert.equal(setup.calls[0].redirect, 'manual');
}
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
{
  const profile = { success: 1, user: { downloads_limit: '50', downloads_today: 12 } };
  const setup = eapiCase([fixture('eapi-text.json'), profile]);
  setup.config.settings.ebookFormats = 'pdf';
  assert.deepEqual(await plugin.test(setup.config, setup.testHost),
    { success: true, indexerName: 'Z-Library (38 of 50 downloads remaining today)' });
  assert.deepEqual(setup.calls.map((call) => new URL(call.url).pathname), [loginPath, searchPath, '/eapi/user/profile']);
  const params = new URLSearchParams(setup.calls[1].body);
  assert.equal(params.get('limit'), '5');
  assert.deepEqual(params.getAll('extensions[]'), ['pdf']);
  assert.equal(setup.calls[2].method, 'GET');
  assert.equal(setup.calls[2].redirect, 'manual');
  assert.deepEqual(setup.calls[2].headers.Cookie, setup.calls[1].headers.Cookie);
}
{
  const login = fixture('eapi-login.json');
  Object.assign(login.user, { downloads_limit: 10, downloads_today: '11' });
  const setup = eapiCase([challenge(), fixture('eapi-text.json')], login);
  assert.deepEqual(await plugin.test(setup.config, setup.testHost),
    { success: true, indexerName: 'Z-Library (0 of 10 downloads remaining today)' });
  assert.deepEqual(setup.calls.map((call) => new URL(call.url).pathname), [loginPath, searchPath, searchPath]);
}
for (const profile of [challenge({}, 404), { success: 1, user: { downloads_limit: '10', downloads_today: '' } },
  { success: 0 }, new Response('invalid')]) {
  const setup = eapiCase([fixture('eapi-text.json'), profile]);
  assert.deepEqual(await plugin.test(setup.config, setup.testHost), { success: true, indexerName: 'Z-Library' });
}
{
  const failed = challenge({}, 500);
  const setup = eapiCase([challenge(), failed, challenge(), fixture('eapi-text.json'), {}]);
  assert.equal((await plugin.test(setup.config, setup.testHost)).success, true);
  assert.equal(failed.bodyUsed, true);
  assert.equal(setup.calls.length, 6, 'login, two searches with scoped redirects, profile');
  assert.deepEqual(setup.calls[3], setup.calls[1], 'new search drops the previous redirect cookie');
  assert.deepEqual(setup.calls[4], setup.calls[2]);
}
{
  const setup = eapiCase([challenge({}, 500), fixture('eapi-isbn.json')]);
  assert.equal((await plugin.search(titleQuery, setup.config, setup.testHost)).length, 1);
  assert.equal(setup.calls.length, 3);
  assert.deepEqual(setup.calls[1], setup.calls[2]);
}
{
  const setup = eapiCase([challenge({}, 500), challenge({}, 500)]);
  const result = await plugin.test(setup.config, setup.testHost);
  assert.equal(result.success, false);
  assert.match(result.error, /Login succeeded.*HTTP 500.*Try again later/);
  assert.equal(setup.calls.length, 3);
}
{
  const setup = eapiCase([challenge({}, 500), challenge({}, 401), challenge({}, 500)]);
  await assert.rejects(plugin.search(titleQuery, setup.config, setup.testHost), { eapiStatus: 500 });
  assert.equal(setup.calls.length, 5, 'refresh does not reset the HTTP 500 retry budget');
}
{
  const setup = eapiCase([challenge({ 'retry-after': '60' }, 500)]);
  await assert.rejects(plugin.search(titleQuery, setup.config, setup.testHost), { eapiStatus: 500 });
  assert.equal(setup.calls.length, 2, 'never retry ahead of a server cooldown');
}
for (const action of ['abort', 'forget']) {
  const setup = eapiCase([challenge({}, 500)]);
  const controller = new AbortController();
  const fetch = setup.testHost.fetch;
  setup.testHost.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (url.endsWith(searchPath)) setTimeout(() => {
      if (action === 'abort') controller.abort();
      else plugin.forget(setup.config.id);
    }, 10);
    return response;
  };
  await assert.rejects(plugin.search(titleQuery, setup.config, setup.testHost, controller.signal),
    { failure: action === 'abort' ? 'timeout' : 'unauthorized' });
  assert.equal(setup.calls.length, 2, 'do not retry a cancelled or forgotten search');
}
// Transient failures share one retry across status codes, redirects and renewal.
for (const status of [502, 503, 504]) {
  const failed = challenge({}, status);
  const setup = eapiCase([failed, fixture('eapi-isbn.json')]);
  assert.equal((await plugin.search(titleQuery, setup.config, setup.testHost)).length, 1);
  assert.equal(failed.bodyUsed, true);
  assert.deepEqual(setup.calls[1], setup.calls[2]);
  const delay = Number(setup.logs[0].match(/retrying once in (\d+)ms/)[1]);
  assert.ok(delay >= 350 && delay <= 650);
}
for (const code of ['ECONNRESET', 'UND_ERR_SOCKET', 'EAI_AGAIN', 'EACCES', 'ENOTFOUND', 'CERT_HAS_EXPIRED']) {
  const setup = eapiCase([fixture('eapi-isbn.json')]);
  const fetch = setup.testHost.fetch;
  let attempts = 0;
  setup.testHost.fetch = async (url, init) => {
    if (url.endsWith(searchPath) && ++attempts === 1) {
      const error = new TypeError('private transport detail', { cause: { code } });
      if (code === 'UND_ERR_SOCKET') {
        return new Response(new ReadableStream({ start(controller) { controller.error(error); } }));
      }
      throw error;
    }
    return fetch(url, init);
  };
  const pending = plugin.search(titleQuery, setup.config, setup.testHost);
  if (['ECONNRESET', 'UND_ERR_SOCKET', 'EAI_AGAIN'].includes(code)) {
    assert.equal((await pending).length, 1);
    assert.equal(attempts, 2);
  } else {
    await assert.rejects(pending, { failure: 'unreachable', message: 'EAPI request could not be completed' });
    assert.equal(attempts, 1);
  }
  assert.doesNotMatch(JSON.stringify(setup.logs), /private|fixture|Prejudice|example.invalid/);
}
{
  const setup = eapiCase([challenge({}, 502), challenge({}, 401), challenge({}, 504)]);
  await assert.rejects(plugin.search(titleQuery, setup.config, setup.testHost), { eapiStatus: 504 });
  assert.equal(setup.calls.length, 5);
}
{
  const setup = eapiCase([challenge({}, 503)]);
  const fetch = setup.testHost.fetch;
  const now = performance.now;
  let elapsed = 0;
  try {
    performance.now = () => elapsed;
    setup.testHost.fetch = (url, init) => {
      if (url.endsWith(searchPath)) elapsed = 7900;
      return fetch(url, init);
    };
    await assert.rejects(plugin.search(titleQuery, setup.config, setup.testHost), { eapiStatus: 503 });
    assert.equal(setup.calls.length, 2, 'skip retries when the backoff would exceed the window');
  } finally {
    performance.now = now;
  }
}
for (const value of [null, 'invalid', '0', 'Thu, 01 Jan 1970 00:00:00 GMT', '5']) {
  const now = Date.now;
  let clock = now();
  const headers = value === null ? {} : { 'retry-after': value };
  const setup = eapiCase([challenge(headers, 429), fixture('eapi-empty.json')]);
  const search = () => plugin.search(titleQuery, setup.config, setup.testHost);
  try {
    Date.now = () => clock;
    await assert.rejects(search(), { failure: 'throttled' });
    assert.equal(setup.calls[0].headers.source, undefined);
    assert.equal(setup.calls[1].headers.source, 'BookOrbit');
    assert.equal((await plugin.test(setup.config, setup.testHost)).error,
      'Requests are paused. Try again in ' + (value === '5' ? 5 : 60) + ' seconds.');
    clock += (value === '5' ? 5000 : 60000) - 1;
    await assert.rejects(search(), { failure: 'throttled' });
    assert.equal(setup.calls.length, 2);
    await assert.rejects(search(), { message: /in 1 second\.$/ });
    clock++;
    assert.deepEqual(await search(), []);
    assert.equal(setup.calls.length, 3);
  } finally {
    Date.now = now;
  }
}
for (const status of [429, 503]) {
  const now = Date.now;
  let clock = now();
  const header = status === 429 ? '60' : new Date(clock + 60000).toUTCString();
  const setup = eapiCase([challenge({ 'retry-after': header }, status), fixture('eapi-empty.json')]);
  const search = () => plugin.search(titleQuery, setup.config, setup.testHost);
  try {
    Date.now = () => clock;
    await assert.rejects(search(), status === 429 ? { failure: 'throttled' } : { eapiStatus: status });
    await assert.rejects(search(), { failure: 'throttled' });
    assert.match((await plugin.test(setup.config, setup.testHost)).error, /paused.*60 seconds/);
    assert.equal(setup.calls.length, 2, 'cooldown prevents even a new login');
    const other = eapiCase([fixture('eapi-empty.json')]);
    assert.deepEqual(await plugin.search(titleQuery, other.config, other.testHost), []);
    clock += 61000;
    assert.deepEqual(await search(), []);
  } finally {
    Date.now = now;
  }
}
{
  const redirect = challenge();
  redirect.headers.set('retry-after', '60');
  const setup = eapiCase([redirect, fixture('eapi-empty.json')]);
  const search = () => plugin.search(titleQuery, setup.config, setup.testHost);
  await assert.rejects(search(), { eapiStatus: 307 });
  setup.config.baseUrl += '/';
  await assert.rejects(search(), { failure: 'throttled' });
  assert.equal(setup.calls.length, 2, 'a redirect cannot bypass Retry-After');
  setup.config.baseUrl = 'https://other.invalid';
  assert.deepEqual(await search(), [], 'changing mirrors isolates cooldowns');
}
{
  const setup = eapiCase([challenge({}, 502), challenge({ 'retry-after': '60' }, 429)]);
  const search = () => plugin.search(titleQuery, setup.config, setup.testHost);
  const scheduled = deferred();
  setup.testHost.logger.warn = () => scheduled.resolve();
  const first = search();
  await scheduled.promise;
  await assert.rejects(search(), { failure: 'throttled' });
  await assert.rejects(first, { failure: 'throttled' });
  assert.equal(setup.calls.length, 3, 'a concurrent rate limit blocks an already scheduled retry');
}
for (const header of ['invalid', '0', '99999999999999999999999']) {
  const setup = eapiCase([challenge({ 'retry-after': header }, 502), fixture('eapi-empty.json')]);
  const search = () => plugin.search(titleQuery, setup.config, setup.testHost);
  await assert.rejects(search(), { eapiStatus: 502 });
  assert.equal(setup.calls.length, 2);
  if (header.startsWith('9')) {
    await assert.rejects(search(), { failure: 'throttled' });
    plugin.forget(setup.config.id);
  }
  assert.deepEqual(await search(), []);
}
{
  const setup = eapiCase([], {}, { 'retry-after': '60' }, 429);
  const search = () => plugin.search(titleQuery, setup.config, setup.testHost);
  await assert.rejects(search(), { failure: 'throttled' });
  await assert.rejects(search(), { failure: 'throttled' });
  assert.equal(setup.calls.length, 1);
}
{
  const setup = eapiCase([challenge({}, 504)]);
  const controller = new AbortController();
  const scheduled = deferred();
  setup.testHost.logger.warn = () => scheduled.resolve();
  const pending = plugin.search(titleQuery, setup.config, setup.testHost, controller.signal);
  await scheduled.promise;
  controller.abort();
  let timer;
  try {
    await Promise.race([assert.rejects(pending, { failure: 'timeout' }), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('cancellation waited for backoff')), 200);
    })]);
  } finally { clearTimeout(timer); }
  assert.equal(setup.calls.length, 2);
}
await Promise.all([401, 307, 503].map(async status => {
  const setup = eapiCase([fixture('eapi-isbn.json')]);
  const fetch = setup.testHost.fetch;
  const late = deferred();
  let attempts = 0;
  setup.testHost.fetch = (url, init) => {
    if (url.endsWith(searchPath) && ++attempts === (status === 307 ? 1 : 2)) return late.promise;
    return fetch(url, init);
  };
  const query = { ...titleQuery, isbn13: '9780141439518' };
  const results = await plugin.search(query, setup.config, setup.testHost, AbortSignal.timeout(4000));
  assert.equal(results.length, 1);
  assert.ok(setup.logs.includes('[zlib.search] slow query skipped'));
  late.resolve(challenge(undefined, status));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2, 'late responses cannot redirect or retry');
  assert.equal(setup.calls.filter(call => call.url.endsWith(loginPath)).length, 1);
  assert.doesNotMatch(JSON.stringify(setup.logs), /retrying|fixture|Prejudice/);
}));
for (const stage of [loginPath, searchPath]) {
  const setup = eapiCase([]);
  const fetch = setup.testHost.fetch;
  setup.testHost.fetch = (url, init) => {
    if (!url.endsWith(stage)) return fetch(url, init);
    throw new TypeError('private network detail', { cause: { code: 'ECONNREFUSED' } });
  };
  const result = await plugin.test(setup.config, setup.testHost);
  assert.equal(result.success, false);
  assert.match(result.error, stage === loginPath ? /Could not reach Z-Library/ : /Login succeeded.*could not be reached/);
  assert.doesNotMatch(result.error, /authentication failed|private network detail/);
}
{
  const setup = eapiCase([], {}, {}, 500);
  assert.match((await plugin.test(setup.config, setup.testHost)).error, /Login returned HTTP 500/);
  assert.equal(setup.calls.length, 1);
}
{
  const setup = eapiCase([], {}, {}, 429);
  assert.match((await plugin.test(setup.config, setup.testHost)).error, /limiting logins .*429/);
}
for (const [reply, expected] of [[challenge({ 'retry-after': '60' }, 503), /HTTP 503/], [challenge({}), /HTTP 307/],
  [challenge({}, 429), /temporarily limiting searches .*429.*multiple users/], [{ success: 1 }, /search failed/],
  [{ success: 0, error: 'upstream-private-text' }, /search failed/]]) {
  const setup = eapiCase([reply]);
  // BookOrbit prefixes errors with the configured source name.
  setup.testHost.fail = (kind, message) => host.fail(kind, 'Private source: ' + message);
  const result = await plugin.test(setup.config, setup.testHost);
  assert.equal(result.success, false);
  assert.match(result.error, /^Login succeeded/);
  assert.match(result.error, expected);
  assert.doesNotMatch(JSON.stringify([result, setup.logs]), /Private source|upstream-private-text|fixture-session-key/);
  assert.equal(setup.calls.length, 2);
}
{
  const setup = eapiCase([], {}, {}, 502);
  setup.testHost.fail = (kind, message) => host.fail(kind, 'Private source: ' + message);
  assert.deepEqual(await plugin.test(setup.config, setup.testHost),
    { success: false, error: 'Login returned HTTP 502 (server error). Try again later.' });
}
{
  const setup = eapiCase([]);
  setup.config.settings.ebookFormats = 'xyz';
  assert.equal((await plugin.test(setup.config, setup.testHost)).success, false);
  assert.equal(setup.calls.length, 0);
}
{
  const setups = [1, 2].map(() => eapiCase([fixture('eapi-empty.json'), fixture('eapi-empty.json')]));
  const search = (setup) => plugin.search(titleQuery, setup.config, setup.testHost);
  await Promise.all(setups.map(search));
  plugin.forget(setups[0].config.id);
  await Promise.all(setups.map(search));
  assert.deepEqual(setups.map(({ calls }) => calls.filter(call => call.url.endsWith(loginPath)).length), [2, 1]);
}
{
  const books = [1, '1', true, '0', false, 0].map((deleted, i) => ({
    ...fixture('eapi-isbn.json').books[0], id: i + 1, deleted, href: '/book/4/AbC123',
    filesize: ['0', '0', '0', ' 1234 ', '0', '1.2'][i], filesizeString: '2 KB',
  }));
  const setup = eapiCase([{ success: 1, books }]);
  setup.config.baseUrl = 'https://mirror.invalid:8443/path?private=discard#discard';
  const rows = await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.deepEqual(rows.map(row => row.sizeBytes), [1234, 0, 2000]);
  assert.equal(rows[0].infoUrl, 'https://mirror.invalid:8443/book/4/AbC123');
}
{
  const page = '/book/Az19BcDx02/pride-and-prejudice.html';
  const origin = 'https://example.invalid';
  const hrefs = [origin + page, '/book/101/AbC123/édition.html', '/book/opaque/%E6%9B%B8.html',
    undefined, '', '/', '//other.invalid' + page, 'https://other.invalid' + page, 'https://user@example.invalid' + page,
    page + '?token=private', page + '#private', '/book/abc/a%2Fb.html', '/book/abc/%ZZ.html',
    '/book/abc/a%252Fb.html', '/book/abc/../../profile', '/book/abc/file', '/eapi/book/101/AbC123/file'];
  const books = hrefs.map((href, i) => ({ ...fixture('eapi-isbn.json').books[0], id: 101 + i, href }));
  const setup = eapiCase([{ success: 1, books }]);
  const rows = await plugin.search({ ...titleQuery, limit: 50 }, setup.config, setup.testHost);
  assert.equal(rows.length, books.length);
  assert.equal(rows[0].guid, '101:AbC123');
  assert.equal(rows[0].infoUrl, origin + page);
  assert.equal(rows[1].infoUrl, origin + '/book/101/AbC123/%C3%A9dition.html');
  assert.equal(rows[2].infoUrl, origin + hrefs[2]);
  assert.ok(rows.slice(3).every(row => !('infoUrl' in row)), 'never guess a page or expose unsafe links');
}
{
  const setup = eapiCase(Array.from({ length: 9 }, () => fixture('eapi-empty.json')));
  await Promise.all([
    ...Array.from({ length: 5 }, () => plugin.search(titleQuery, setup.config, setup.testHost)),
    plugin.test(setup.config, setup.testHost),
  ]);
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/user/login')).length, 1,
    'concurrent cold searches and Test share one pending login');
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/book/search')).length, 6);
  await plugin.test(setup.config, setup.testHost);
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/user/login')).length, 2,
    'Test still refreshes a completed cached session');
}
{
  const loginReply = { success: 0, error: 'authentication failed' };
  const setup = eapiCase([fixture('eapi-empty.json')], loginReply);
  const results = await Promise.allSettled(Array.from({ length: 5 },
    () => plugin.search(titleQuery, setup.config, setup.testHost)));
  assert.equal(results.every((result) => result.status === 'rejected' && result.reason.failure === 'unauthorized'), true);
  assert.equal(setup.calls.length, 1, 'concurrent callers share a rejected login');
  Object.assign(loginReply, fixture('eapi-login.json'));
  await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/user/login')).length, 2,
    'failed pending login is evicted so a later attempt can succeed');
}
for (const oldFails of [false, true]) {
  const setup = eapiCase([]);
  const oldLogin = deferred();
  const oldStarted = deferred();
  let logins = 0;
  const usedSessions = [];
  setup.testHost.fetch = async (url, init) => {
    if (url.endsWith('/user/login')) {
      logins++;
      if (new URLSearchParams(init.body).get('password') === 'fixture-password') {
        oldStarted.resolve();
        return oldLogin.promise;
      }
      return Response.json({ success: 1, user: { id: 42, remix_userkey: 'new-fixture-session' } });
    }
    usedSessions.push(init.headers['remix-userkey']);
    return Response.json(fixture('eapi-empty.json'));
  };
  const oldSearch = plugin.search(titleQuery, structuredClone(setup.config), setup.testHost);
  const oldResult = Promise.allSettled([oldSearch]);
  await oldStarted.promise;
  setup.config.credential = 'replacement-fixture-password';
  await plugin.search(titleQuery, setup.config, setup.testHost);
  oldLogin.resolve(Response.json(oldFails ? fixture('eapi-auth-failure.json') : fixture('eapi-login.json')));
  assert.equal((await oldResult)[0].status, 'rejected');
  assert.equal(usedSessions.length, 1, 'a superseded login cannot start a search');
  await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.equal(logins, 2, 'old in-flight credentials cannot overwrite or evict the newer session');
  assert.equal(usedSessions.at(-1), 'new-fixture-session');
}
{
  const setup = eapiCase([fixture('eapi-empty.json')]);
  await plugin.search(titleQuery, setup.config, setup.testHost);
  const originalFetch = setup.testHost.fetch;
  const lateExpiry = deferred();
  let searches = 0;
  setup.testHost.fetch = (url, init) => {
    if (url.endsWith('/user/login')) return originalFetch(url, init);
    searches++;
    if (searches === 1) return Promise.resolve(Response.json({ success: 0 }, { status: 401 }));
    if (searches === 2) return lateExpiry.promise;
    return Promise.resolve(Response.json(fixture('eapi-empty.json')));
  };
  const first = plugin.search(titleQuery, setup.config, setup.testHost);
  const second = plugin.search(titleQuery, setup.config, setup.testHost);
  await first;
  lateExpiry.resolve(Response.json({ success: 0 }, { status: 401 }));
  await second;
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/user/login')).length, 2,
    'late expiry of the old session reuses the refreshed session without another login');
  assert.equal(searches, 4, 'each expired search retries once');
}
{
  const setup = eapiCase([fixture('eapi-empty.json')]);
  delete setup.config.settings.provider;
  assert.deepEqual(await plugin.search(titleQuery, setup.config, setup.testHost), [],
    'omitted provider selects EAPI');
  assert.equal(setup.calls[0].url, 'https://example.invalid/eapi/user/login');
}
{
  const setup = eapiCase([fixture('eapi-isbn.json')]);
  setup.config.settings.isbnFirst = true;
  const results = await plugin.search({ ...titleQuery, isbn13: '9780141439518' }, setup.config, setup.testHost);
  assert.equal(results.length, 1, 'ISBN result');
  assert.deepEqual(results[0], {
    guid: '101:AbC123', title: 'Pride and Prejudice', bookTitle: 'Pride and Prejudice',
    format: 'epub', sizeBytes: 1500000, seeders: null, leechers: null,
    primaryFileCount: 1, author: 'Jane Austen', isbn: '9780141439518', language: 'en',
  });
  assert.equal(setup.calls.length, 2, 'one login and one ISBN search');
  assert.equal(setup.calls[0].url, 'https://example.invalid/eapi/user/login');
  assert.equal(setup.calls[1].url, 'https://example.invalid/eapi/book/search');
  assert.equal(setup.calls[1].method, 'POST');
  assert.equal(setup.calls[1].headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(setup.calls[1].headers['remix-userid'], '42');
  assert.equal(setup.calls[1].headers['remix-userkey'], 'fixture-session-key');
  const body = new URLSearchParams(setup.calls[1].body);
  assert.equal(body.get('message'), '9780141439518');
  assert.equal(body.get('page'), '1');
  assert.equal(body.get('limit'), '10');
  assert.equal(body.get('order'), 'relevance');
  assert.deepEqual(body.getAll('languages[]'), ['english']);
  assert.deepEqual(body.getAll('extensions[]'), ['epub', 'azw3', 'mobi', 'pdf']);
  assert.equal(setup.calls[0].body.includes('fixture-password'), true);
  assert.equal(setup.logs.some((line) => /fixture-password|fixture-session-key|fixture@example.invalid/.test(line)), false);
}
{
  const pdf = fixture('eapi-text.json').books[0];
  const epub = fixture('eapi-isbn.json').books[0];
  const setup = eapiCase([{ success: 1, books: [pdf] }, { success: 1, books: [pdf, epub] }]);
  const results = await plugin.search({ ...titleQuery, isbn13: '9780141439518' }, setup.config, setup.testHost);
  assert.deepEqual(results.map((result) => result.format), ['pdf', 'epub'],
    'one ISBN PDF no longer hides an EPUB found by title/author; duplicate PDF appears once');
  assert.deepEqual(setup.calls.slice(1).map((call) => new URLSearchParams(call.body).get('message')),
    ['9780141439518', 'Pride and Prejudice Jane Austen']);
  for (const call of setup.calls.slice(1)) {
    const body = new URLSearchParams(call.body);
    assert.deepEqual(body.getAll('languages[]'), ['english']);
    assert.deepEqual(body.getAll('extensions[]'), ['epub', 'azw3', 'mobi', 'pdf']);
  }
}
{
  const book = fixture('eapi-isbn.json').books[0];
  const setup = eapiCase([
    { success: 1, books: [{ ...book, isbn: undefined, author: undefined, language: undefined, filesizeString: undefined }] },
    { success: 1, books: [book, book] },
  ]);
  const [result, duplicate] = await plugin.search({ ...titleQuery, isbn13: book.isbn }, setup.config, setup.testHost);
  assert.equal(duplicate, undefined);
  assert.equal(result.isbn, book.isbn, 'duplicate records fill missing matching metadata');
  assert.equal(result.author, book.author);
  assert.equal(result.language, 'en');
  assert.equal(result.sizeBytes, 1500000);
}
{
  const book = fixture('eapi-isbn.json').books[0];
  const setup = eapiCase([
    { success: 1, books: [book] },
    { success: 1, books: [{ ...book, isbn: '0141439513', filesizeString: '9 MB' }] },
  ]);
  const [result] = await plugin.search({ ...titleQuery, isbn13: book.isbn }, setup.config, setup.testHost);
  assert.equal(result.isbn, '9780141439518; 0141439513', 'duplicate records retain all stated ISBNs');
  assert.equal(result.sizeBytes, 1500000, 'existing provider metadata keeps precedence');
}
for (const limit of [1, 4, 50, 100]) {
  const book = fixture('eapi-isbn.json').books[0];
  const books = (offset) => Array.from({ length: 60 }, (_, index) => ({ ...book, id: offset + index }));
  const setup = eapiCase([{ success: 1, books: books(1000) }, { success: 1, books: books(2000) }]);
  const results = await plugin.search({ ...titleQuery, isbn13: book.isbn, limit }, setup.config, setup.testHost);
  const cap = Math.min(50, limit);
  assert.equal(results.length, cap, 'combined results respect requested limit and hard ceiling');
  assert.equal(results.filter((result) => result.guid.startsWith('1')).length, Math.ceil(cap / 2));
  assert.equal(results.filter((result) => result.guid.startsWith('2')).length, Math.floor(cap / 2),
    'text discovery retains a share even when the ISBN page fills the cap');
  assert.equal(setup.calls.slice(1).every((call) => new URLSearchParams(call.body).get('limit') === String(cap)), true);
}
{
  const book = fixture('eapi-isbn.json').books[0];
  const books = Array.from({ length: 50 }, (_, index) => ({ ...book, id: 1000 + index }));
  const setup = eapiCase([{ success: 1, books }, { success: 1, books: [...books.slice(0, 49), { ...book, id: 2000 }] }]);
  const results = await plugin.search({ ...titleQuery, isbn13: book.isbn, limit: 50 }, setup.config, setup.testHost);
  assert.equal(results.length, 50);
  assert.equal(new Set(results.map((result) => result.guid)).size, results.length);
  assert.equal(results.some((result) => result.guid.startsWith('2000:')), true,
    'duplicate-heavy pages still leave room for a unique text result');
}
for (const failedSide of [0, 1]) {
  for (const failure of ['timeout', 'throttled', 'unreachable', 'error']) {
    const setup = eapiCase([fixture('eapi-isbn.json')]);
    const originalFetch = setup.testHost.fetch;
    let searchIndex = 0;
    setup.testHost.fetch = (url, init) => {
      if (url.endsWith('/book/search') && searchIndex++ === failedSide) {
        return Promise.reject(host.fail(failure, 'private fixture-password fixture-session-key'));
      }
      return originalFetch(url, init);
    };
    const results = await plugin.search({ ...titleQuery, isbn13: '9780141439518' }, setup.config, setup.testHost);
    assert.equal(results.length, 1, `${failure} in either query preserves the other query's books`);
    assert.equal(setup.logs.includes('[zlib.search] partial results; failed queries=1'), true);
    assert.equal(setup.logs.some((line) => /fixture-password|fixture-session-key/.test(line)), false);
  }
}
for (const emptyOtherSide of [false, true]) {
  const setup = eapiCase(emptyOtherSide ? [fixture('eapi-empty.json')] : []);
  const originalFetch = setup.testHost.fetch;
  setup.testHost.fetch = (url, init) => {
    const isIsbn = new URLSearchParams(init.body).get('message') === '9780141439518';
    if (url.endsWith('/book/search') && (isIsbn || !emptyOtherSide)) return Promise.reject(host.fail('timeout', 'fixture timeout'));
    return originalFetch(url, init);
  };
  await assert.rejects(plugin.search({ ...titleQuery, isbn13: '9780141439518' }, setup.config, setup.testHost),
    { failure: 'timeout' }, 'failed queries with no books must not appear as a successful empty search');
}
{
  const setup = eapiCase([fixture('eapi-isbn.json'), fixture('eapi-text.json')]);
  const originalFetch = setup.testHost.fetch;
  const firstSearch = deferred();
  const bothStarted = deferred();
  let searches = 0;
  setup.testHost.fetch = async (url, init) => {
    const reply = originalFetch(url, init);
    if (url.endsWith('/book/search')) {
      searches++;
      if (searches === 1) await firstSearch.promise;
      else bothStarted.resolve();
    }
    return reply;
  };
  const pending = plugin.search({ ...titleQuery, isbn13: '9780141439518' }, setup.config, setup.testHost);
  let timer;
  try {
    await Promise.race([bothStarted.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('ISBN and text searches did not start together')), 3000);
    })]);
  } finally {
    clearTimeout(timer);
    firstSearch.resolve();
  }
  assert.deepEqual((await pending).map((result) => result.guid), ['101:AbC123', '202:Pdf456', '203:Epub789'],
    'searches start together and completion order does not change merge order');
}
{
  const expired = { body: { success: 0, error: 'session expired' }, status: 401 };
  const setup = eapiCase([expired, expired, fixture('eapi-isbn.json'), fixture('eapi-text.json')]);
  const results = await plugin.search({ ...titleQuery, isbn13: '9780141439518' }, setup.config, setup.testHost);
  assert.equal(results.length, 3);
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/user/login')).length, 2,
    'simultaneous expiry in both queries shares one renewal');
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/book/search')).length, 4);
}
{
  const expired = { body: { success: 0 }, status: 401 };
  const setup = eapiCase([expired, fixture('eapi-isbn.json'), expired]);
  assert.equal((await plugin.search({ ...titleQuery, isbn13: '9780141439518' }, setup.config, setup.testHost)).length, 1);
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/book/search')).length, 3,
    'only the expired query retries, once; a successful query is retained');
}
{
  const setup = eapiCase([fixture('eapi-isbn.json')]);
  await plugin.search({ ...titleQuery, isbn13: '9780141439518', title: '9780141439518', author: null }, setup.config, setup.testHost);
  assert.equal(setup.calls.length, 2, 'identical ISBN and text search strings issue one request');
}
{
  const setup = eapiCase([fixture('eapi-empty.json'), fixture('eapi-text.json')]);
  setup.config.settings.isbnFirst = true;
  assert.equal((await plugin.search({ ...titleQuery, isbn13: '9780141439518' }, setup.config, setup.testHost)).length, 2,
    'ISBN-first mode still falls back after an ISBN miss');
}
{
  const book = fixture('eapi-isbn.json').books[0];
  const setup = eapiCase([{ success: 1, books: [{ ...book,
    isbn: '978-0-14-143951-8; 0-8044-2957-x', isbn13: '978 0 14 143951 8',
    identifier: '0141439513; 12345678901234567890; ASIN:B08G9PRS1K',
  }] }]);
  const [result] = await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.equal(result.isbn, '9780141439518; 080442957X; 0141439513',
    'ISBN extraction normalizes hyphens/spaces and deduplicates without joining identifiers or keeping ASINs');
}
const languageCases = [
  ['pt', 'portuguese', 'pt'], ['por', 'portuguese', 'pt'], ['pt-BR', 'portuguese', 'pt'],
  ['POR_br', 'portuguese', 'pt'], ['ru', 'russian', 'ru'], ['rus', 'russian', 'ru'],
  ['zh', 'chinese', 'zh'], ['chi', 'chinese', 'zh'], ['zho-Hans-CN', 'chinese', 'zh'],
  ['en-US', 'english', 'en'], ['eng', 'english', 'en'], ['de', 'german', 'de'],
  ['deu', 'german', 'de'], ['ger-AT', 'german', 'de'], ['fr', 'french', 'fr'],
  ['fra', 'french', 'fr'], ['fre-CA', 'french', 'fr'], ['es', 'spanish', 'es'],
  ['spa', 'spanish', 'es'], ['nl', 'dutch', 'nl'], ['dut', 'dutch', 'nl'],
  ['ja', 'japanese', 'ja'], ['ar', 'arabic', 'ar'], ['uk', 'ukrainian', 'uk'],
  ['iw', 'hebrew', 'he'], ['mo', 'romanian', 'ro'], ['rum', 'romanian', 'ro'],
  ['in', 'indonesian', 'id'], ['ji', 'yiddish', 'yi'], ['jw', 'javanese', 'jv'],
  ['tl', 'tagalog', 'tl'], ['tgl-PH', 'tagalog', 'tl'], ['tw', 'twi', 'tw'],
  ['twi', 'twi', 'tw'], ['fil', 'filipino', undefined], ['haw', 'hawaiian', undefined],
];
for (const [input, expectedName, expectedCode] of languageCases) {
  const reply = fixture('eapi-isbn.json');
  reply.books[0].language = ` ${expectedName.toUpperCase()} `;
  const setup = eapiCase([reply]);
  setup.config.settings.languages = '';
  const results = await plugin.search({ ...titleQuery, language: input }, setup.config, setup.testHost);
  assert.deepEqual(new URLSearchParams(setup.calls[1].body).getAll('languages[]'), [expectedName],
    `${input} uses the base English language name in the provider request`);
  assert.equal(results[0].language, expectedCode, `${expectedName} returns its ISO 639-1 code`);
  if (expectedCode === undefined) assert.equal(Object.hasOwn(results[0], 'language'), false);
}
for (const [input, expectedCode] of [
  ['PT-br', 'pt'], ['por', 'pt'], ['chi', 'zh'], ['iw', 'he'], ['mo', 'ro'], ['tgl', 'tl'], ['twi', 'tw'],
  ['', undefined], [null, undefined], [42, undefined], ['Unknown language', undefined],
  ['zzz', undefined], ['not_a_code', undefined], ['constructor', undefined], ['__proto__', undefined],
]) {
  const reply = fixture('eapi-isbn.json');
  reply.books[0].language = input;
  const setup = eapiCase([reply]);
  const [result] = await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.equal(result.language, expectedCode, `provider language ${input} is normalized safely`);
  if (expectedCode === undefined) assert.equal(Object.hasOwn(result, 'language'), false);
}
{
  const setup = eapiCase([fixture('eapi-empty.json')]);
  setup.config.settings.languages = 'pt_BR, RUS, English, ger, fre, zh-Hans, tagalog, twi, Unknown language';
  await plugin.search({ ...titleQuery, language: 'ja' }, setup.config, setup.testHost);
  assert.deepEqual(new URLSearchParams(setup.calls[1].body).getAll('languages[]'),
    ['portuguese', 'russian', 'english', 'german', 'french', 'chinese', 'tagalog', 'twi', 'unknown language'],
    'source language overrides use the same mapping and preserve custom provider names');
}
for (const input of [null, '', 'zzz', 'not_a_code', 'unknown language']) {
  const setup = eapiCase([fixture('eapi-empty.json')]);
  setup.config.settings.languages = '';
  await plugin.search({ ...titleQuery, language: input }, setup.config, setup.testHost);
  assert.deepEqual(new URLSearchParams(setup.calls[1].body).getAll('languages[]'), input ? [input] : [],
    'unknown request filters are preserved rather than silently broadening the search');
}
{
  const setup = eapiCase([fixture('eapi-empty.json'), fixture('eapi-isbn.json')]);
  setup.config.settings.languages = '';
  await plugin.search({ ...titleQuery, isbn13: '9780141439518', language: 'pt-BR' }, setup.config, setup.testHost);
  assert.deepEqual(setup.calls.slice(1).map((call) => new URLSearchParams(call.body).getAll('languages[]')),
    [['portuguese'], ['portuguese']], 'ISBN and text fallback keep the same language filter');
}
{
  const setup = eapiCase([fixture('eapi-text.json')]);
  const results = await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.deepEqual(results.map((r) => r.guid), ['202:Pdf456', '203:Epub789'], 'title/author search and malformed rows');
  assert.equal(new URLSearchParams(setup.calls[1].body).get('message'), 'Pride and Prejudice Jane Austen');
  assert.equal(results[0].format, 'pdf');
  assert.equal(results[0].isbn, undefined, 'missing ISBN omitted');
  assert.equal(results[0].sizeBytes, null, 'missing size is null');
  assert.equal(results[1].format, 'epub');
  assert.equal(results[1].sizeBytes, 2048);
}
{
  const setup = eapiCase([fixture('eapi-empty.json'), fixture('eapi-text.json')]);
  const results = await plugin.search({ ...titleQuery, isbn13: '9780141439518' }, setup.config, setup.testHost);
  assert.equal(results.length, 2, 'ISBN miss falls back to text');
  assert.deepEqual(setup.calls.slice(1).map((call) => new URLSearchParams(call.body).get('message')),
    ['9780141439518', 'Pride and Prejudice Jane Austen']);
}
{
  const setup = eapiCase([fixture('eapi-empty.json')]);
  assert.deepEqual(await plugin.search(titleQuery, setup.config, setup.testHost), [], 'empty response');
}
{
  const setup = eapiCase([fixture('eapi-empty.json'), fixture('eapi-empty.json'), fixture('eapi-empty.json')]);
  await plugin.search(titleQuery, setup.config, setup.testHost);
  await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/user/login')).length, 1,
    'valid session reused across searches');
  setup.config.credential = 'replacement-fixture-password';
  await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/user/login')).length, 2,
    'changed credential invalidates cached session');
}
{
  const setup = eapiCase([
    { body: { success: 0 }, status: 401 }, fixture('eapi-empty.json'),
  ]);
  assert.deepEqual(await plugin.search(titleQuery, setup.config, setup.testHost), [],
    'expired search session is retried');
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/user/login')).length, 2);
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/book/search')).length, 2);
}
{
  const setup = eapiCase([
    { body: { success: 0, error: 'session expired' }, status: 200 }, fixture('eapi-empty.json'),
  ]);
  assert.deepEqual(await plugin.search(titleQuery, setup.config, setup.testHost), [],
    'body-level session expiry is retried');
}
{
  const setup = eapiCase([
    { body: { success: 0 }, status: 401 }, { body: { success: 0 }, status: 401 },
  ]);
  await assert.rejects(plugin.search(titleQuery, setup.config, setup.testHost), { failure: 'unauthorized' });
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/book/search')).length, 2,
    'failed retry stops after one attempt');
}
{
  const setup = eapiCase([], fixture('eapi-auth-failure.json'));
  await assert.rejects(plugin.search(titleQuery, setup.config, setup.testHost), { failure: 'unauthorized' });
  assert.equal((await plugin.test(setup.config, setup.testHost)).success, false, 'authentication failure test');
  assert.equal(setup.calls.every((call) => call.url.endsWith('/user/login')), true);
}
{
  const setup = eapiCase([], fixture('eapi-auth-failure.json'), {}, 400);
  await assert.rejects(plugin.search(titleQuery, setup.config, setup.testHost), { failure: 'unauthorized' });
}
{
  const setup = eapiCase([fixture('eapi-live-search-isbn.json')]);
  setup.config.settings.isbnFirst = true;
  const results = await plugin.search({ ...titleQuery, isbn13: '9780141439518' }, setup.config, setup.testHost);
  assert.equal(results.length, 2, 'ISBN pass keeps valid releases without identifier');
  assert.equal(results[0].isbn, '9780141439518; 0141439513');
  assert.equal(results[0].sizeBytes, 1200000, 'numeric filesize is bytes');
  assert.equal(results[1].isbn, undefined, 'missing identifier does not invent ISBN');
  assert.equal(results[1].format, 'pdf');
  assert.equal(results[1].sizeBytes, 2100000);
  assert.equal(setup.calls.length, 2, 'valid ISBN search results need no fallback');
}
{
  const setup = eapiCase([fixture('eapi-live-search-text.json')]);
  const results = await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.deepEqual(results.map((r) => r.format), ['pdf', 'epub']);
  assert.equal(results[0].sizeBytes, 2300000);
  assert.equal(results[1].sizeBytes, null, 'optional size missing');
  assert.equal(results[1].isbn, undefined, 'optional ISBN missing');
}
{
  const setup = eapiCase([fixture('eapi-text.json'), {}], { success: 1 }, { 'set-cookie': 'remix_userid=fixture-user; Path=/, remix_userkey=fixture-key; Path=/' });
  assert.equal((await plugin.test(setup.config, setup.testHost)).success, true, 'response cookie session fallback');
}
{
  const setup = eapiCase([fixture('eapi-text.json'), {}], { success: 1, user: { id: '', remix_userkey: '' } },
    { 'set-cookie': 'remix_userid=fixture-user; Path=/, remix_userkey=fixture-key; Path=/' });
  assert.equal((await plugin.test(setup.config, setup.testHost)).success, true, 'empty JSON session values use cookie fallback');
}
{
  const setup = eapiCase([fixture('eapi-empty.json')], fixture('eapi-login.json'),
    { 'set-cookie': 'remix_userid=wrong-cookie-id; Path=/, remix_userkey=wrong-cookie-key; Path=/' });
  await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.equal(setup.calls[1].headers['remix-userid'], '42', 'JSON user ID wins over cookie');
  assert.equal(setup.calls[1].headers['remix-userkey'], 'fixture-session-key', 'JSON user key wins over cookie');
}
{
  const setup = eapiCase([fixture('eapi-size-fallback.json')]);
  const [result] = await plugin.search(titleQuery, setup.config, setup.testHost);
  assert.equal(result.sizeBytes, 512000, 'display size used only when numeric size is missing');
}
{
  const response = Response.json({ success: 1, user: { id: 42, remix_userkey: 'fixture-secret', email: 'fixture@example.invalid' } },
    { headers: { 'set-cookie': 'remix_userid=fixture-user; remix_userkey=fixture-secret' } });
  const summary = JSON.stringify(summarize('/eapi/user/login', response, await response.json()));
  assert.equal(/fixture-secret|fixture-user|fixture@example.invalid/.test(summary), false, 'shape summary redacts values');
  assert.equal(summary.includes('body.user.remix_userkey'), true, 'session source path is retained');
}
{
  const privateUrl = 'https://personal.example.invalid/path/123?token=fixture-secret&expires=123';
  const response = Response.json({ success: 1, file: { downloadLink: privateUrl, allowDownload: true, extension: 'EPUB' } });
  const summary = JSON.stringify(summarize('/eapi/book/123/Hash123/file', response, await response.json(), 'https://example.invalid'));
  assert.equal(summary.includes(privateUrl) || summary.includes('Hash123') || summary.includes('fixture-secret'), false,
    'resolution probe redacts URL and provider identifiers');
  assert.equal(summary.includes('"downloadUrlExists":true'), true);
  assert.equal(summary.includes('"downloadUrlHostDiffersFromBase":true'), true);
}
const selectedRelease = { guid: '101:AbC123', title: 'Bad:/\\ *Title?\n', author: 'A|B<>', format: 'pdf', sizeBytes: 123456 };
{
  // Concurrent consumers of a shared login may resume in either order.
  const setup = eapiCase([fixture('eapi-empty.json')]);
  const fetch = setup.testHost.fetch;
  setup.testHost.fetch = (url, init) => {
    if (!url.endsWith('/file')) return fetch(url, init);
    setup.calls.push({ url, ...init });
    return Response.json(fixture('eapi-file-success.json'));
  };
  await Promise.all([
    plugin.search(titleQuery, setup.config, setup.testHost),
    plugin.resolveFile(selectedRelease, setup.config, setup.testHost),
  ]);
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/user/login')).length, 1,
    'search and file resolution share a pending login');
}
for (const status of [500, 502, 503, 504]) {
  const setup = eapiCase([challenge({}, status)]);
  await assert.rejects(plugin.resolveFile(selectedRelease, setup.config, setup.testHost), new RegExp('HTTP ' + status));
  assert.equal(setup.calls.length, 2, 'no network retry on a quota-consuming file request');
}
// A late response must not revive a forgotten source or displace its replacement.
for (const operation of ['search', 'resolve']) {
  for (const replacement of ['none', 'same', 'changed']) {
    const setup = eapiCase([fixture('eapi-empty.json'), fixture('eapi-empty.json')]);
    const started = deferred();
    const delayed = deferred();
    const fetch = setup.testHost.fetch;
    let oldCalls = 0;
    const oldHost = { ...setup.testHost, fetch(url, init) {
      oldCalls++;
      if (oldCalls === 2) {
        started.resolve();
        return delayed.promise;
      }
      return fetch(url, init);
    } };
    const request = operation === 'search' ? plugin.search(titleQuery, setup.config, oldHost)
      : plugin.resolveFile(selectedRelease, setup.config, oldHost);
    await started.promise;
    plugin.forget(setup.config.id);
    const current = structuredClone(setup.config);
    if (replacement === 'changed') {
      current.baseUrl = 'https://replacement.invalid';
      current.credential = 'replacement-fixture-password';
    }
    if (replacement !== 'none') await plugin.search(titleQuery, current, setup.testHost);
    delayed.resolve(Response.json({ success: 0 }, { status: 401 }));
    await assert.rejects(request, { failure: 'unauthorized' });
    assert.equal(oldCalls, 2, 'no further requests using stale settings');
    await plugin.search(titleQuery, current, setup.testHost);
    assert.equal(setup.calls.filter(call => call.url.endsWith(loginPath)).length, 2);
  }
}
for (const reply of [challenge(), fixture('eapi-empty.json')]) {
  const setup = eapiCase([reply]);
  const fetch = setup.testHost.fetch;
  setup.testHost.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (url.endsWith(searchPath)) plugin.forget(setup.config.id);
    return response;
  };
  assert.equal((await plugin.test(setup.config, setup.testHost)).success, false);
  assert.equal(setup.calls.length, 2, 'no redirect retry or profile lookup after forget');
}
{
  const setup = eapiCase([fixture('eapi-text.json'), { success: 1, user: { downloads_limit: 10, downloads_today: 3 } }]);
  const fetch = setup.testHost.fetch;
  setup.testHost.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (url.endsWith('/user/profile')) plugin.forget(setup.config.id);
    return response;
  };
  assert.equal((await plugin.test(setup.config, setup.testHost)).success, false, 'discard a stale profile result');
}
for (const message of ['Your account has unlimited downloads', 'Daily newsletter', 'Check your download quota',
  'Download limit has not been reached', 'You have not reached your daily download limit', 'File size limit exceeded']) {
  const setup = eapiCase([{ success: 0, error: 'Session expired', message }, fixture('eapi-file-success.json')]);
  assert.equal((await plugin.resolveFile(selectedRelease, setup.config, setup.testHost)).format, 'epub');
  assert.equal(setup.calls.length, 4, 'unrelated text must not block session recovery');
}
for (const expiresAgain of [false, true]) {
  const expired = { success: 0, error: 'session expired' };
  const setup = eapiCase([expired, expiresAgain ? expired : fixture('eapi-file-success.json')]);
  if (expiresAgain) {
    await assert.rejects(plugin.resolveFile(selectedRelease, setup.config, setup.testHost), { failure: 'unauthorized' });
  } else {
    assert.equal((await plugin.resolveFile(selectedRelease, setup.config, setup.testHost)).format, 'epub');
  }
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/user/login')).length, 2);
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/file')).length, 2,
    'HTTP 200 body-level file expiry retries once and stops if the renewed session also fails');
}
for (const refusal of [{ error: 'daily download quota reached' }, { message: 'Too many downloads' },
  { message: 'Daily allowance exhausted' }, { error: 'You have reached your daily download limit.' },
  { message: 'Download quota has been exceeded' }, { error: 'DOWNLOAD_LIMIT_REACHED' }, { error: 'Quota exceeded' },
  { error: 'session expired', message: 'DOWNLOAD_LIMIT' }]) {
  const setup = eapiCase([{ success: 0, ...refusal }]);
  await assert.rejects(plugin.resolveFile(selectedRelease, setup.config, setup.testHost),
    { failure: 'error', message: 'Z-Library download limit reached' });
  assert.equal(setup.calls.length, 2, 'download quotas do not trigger login or resolution retries');
}
for (const path of ['/user/login', '/book/search', '/file']) {
  for (const kind of ['tagged', 'TimeoutError', 'AbortError']) {
    const setup = eapiCase([]);
    const originalFetch = setup.testHost.fetch;
    const error = kind === 'tagged' ? host.fail('timeout', 'fixture host timeout')
      : new DOMException('private transport detail', kind);
    setup.testHost.fetch = (url, init) => url.endsWith(path) ? Promise.reject(error) : originalFetch(url, init);
    const operation = path === '/file' ? plugin.resolveFile(selectedRelease, setup.config, setup.testHost)
      : plugin.search(titleQuery, setup.config, setup.testHost);
    await assert.rejects(operation, (caught) => caught.failure === 'timeout' &&
      (kind === 'tagged' ? caught === error : !caught.message.includes('private transport detail')),
    `${kind} at ${path} retains timeout classification without exposing raw transport details`);
  }
}
{
  const setup = eapiCase([fixture('eapi-file-success.json')]);
  const file = await plugin.resolveFile(selectedRelease, setup.config, setup.testHost);
  assert.equal(file.url, fixture('eapi-file-success.json').file.downloadLink);
  assert.equal(file.format, 'epub', 'resolved extension wins');
  assert.equal(file.sizeBytes, 123456);
  assert.equal(file.fileName, 'Bad Title - A B.epub', 'unsafe filename characters removed');
  assert.equal(setup.calls.length, 2, 'login and one resolution request only');
  assert.equal(setup.calls[1].url, 'https://example.invalid/eapi/book/101/AbC123/file');
  assert.equal(setup.calls[1].method, 'GET');
  assert.equal(setup.calls[1].headers['remix-userid'], '42');
  assert.equal(setup.calls[1].headers['remix-userkey'], 'fixture-session-key');
  assert.match(setup.calls[1].headers.Cookie, /remix_userid=/);
  assert.equal(setup.logs.some((line) => /fixture-session-key|fixture-password|download\.example/.test(line)), false);
}
const filePath = '/eapi/book/101/AbC123/file';
// Mirror BookOrbit v3.14.0 RequestFulfillmentService.withTransientRetry:
// automated source failures get one retry after 500 ms, before failover.
// Use a virtual delay and count invocations as well as provider requests.
async function automatedGrab(resolve, delays) {
  try { return await resolve(); }
  catch (error) {
    if (!['throttled', 'timeout', 'unreachable'].includes(error.failure)) throw error;
    delays.push(500);
    return resolve();
  }
}
{
  const delays = [];
  let calls = 0;
  await automatedGrab(async () => {
    if (++calls === 1) throw host.fail('throttled', 'old quota classification');
  }, delays);
  assert.deepEqual(delays, [500]);
  assert.equal(calls, 2);
}
const resolveSelected = setup => plugin.resolveFile(selectedRelease, setup.config, setup.testHost);
const quotaReply = { success: 0, error: 'session expired', message: 'DOWNLOAD_LIMIT_REACHED' };
for (const status of [200, 401, 403]) {
  const setup = eapiCase([Response.json(quotaReply, { status }), fixture('eapi-empty.json'), fixture('eapi-file-success.json')]);
  const delays = [];
  const now = Date.now;
  let clock = now();
  try {
    Date.now = () => clock;
    await assert.rejects(automatedGrab(() => resolveSelected(setup), delays),
      { failure: 'error', message: 'Z-Library download limit reached' });
    assert.deepEqual(delays, [], 'no 500 ms source retry');
    assert.equal(setup.calls.length, 2, 'quota takes precedence over session renewal');
    assert.deepEqual(await plugin.search(titleQuery, setup.config, setup.testHost), []);
    clock += 299999;
    await assert.rejects(plugin.resolveFile({ ...selectedRelease, guid: '102:Next' }, setup.config, setup.testHost),
      { failure: 'error', message: /download limit reached/ });
    assert.equal(setup.calls.length, 3, 'only the search reached the provider during the quota pause');
    clock++;
    assert.equal((await resolveSelected(setup)).format, 'epub');
  } finally { Date.now = now; }
}
// A concurrent refusal must also stop an already-running grab from sending
// a second request for a cookie challenge or renewing a rejected session.
for (const late of [challenge({ location: filePath, 'set-cookie': 'challenge=fixture-token; Path=/eapi/book' }),
  new Response(null, { status: 401 })]) {
  const setup = eapiCase([quotaReply]);
  const started = deferred();
  const delayed = deferred();
  const fetch = setup.testHost.fetch;
  setup.testHost.fetch = (url, init) => {
    if (!url.endsWith(filePath)) return fetch(url, init);
    setup.calls.push({ url, ...init });
    started.resolve();
    return delayed.promise;
  };
  const pending = resolveSelected(setup);
  await started.promise;
  await assert.rejects(plugin.resolveFile({ ...selectedRelease, guid: '102:Next' }, setup.config, setup.testHost),
    { failure: 'error', message: /download limit reached/ });
  delayed.resolve(late);
  await assert.rejects(pending, { failure: 'error', message: /download limit reached/ });
  assert.equal(setup.calls.length, 3, 'one shared login and two initial file requests');
}
{
  const setup = eapiCase([challenge({}, 429), fixture('eapi-file-success.json')]);
  const fetch = setup.testHost.fetch;
  setup.testHost.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (response.status === 429) plugin.forget(setup.config.id);
    return response;
  };
  await assert.rejects(resolveSelected(setup), { failure: 'error' });
  assert.equal((await resolveSelected(setup)).format, 'epub', 'late 429 cannot pause a forgotten source');
}
for (const reset of ['forget', 'credential', 'baseUrl']) {
  const setup = eapiCase([quotaReply, fixture('eapi-file-success.json')]);
  await assert.rejects(resolveSelected(setup), { failure: 'error' });
  if (reset === 'forget') plugin.forget(setup.config.id);
  else setup.config[reset] = reset === 'baseUrl' ? 'https://other.invalid' : 'changed';
  assert.equal((await resolveSelected(setup)).format, 'epub');
}
{
  const setup = eapiCase([fixture('eapi-file-limit.json'), fixture('eapi-file-success.json')]);
  await assert.rejects(resolveSelected(setup), { failure: 'error' });
  assert.equal((await resolveSelected(setup)).format, 'epub', 'ambiguous refusal does not pause downloads');
}
for (const [status, hint, seconds] of [
  [429, '120', 120], [429, null, 60], [429, 'invalid', 60], [429, '0', 60],
  [429, 'Thu, 01 Jan 1970 00:00:00 GMT', 60], [429, '7200', 3600],
  [429, 'date', 90], [503, '30', 30], [307, '15', 15],
]) {
  const now = Date.now;
  let clock = Math.floor(now() / 1000) * 1000;
  const headers = { location: filePath, 'set-cookie': 'challenge=fixture-token; Path=/eapi/book' };
  if (hint !== null) headers['retry-after'] = hint === 'date' ? new Date(clock + 90000).toUTCString() : hint;
  const setup = eapiCase([challenge(headers, status), fixture('eapi-file-success.json')]);
  const delays = [];
  try {
    Date.now = () => clock;
    await assert.rejects(automatedGrab(() => resolveSelected(setup), delays), { failure: 'error' });
    assert.equal(setup.calls.length, 2, 'no immediate redirect or transport replay');
    clock += seconds * 1000 - 1;
    await assert.rejects(automatedGrab(() => resolveSelected(setup), delays), { failure: 'error', cooldownSeconds: 1 });
    assert.deepEqual(delays, []);
    await assert.rejects(plugin.search(titleQuery, setup.config, setup.testHost), { failure: 'throttled' });
    assert.equal(setup.calls.length, 2);
    clock++;
    assert.equal((await resolveSelected(setup)).format, 'epub');
  } finally { Date.now = now; }
}
{
  const setup = eapiCase([], {}, { 'retry-after': '90' }, 429);
  const delays = [];
  await assert.rejects(automatedGrab(() => resolveSelected(setup), delays), { failure: 'error', message: /429/ });
  await assert.rejects(automatedGrab(() => resolveSelected(setup), delays), { failure: 'error', message: /paused/ });
  assert.deepEqual(delays, []);
  assert.equal(setup.calls.length, 1, 'active cooldown prevents another login');
}
{
  const setup = eapiCase([challenge({}, 429)]);
  await assert.rejects(plugin.search(titleQuery, setup.config, setup.testHost), { failure: 'throttled' });
  await assert.rejects(resolveSelected(setup), { failure: 'error', message: /paused/ });
  assert.equal(setup.calls.length, 2, 'resolution respects search cooldown');
}
const fileChallenge = (location = filePath) => challenge({ location, 'set-cookie': 'challenge=fixture-token; Path=/eapi/book' });
{
  const setup = eapiCase([fileChallenge(), fixture('eapi-file-success.json'), fixture('eapi-file-success.json')]);
  const result = await plugin.resolveFile(selectedRelease, setup.config, setup.testHost);
  assert.equal(result.format, 'epub');
  const [, first, retry] = setup.calls;
  assert.equal(retry.url, first.url);
  assert.equal(retry.method, 'GET');
  assert.equal(retry.redirect, 'manual');
  assert.deepEqual(retry.headers, { ...first.headers, Cookie: `${first.headers.Cookie}; challenge=fixture-token` });
  await plugin.resolveFile(selectedRelease, setup.config, setup.testHost);
  assert.equal(setup.calls[3].headers.Cookie, first.headers.Cookie, 'cookie is request-scoped');
  assert.deepEqual(setup.logs, ['[zlib.resolve] format=epub', '[zlib.resolve] format=epub']);
}
for (const [response, reason, attempts = 1] of [
  [fileChallenge('https://other.invalid/?secret=fixture-token'), 'other-origin'],
  [fileChallenge('http://example.invalid' + filePath), 'non-https'],
  [fileChallenge('/login?secret=fixture-token'), 'other-path'],
  [fileChallenge(filePath + '?secret=fixture-token'), 'changed-url'],
  [challenge({}), 'missing-location'],
  [fileChallenge('https://['), 'invalid-location'],
  [challenge({ location: filePath }), 'no-eligible-cookie'],
  [fileChallenge(), 'retry-limit', 2],
]) {
  const setup = eapiCase([response, fileChallenge()]);
  await assert.rejects(plugin.resolveFile(selectedRelease, setup.config, setup.testHost),
    { failure: 'error', message: 'Z-Library file endpoint returned HTTP 307' });
  assert.equal(setup.calls.length, 1 + attempts, reason);
  assert.deepEqual(setup.logs, [`[zlib.resolve] HTTP 307 reason=${reason}`]);
}
for (const [fixtureName, expected] of [
  ['eapi-file-no-object.json', /no file record/],
  ['eapi-file-no-link.json', /no download link/],
  ['eapi-file-limit.json', /download limit reached or book unavailable/],
  ['eapi-file-malformed.json', /no file record/],
]) {
  const setup = eapiCase([fixture(fixtureName)]);
  await assert.rejects(plugin.resolveFile(selectedRelease, setup.config, setup.testHost),
    (error) => error.failure === 'error' && expected.test(error.message), fixtureName);
}
{
  const setup = eapiCase([{ body: { success: 0, error: 'unavailable' }, status: 200 }]);
  await assert.rejects(plugin.resolveFile(selectedRelease, setup.config, setup.testHost),
    { failure: 'error', message: 'book is no longer available' });
}
for (const [status, failure] of [[401, 'unauthorized'], [404, 'error'], [429, 'error']]) {
  const reply = { body: { success: 0 }, status };
  const setup = eapiCase(status === 401 ? [reply, reply] : [reply]);
  await assert.rejects(plugin.resolveFile(selectedRelease, setup.config, setup.testHost), { failure });
}
{
  const setup = eapiCase([
    { body: { success: 0 }, status: 401 },
    fixture('eapi-file-success.json'),
  ]);
  const file = await plugin.resolveFile(selectedRelease, setup.config, setup.testHost);
  assert.equal(file.format, 'epub', 'stale session is renewed once');
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/user/login')).length, 2);
  assert.equal(setup.calls.filter((call) => call.url.endsWith('/file')).length, 2);
}
{
  const setup = eapiCase([{ success: 1, file: {
    downloadLink: 'https://download.example.invalid/fallback', allowDownload: true,
  } }]);
  const file = await plugin.resolveFile(selectedRelease, setup.config, setup.testHost);
  assert.equal(file.format, 'pdf', 'release format fallback');
  assert.equal(file.fileName.endsWith('.pdf'), true);
}
{
  const setup = eapiCase([fixture('eapi-file-success.json')]);
  await assert.rejects(plugin.resolveFile({ ...selectedRelease, guid: 'broken' }, setup.config, setup.testHost),
    { failure: 'error' });
  await assert.rejects(plugin.resolveFile({ ...selectedRelease, guid: '101:' }, setup.config, setup.testHost),
    { failure: 'error' });
  await assert.rejects(plugin.resolveFile({ ...selectedRelease, guid: ':AbC123' }, setup.config, setup.testHost),
    { failure: 'error' });
  assert.equal(setup.calls.length, 0, 'invalid ID or hash refused before login');
}
{
  for (const path of [loginPath, '/file']) {
    const setup = eapiCase([]);
    const originalFetch = setup.testHost.fetch;
    let attempts = 0;
    setup.testHost.fetch = (url, init) => {
      if (!url.endsWith(path)) return originalFetch(url, init);
      attempts++;
      throw Object.assign(new Error('network reset'), { code: 'ECONNRESET' });
    };
    await assert.rejects(plugin.resolveFile(selectedRelease, setup.config, setup.testHost), { failure: 'unreachable' });
    assert.equal(attempts, 1);
  }
}
{
  const setup = eapiCase([]);
  const originalFetch = setup.testHost.fetch;
  setup.testHost.fetch = (url, init) => url.endsWith('/file')
    ? Promise.resolve(new Response('not json', { status: 200 })) : originalFetch(url, init);
  await assert.rejects(plugin.resolveFile(selectedRelease, setup.config, setup.testHost), { failure: 'error' });
}
{
  const setup = eapiCase([]);
  setup.testHost.fetch = async () => { throw new Error('private URL and credentials must stay hidden'); };
  await assert.rejects(plugin.search(titleQuery, setup.config, setup.testHost),
    (error) => error.failure === 'unreachable' && !error.message.includes('private URL'));
}
{
  const setup = eapiCase([{ success: 1, file: {
    downloadLink: 'http://download.example.invalid/unsafe', allowDownload: true, extension: 'epub',
  } }]);
  await assert.rejects(plugin.resolveFile(selectedRelease, setup.config, setup.testHost), { failure: 'error' });
}
const hasGraphemes = typeof globalThis.Intl?.Segmenter === 'function';
for (const [title, author, expected, extension] of [
  ['界'.repeat(66), 'Author', '界'.repeat(66), 'epub'],
  ['界'.repeat(65), '作者', '界'.repeat(65), 'epub'],
  ['X'.repeat(148), 'Author', 'X'.repeat(148), 'pdf'],
  ['Title -', '', 'Title -', 'epub'],
  ['Bad\ud800Title\udc00', '😀', 'Bad�Title� - 😀', 'epub'],
  ['界'.repeat(66) + 'e\u0301', '', '界'.repeat(66) + (hasGraphemes ? '' : 'e'), 'epub'],
  ['界'.repeat(64) + '👩‍💻', '', '界'.repeat(64) + (hasGraphemes ? '' : '👩\u200d'), 'mobi'],
  ['界'.repeat(63) + '👩‍💻X', '', '界'.repeat(63) + '👩‍💻', 'epub'],
  ['X'.repeat(149) + 'e\u0301', '', 'X'.repeat(149) + (hasGraphemes ? '' : 'e'), 'pdf'],
  ['a' + '\u0301'.repeat(200), '', hasGraphemes ? 'book' : 'a' + '\u0301'.repeat(99), 'epub'],
  // BookOrbit stages downloads separately even when the distinguishing suffix does not fit.
  ['界'.repeat(66) + '甲', 'A', '界'.repeat(66), 'epub'],
  ['界'.repeat(66) + '乙', 'B', '界'.repeat(66), 'epub'],
  ['诗'.repeat(80), '作者', '诗'.repeat(66), 'epub'],
  ['日本語', 'あ'.repeat(80), '日本語 - ' + 'あ'.repeat(62), 'pdf'],
  ['😀'.repeat(51), '', '😀'.repeat(50), 'mobi'],
  ['A' + '界'.repeat(65) + '😀Z', '', 'A' + '界'.repeat(65) + '😀', 'azw3'],
  ['é'.repeat(99) + '界', '', 'é'.repeat(99), 'epub'],
  ['X'.repeat(149) + '😀', '', 'X'.repeat(149), 'epub'],
  ['X'.repeat(300), 'Y'.repeat(300), 'X'.repeat(150), 'epub'],
  ['界'.repeat(66) + '. 文字', '', '界'.repeat(66), 'epub'],
  ['...', ' / ', 'book', 'epub'],
]) {
  const response = fixture('eapi-file-success.json');
  response.file.extension = extension;
  const setup = eapiCase([response]);
  const release = Object.freeze({ ...selectedRelease, title, author });
  const file = await plugin.resolveFile(release, setup.config, setup.testHost);
  assert.equal(file.fileName, `${expected}.${extension}`);
  assert.ok(Buffer.byteLength(file.fileName, 'utf8') <= 200 + 1 + extension.length);
}
console.log('zlib: all offline checks passed');
