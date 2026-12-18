import plugin from '../index.mjs';
import { pathToFileURL } from 'node:url';

const cases = [
  ['standalone', 'Pride and Prejudice'],
  ['standalone', 'The Great Gatsby'],
  ['series', 'The Way of Kings', 'stormlight archive', 1],
  ['series', 'Words of Radiance', 'stormlight archive', 2],
  ['series', 'Harry Potter and the Chamber of Secrets', 'harry potter', 2],
  ['series', 'The Two Towers', 'lord of the rings', 2],
  ['volumes', 'The History of the Decline and Fall of the Roman Empire'],
  ['editions', 'Frankenstein Mary Shelley'],
  ['translation', 'Le Petit Prince', null, null, 'french'],
  ['translation', 'El principito', null, null, 'spanish'],
  ['technical', 'Introduction to Algorithms Cormen'],
  ['technical', 'Computer Networks Tanenbaum'],
  ['isbn', '9780141439518'],
  ['isbn', '0141439513'],
  ['negative', 'zzqxvnonexistent814729'],
];
const str = value => typeof value === 'string' ? value.trim() : '';
const has = value => Boolean(str(value) || (typeof value === 'number' && Number.isFinite(value) && value > 0));
const fields = ['author','language','publisher','edition','year','pages','series','volume','identifier','cover','filesize'];
const count = (items, fn) => items.filter(fn).length;

export function canonical(value) {
  const s = value.replace(/[\s-]/g, '').toUpperCase();
  if (/^\d{9}[\dX]$/.test(s)) {
    if ([...s].reduce((sum, c, i) => sum + (c === 'X' ? 10 : Number(c)) * (10-i), 0) % 11) return null;
  } else if (!/^97[89]\d{10}$/.test(s)) return null;
  const stem = s.length === 10 ? '978' + s.slice(0,9) : s.slice(0,12);
  const full = stem + (10 - [...stem].reduce((sum,c,i) => sum + Number(c) * (i%2 ? 3 : 1), 0) % 10) % 10;
  return s.length === 10 || s === full ? full : null;
}

function coverKind(value, origin) {
  if (!str(value)) return 'missing';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return 'restricted';
    return url.origin === origin ? 'sameOrigin' : 'external';
  } catch { return 'relativeOrInvalid'; }
}

export function summarizeBooks(pairs, origin) {
  const books = pairs.map(p => p.book);
  const covers = {};
  for (const b of books) {
    const key = coverKind(b.cover, origin);
    covers[key] = (covers[key] || 0) + 1;
  }
  const ids = pairs.map(p => str(p.release?.isbn).split(';').map(s => s.trim()).filter(Boolean));
  const scores = {};
  const editionFields = books.map(b => [b.publisher, b.year, b.edition].map(v => String(v ?? '').trim()).join('|'));
  for (const key of ['qualityScore','interestScore']) {
    const values = books.map(b => b[key]).filter(has).map(Number).filter(Number.isFinite);
    scores[key] = { numeric: values.length, distinct: new Set(values).size,
      min: values.length ? Math.min(...values) : null, max: values.length ? Math.max(...values) : null };
  }
  return {
    records: books.length, accepted: count(pairs, p => p.release),
    present: Object.fromEntries(fields.map(k => [k, count(books, b => has(b[k]))])),
    covers, scores,
    seriesWithVolume: count(books, b => has(b.series) && has(b.volume)),
    numericVolume: count(books, b => /^\d+(\.\d+)?$/.test(String(b.volume))),
    normalizedIsbn: count(ids, a => a.length),
    invalidChecksums: count(ids.flat(), v => !canonical(v)),
    multipleIdentifiers: count(ids, a => a.length > 1),
    multipleDistinctIsbns: count(ids, a => new Set(a.map(canonical).filter(Boolean)).size > 1),
    missingIdentifier: count(books, b => !has(b.identifier)),
    distinctEditionLabels: new Set(editionFields.filter(v => v !== '||')).size,
  };
}

export async function survey(config, transport, pauseMs = 0) {
  const origin = new URL(config.baseUrl).origin;
  const unique = new Map();
  const requests = [], rows = [], details = [];
  let headers, books, stopped = false;
  const host = {
    logger: { log() {}, warn() {} },
    fail: failure => Object.assign(new Error(), { failure }),
    buildSearchText: query => query.title || '',
    async fetch(url, init) {
      const path = new URL(url).pathname;
      const detail = /^\/eapi\/book\/\d+\/[A-Za-z0-9]+$/.test(path);
      if (stopped || url !== origin + path || !(detail ? init.method === 'GET'
        : ['/eapi/user/login','/eapi/book/search'].includes(path) && init.method === 'POST')) throw new Error();
      const event = { endpoint: detail ? 'detail' : path.endsWith('/login') ? 'login' : 'search' };
      requests.push(event);
      if (requests.length > 1 && pauseMs) await new Promise(resolve => setTimeout(resolve, pauseMs));
      const start = performance.now();
      try {
        const res = await transport(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15000) });
        event.status = res.status;
        event.retryAfter = res.headers.has('retry-after');
        if (res.status === 429 || event.retryAfter) stopped = true;
        const data = await res.clone().json().catch(() => null);
        event.success = data?.success === 1;
        if (event.endpoint === 'search') {
          headers = init.headers;
          books = data?.books;
        }
        return res;
      } finally { event.ms = Math.round(performance.now() - start); }
    },
  };
  plugin.forget(config.id);
  try {
    for (const [group, term, series, position, language] of cases) {
      if (stopped) break;
      books = null;
      const query = group === 'isbn' ? { isbn13: term } : { title: term };
      const row = { group, term };
      rows.push(row);
      try {
        const releases = await plugin.search({ mediaKind: 'ebook', ...query, limit: 20 },
          { ...config, settings: { ...config.settings, provider: 'eapi', ebookFormats: 'epub,pdf,azw3,mobi', languages: language || '' } }, host);
        const index = new Map(releases.map(r => [r.guid,r]));
        const pairs = books.map(book => {
          const key = book?.id + ':' + book?.hash;
          const pair = { book: book || {}, release: index.get(key) };
          if (pair.release && !unique.has(key)) unique.set(key, pair);
          return pair;
        });
        Object.assign(row, summarizeBooks(pairs, origin));
        if (series) {
          const named = pairs.filter(p => str(p.book.series).toLowerCase().includes(series));
          row.expectedSeries = named.length;
          row.expectedVolume = count(named, p => Number(p.book.volume) === position);
          row.numericVolumeConflict = count(named, p => /^\d+$/.test(String(p.book.volume)) && Number(p.book.volume) !== position);
          row.numberInSeriesText = count(named, p => /\d/.test(p.book.series));
        }
        if (language) row.languageMatches = count(pairs, p => str(p.book.language).toLowerCase() === language);
        if (group === 'isbn') row.identifierMatches = count(releases, r =>
          str(r.isbn).split(';').some(id => canonical(id) === canonical(term)));
        if (group === 'negative' ? pairs.length : !releases.length) row.anomaly = true;
      } catch { row.failed = true; stopped = true; }
    }
    // Sample at most one sparse record per exact title, without calling the file endpoint.
    const sampled = new Set();
    for (const [guid, { book }] of unique) {
      if (stopped || details.length >= 4) break;
      if (has(book.identifier) || sampled.has(book.title) || !/^\d+:[A-Za-z0-9]+$/.test(guid)) continue;
      sampled.add(book.title);
      try {
        const res = await host.fetch(origin + '/eapi/book/' + guid.replace(':','/'), { method: 'GET', headers });
        const data = await res.json();
        if (!res.ok || data?.success !== 1 || String(data.book?.id) !== String(book.id)) throw new Error();
        details.push({ recovered: fields.filter(k => !has(book[k]) && has(data.book[k])) });
      } catch { stopped = true; }
    }
    return { version: plugin.version, timestamp: new Date().toISOString(), stopped, requests, rows, details,
      distinctAccepted: summarizeBooks([...unique.values()], origin) };
  } finally { plugin.forget(config.id); }
}

async function main() {
  const env = process.env;
  const baseUrl = new URL(env.BOOKORBIT_ZLIB_BASE_URL);
  if (process.argv.slice(2).join(' ') !== '--live' || baseUrl.protocol !== 'https:' ||
    baseUrl.href !== baseUrl.origin + '/' || !env.BOOKORBIT_ZLIB_EMAIL || !env.BOOKORBIT_ZLIB_PASSWORD) throw new Error();
  const report = await survey({ id: 1, baseUrl: baseUrl.origin, credential: env.BOOKORBIT_ZLIB_PASSWORD,
    settings: { email: env.BOOKORBIT_ZLIB_EMAIL } }, fetch, 2000);
  console.log(JSON.stringify(report, null, 2));
  if (report.stopped || report.rows.some(row => row.anomaly)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error('Check live settings and --live flag.'); process.exitCode = 2; });
}
