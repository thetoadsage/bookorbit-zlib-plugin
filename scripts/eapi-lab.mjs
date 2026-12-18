import { observe } from './eapi-observe.mjs';
import plugin from '../index.mjs';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const login = '/eapi/user/login';
const search = '/eapi/book/search';
const title = 'Pride and Prejudice';
const cases = [
  ['title', title, '', true],
  ['english', title, 'english', true],
  ['isbn', '9780141439518', '', true],
  ['negative', 'zzqxvnonexistent814729', '', false],
];

function classify(row, positive) {
  if (row.status === 429 || row.controlStatus === 429) return 'rate-limited';
  if (row.status !== 200) return 'request-failed';
  if (row.raw === null || row.accepted === null) return 'response-error';
  if (row.controlStatus !== 200 || row.control === null) return 'control-error';
  if (!row.matches) return 'request-drift';
  if (!!row.raw !== !!row.control) return 'inconsistent';
  if (!positive) return row.raw ? 'unexpected-hit' : 'ok';
  if (!row.raw) return 'both-empty';
  return row.accepted ? 'ok' : 'all-filtered';
}

async function count(response) {
  const data = await response.json().catch(() => null);
  return data?.success === 1 && Array.isArray(data.books) ? data.books.length : null;
}

// Use the same session but construct the expected search form independently.
function form(message, language) {
  const params = new URLSearchParams({ message, page: '1', limit: '5', order: 'relevance' });
  if (language) params.append('languages[]', language);
  params.append('extensions[]', 'epub');
  return params.toString();
}

export async function runLab(config, transport, deep = false, beforeRequest) {
  const rows = [];
  const origin = new URL(config.baseUrl).origin;
  const baseline = {};
  let stopped = false;
  let sessionHeaders, detailPath;
  const id = config.id;
  plugin.forget(id);
  try {
    for (const [name, message, language, positive] of cases) {
      const events = [];
      const measured = observe(transport, events, undefined, beforeRequest, baseline);
      const row = { name, events, stage: 'login', status: null, raw: null, accepted: null,
        controlStatus: null, control: null, matches: false };
      const expected = form(message, language);
      let headers;
      async function send(url, init) {
        if (stopped || ![origin + login, origin + search].includes(url) || init.method !== 'POST') {
          throw new Error('Blocked request');
        }
        const response = await measured(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15000) });
        if (response.status === 429 || response.headers.has('retry-after')) stopped = true;
        return response;
      }
      const host = {
        buildSearchText: query => query.title || '',
        logger: { log() {}, warn() {} },
        fail: failure => Object.assign(new Error(), { failure }),
        async fetch(url, init) {
          row.stage = url === origin + login ? 'login' : 'search';
          row.status = null;
          const response = await send(url, init);
          row.status = response.status;
          if (row.stage === 'search') {
            headers = init.headers;
            row.matches = init.body === expected && headers.source === 'BookOrbit';
            row.raw = await count(response.clone());
          }
          return response;
        },
      };
      const query = name === 'isbn' ? { isbn13: message } : { title: message };
      try {
        const releases = await plugin.search({ ...query, mediaKind: 'ebook', limit: 5 },
          { ...config, settings: { ...config.settings, provider: 'eapi', ebookFormats: 'epub', languages: language } }, host);
        if (name === 'title' && headers) {
          sessionHeaders = headers;
          const guid = releases[0]?.guid;
          if (/^\d+:[a-zA-Z0-9]+$/.test(guid)) detailPath = '/eapi/book/' + guid.replace(':', '/');
        }
        row.accepted = releases.length;
        row.coverage = Object.fromEntries(['author','isbn','language','infoUrl','sizeBytes'].map(key =>
          [key, releases.filter(book => book[key] != null && book[key] !== '').length]));
        if (headers && !stopped) {
          const response = await send(origin + search, { method: 'POST', headers: { ...headers, source: 'BookOrbit' }, body: expected });
          row.controlStatus = response.status;
          row.control = await count(response);
        }
      } catch {
        // Never include provider text, request details or exception messages in reports.
      }
      row.result = classify(row, positive);
      rows.push(row);
      if (stopped || row.accepted === null || row.controlStatus !== 200) break;
    }
    if (deep && !stopped && sessionHeaders && rows.length === cases.length && rows.at(-1).controlStatus === 200) {
      const probes = [];
      rows[0].probes = probes;
      for (const name of ['no-source', 'all-formats', 'pdf', 'page-two', 'profile', 'detail', 'formats']) {
        if (!detailPath && ['detail','formats'].includes(name)) continue;
        const params = new URLSearchParams(form(title, ''));
        const headers = { ...sessionHeaders };
        if (name === 'no-source') delete headers.source;
        if (name === 'all-formats') params.delete('extensions[]');
        if (name === 'pdf') params.set('extensions[]', 'pdf');
        if (name === 'page-two') params.set('page', '2');
        const path = name === 'profile' ? '/eapi/user/profile' : name === 'detail' ? detailPath
          : name === 'formats' ? detailPath + '/formats' : search;
        const init = path === search ? { method: 'POST', body: params.toString() } : { method: 'GET' };
        try {
          const response = await observe(transport, probes, name, beforeRequest, baseline)(origin + path, {
            ...init, headers, signal: AbortSignal.timeout(15000), redirect: 'manual',
          });
          await response.body?.cancel();
          if ([401, 429].includes(response.status) || response.headers.has('retry-after')) break;
        } catch { break; }
      }
    }
    return rows;
  } finally {
    plugin.forget(id);
  }
}

export function fixtureTransport(url, init) {
  const message = new URLSearchParams(init.body).get('message');
  const fixture = url.endsWith(login) ? 'login' : message === cases.at(-1)[1] ? 'empty'
    : message === cases[2][1] ? 'isbn' : 'text';
  return Response.json(JSON.parse(readFileSync(new URL('../fixtures/eapi-' + fixture + '.json', import.meta.url))));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => !['--live', '--json', '--deep'].includes(arg))) throw new Error();
  const live = args.includes('--live');
  if (args.includes('--deep') && !live) throw new Error();
  const env = process.env;
  const config = live ? { id: 1, baseUrl: env.BOOKORBIT_ZLIB_BASE_URL,
    credential: env.BOOKORBIT_ZLIB_PASSWORD, settings: { email: env.BOOKORBIT_ZLIB_EMAIL } }
    : { id: 1, baseUrl: 'https://example.invalid', credential: 'fixture', settings: { email: 'fixture@example.invalid' } };
  const url = new URL(config.baseUrl);
  if (url.protocol !== 'https:' || ![url.origin, url.origin + '/'].includes(config.baseUrl)
      || !config.credential || !config.settings.email) throw new Error();
  config.baseUrl = url.origin;
  let first = true;
  const rows = await runLab(config, live ? fetch : fixtureTransport, args.includes('--deep'), live ? async () => {
    if (!first) await new Promise(resolve => setTimeout(resolve, 2000));
    first = false;
  } : undefined);
  const report = { timestamp: new Date().toISOString(), version: plugin.version, mode: live ? 'live' : 'fixture', rows };
  if (args.includes('--json')) console.log(JSON.stringify(report));
  else {
    console.log(report.mode, report.version);
    if (rows[0]?.probes) console.table(rows[0].probes.map(({ endpoint, status, elapsedMs, count }) => ({ endpoint, status, elapsedMs, count })));
    console.table(rows.map(({ events, probes, coverage, ...row }) => ({ ...row,
      requests: events.length, ms: events.reduce((sum, e) => sum + e.elapsedMs, 0) })));
  }
  const incomplete = args.includes('--deep') && (rows[0]?.probes?.length !== 7 ||
    rows[0].probes.some(probe => probe.status !== 200 || !probe.success));
  if (incomplete || rows.length !== cases.length || rows.some(row => row.result !== 'ok')) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Check flags and live configuration. See EAPI-LAB.md.');
    process.exitCode = 2;
  });
}
