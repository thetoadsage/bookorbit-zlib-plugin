// Only report field names and types, counts, timings and fixed categories.
const type = v => Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
const safe = key => /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key)
  && !/pass|mail|token|secret|cookie|session|remix|authorization|key|user|signature/i.test(key);
function schema(objects) {
  const fields = new Map();
  for (const obj of objects) {
    if (type(obj) !== 'object') continue;
    for (const [key, value] of Object.entries(obj)) {
      if (!safe(key)) continue;
      if (!fields.has(key)) fields.set(key, {});
      const counts = fields.get(key);
      const kind = value === '' ? 'empty' : type(value);
      counts[kind] = (counts[kind] || 0) + 1;
    }
  }
  return Object.fromEntries(fields);
}
export function inspect(data) {
  const books = Array.isArray(data?.books) ? data.books : [];
  const total = data?.pagination?.total_items;
  const formats = {};
  const issues = {};
  const seen = new Set();
  for (const book of books) {
    const ext = String(book?.extension ?? '').trim().toLowerCase();
    const format = ['epub','pdf','azw3','mobi'].includes(ext) ? ext : 'other';
    formats[format] = (formats[format] || 0) + 1;
    const id = String(book?.id ?? '').trim();
    const hash = typeof book?.hash === 'string' ? book.hash.trim() : '';
    const guid = id + ':' + hash;
    const reason = [true, 1, '1'].includes(book?.deleted) ? 'deleted'
      : !/^\d+$/.test(id) ? 'invalidId' : !/^[a-z0-9]+$/i.test(hash) ? 'invalidHash'
      : typeof book?.title !== 'string' || !book.title.trim() ? 'missingTitle'
      : format !== 'epub' ? 'outsideEpub' : seen.has(guid) ? 'duplicate' : null;
    if (reason) issues[reason] = (issues[reason] || 0) + 1;
    else seen.add(guid);
  }
  return { fields: schema([data]), pagination: schema([data?.pagination]),
    total: /^\d{1,9}$/.test(String(total)) ? Number(total) : null,
    exact: Array.isArray(data?.exactMatch?.books) ? data.exactMatch.books.length : null,
    bookFields: schema(books), formats, issues };
}

export function observe(fetcher, events, label, beforeRequest, baseline) {
  return async (url, init) => {
    await beforeRequest?.();
    const event = { endpoint: label || (url.endsWith('/login') ? 'login' : 'search') };
    events.push(event);
    const start = performance.now();
    try {
      const response = await fetcher(url, init);
      event.status = response.status;
      event.headersMs = Math.round(performance.now() - start);
      const retry = response.headers.get('retry-after');
      event.retrySeconds = retry === null ? null : /^\d{1,8}$/.test(retry) ? Number(retry) : 'other';
      event.redirect = response.headers.has('location');
      const bytes = await response.clone().arrayBuffer();
      event.bytes = bytes.byteLength;
      let data;
      try { data = JSON.parse(new TextDecoder().decode(bytes)); }
      catch { event.nonJson = true; return response; }
      event.success = data?.success === 1;
      if (url.endsWith('/search') || Array.isArray(data?.books)) {
        event.count = Array.isArray(data?.books) ? data.books.length : null;
        Object.assign(event, inspect(data));
        if (baseline && Array.isArray(data?.books)) {
          const ids = new Set(data.books.map(book => book?.id).filter(id => id != null).map(String));
          if (!baseline.ids) baseline.ids = ids;
          else event.sharedWithTitle = [...ids].filter(id => baseline.ids.has(id)).length;
        }
      } else if (label === 'detail' || label === 'formats') {
        event.fields = schema([data]);
        event.detailFields = schema([data?.book]);
        event.formatFields = schema(Array.isArray(data?.formats) ? data.formats : [data?.formats]);
      }
      return response;
    } catch (error) {
      event.failure = error?.name === 'TimeoutError' ? 'timeout' : 'transport';
      throw error;
    } finally {
      event.elapsedMs = Math.round(performance.now() - start);
    }
  };
}
