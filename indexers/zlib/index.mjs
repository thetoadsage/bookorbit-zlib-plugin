/** BookOrbit API v1 indexer. EAPI by default; mock mode stays available offline. */
const VERSION = '0.1.14';
const UPDATE_CHANNEL = {"manifestUrl":"https://raw.githubusercontent.com/thetoadsage/bookorbit-zlib-plugin/main/updates/zlib.json","ed25519PublicKey":"KTEha_IggcdSW-p1rD8C3futl41KsOIZrS11OqF7R3M"}; // scripts/sign-update.mjs fills this with the publisher's public key and URL.
const FORMATS = ['epub', 'azw3', 'mobi', 'pdf'];
const MOCK_BOOKS = [{
  guid: 'gutenberg-1342-epub', title: 'Pride and Prejudice', author: 'Jane Austen',
  isbn: '9780141439518', format: 'epub',
  url: 'https://www.gutenberg.org/ebooks/1342.epub3.images',
}];
const sessions = new Map(); // remix values stay in this process
const cooldowns = new Map();
const emptyFallbacks = new WeakMap();
const TRANSIENT_STATUS = new Set([500, 502, 503, 504]);
const TRANSIENT_CODE = new Set(['ECONNRESET', 'EPIPE', 'EAI_AGAIN', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);
const RETRY_WINDOW_MS = 8000;
const PARTIAL_GRACE_MS = 1500;
const QUOTA_PAUSE_MS = 5 * 60 * 1000; // Local backoff, not an estimate of the daily reset.
const FALLBACK_429_MS = 60_000;
const MAX_COOLDOWN_MS = 60 * 60 * 1000;
const LANGUAGE_NAMES = { en: 'english', eng: 'english', de: 'german', deu: 'german', fr: 'french', fra: 'french', es: 'spanish', spa: 'spanish', tl: 'tagalog', tgl: 'tagalog', tw: 'twi', twi: 'twi' };
const LANGUAGE_CODES = { english: 'en', german: 'de', french: 'fr', spanish: 'es', tagalog: 'tl', twi: 'tw' };
const languageDisplayNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
let languageCodes;

const mockProvider = {
  async search(query, _config, host, formats) {
    const isbn = cleanIsbn(query.isbn13);
    const text = host.buildSearchText(query).toLowerCase();
    return MOCK_BOOKS.filter((book) => formats.includes(book.format) && (
      (isbn && book.isbn === isbn) ||
      (query.title && text.includes(book.title.toLowerCase()) &&
        (!query.author || text.includes(book.author.toLowerCase())))
    )).slice(0, Math.max(0, query.limit ?? 20)).map((book) => ({
      guid: book.guid, title: book.title, bookTitle: book.title,
      author: book.author, isbn: book.isbn, format: book.format,
      sizeBytes: null, seeders: null, leechers: null, primaryFileCount: 1,
    }));
  },
  async test() { return { success: true, indexerName: 'Z-Library (offline mock)' }; },
  resolveFile(release, _config, host) {
    const book = MOCK_BOOKS.find((item) => item.guid === release.guid && item.format === release.format);
    if (!book) throw host.fail('error', 'unknown test release');
    return { url: book.url, fileName: `${book.title}.${book.format}`, sizeBytes: null, format: book.format };
  },
};

const eapiProvider = {
  async search(query, config, host, formats, signal) {
    checkCooldown(config, host);
    const retryUntil = performance.now() + RETRY_WINDOW_MS;
    let session = await cancellable(login(config, host), signal, host);
    const partial = new AbortController();
    const active = signal ? AbortSignal.any([signal, partial.signal]) : partial.signal;
    const limit = Math.min(50, Math.max(1, query.limit || 20));
    const isbn = cleanIsbn(query.isbn13);
    const text = host.buildSearchText(query).trim();
    // BookOrbit retries an empty ISBN search without the ISBN under the same deadline.
    // Consume only the next identical text fallback, never a separate search or a failure.
    const fallbackKey = signal && text && JSON.stringify([text, limit, formats, config.settings?.languages || query.language || '']);
    const previous = emptyFallbacks.get(signal);
    emptyFallbacks.delete(signal);
    if (!isbn && previous?.generation === session.generation && previous.key === fallbackKey) return [];
    const finish = (releases) => {
      if (isbn && fallbackKey && !releases.length) {
        emptyFallbacks.set(signal, { generation: session.generation, key: fallbackKey });
      }
      return releases;
    };
    const search = async (message) => {
      const activeSession = session;
      // A session refresh must not reset this query's server-error retry budget.
      const retry = { signal: active, retryUntil, used: false };
      try { return (await searchPage(message, limit, query, formats, config, host, activeSession, retry)).releases; }
      catch (error) {
        if (error?.failure !== 'unauthorized') throw error;
        checkSearch(config, host, active);
        session = await login(config, host, { expired: activeSession });
        return (await searchPage(message, limit, query, formats, config, host, session, retry)).releases;
      }
    };
    if (config.settings?.isbnFirst === true) {
      let releases = isbn ? await cancellable(search(isbn), active, host) : [];
      if (!releases.length && text && text !== isbn) releases = await cancellable(search(text), active, host);
      return finish(mergeReleases([releases], limit));
    }
    const messages = [...new Set([isbn, text].filter(Boolean))];
    // API v1 gives us an abort signal, not the host's remaining time. Once
    // there are usable books, give the other query a short chance to finish.
    let timer;
    let outcomes;
    try {
      outcomes = await Promise.allSettled(messages.map(async message => {
        const books = await cancellable(search(message), active, host);
        if (books.length && messages.length > 1 && !timer) {
          timer = setTimeout(() => partial.abort(), PARTIAL_GRACE_MS);
        }
        return books;
      }));
    } finally {
      clearTimeout(timer);
    }
    if (signal?.aborted) throw host.fail('timeout', 'Z-Library search cancelled');
    if (partial.signal.aborted) host.logger.warn('[zlib.search] slow query skipped');
    const groups = outcomes.filter((outcome) => outcome.status === 'fulfilled').map((outcome) => outcome.value);
    const failures = outcomes.filter((outcome) => outcome.status === 'rejected');
    const releases = mergeReleases(groups, limit);
    // An error must not masquerade as an empty search, but one failed query need not discard books.
    if (failures.length && !releases.length) throw failures[0].reason;
    if (failures.length) host.logger.warn(`[zlib.search] partial results; failed queries=${failures.length}`);
    return finish(releases);
  },
  async test(config, host) {
    const formats = configuredFormats(config);
    if (!formats.length) return { success: false, error: 'Select at least one supported ebook format.' };
    let session;
    try {
      checkCooldown(config, host);
      session = await login(config, host, { refresh: true });
    } catch (error) {
      return { success: false, error: testFailure('Login', error) };
    }
    try {
      const page = await searchPage('Pride and Prejudice', 5, {}, formats, config, host, session);
      if (!page.rawCount) {
        return { success: false, error: 'Login succeeded, but the sample search returned no books. Check Languages and Ebook formats or try again later.' };
      }
      if (!page.releases.length) {
        return { success: false, error: 'Login succeeded, but none of the sample results had a usable book record in the selected ebook formats.' };
      }
      const allowance = session.allowance || await profileAllowance(config, host, session);
      requireCurrent(config, host, session);
      return { success: true, indexerName: 'Z-Library' + allowance };
    } catch (error) {
      if (error?.failure === 'unauthorized') invalidateSession(config, session);
      return { success: false, error: testFailure('Login succeeded, but Z-Library search', error) };
    }
  },
  async resolveFile(release, config, host) {
    const match = /^(\d+):([A-Za-z0-9]+)$/.exec(release?.guid ?? '');
    if (!match) throw host.fail('error', 'release is missing a valid Z-Library book ID or hash');
    let session = await fileLogin(config, host);
    const path = `/eapi/book/${match[1]}/${match[2]}/file`;
    let data;
    try { data = await getFileResponse(config, host, path, session); }
    catch (error) {
      if (error?.failure !== 'unauthorized') throw error;
      session = await fileLogin(config, host, session);
      data = await getFileResponse(config, host, path, session);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw host.fail('error', 'unexpected file-resolution response');
    }
    if (data.success === 0) {
      const reason = String(data.error ?? data.message ?? '');
      if (/removed|unavailable|not found|deleted/i.test(reason)) throw host.fail('error', 'book is no longer available');
      throw host.fail('error', 'Z-Library could not resolve this book');
    }
    if (data.success !== 1) throw host.fail('error', 'unexpected file-resolution response');
    const file = data.file;
    if (!file || typeof file !== 'object' || Array.isArray(file)) {
      throw host.fail('error', 'Z-Library returned no file record');
    }
    if (file.allowDownload === false) throw host.fail('error', 'Z-Library download limit reached or book unavailable');
    if (typeof file.downloadLink !== 'string' || !file.downloadLink.trim()) {
      throw host.fail('error', 'Z-Library returned no download link');
    }
    let url;
    try {
      url = new URL(file.downloadLink.trim());
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('invalid URL');
    } catch { throw host.fail('error', 'Z-Library returned an invalid download URL'); }
    const resolvedFormat = String(file.extension ?? '').trim().toLowerCase();
    const fallbackFormat = String(release.format ?? '').trim().toLowerCase();
    const format = FORMATS.includes(resolvedFormat) ? resolvedFormat : fallbackFormat;
    if (!FORMATS.includes(format)) throw host.fail('error', 'release has no supported file format');
    return {
      url: url.href,
      fileName: fileName(release.bookTitle || release.title, release.author, format),
      sizeBytes: Number.isFinite(release.sizeBytes) && release.sizeBytes >= 0 ? release.sizeBytes : null,
      format,
    };
  },
};

export default {
  apiVersion: 1,
  version: VERSION,
  ...(UPDATE_CHANNEL ? { update: UPDATE_CHANNEL } : {}),
  type: 'zlib',
  label: 'Z-Library',
  requiresCredential: true,
  credentialKind: 'apiKey', // BookOrbit's credential field holds the EAPI password.
  mediaKinds: ['ebook'],
  supportsIsbnSearch: true,
  usesCategories: false,
  seedsBack: false,
  defaultBaseUrl: 'https://z-lib.sk',
  baseUrlHint: 'EAPI uses this HTTPS base URL. Mock mode works offline.',
  settingsFields: [
    { key: 'provider', type: 'string', label: 'Provider (mock or eapi)', default: 'eapi' },
    { key: 'email', type: 'string', label: 'Z-Library email', default: '' },
    { key: 'isbnFirst', type: 'boolean', label: 'Prefer ISBN matches', default: false, hint: 'Leave off for more editions (recommended). Turn on to skip title and author search when ISBN finds usable results. Requires “Search by ISBN” above.' },
    { key: 'enhancedTitles', type: 'boolean', label: 'Enhanced release titles', default: false,
      hint: 'Show publisher and year when available. Download filenames keep the original book title.' },
    { key: 'ebookFormats', type: 'string', label: 'Ebook formats', default: FORMATS.join(','), format: 'list', options: FORMATS, minItems: 1 },
    { key: 'languages', type: 'string', label: 'Languages', default: '', format: 'list' },
  ],
  fetchCover,
  forget(indexerId) { sessions.delete(indexerId); cooldowns.delete(indexerId); },
  async search(query, config, host, signal) {
    if (query.mediaKind !== 'ebook') throw host.fail('unsupportedMedium', 'only ebooks are available');
    if (signal?.aborted) return [];
    const formats = configuredFormats(config);
    if (formats.length === 0) throw host.fail('unsupportedMedium', 'no supported ebook formats are configured');
    const releases = await provider(config, host).search(query, config, host, formats, signal);
    host.logger.log(`[zlib.search] found=${releases.length}`);
    return releases;
  },
  async test(config, host) {
    try { return await provider(config, host).test(config, host); }
    catch { return { success: false, error: 'Invalid provider configuration' }; }
  },
  async resolveFile(release, config, host) {
    const file = await provider(config, host).resolveFile(release, config, host);
    host.logger.log(`[zlib.resolve] format=${file.format}`);
    return file;
  },
};

function configuredFormats(config) {
  return list(config.settings?.ebookFormats || FORMATS.join(',')).filter((value) => FORMATS.includes(value));
}
const LOGIN_LIMIT = 'Z-Library is temporarily limiting logins (HTTP 429). Try again later.';
const SEARCH_LIMIT = 'Z-Library is temporarily limiting searches (HTTP 429). This may affect multiple users. Try again later.';
function cooldownMessage(seconds) {
  return 'Requests are paused. Try again in ' + seconds + (seconds === 1 ? ' second.' : ' seconds.');
}
function testFailure(stage, error) {
  if (error?.invalidSearchResponse) return 'Login succeeded, but Z-Library search failed to return a valid list of books. The API response may have changed.';
  if (error?.failure === 'throttled') {
    if (Number.isSafeInteger(error.cooldownSeconds)) return cooldownMessage(error.cooldownSeconds);
    return stage === 'Login' ? LOGIN_LIMIT
      : 'Login succeeded, but ' + SEARCH_LIMIT;
  }
  // Only expose known failure categories or a numeric status, never upstream text.
  if (error?.failure === 'unreachable') {
    return stage === 'Login'
      ? 'Could not reach Z-Library. Check the Base URL and network connection.'
      : 'Login succeeded, but the Z-Library search endpoint could not be reached. Check the network or try again later.';
  }
  const status = error?.eapiStatus;
  if (error?.hasRetryAfter && status === 307) return stage + ' was paused by the server. Try again later.';
  if (TRANSIENT_STATUS.has(status)) return stage + ' returned HTTP ' + status + ' (server error). Try again later.';
  if (Number.isInteger(status) && status >= 100 && status <= 599) {
    return stage + ' returned HTTP ' + status + '. Check the Base URL.';
  }
  if (error?.failure === 'timeout') return stage + ' timed out. Check the network or try again later.';
  if (stage === 'Login' && error?.failure === 'unauthorized') return 'Z-Library EAPI authentication failed';
  return stage + ' failed. Check the Base URL.';
}
function unsignedInteger(value) {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function dailyAllowance(user) {
  const limit = unsignedInteger(user?.downloads_limit);
  const used = unsignedInteger(user?.downloads_today);
  if (limit === null || used === null) return '';
  return ' (' + Math.max(0, limit - used) + ' of ' + limit + ' downloads remaining today)';
}
async function profileAllowance(config, host, session) {
  // Optional metadata. A mirror without a profile endpoint can still search.
  try {
    requireCurrent(config, host, session);
    const response = await host.fetch(eapiUrl(config, '/eapi/user/profile', host), {
      method: 'GET', headers: authHeaders(session), redirect: 'manual',
    });
    if (!response.ok) {
      await response.body?.cancel();
      return '';
    }
    const data = await response.json();
    return data?.success === 1 ? dailyAllowance(data.user ?? data.response) : '';
  } catch { return ''; }
}

function provider(config, host) {
  const mode = config.settings?.provider || 'eapi';
  if (mode === 'mock') return mockProvider;
  if (mode === 'eapi') return eapiProvider;
  throw host.fail('error', 'provider must be mock or eapi');
}
function list(value) { return String(value).split(',').map((item) => item.trim().toLowerCase()).filter(Boolean); }
function languageName(value) {
  const language = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!language) return '';
  try {
    const tag = language.replace(/_/g, '-');
    const code = new Intl.Locale(tag).language;
    // Preserve ISO distinctions that Intl folds into a different language (tl/tw).
    const original = tag.split('-')[0];
    return LANGUAGE_NAMES[original] ?? languageDisplayNames.of(code)?.toLowerCase() ?? language;
  } catch { return language; } // Configured English names remain valid provider filters.
}
function languageCode(value) {
  const language = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!language) return '';
  if (!languageCodes) {
    languageCodes = new Map(Object.entries(LANGUAGE_CODES));
    // Build once from recognized two-letter languages, canonicalizing iw/in/ji/mo.
    for (let first = 97; first <= 122; first++) {
      for (let second = 97; second <= 122; second++) {
        const candidate = String.fromCharCode(first, second);
        const code = new Intl.Locale(candidate).language;
        const name = languageName(candidate);
        if (code.length === 2 && name !== candidate && !languageCodes.has(name)) languageCodes.set(name, code);
      }
    }
  }
  // Unknown names and languages without an ISO 639-1 code stay unstated.
  return languageCodes.get(languageName(language)) ?? '';
}
function cleanIsbn(value) { return String(value ?? '').replace(/[^0-9X]/gi, '').toUpperCase(); }
function mergeReleases(groups, limit) {
  const records = new Map();
  for (const release of groups.flat()) {
    const existing = records.get(release.guid);
    if (!existing) { records.set(release.guid, { ...release }); continue; }
    for (const [key, value] of Object.entries(release)) {
      if (existing[key] == null && value != null) existing[key] = value;
    }
    if (release.isbn) existing.isbn = [...new Set([existing.isbn, release.isbn].filter(Boolean).flatMap((value) => value.split('; ')))].join('; ');
  }
  const positions = groups.map(() => 0);
  const seen = new Set();
  const merged = [];
  // Alternate unique records, so a full ISBN page cannot crowd every text result out of the cap.
  while (merged.length < limit) {
    const before = merged.length;
    for (let group = 0; group < groups.length && merged.length < limit; group++) {
      while (positions[group] < groups[group].length && seen.has(groups[group][positions[group]].guid)) positions[group]++;
      const release = groups[group][positions[group]++];
      if (!release) continue;
      seen.add(release.guid);
      merged.push(records.get(release.guid));
    }
    if (merged.length === before) break;
  }
  return merged;
}
function invalidateSession(config, session) {
  const key = config.id;
  if (sessions.get(key)?.session === session) sessions.delete(key);
}
function eapiUrl(config, path, host) {
  try {
    const base = new URL(config.baseUrl);
    if (base.protocol !== 'https:' || base.username || base.password) throw new Error('HTTPS required');
    return new URL(path, base).href;
  } catch { throw host.fail('error', 'EAPI requires a valid HTTPS base URL'); }
}
// Keep a generation across ordinary refreshes. Forget or a settings change ends it,
// even if the operator immediately saves the same values again.
function requireCurrent(config, host, session) {
  if (sessions.get(config.id)?.generation !== session.generation) {
    throw host.fail('unauthorized', 'Z-Library session is no longer current');
  }
}
async function login(config, host, { refresh = false, expired } = {}) {
  const email = String(config.settings?.email ?? '').trim();
  const password = config.credential;
  if (!email || !password) throw host.fail('unauthorized', 'EAPI email and password are required');
  const key = config.id;
  const cached = sessions.get(key);
  const sameConfig = cached?.credential === password && cached.email === email && cached.baseUrl === config.baseUrl;
  if (expired) {
    requireCurrent(config, host, expired);
    if (!sameConfig) throw host.fail('unauthorized', 'Z-Library settings changed');
    refresh = cached.session === expired;
  }
  if (sameConfig && (cached.pending || !refresh)) return cached.pending ?? cached.session;
  const generation = sameConfig ? cached.generation : { quotaUntil: 0 };
  const entry = { credential: password, email, baseUrl: config.baseUrl, generation };
  entry.pending = (async () => {
    let responseHeaders;
    const data = await post(config, host, '/eapi/user/login', { email, password }, null, {
      inspectHeaders: headers => { responseHeaders = headers; }, entry,
    });
    const user = data?.user ?? data?.response;
    const cookie = responseHeaders?.getSetCookie?.().join(', ') || responseHeaders?.get('set-cookie') || '';
    const id = String(firstPresent(user?.id, user?.user_id, cookieValue(cookie, 'remix_userid')));
    const userkey = String(firstPresent(user?.remix_userkey, user?.user_key, cookieValue(cookie, 'remix_userkey')));
    if (data?.success === 0 || !id || !userkey) throw host.fail('unauthorized', 'EAPI authentication failed');
    return { id, userkey, generation, allowance: dailyAllowance(user) };
  })();
  sessions.set(key, entry); // Share authentication without caching failed attempts.
  try {
    entry.session = await entry.pending;
    return entry.session;
  } catch (error) {
    if (sessions.get(key) === entry) sessions.delete(key);
    throw error;
  } finally {
    delete entry.pending;
  }
}
// BookOrbit retries automated 'throttled' grabs after 500 ms. Keep shared
// login/search failures intact and classify the refusal only for the grab.
async function fileLogin(config, host, expired) {
  checkFileCooldown(config, host, expired);
  try { return await login(config, host, { expired }); }
  catch (error) {
    if (error?.failure === 'throttled') throw host.fail('error', LOGIN_LIMIT);
    throw error;
  }
}
function checkFileCooldown(config, host, session) {
  checkCooldown(config, host, 'error');
  if (session && session.generation.quotaUntil > Date.now()) {
    throw host.fail('error', 'Z-Library download limit reached');
  }
}
function checkCooldown(config, host, failure = 'throttled') {
  const cooldown = cooldowns.get(config.id);
  if (!cooldown) return;
  const remaining = cooldown.until - Date.now();
  if (remaining <= 0) cooldowns.delete(config.id);
  else if (cooldown.root === eapiUrl(config, '/', host)) {
    const seconds = Math.ceil(remaining / 1000);
    const error = host.fail(failure, cooldownMessage(seconds));
    error.cooldownSeconds = seconds;
    throw error;
  }
}
function rememberCooldown(config, url, value, status) {
  const now = Date.now();
  let delay = /^\d+$/.test(value) ? Number(value) * 1000
    : /^[A-Za-z]{3}, \d\d [A-Za-z]{3} \d{4} \d\d:\d\d:\d\d GMT$/.test(value) ? Date.parse(value) - now : NaN;
  if (!(delay > 0)) {
    if (status !== 429) return;
    delay = FALLBACK_429_MS;
  }
  const until = now + Math.min(delay, MAX_COOLDOWN_MS);
  const previous = cooldowns.get(config.id);
  const root = new URL('/', url).href;
  if (previous?.root !== root || previous.until < until) {
    cooldowns.set(config.id, { root, until });
  }
}
function checkSearch(config, host, signal) {
  if (signal?.aborted) throw host.fail('timeout', 'Z-Library search cancelled');
  checkCooldown(config, host);
}
// BookOrbit owns in-flight fetches. Stop waiting locally and prevent any
// follow-up requests, even when the original fetch settles after we return.
async function cancellable(task, signal, host) {
  if (!signal) return task;
  let cancel;
  const cancelled = new Promise((_, reject) => {
    cancel = () => reject(host.fail('timeout', 'Z-Library search cancelled'));
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
  try { return await Promise.race([task, cancelled]); }
  finally { signal.removeEventListener('abort', cancel); }
}
async function retryDelay(ms, signal, host) {
  let timer;
  try {
    await cancellable(new Promise(resolve => { timer = setTimeout(resolve, ms); }), signal, host);
  } finally {
    clearTimeout(timer);
  }
}
async function searchPage(message, limit, query, formats, config, host, session, retry = {}) {
  const languages = list(config.settings?.languages || query.language || '');
  const params = new URLSearchParams({ message, page: '1', limit: String(limit), order: 'relevance' });
  for (const value of languages) params.append('languages[]', languageName(value));
  for (const value of formats) params.append('extensions[]', value);
  const send = () => post(config, host, '/eapi/book/search', params, session, { signal: retry.signal });
  const retryUntil = retry.retryUntil ?? performance.now() + RETRY_WINDOW_MS;
  let data;
  try { data = await send(); }
  catch (error) {
    if (!error?.transient || retry.used || error.hasRetryAfter) throw error;
    checkSearch(config, host, retry.signal);
    const delay = 350 + Math.floor(Math.random() * 301);
    if (performance.now() + delay >= retryUntil) throw error;
    retry.used = true;
    const reason = TRANSIENT_STATUS.has(error.eapiStatus) ? 'HTTP ' + error.eapiStatus : 'temporary network failure';
    host.logger.warn(`[zlib.search] ${reason}; retrying once in ${delay}ms`);
    await retryDelay(delay, retry.signal, host);
    if (performance.now() >= retryUntil) throw error;
    // Start with the original headers. Redirect cookies belong only to their own 307 retry.
    data = await send();
  }
  if (data?.success === 0) {
    if (isAuthFailure(data)) throw host.fail('unauthorized', 'EAPI session expired');
    throw host.fail('error', 'EAPI search failed');
  }
  if (!Array.isArray(data?.books)) {
    const error = host.fail('error', 'EAPI search response has no books array');
    error.invalidSearchResponse = true;
    throw error;
  }
  requireCurrent(config, host, session);
  const origin = new URL(config.baseUrl).origin;
  const enhanced = config.settings?.enhancedTitles === true;
  const releases = data.books.map((book) => normalizeBook(book, formats, origin, enhanced)).filter(Boolean);
  return { releases, rawCount: data.books.length };
}
async function post(config, host, path, params, session, { inspectHeaders, signal, entry } = {}) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', ...authHeaders(session) };
  if (path === '/eapi/book/search') headers.source = 'BookOrbit';
  let response;
  const url = eapiUrl(config, path, host);
  const request = { method: 'POST', headers, body: new URLSearchParams(params).toString(), redirect: 'manual' };
  try {
    response = path === '/eapi/book/search'
      ? await fetchWithScopedRetry(host, url, request, 'search', config, session, signal)
      : await host.fetch(url, request);
  } catch (error) {
    throw transportFailure(error, host);
  }
  if (!response.ok) {
    const status = response.status;
    const retryAfter = response.headers.get('retry-after');
    const current = sessions.get(config.id);
    if ((status === 307 || status === 429 || TRANSIENT_STATUS.has(status)) &&
        (session ? current?.generation === session.generation : current === entry)) {
      rememberCooldown(config, url, retryAfter, status);
    }
    if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
    if (status === 401 || status === 403) throw host.fail('unauthorized', 'EAPI rejected the request');
    if (path === '/eapi/user/login' && status === 400) throw host.fail('unauthorized', 'EAPI rejected the login');
    if (status === 429) {
      throw host.fail('throttled', path === '/eapi/book/search' ? SEARCH_LIMIT
        : LOGIN_LIMIT);
    }
    const error = host.fail('error', `EAPI returned HTTP ${status}`);
    error.eapiStatus = status;
    error.transient = TRANSIENT_STATUS.has(status);
    error.hasRetryAfter = retryAfter !== null;
    throw error;
  }
  if (signal?.aborted) {
    void response.body?.cancel().catch(() => {});
    throw host.fail('timeout', 'Z-Library search cancelled');
  }
  inspectHeaders?.(response.headers);
  try { return await response.json(); }
  catch (error) { throw transportFailure(error, host, true); }
}
function transportFailure(error, host, readingBody = false) {
  if (error?.failure) return error;
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return host.fail('timeout', 'EAPI request timed out');
  }
  const transient = TRANSIENT_CODE.has(error?.cause?.code ?? error?.code);
  if (readingBody && !transient) return host.fail('error', 'EAPI returned invalid JSON');
  const failure = host.fail('unreachable', 'EAPI request could not be completed');
  failure.transient = transient;
  return failure;
}
// Only retry the original request. Never send credentials to a redirect target.
async function fetchWithScopedRetry(host, url, request, operation, config, session, signal) {
  if (operation === 'search') checkSearch(config, host, signal);
  else checkFileCooldown(config, host, session);
  requireCurrent(config, host, session);
  const response = await host.fetch(url, request);
  if (response.status !== 307) return response;
  if (response.headers.has('retry-after')) return response;
  const cookies = redirectCookies(response.headers, url);
  await response.body?.cancel();
  if (!cookies.length) {
    host.logger.warn(`[zlib.${operation}] HTTP 307 reason=${redirectReason(response.headers, url)}`);
    return response;
  }
  const headers = { ...request.headers, Cookie: [request.headers.Cookie, ...cookies].filter(Boolean).join('; ') };
  requireCurrent(config, host, session);
  if (operation === 'search') checkSearch(config, host, signal);
  else checkFileCooldown(config, host, session);
  const retry = await host.fetch(url, { ...request, headers });
  if (retry.status === 307) {
    await retry.body?.cancel();
    host.logger.warn(`[zlib.${operation}] HTTP 307 reason=retry-limit`);
  }
  return retry;
}

// Diagnostic labels only: Location may contain signed parameters or personal data.
function redirectReason(headers, url) {
  const location = headers.get('location')?.trim();
  if (!location) return 'missing-location';
  try {
    const source = new URL(url);
    const target = new URL(location, source);
    if (target.protocol !== 'https:') return 'non-https';
    if (target.origin !== source.origin) return 'other-origin';
    if (target.pathname !== source.pathname) return 'other-path';
    return target.href === source.href ? 'no-eligible-cookie' : 'changed-url';
  } catch { return 'invalid-location'; }
}
function redirectCookies(headers, url) {
  const location = headers?.get('location')?.trim();
  if (!location || /[\s\\]/.test(location)) return [];
  if (/^[a-z][a-z\d+.-]*:/i.test(location) && !/^https:\/\/[^/]/i.test(location)) return [];
  if (location.startsWith('///')) return [];
  try {
    if (new URL(location, url).href !== url) return [];
  } catch { return []; }

  const { hostname, pathname } = new URL(url);
  const defaultPath = pathname.slice(0, pathname.lastIndexOf('/')) || '/';
  const fields = headers.getSetCookie?.();
  const cookieFields = fields?.length ? fields : [headers.get('set-cookie') ?? ''];
  // A combined header can contain an Expires comma, which is followed by a date, not a cookie name and equals sign.
  const cookies = cookieFields.flatMap((field) => field.split(/,(?=\s*[^;,=\s]+=)/));
  const applicable = new Map();
  for (const field of cookies) {
    const [pair, ...attributes] = field.split(';').map((part) => part.trim());
    const match = /^([!#$%&'*+\-.^_`|~\w]+)=(.*)$/.exec(pair);
    if (!match || /^remix_user(?:id|key)$/i.test(match[1])) continue;
    const value = match[2].replace(/^"(.*)"$/, '$1');
    if (!/^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/.test(value)) continue;
    const options = new Map(attributes.map((attribute) => {
      const [name, ...value] = attribute.split('=');
      return [name.trim().toLowerCase(), value.join('=').trim()];
    }));
    const domain = options.get('domain')?.replace(/^\./, '').toLowerCase() || hostname;
    if (hostname !== domain && !hostname.endsWith('.' + domain)) continue;
    const path = options.get('path');
    const cookiePath = path?.startsWith('/') ? path : defaultPath;
    if (pathname !== cookiePath &&
        !pathname.startsWith(cookiePath.endsWith('/') ? cookiePath : cookiePath + '/')) continue;
    const name = match[1];
    if (/^__(?:secure|host)-/i.test(name) && !options.has('secure')) continue;
    if (/^__host-/i.test(name) && (options.has('domain') || cookiePath !== '/')) continue;
    const key = JSON.stringify([name, domain, cookiePath]);
    const maxAge = options.get('max-age');
    const expired = /^-?\d+$/.test(maxAge ?? '') ? Number(maxAge) <= 0 : Date.parse(options.get('expires')) <= Date.now();
    if (expired) {
      applicable.delete(key);
    } else {
      applicable.set(key, { pair, pathLength: cookiePath.length });
    }
  }
  // Map replacement keeps creation order, and the stable sort keeps it for equal-length paths.
  return [...applicable.values()].sort((a, b) => b.pathLength - a.pathLength).map(({ pair }) => pair);
}
function authHeaders(session) {
  const headers = { 'User-Agent': 'BookOrbit zlib' };
  if (session) {
    headers['remix-userid'] = session.id;
    headers['remix-userkey'] = session.userkey;
    headers.Cookie = `remix_userid=${session.id}; remix_userkey=${session.userkey}`;
  }
  return headers;
}
function downloadQuotaReached(value) {
  if (typeof value !== 'string') return false;
  const text = value.toLowerCase().replace(/[\s_-]+/g, ' ').trim();
  if (/\b(?:not|never|haven't|hasn't) (?:yet )?(?:reached|exceeded|exhausted)\b/.test(text)) return false;
  return /\btoo many downloads\b/.test(text) ||
    /^quota (?:exceeded|exhausted|reached)[.!]?$/.test(text) ||
    /^(?:daily )?download (?:limit|quota)$/.test(text) ||
    /\b(?:daily (?:download )?|download )(?:limit|quota|allowance) (?:has been |is )?(?:reached|exceeded|exhausted)\b/.test(text) ||
    /\b(?:reached|exceeded|exhausted) (?:your |the )?(?:daily (?:download )?|download )(?:limit|quota|allowance)\b/.test(text);
}
async function getFileResponse(config, host, path, session) {
  const url = eapiUrl(config, path, host);
  let response;
  try {
    response = await fetchWithScopedRetry(host, url, {
      method: 'GET', headers: authHeaders(session), redirect: 'manual',
    }, 'resolve', config, session);
  } catch (error) {
    if (error?.failure) throw error;
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw host.fail('timeout', 'Z-Library file request timed out');
    throw host.fail('unreachable', 'Z-Library file endpoint could not be reached');
  }
  const { status } = response;
  const rejected = status === 401 || status === 403;
  if (!response.ok && !rejected) {
    if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
    if ((status === 307 || status === 429 || TRANSIENT_STATUS.has(status)) &&
        sessions.get(config.id)?.generation === session.generation) {
      rememberCooldown(config, url, response.headers.get('retry-after'), status);
    }
    if (status === 404 || status === 410) throw host.fail('error', 'book is no longer available');
    if (status === 429) throw host.fail('error', 'Z-Library is rate limiting requests (HTTP 429). Try again later.');
    throw host.fail('error', `Z-Library file endpoint returned HTTP ${status}`);
  }
  let data;
  try { data = await response.json(); }
  catch {
    if (!rejected) throw host.fail('error', 'unexpected file-resolution response');
  }
  requireCurrent(config, host, session);
  // A quota refusal can accompany an auth error. Never renew for that refusal.
  if ((rejected || data?.success === 0) && [data?.error, data?.message].some(downloadQuotaReached)) {
    session.generation.quotaUntil = Date.now() + QUOTA_PAUSE_MS;
    throw host.fail('error', 'Z-Library download limit reached');
  }
  if (rejected) throw host.fail('unauthorized', 'Z-Library rejected the session');
  if (data?.success === 0 && isAuthFailure(data)) throw host.fail('unauthorized', 'Z-Library session expired');
  return data;
}
const graphemes = typeof globalThis.Intl?.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

function fileName(title, author, format) {
  const safe = (value) => String(value ?? '')
    .replace(/[\uD800-\uDFFF]/gu, '\uFFFD')
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').trim();
  const cleanTitle = safe(title);
  const separator = ' - ';
  const full = [cleanTitle, safe(author)].filter(Boolean).join(separator);
  // Keep the existing UTF-16 limit and reserve space for BookOrbit's import prefix and extension.
  let stem = '';
  let bytes = 0;
  for (const part of graphemes?.segment(full) ?? full) {
    const text = typeof part === 'string' ? part : part.segment;
    if (stem.length + text.length > 150) break;
    bytes += Buffer.byteLength(text, 'utf8');
    if (bytes > 200) break;
    stem += text;
  }
  // Drop only the inserted separator if no author text fit.
  if (cleanTitle && stem.length > cleanTitle.length && stem.length <= cleanTitle.length + separator.length) {
    stem = cleanTitle;
  }
  const name = stem.replace(/[.\s]+$/g, '') || 'book';
  return `${name}.${format}`;
}
// The public page identifier can differ from the ID and hash used for file resolution.
function bookPage(href, origin) {
  if (typeof href !== 'string' || href.length > 2048 || /[\\?#\s\x00-\x1f]/.test(href)) return;
  if (!href.startsWith('/book/') && !href.startsWith(origin + '/book/')) return;
  try {
    const url = new URL(href, origin);
    if (url.origin !== origin || url.href.length > 2048) return;
    const path = decodeURIComponent(url.pathname);
    if (/^\/book\/[A-Za-z0-9_-]+\/[\p{L}\p{M}\p{N}._-]+\.html$/u.test(path)) return url.href;
    if (/^\/book\/\d+\/[A-Za-z0-9]+(?:\/[\p{L}\p{M}\p{N}._-]+\.html)?$/u.test(path)) return url.href;
  } catch { /* Invalid links should not discard otherwise usable books. */ }
}
const COVER_ORIGIN = 'https://s3proxy-alp2-covers.cdn-zlib.sk';
const MAX_COVER_BYTES = 2 * 1024 * 1024;

function coverAddress(value) {
  if (typeof value !== 'string' || value.length > 2048 || !value.startsWith(COVER_ORIGIN + '/') ||
      /[\\?#\s\x00-\x1f\x7f]/.test(value)) return;
  try {
    const url = new URL(value);
    if (url.origin === COVER_ORIGIN && url.pathname !== '/' && url.href === value) return value;
  } catch { /* A malformed thumbnail must never discard the book. */ }
}

async function fetchCover(release, config, host) {
  const url = coverAddress(release?.coverUrl);
  if (!url || config.settings?.provider === 'mock') return null;
  try {
    // Public CDN only. Never send EAPI session headers or follow a redirect.
    const response = await host.fetch(url, { method: 'GET', redirect: 'manual' });
    const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (response.status !== 200 || !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(contentType) ||
        Number(response.headers.get('content-length')) > MAX_COVER_BYTES) {
      await response.body?.cancel();
      return null;
    }
    const reader = response.body?.getReader();
    if (!reader) return null;
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_COVER_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    // BookOrbit independently checks the image signature before serving the bytes.
    return size ? { bytes: Buffer.concat(chunks, size), contentType } : null;
  } catch { return null; }
}

function displayTitle(title, book) {
  const publisher = typeof book.publisher === 'string' ? book.publisher.trim().replace(/\s+/g, ' ') : '';
  const year = typeof book.year === 'number' || typeof book.year === 'string' ? String(book.year).trim() : '';
  const parts = [];
  // BookOrbit also examines display text for language tags, ISBNs and volume hints.
  if (/^[\p{L}\p{M} .,’'&-]{1,80}$/u.test(publisher) && /\p{L}/u.test(publisher) &&
      !/\b(?:abridged|unabridged|volume|vol|book|part)\b/i.test(publisher) &&
      !title.toLowerCase().includes(publisher.toLowerCase())) parts.push(publisher);
  if (/^[12]\d{3}$/.test(year) && !title.includes(year)) parts.push(year);
  const label = title + ' (' + parts.join(', ') + ')';
  return parts.length && label.length <= 1000 ? label : title;
}

function normalizeBook(book, formats, origin, enhanced) {
  if (!book || typeof book !== 'object') return null;
  if (book.deleted === true || book.deleted === 1 || book.deleted === '1') return null;
  const id = String(book.id ?? '').trim();
  const hash = typeof book.hash === 'string' ? book.hash.trim() : '';
  const title = typeof book.title === 'string' ? book.title.trim() : '';
  const format = typeof book.extension === 'string' ? book.extension.trim().toLowerCase() : '';
  if (!/^\d+$/.test(id) || !/^[a-zA-Z0-9]+$/.test(hash) || !title || !formats.includes(format)) return null;
  const author = typeof book.author === 'string' ? book.author.trim() : '';
  const isbn = isbnsOf(book);
  const language = languageCode(book.language);
  const infoUrl = bookPage(book.href, origin);
  const coverUrl = coverAddress(book.cover);
  const sizeBytes = unsignedInteger(book.filesize) ?? parseSize(book.sizeBytes ?? book.filesizeString ?? book.size);
  return {
    guid: `${id}:${hash}`, title: enhanced ? displayTitle(title, book) : title, bookTitle: title, format, sizeBytes,
    ...(coverUrl ? { coverUrl } : {}),
    ...(infoUrl ? { infoUrl } : {}),
    seeders: null, leechers: null, primaryFileCount: 1,
    ...(author ? { author } : {}), ...(isbn ? { isbn } : {}),
    ...(language ? { language } : {}),
  };
}
function isbnsOf(book) {
  const source = [book.isbn, book.isbn13, book.identifier].filter((value) => typeof value === 'string').join('; ');
  return [...new Set((source.match(/\b(?:97[89](?:[- ]?\d){10}|\d(?:[- ]?\d){8}[- ]?[\dXx])\b/g) ?? []).map(cleanIsbn))].join('; ');
}
function cookieValue(header, name) {
  const match = new RegExp(`(?:^|[,;]\\s*)${name}=([^;,\\s]+)`, 'i').exec(header);
  return match?.[1];
}
function firstPresent(...values) {
  return values.find((value) => value !== null && value !== undefined && String(value).trim()) ?? '';
}
function isAuthFailure(data) {
  const reason = String(data?.error ?? data?.message ?? '');
  return /unauthori[sz]ed|session|log.?in|sign.?in|authentication|expired/i.test(reason);
}
function parseSize(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  if (typeof value !== 'string') return null;
  const match = /^\s*([\d,.]+)\s*([kmgt]?i?b)?\s*$/i.exec(value);
  if (!match) return null;
  const number = Number(match[1].replace(/,/g, ''));
  const units = { b: 1, kb: 1000, mb: 1e6, gb: 1e9, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3 };
  const bytes = number * (units[match[2]?.toLowerCase() ?? 'b'] ?? 1);
  return Number.isFinite(bytes) && bytes >= 0 ? Math.round(bytes) : null;
}
