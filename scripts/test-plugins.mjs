// Tests the plugins offline against recordings of their sites, through the same
// plugin host the app runs (its bundled host.js: cheerio, dayjs, htmlparser2,
// @libs/*, fetch), so a plugin edit that breaks parsing shows up before any
// reader meets it.
//
//   node scripts/test-plugins.mjs [ids...]            replay, compare with what was recorded
//   node scripts/test-plugins.mjs --record [ids...]   fetch the live sites and record them
//   node scripts/test-plugins.mjs --update [ids...]   replay, accept the results as expected
//
// Ids may be given whole (novelscraper.royalroad) or by file name (royalroad);
// none means every plugin. Each plugin is taken through its popular and latest
// lists, a search, a novel (and its cover on its own, for a plugin with coverOf)
// and that novel's first chapter.
//
// Recordings live in recordings/<id>/ and stay on this machine (they hold the
// sites' pages, novels' text included, so they are not committed). Recording
// again replaces a plugin's recordings; comparing a copy of the old folder with
// the new one shows what changed on the site.
//
// --record asks the sites plainly, which most sites behind a check refuse. The
// app records the way it really fetches, its browser included:
//
//   ./gradlew :composeApp:desktopTest --tests '*LivePluginTest*' \
//       -PlivePlugins=<ids> -PliveRepo=<this repo> -PliveRecord=<this repo>/recordings
//
// then `--update` here turns those recordings into the expected results.
//
// The host is read from $HOST_JS, else from the app checkout next to this one.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import vm from 'node:vm';

const ROOT = resolve(import.meta.dirname, '..');
const HOST_JS = process.env.HOST_JS ||
  resolve(ROOT, '../NovelScraper/app/composeApp/src/jvmSharedMain/resources/plugin-host/host.js');
const RECORDINGS = join(ROOT, 'recordings');
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36';
const SEARCH = 'sword';
const PAUSE_MS = 1500;          // between live requests, as the app's own checks space theirs

const args = process.argv.slice(2);
const mode = args.includes('--record') ? 'record' : args.includes('--update') ? 'update' : 'replay';
const wanted = args.filter(a => !a.startsWith('--'));

if (!existsSync(HOST_JS)) {
  console.error(`No plugin host at ${HOST_JS}; set HOST_JS to the app's plugin-host/host.js.`);
  process.exit(2);
}
const hostCode = readFileSync(HOST_JS, 'utf8');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const keyOf = (method, url, body) =>
  createHash('sha1').update(`${method} ${url}\n${body ? JSON.stringify(body) : ''}`).digest('hex').slice(0, 16);

// Headers the app's HTTP client sets itself (and Node's refuses to be given).
const OWN_HEADERS = new Set(['connection', 'accept-encoding', 'host', 'content-length', 'keep-alive']);

/** The request body as the app builds it (PluginRuntime.requestBody). */
function bodyOf(method, body, contentType) {
  if (method === 'GET' || method === 'HEAD') return {};
  switch (body?.kind) {
    case 'form': return { body: body.value, type: contentType || 'application/x-www-form-urlencoded;charset=UTF-8' };
    case 'multipart': {
      const form = new FormData();
      for (const [k, v] of body.value) form.append(k, v);
      return { body: form };   // fetch writes the boundary into the content type
    }
    case 'bytes': return { body: Buffer.from(body.value, 'base64'), type: contentType || 'application/octet-stream' };
    case 'text': return { body: body.value, type: contentType || 'text/plain;charset=UTF-8' };
    default: return { body: '' };
  }
}

/** Text if the bytes are UTF-8, so a recording can be read and compared; else base64. */
function storeBody(bytes) {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { base64: Buffer.from(bytes).toString('base64') };
  }
}
const bytesOf = stored => (stored.base64 != null ? Buffer.from(stored.base64, 'base64') : Buffer.from(stored.text, 'utf8'));

/** A plugin's recordings by request, whichever recorder wrote them. */
const OWN_FILES = new Set(['expected.json', 'clock.json']);

/**
 * The time a recording was made, for the plugins' clock in a replay: from
 * clock.json, written when this script records, or else the earliest Date
 * header the site sent (a recording the app made). Null when neither is there.
 */
function recordedClock(dir, recorded) {
  const file = join(dir, 'clock.json');
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')).start;
  const dates = [...recorded.values()]
    .map(r => Date.parse(Object.entries(r.headers || {}).find(([k]) => k.toLowerCase() === 'date')?.[1] ?? ''))
    .filter(Number.isFinite);
  return dates.length ? Math.min(...dates) : null;
}

function recordingsIn(dir) {
  const byKey = new Map();
  if (!existsSync(dir)) return byKey;
  for (const f of readdirSync(dir).filter(f => f.endsWith('.json') && !OWN_FILES.has(f))) {
    const rec = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    byKey.set(keyOf(rec.method, rec.url, rec.requestBody), rec);
  }
  return byKey;
}

const withoutQuery = url => url.replace(/[?#].*$/, '');

/**
 * The recording of a request: the exact one, else the only one to the same
 * address whatever its body, else the only one to the same path whatever its
 * query. Plugins put random numbers and the time into some requests (a
 * chapter list asked for with `cid=<random>`, a `?_=<now>` against caches),
 * which no replay can repeat; an address asked for once is the same request.
 */
function find(recorded, method, url, body) {
  const exact = recorded.get(keyOf(method, url, body));
  if (exact) return exact;
  const only = matches => (matches.length === 1 ? matches[0] : undefined);
  const all = [...recorded.values()].filter(r => r.method === method);
  return only(all.filter(r => r.url === url)) ??
    only(all.filter(r => withoutQuery(r.url) === withoutQuery(url)));
}

/** One plugin in a host of its own, its requests recorded or replayed. */
async function run(pluginId, code, expected) {
  const dir = join(RECORDINGS, pluginId);
  const recorded = mode === 'record' ? null : recordingsIn(dir);
  const bodies = new Map();
  let bodySeq = 0;
  let lastLive = 0;
  const storage = new Map();
  const requests = [];
  // The plugins' clock starts when the recording was made and moves only as
  // they sleep, so dates a site gives as "3 hours ago" come out the same in
  // every replay, and waits measured on it still end.
  const start = mode === 'record' ? Math.floor(Date.now() / 1000) * 1000 : recordedClock(dir, recorded);
  let slept = 0;
  const now = () => (start == null ? Date.now() : start + slept);
  if (mode === 'record') {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'clock.json'), JSON.stringify({ start }) + '\n');
  }

  async function fetchNative(requestJson) {
    const r = JSON.parse(requestJson);
    const method = (r.method || 'GET').toUpperCase();
    const key = keyOf(method, r.url, r.body);
    let rec;
    try {
      if (mode === 'record') {
        const wait = lastLive + PAUSE_MS - Date.now();
        if (wait > 0) await sleep(wait);
        const headers = {};
        for (const [k, v] of Object.entries(r.headers || {})) if (!OWN_HEADERS.has(k.toLowerCase())) headers[k] = v;
        const contentType = Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1];
        const { body, type } = bodyOf(method, r.body, contentType);
        if (type && !contentType) headers['Content-Type'] = type;
        if (body instanceof FormData) for (const k of Object.keys(headers)) if (k.toLowerCase() === 'content-type') delete headers[k];
        const res = await fetch(r.url, { method, headers, body, redirect: 'follow', signal: AbortSignal.timeout(80_000) });
        lastLive = Date.now();
        const resHeaders = {};
        res.headers.forEach((v, k) => { resHeaders[k] = v; });
        rec = {
          method, url: r.url, requestBody: r.body ?? null, status: res.status, statusText: res.statusText, finalUrl: res.url,
          redirected: res.redirected, headers: resHeaders,
          ...storeBody(new Uint8Array(await res.arrayBuffer())),
        };
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${key}.json`), JSON.stringify(rec, null, 1) + '\n');
      } else {
        rec = find(recorded, method, r.url, r.body);
        if (!rec) throw new Error(`no recording of ${method} ${r.url}: re-record`);
        // The app records a request that failed outright as it failed.
        if (rec.error) throw new Error(rec.error);
      }
    } catch (e) {
      requests.push(`${method} ${r.url} -> ${e.message}`);
      return JSON.stringify({ error: e.message });
    }
    requests.push(`${method} ${r.url} -> ${rec.status}`);
    const bytes = bytesOf(rec);
    const id = String(++bodySeq);
    bodies.set(id, bytes);
    return JSON.stringify({
      status: rec.status,
      statusText: rec.statusText,
      url: rec.finalUrl,
      redirected: rec.redirected,
      headers: rec.headers,
      // Like the app: UTF-8 unless the caller (fetchText) names a charset.
      text: new TextDecoder(r.encoding || 'utf-8').decode(bytes),
      bodyId: id,
    });
  }

  // The bindings the app's Kotlin side gives the host (pluginHost/src/host.js, NATIVE).
  const native = {
    log: (level, msg) => { if (process.env.VERBOSE) console.log(`  [${level}] ${msg}`); },
    fetch: fetchNative,
    sleep: ms => {
      slept += Math.max(0, Number(ms) || 0);
      return mode === 'record' ? sleep(Number(ms)) : Promise.resolve();
    },
    decode: (b64, label) => new TextDecoder(label).decode(Buffer.from(b64, 'base64')),
    urlencode: () => { throw new Error('only UTF-8 URL encoding is supported here'); },
    storageGet: (_, k) => storage.get(k) ?? '',
    storageSet: (_, k, v) => { storage.set(k, v); },
    storageDelete: (_, k) => { storage.delete(k); },
    storageKeys: () => JSON.stringify([...storage.keys()]),
    body: id => Buffer.from(bodies.get(String(id)) ?? []).toString('base64'),
    userAgent: () => USER_AGENT,
  };
  const context = vm.createContext({ __native: native, __now: now });
  vm.runInContext(`(() => {
    const Real = Date, now = __now;
    function Clock(...a) {
      if (!new.target) return new Real(now()).toString();
      return a.length ? new Real(...a) : new Real(now());
    }
    Clock.prototype = Real.prototype;
    Object.defineProperty(Real.prototype, 'constructor', { value: Clock, writable: true, configurable: true });
    Clock.now = () => now();
    Clock.parse = Real.parse;
    Clock.UTC = Real.UTC;
    globalThis.Date = Clock;
    delete globalThis.__now;
  })()`, context, { filename: 'clock.js' });
  vm.runInContext(hostCode, context, { filename: 'host.js' });
  const host = name => (...a) => vm.runInContext(name, context)(...a);

  const info = JSON.parse(host('__loadPlugin')(pluginId, code));
  const results = {};
  const step = async (name, fn) => {
    try {
      results[name] = await fn();
    } catch (e) {
      results[name] = { error: String(e?.message ?? e) };
    }
    return results[name];
  };
  const popular = await step('popular', async () => JSON.parse(await host('__popular')(pluginId, 1, false)));
  await step('latest', async () => JSON.parse(await host('__popular')(pluginId, 1, true)));
  await step('search', async () => JSON.parse(await host('__search')(pluginId, SEARCH, 1)));
  // The first popular novel whose first chapter reads, trying up to three (as
  // the app's live test does): one may have its chapters locked or removed.
  // A replay takes the novel the recording ended on, so a broken chapter is
  // reported as the chapter rather than as the next novels, never recorded.
  const tries = Array.isArray(popular) ? popular.slice(0, 3) : [];
  const recordedNovel = expected?.novel?.path;
  for (const item of recordedNovel ? tries.filter(i => i.path === recordedNovel).concat(tries).slice(0, 1) : tries) {
    const novel = await step('novel', async () => JSON.parse(await host('__novel')(pluginId, item.path)));
    // A source whose lists leave covers out looks each one up (coverOf).
    if (info.hasCoverOf) await step('cover', async () => (await host('__cover')(pluginId, item.path)) || null);
    let chapters = novel?.chapters ?? [];
    if (!chapters.length && info.hasParsePage && novel?.totalPages) {
      const page = await step('page', async () => JSON.parse(await host('__page')(pluginId, item.path, 1)));
      chapters = page?.chapters ?? [];
    }
    if (!chapters.length) continue;
    const html = await step('chapter', async () => host('__chapter')(pluginId, chapters[0].path));
    if (typeof html === 'string' && plainLength(html) >= 200) break;
  }
  return { info, results, requests };
}

const plainLength = html => html.replace(/<[^>]*>/g, '').trim().length;

/** Where the two first differ, as a path into the results; null if they don't. */
function firstDifference(a, b, path = '') {
  if (a === b) return null;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    const show = v => (v === undefined ? 'nothing' : JSON.stringify(v).slice(0, 120));
    return `${path || '(top)'}: expected ${show(b)}, got ${show(a)}`;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return `${path}: expected ${Array.isArray(b) ? 'a list' : 'an object'}`;
  if (Array.isArray(a) && a.length !== b.length) return `${path}: expected ${b.length} items, got ${a.length}`;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const d = firstDifference(a[k], b[k], Array.isArray(a) ? `${path}[${k}]` : path ? `${path}.${k}` : k);
    if (d) return d;
  }
  return null;
}

/** What a run must have produced to count as working at all. */
function problems(results) {
  const out = [];
  for (const name of ['popular', 'latest']) {
    const v = results[name];
    if (v?.error) out.push(`${name}: ${v.error.split('\n')[0]}`);
    else if (!Array.isArray(v) || !v.length) out.push(`${name}: empty`);
  }
  if (results.search?.error) out.push(`search: ${results.search.error.split('\n')[0]}`);
  if (!results.novel || results.novel.error) out.push(`novel: ${results.novel?.error?.split('\n')[0] ?? 'none had chapters'}`);
  const text = typeof results.chapter === 'string' ? plainLength(results.chapter) : 0;
  if (results.chapter?.error) out.push(`chapter: ${results.chapter.error.split('\n')[0]}`);
  else if (text < 200) out.push(`chapter: only ${text} characters of text`);
  return out;
}

// Every plugin the index lists, under the id the app knows it by.
const plugins = [];
for (const entry of JSON.parse(readFileSync(join(ROOT, 'index.json'), 'utf8'))) {
  const path = entry.url.slice(entry.url.indexOf('/master/') + '/master/'.length);
  const short = basename(path, '.js');
  if (wanted.length && !wanted.includes(entry.id) && !wanted.includes(short)) continue;
  plugins.push({ id: entry.id, short, code: readFileSync(join(ROOT, path), 'utf8') });
}
if (!plugins.length) {
  console.error(`No plugin matches ${wanted.join(', ')}`);
  process.exit(2);
}

let failed = 0;
for (const { id, code } of plugins) {
  const dir = join(RECORDINGS, id);
  const expectedFile = join(dir, 'expected.json');
  const unrecorded = mode === 'update' ? recordingsIn(dir).size === 0 : !existsSync(expectedFile);
  if (mode !== 'record' && unrecorded) {
    console.log(`- ${id}: not recorded`);
    continue;
  }
  if (mode === 'record') rmSync(dir, { recursive: true, force: true });
  const expected = mode === 'replay' ? JSON.parse(readFileSync(expectedFile, 'utf8')) : null;
  let outcome;
  try {
    outcome = await run(id, code, expected);
  } catch (e) {
    console.log(`✗ ${id}: ${e.message}`);
    failed++;
    continue;
  }
  const { results, requests } = outcome;
  const wrong = problems(results);
  if (mode === 'record' || mode === 'update') {
    writeFileSync(expectedFile, JSON.stringify(results, null, 1) + '\n');
    if (wrong.length) {
      failed++;
      console.log(`✗ ${id}: recorded, but ${wrong.join('; ')}`);
      for (const r of requests.filter(r => !/ -> 2\d\d$/.test(r))) console.log(`    ${r}`);
    } else {
      console.log(`✓ ${id}: ${mode === 'record' ? `recorded ${requests.length} requests` : 'expected results updated'}`);
    }
    continue;
  }
  const diff = firstDifference(results, expected);
  if (diff) {
    failed++;
    console.log(`✗ ${id}: differs from the recording at ${diff}`);
    for (const r of requests.filter(r => !/ -> \d+$/.test(r))) console.log(`    ${r}`);
  } else if (wrong.length) {
    // Replays as recorded, but what was recorded is a site that wasn't working:
    // it proves nothing either way.
    console.log(`! ${id}: recorded while not working (${wrong.join('; ')}): re-record`);
  } else {
    console.log(`✓ ${id}`);
  }
}
process.exit(failed ? 1 : 0);
