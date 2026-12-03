'use strict';

/**
 * Nashik Kumbh Mela — News Sync
 *
 * Small zero-dependency Node server that:
 *   - pulls Nashik Kumbh Mela headlines from Google News RSS (English, India)
 *   - keeps them in a local JSON store
 *   - re-syncs on a background schedule (default: every 2 hours)
 *   - serves a dashboard with Live Sync, Sync Mode and Auto Interval controls
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const PORT = Number(process.env.PORT) || 3000;
// '::' listens on IPv6 and IPv4, so both http://localhost and
// http://127.0.0.1 reach the dashboard. Machines without IPv6 fall back to
// IPv4 only (see the 'error' handler below).
const HOST = process.env.HOST || '::';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const DEFAULT_INTERVAL_MIN = 120; // 2 hours
const ALLOWED_INTERVALS = [60, 120, 180, 240, 360, 720];
const MODES = ['both', 'auto', 'manual'];
const RETRY_MINUTES = 15;
const MAX_ITEMS = 400;
const MAX_LOG = 50;
const MAX_AGE_DAYS = 180;
const FETCH_TIMEOUT_MS = 25000;

const QUERIES = [
  { label: 'Nashik Kumbh Mela', q: '"Nashik Kumbh Mela"' },
  { label: 'Simhastha', q: 'Simhastha Kumbh Nashik' },
  { label: 'Trimbakeshwar', q: 'Trimbakeshwar Kumbh Mela' },
  { label: 'Kumbh 2027', q: 'Nashik Kumbh 2027' },
];

/* ------------------------------------------------------------------ state */

function defaults() {
  return {
    mode: 'both', // both | auto | manual
    intervalMinutes: DEFAULT_INTERVAL_MIN,
    lastSyncAt: null,
    lastSyncStatus: null, // ok | partial | error
    lastSyncError: null,
    lastNewCount: 0,
    nextSyncAt: null,
    newIds: [], // headlines marked NEW until the next auto-sync
    newSince: null, // when the current NEW set started
    items: [],
    log: [],
  };
}

let state = defaults();
let timer = null;
let syncPromise = null;
let syncing = false;

function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    state = Object.assign(defaults(), parsed);
    if (!Array.isArray(state.items)) state.items = [];
    if (!Array.isArray(state.log)) state.log = [];
    if (!Array.isArray(state.newIds)) state.newIds = [];
    if (!MODES.includes(state.mode)) state.mode = 'both';
    if (!ALLOWED_INTERVALS.includes(Number(state.intervalMinutes))) {
      state.intervalMinutes = DEFAULT_INTERVAL_MIN;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error('Could not read saved state, starting fresh:', err.message);
    }
    state = defaults();
  }
}

function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, STATE_FILE);
  } catch (err) {
    console.error('Could not save state:', err.message);
  }
}

function snapshot() {
  return Object.assign({}, state, {
    syncing,
    serverTime: new Date().toISOString(),
    queries: QUERIES.map((q) => q.label),
    maxAgeDays: MAX_AGE_DAYS,
    allowedIntervals: ALLOWED_INTERVALS,
  });
}

/* --------------------------------------------------------------- rss bits */

function decodeEntities(str) {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&'); // last, so &amp;lt; does not become <
}

function tagText(block, name) {
  const re = new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/' + name + '>');
  const m = block.match(re);
  return m ? decodeEntities(m[1].trim()) : '';
}

function tagAttr(block, name, attr) {
  const re = new RegExp('<' + name + '\\s[^>]*\\b' + attr + '="([^"]*)"');
  const m = block.match(re);
  return m ? decodeEntities(m[1]) : '';
}

function normTitle(title) {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function parseRss(xml, queryLabel) {
  const out = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = itemRe.exec(xml)) !== null) {
    const block = m[1];
    let title = tagText(block, 'title');
    const link = tagText(block, 'link');
    const guid = tagText(block, 'guid');
    const pubDateRaw = tagText(block, 'pubDate');
    const source = tagText(block, 'source');
    const sourceUrl = tagAttr(block, 'source', 'url');

    if (!title || !link || !/^https?:\/\//i.test(link)) continue;

    // Google News titles end with " - Source Name"; the source tag already has it.
    if (source && title.endsWith(' - ' + source)) {
      title = title.slice(0, -(' - ' + source).length);
    }

    const pubDate = pubDateRaw ? new Date(pubDateRaw) : null;
    if (!pubDate || Number.isNaN(pubDate.getTime())) continue;

    out.push({
      id: guid || link,
      title: title.trim(),
      link,
      source: source || 'Unknown source',
      sourceUrl: /^https?:\/\//i.test(sourceUrl) ? sourceUrl : '',
      pubDate: pubDate.toISOString(),
      query: queryLabel,
    });
  }
  return out;
}

async function fetchFeed(query) {
  const url =
    'https://news.google.com/rss/search?q=' +
    encodeURIComponent(query.q) +
    '&hl=en-IN&gl=IN&ceid=IN:en';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
      },
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return parseRss(await res.text(), query.label);
  } finally {
    clearTimeout(timeout);
  }
}

/* -------------------------------------------------------------- scheduler */

function schedule(reason) {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (state.mode === 'manual') {
    state.nextSyncAt = null;
    return;
  }

  const intervalMs = state.intervalMinutes * 60000;
  let next;
  if (reason === 'retry') {
    next = Date.now() + RETRY_MINUTES * 60000;
  } else if (reason === 'startup' && state.lastSyncAt) {
    // Resume the saved schedule; if it is overdue, catch up shortly after boot.
    const due = new Date(state.lastSyncAt).getTime() + intervalMs;
    next = due > Date.now() + 5000 ? due : Date.now() + 5000;
  } else {
    next = Date.now() + intervalMs;
  }

  state.nextSyncAt = new Date(next).toISOString();
  timer = setTimeout(() => {
    runSync('auto');
  }, Math.max(0, next - Date.now()));
}

function runSync(trigger) {
  if (syncPromise) return syncPromise;
  syncPromise = doSync(trigger).finally(() => {
    syncPromise = null;
  });
  return syncPromise;
}

async function doSync(trigger) {
  const startedAt = Date.now();
  syncing = true;
  console.log('[sync] started (' + trigger + ')');

  let fetched = [];
  const errors = [];
  let entry;

  try {
    const results = await Promise.allSettled(QUERIES.map(fetchFeed));
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        fetched = fetched.concat(r.value);
      } else {
        const why = r.reason && r.reason.message ? r.reason.message : String(r.reason);
        errors.push(QUERIES[i].label + ': ' + why);
      }
    });

    if (errors.length === QUERIES.length) {
      throw new Error('All news feeds failed. ' + errors.join(' | '));
    }

    const nowIso = new Date().toISOString();
    const prevIds = new Set(state.items.map((it) => it.id));
    const prevTitles = new Set(state.items.map((it) => normTitle(it.title)));
    const cutoff = Date.now() - MAX_AGE_DAYS * 86400000;
    const hadItems = state.items.length > 0;

    const seenIds = new Set();
    const seenTitles = new Set();
    const merged = [];
    const discovered = new Set(); // ids seen for the first time in this sync

    const push = (item) => {
      if (seenIds.has(item.id)) return;
      const nt = normTitle(item.title);
      if (seenTitles.has(nt)) return;
      if (new Date(item.pubDate).getTime() < cutoff) return;
      seenIds.add(item.id);
      seenTitles.add(nt);
      merged.push(Object.assign({}, item));
    };

    // Newest first, so the freshest copy of a repeated headline wins.
    fetched.sort((a, b) => new Date(b.pubDate) - new Date(a.pubDate));
    for (const it of fetched) {
      const existed = prevIds.has(it.id) || prevTitles.has(normTitle(it.title));
      if (!existed) discovered.add(it.id);
      push(it);
    }
    // Keep earlier headlines that dropped out of the live feed.
    for (const old of state.items) {
      push(old);
    }

    merged.sort((a, b) => new Date(b.pubDate) - new Date(a.pubDate));
    const stored = merged.slice(0, MAX_ITEMS);
    const storedIds = new Set(stored.map((it) => it.id));
    const foundNow = Array.from(discovered).filter((id) => storedIds.has(id));

    // NEW markers: the initial load marks nothing; an auto-sync starts a fresh
    // set; a manual sync adds to the set without clearing earlier markers.
    let newIds;
    if (!hadItems) {
      newIds = [];
      state.newSince = nowIso;
    } else if (trigger === 'auto') {
      newIds = foundNow;
      state.newSince = nowIso;
    } else {
      newIds = state.newIds.concat(foundNow);
    }
    newIds = Array.from(new Set(newIds)).filter((id) => storedIds.has(id));
    const newSet = new Set(newIds);
    stored.forEach((it) => {
      it.isNew = newSet.has(it.id);
    });

    state.items = stored;
    state.newIds = newIds;
    state.lastSyncAt = nowIso;
    state.lastSyncStatus = errors.length ? 'partial' : 'ok';
    state.lastSyncError = errors.length ? errors.join(' | ') : null;
    state.lastNewCount = hadItems ? foundNow.length : 0;

    entry = {
      at: nowIso,
      trigger: hadItems ? trigger : 'seed',
      status: state.lastSyncStatus,
      fetched: fetched.length,
      stored: state.items.length,
      newCount: state.lastNewCount,
      durationMs: Date.now() - startedAt,
      error: state.lastSyncError,
    };
  } catch (err) {
    state.lastSyncAt = new Date().toISOString();
    state.lastSyncStatus = 'error';
    state.lastSyncError = err && err.message ? err.message : String(err);
    state.lastNewCount = 0;
    entry = {
      at: state.lastSyncAt,
      trigger,
      status: 'error',
      fetched: fetched.length,
      stored: state.items.length,
      newCount: 0,
      durationMs: Date.now() - startedAt,
      error: state.lastSyncError,
    };
  } finally {
    syncing = false;
  }

  state.log.unshift(entry);
  state.log = state.log.slice(0, MAX_LOG);
  schedule(state.lastSyncStatus === 'error' ? 'retry' : 'after-sync');
  saveState();

  console.log(
    '[sync] ' + entry.status + ' — fetched ' + entry.fetched + ', stored ' + entry.stored +
      ', new ' + entry.newCount + ', ' + entry.durationMs + ' ms' +
      (entry.error ? ' — ' + entry.error : '')
  );
  return snapshot();
}

/* ------------------------------------------------------------------- http */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

// The page carries the current state inline, so it renders immediately and
// still shows the news if the first background call does not get through.
function renderPage() {
  const template = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const json = JSON.stringify(snapshot())
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return template.replace(
    '<!--__INITIAL_STATE__-->',
    () => '<script id="initial-state" type="application/json">' + json + '</script>'
  );
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > limit) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function parseForm(raw) {
  const out = {};
  if (!raw) return out;
  for (const pair of raw.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const key = eq === -1 ? pair : pair.slice(0, eq);
    const value = eq === -1 ? '' : pair.slice(eq + 1);
    out[decodeURIComponent(key.replace(/\+/g, ' '))] = decodeURIComponent(value.replace(/\+/g, ' '));
  }
  return out;
}

function applySettings(body) {
  if (body.mode !== undefined && body.mode !== '') {
    if (!MODES.includes(body.mode)) return 'Invalid sync mode.';
    state.mode = body.mode;
  }
  if (body.intervalMinutes !== undefined && body.intervalMinutes !== '') {
    const value = Number(body.intervalMinutes);
    if (!ALLOWED_INTERVALS.includes(value)) return 'Invalid interval.';
    state.intervalMinutes = value;
  }
  schedule('settings');
  saveState();
  console.log('[settings] mode=' + state.mode + ' interval=' + state.intervalMinutes + ' min');
  return null;
}

// After a plain form post, send the browser back to the page.
function redirectBack(req, res, notice) {
  let target = '/';
  try {
    if (req.headers.referer) {
      const ref = new URL(req.headers.referer);
      target = ref.pathname + ref.search;
    }
  } catch (e) {
    /* keep '/' */
  }
  if (notice) {
    target += (target.indexOf('?') === -1 ? '?' : '&') + 'notice=' + encodeURIComponent(notice);
  }
  res.writeHead(303, { Location: target, 'Cache-Control': 'no-store' });
  res.end();
}

const server = http.createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const isApi = pathname.indexOf('/api/') === 0;

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = renderPage();
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      return res.end(html);
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      return sendJson(res, 200, snapshot());
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        syncing,
        uptimeSec: Math.round(process.uptime()),
      });
    }

    // Live Sync: /api/sync answers JSON, /sync is the plain form fallback.
    if (req.method === 'POST' && (pathname === '/api/sync' || pathname === '/sync')) {
      if (state.mode === 'auto') {
        const message = 'Manual sync is switched off while Sync Mode is "Auto-Sync Only".';
        return isApi
          ? sendJson(res, 409, { error: message })
          : redirectBack(req, res, 'manual-off');
      }
      await readBody(req, 64 * 1024).catch(() => '');
      await runSync('manual');
      return isApi ? sendJson(res, 200, snapshot()) : redirectBack(req, res, 'synced');
    }

    // Settings: /api/settings takes JSON, /settings takes a form post.
    if (req.method === 'POST' && (pathname === '/api/settings' || pathname === '/settings')) {
      const raw = await readBody(req, 64 * 1024);
      const wantsJson =
        isApi || String(req.headers['content-type'] || '').indexOf('application/json') !== -1;
      let body;
      try {
        body = wantsJson ? (raw ? JSON.parse(raw) : {}) : parseForm(raw);
      } catch (e) {
        return wantsJson
          ? sendJson(res, 400, { error: 'Invalid request body.' })
          : redirectBack(req, res, 'bad-request');
      }
      const error = applySettings(body);
      if (error) {
        return wantsJson ? sendJson(res, 400, { error }) : redirectBack(req, res, 'bad-request');
      }
      return wantsJson ? sendJson(res, 200, snapshot()) : redirectBack(req, res, 'saved');
    }

    if (req.method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('Request error:', err);
    if (!res.headersSent) {
      return sendJson(res, 500, { error: 'Internal server error' });
    }
    res.end();
  }
});

/* ------------------------------------------------------------------- boot */

// start.bat / start.sh set OPEN_BROWSER=1 so the dashboard opens by itself.
function openBrowser(url) {
  if (process.env.OPEN_BROWSER !== '1') return;
  const args =
    process.platform === 'win32'
      ? ['/c', 'start', '', url]
      : process.platform === 'darwin'
        ? [url]
        : ['xdg-open', url];
  const file = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  // No browser on a headless server: ignore any failure.
  execFile(file, args, () => {});
}

loadState();

let ipv4FallbackTried = false;
server.on('error', (err) => {
  if (!ipv4FallbackTried && (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL')) {
    ipv4FallbackTried = true;
    server.listen(PORT, '0.0.0.0');
    return;
  }
  if (err.code === 'EADDRINUSE') {
    console.error(
      'Port ' + PORT + ' is already in use. Start it on another port, for example: PORT=4000 node server.js'
    );
  } else if (err.code === 'EACCES') {
    console.error(
      'Not allowed to use port ' + PORT + '. Try a port above 1024, for example: PORT=4000 node server.js'
    );
  } else {
    console.error('Server error:', err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('Nashik Kumbh Mela News Sync is running.');
  console.log('Open this address in your browser: http://localhost:' + PORT);
  console.log(
    'mode=' + state.mode + ' interval=' + state.intervalMinutes + ' min stored=' + state.items.length
  );
  openBrowser('http://127.0.0.1:' + PORT);
  if (state.mode === 'manual') {
    schedule('startup');
  } else if (!state.lastSyncAt) {
    setTimeout(() => runSync('auto'), 1000); // first run right after start
  } else {
    schedule('startup');
  }
});

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
process.on('uncaughtException', (err) => console.error('Uncaught exception:', err));
// State is already written after every sync and settings change, so nothing
// needs saving on exit. (Saving here would let a second copy started from the
// same folder overwrite the first one's newer state when it is stopped.)
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
