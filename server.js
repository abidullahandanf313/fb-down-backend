// FB Downloader BACKEND (API only). The web page lives in a separate frontend repo (Vercel).
// Engine: yt-dlp + FFmpeg. No accounts, no other sites.
const express = require('express'), { spawn, spawnSync } = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');

// Optional .env next to server.js (KEY=value per line). Real environment variables win.
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch { /* no .env: fine */ }

const YT = process.env.YTDLP || 'yt-dlp', FFMPEG = process.env.FFMPEG || 'ffmpeg';
const PORT = +process.env.PORT || 3000, MAX = +process.env.CONCURRENCY || 3;
const HOST = process.env.HOST || '0.0.0.0';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// Download folder (temporary hand-off: the browser saves the file into its own Downloads)
function userDownloads() {
  const home = os.homedir(), c = [];
  if (process.platform === 'linux') {
    const r = spawnSync('xdg-user-dir', ['DOWNLOAD']), x = r.error ? '' : String(r.stdout || '').trim();
    if (x && path.resolve(x) !== path.resolve(home)) c.push(x);
    c.push('/storage/emulated/0/Download', path.join(home, 'storage', 'downloads'));
  }
  c.push(path.join(home, 'Downloads'));
  return c.find(p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } }) || path.join(home, 'Downloads');
}
let DIR = path.resolve(process.env.DOWNLOAD_DIR || path.join(userDownloads(), 'FBDownloader'));
try { fs.mkdirSync(DIR, { recursive: true }); }
catch (e) {
  const fb = path.join(os.homedir(), 'Downloads', 'FBDownloader');
  console.log(`!! Cannot use ${DIR} (${e.code}). Falling back to ${fb}`);
  DIR = fb; fs.mkdirSync(DIR, { recursive: true });
}
for (const [n, a] of [[YT, ['--version']], [FFMPEG, ['-version']]])
  console.log(spawnSync(n, a).error ? `!! ${n} NOT FOUND in PATH (see README)` : `OK ${n} found`);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY ? (isNaN(+process.env.TRUST_PROXY) ? process.env.TRUST_PROXY : +process.env.TRUST_PROXY) : 1);
app.use(express.json({ limit: '20kb' }));

// CORS: only your frontend address(es) may use this API from a browser. ALLOWED_ORIGINS=https://your-app.vercel.app,https://your-domain.com
const ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map(x => x.trim().replace(/\/$/, '')).filter(Boolean);
if (ORIGINS.includes('*')) console.log('!! ALLOWED_ORIGINS is not set: any website can use this API. Set it to your Vercel address.');
app.use((req, res, next) => {
  const o = req.headers.origin, any = ORIGINS.includes('*');
  if (o && !any && !ORIGINS.includes(o)) return res.status(403).json({ error: 'This website is not allowed to use this server.' });
  if (o) { res.setHeader('Access-Control-Allow-Origin', any ? '*' : o); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Abuse protection (per visitor IP, in memory)
const RATE_LOOKUPS = +process.env.RATE_LOOKUPS_PER_MIN || 20, RATE_DOWNLOADS = +process.env.RATE_DOWNLOADS_PER_HOUR || 30;
const MAX_PER_IP = +process.env.MAX_ACTIVE_PER_IP || 3, MAX_QUEUE = +process.env.MAX_QUEUE || 20, MAX_MIN = process.env.MAX_DURATION_MIN === undefined ? 60 : +process.env.MAX_DURATION_MIN;
const hits = new Map();
function allow(name, max, ms, req) {
  const k = name + '|' + req.ip, now = Date.now(), a = (hits.get(k) || []).filter(t => now - t < ms);
  if (a.length >= max) { hits.set(k, a); return false; }
  a.push(now); hits.set(k, a); return true;
}
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.length || now - a[a.length - 1] > 3600e3) hits.delete(k); }, 600000).unref();
const TOO_MANY = 'Too many requests. Please wait a minute and try again.';

app.get('/', (req, res) => res.json({ name: 'FB Downloader API', status: 'ok' }));
app.get('/health', (req, res) => res.json({ ok: true, active, queued: [...jobs.values()].filter(j => j.status === 'queued').length }));

// ---------- helpers ----------
const run = (args, onLine, h = {}) => new Promise((res, rej) => {
  const p = spawn(YT, ['--no-quiet', ...args]); h.p = p; let e = '', json = '', bo = '', be = '';
  const feed = (buf, d) => { const l = (buf + d).split(/\r?\n/), rest = l.pop(); l.forEach(x => x[0] === '{' ? json = x : onLine && onLine(x)); return rest; };
  p.stdout.on('data', d => bo = feed(bo, d)); p.stderr.on('data', d => { e += d; be = feed(be, d); });
  p.on('error', () => rej(new Error('yt-dlp not found. Install it (see README).')));
  p.on('close', c => { if (bo[0] === '{') json = bo; c ? rej(new Error(e.trim().split('\n').pop() || 'yt-dlp failed')) : res(json); });
});
// Real progress: every yt-dlp step moves the ring; nothing moves without a real event.
function stager(send) {
  let p = 6; send({ label: 'Starting', pct: p });
  return line => {
    const m = /^\[([^\]]+)\]\s*(?:[\w-]+:\s*)?(.*)/.exec(line); if (!m || m[1] === 'debug') return;
    const t = m[2], label = /Extracting/.test(t) ? 'Connecting to Facebook' : /webpage/i.test(t) ? 'Reading the page'
      : /player|api|json|m3u8|mpd|manifest|client/i.test(t) ? 'Fetching stream data' : /format|info/i.test(t) ? 'Reading formats' : 'Working';
    p += (92 - p) * .3; send({ label, detail: t.slice(0, 90), pct: Math.round(p) });
  };
}
const isUrl = s => /^https?:\/\//i.test(s);
const FB_RE = /^https?:\/\/([\w-]+\.)?(facebook\.com|fb\.watch|fb\.com)\//i;

// Optional Facebook login cookies (private / age-gated videos).  COOKIES_FILE = cookies.txt   COOKIES_BROWSER = chrome | edge | firefox | brave
function cookieArgs() {
  if (process.env.COOKIES_FILE) return ['--cookies', process.env.COOKIES_FILE];
  if (process.env.COOKIES_BROWSER) return ['--cookies-from-browser', process.env.COOKIES_BROWSER];
  return [];
}
// Facebook "titles" are really captions: "22K views · 1K reactions | text #tag ...". Turn them into a short, safe name.
function cleanTitle(t, fallback = '') {
  let x = String(t || '');
  const STAT = '[\\d.,]+\\s*[KMB]?\\s*(?:views?|plays?|reactions?|shares?|comments?|likes?)';
  x = x.replace(new RegExp('^\\s*' + STAT + '(?:\\s*[·•,]\\s*' + STAT + ')*\\s*(?:\\|\\s*)?', 'i'), '')
       .replace(/#[^\s#]+/g, ' ')
       .replace(/[\u{1F000}-\u{1FFFF}\u{2190}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}]/gu, ' ')
       .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (x.length > 70) { const c = x.slice(0, 70), i = c.lastIndexOf(' '); x = (i > 30 ? c.slice(0, i) : c).trim(); }
  x = x.replace(/[\s.,;:!\-–—]+$/, '');
  return x || fallback;
}
// Share links (facebook.com/share/r/..., fb.watch/...) are only redirects. Resolve them to the real reel/video URL first.
const SHORT_RE = /^https?:\/\/(fb\.watch\/|([\w-]+\.)?(facebook|fb)\.com\/share\/|([\w-]+\.)?facebook\.com\/l\.php)/i;
async function canon(u) {
  if (!SHORT_RE.test(u)) return u;
  try {
    const r = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(9000), headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' } });
    if (r.body && r.body.cancel) r.body.cancel().catch(() => {});
    const x = new URL(r.url);
    if (FB_RE.test(r.url) && !/\/(login|checkpoint|recover|privacy\/consent)/i.test(x.pathname) && !x.searchParams.has('next')) { x.hash = ''; return x.toString(); }
  } catch {}
  return u;
}
function friendly(msg) {
  const m = String(msg || '');
  if (/log ?in|sign in|cookies|rate-limit|rate limit|empty media response|restricted|not available|private|confirm your age/i.test(m))
    return `Facebook needs you to be logged in for this one (private, age-restricted, or rate-limited). Set COOKIES_BROWSER (e.g. chrome) or COOKIES_FILE before npm start. See the README. Details: ${m.replace(/^ERROR:\s*/, '').slice(0, 140)}`;
  if (/unsupported url|no video|no video formats/i.test(m))
    return 'No downloadable video found at that Facebook link. Make sure it points to a video or reel (photo-only posts are not supported).';
  return m;
}
const socialEntry = (e, url) => ({
  id: e.id, title: cleanTitle(e.title || e.description, 'Video ' + e.id), author: e.uploader || e.channel, duration: e.duration, url,
  thumb: e.thumbnail || (Array.isArray(e.thumbnails) && e.thumbnails.length ? e.thumbnails[e.thumbnails.length - 1].url : '')
});

// ---------- quality list ----------
// Built from EVERY format Facebook gives for the video (sharp DASH renditions and the normal HD/SD files), one row per resolution.
// Labels follow Facebook's own player ladder (1080p, 720p, 640p, 540p ...). A rendition a few percent off a ladder step (1152 -> 1080p) takes that step's name.
const LADDER = [2160, 1440, 1080, 720, 640, 540, 480, 360, 270, 240, 180, 144];
const snap = k => LADDER.find(x => Math.abs(k - x) / x <= 0.07) || k;
const isH264 = f => /^(avc|h264)/i.test(f.vcodec || '');
function fbOptions(fm, dur) {
  const hasA = f => f.acodec && f.acodec !== 'none';
  const sz = f => f ? (f.filesize || f.filesize_approx || (f.tbr && dur ? f.tbr * 125 * dur : 0)) : 0;
  const goodId = f => /^[\w.:=@~-]{1,100}$/.test(String(f.format_id || ''));
  const audios = fm.filter(f => f.vcodec === 'none' && hasA(f));
  const topA = [...audios].sort((x, y) => (y.abr || y.tbr || 0) - (x.abr || x.tbr || 0))[0];
  const vids = fm.filter(f => f.vcodec !== 'none' && goodId(f) && !/^(mhtml|storyboard)$/i.test(f.ext || '') && !/storyboard/i.test(f.format_note || '') && f.url !== undefined);
  const heightOf = f => {
    const sh = f.width && f.height ? Math.min(f.width, f.height) : 0;
    if (sh) return sh;
    if (f.height) return f.height;
    const m = /(\d{3,4})p/i.exec((f.format_note || '') + ' ' + (f.format_id || '')); return m ? +m[1] : 0;
  };
  const known = vids.filter(heightOf);
  const pool = known.length ? known : vids; // only files with no size info at all (plain "hd" / "sd"): list those instead
  // Facebook's manifest names each rendition (1080p, 720p, 640p ... 240p) but yt-dlp reports several of them with the SAME size (all 1280x720).
  // The ladder is ordered by bitrate, so renditions that share a size step down Facebook's ladder from the top one, best bitrate first.
  const labelOf = new Map(), fam = f => isH264(f) ? 'h264' : String(f.vcodec || '').split('.')[0];
  const byFam = new Map();
  for (const f of pool) { const k = fam(f); if (!byFam.has(k)) byFam.set(k, []); byFam.get(k).push(f); }
  for (const list of byFam.values()) {
    list.sort((x, y) => (y.tbr || 0) - (x.tbr || 0));
    const base = f => heightOf(f) ? snap(heightOf(f)) : 0, used = new Set(), cnt = new Map();
    list.forEach(f => cnt.set(base(f), (cnt.get(base(f)) || 0) + 1));
    list.forEach(f => { if (cnt.get(base(f)) === 1 || !base(f)) { labelOf.set(f, base(f) || String(f.format_id).toLowerCase()); used.add(base(f)); } });
    for (const b of [...cnt.keys()].filter(b => b && cnt.get(b) > 1).sort((x, y) => y - x)) {
      let i = Math.max(0, LADDER.indexOf(b));
      for (const f of list.filter(f => base(f) === b)) {
        while (i < LADDER.length && used.has(LADDER[i])) i++;
        const lab = i < LADDER.length ? LADDER[i] : b; // ladder used up: keep the shared size
        labelOf.set(f, lab); used.add(lab); i++;
      }
    }
  }
  const best = new Map();
  const rank = f => [isH264(f) ? 1 : 0, f.tbr || 0];
  for (const f of pool) {
    const k = labelOf.get(f);
    const cur = best.get(k);
    if (!cur) { best.set(k, f); continue; }
    const [h1, t1] = rank(f), [h0, t0] = rank(cur);
    if (h1 > h0 || (h1 === h0 && t1 > t0)) best.set(k, f);
  }
  const rows = [...best.entries()].map(([k, f]) => {
    const muxed = !!hasA(f) || (f.vcodec === undefined && f.acodec === undefined); // a normal file that already holds sound
    const size = sz(f) + (muxed ? 0 : sz(topA));
    const label = typeof k === 'number' ? k + 'p' : (/^hd/.test(k) ? 'HD' : /^sd/.test(k) ? 'SD' : k.toUpperCase());
    return { kind: 'video', container: 'mp4', fbFormat: String(f.format_id), muxed, size: size || null, label, _k: typeof k === 'number' ? k : (/^hd/.test(k) ? 1 : 0) };
  }).sort((x, y) => y._k - x._k);
  rows.forEach(r => delete r._k);
  if (topA) rows.push({ kind: 'audio', container: 'm4a', label: 'Original audio', size: sz(topA) || null });
  else if (rows.length) rows.push({ kind: 'audio', container: 'm4a', label: 'Original audio', size: null });
  return rows;
}

// ---------- resolve ----------
const resCache = new Map(); // answered lookups, kept 5 minutes
async function resolveQ(q, on, h) {
  if (!q) throw new Error('Paste a Facebook video or reel link.');
  if (!isUrl(q) || !FB_RE.test(q)) throw new Error('This only works with Facebook links (facebook.com, fb.watch).');
  const hit = resCache.get(q);
  if (hit && Date.now() - hit.t < 5 * 60 * 1000) { on({ label: 'Ready', pct: 100 }); return hit.r; }
  const r = await resolveFb(q, on, h);
  if (resCache.size > 60) resCache.delete(resCache.keys().next().value);
  resCache.set(q, { t: Date.now(), r });
  return r;
}
async function resolveFb(q, on, h) {
  const go = a => run(a, stager(on), h);
  q = await canon(q);
  const idxOf = u => { try { return parseInt(new URL(u).searchParams.get('img_index'), 10) || 0; } catch { return 0; } };
  const withIdx = (u, n) => { try { const x = new URL(u); x.searchParams.set('img_index', n); return x.toString(); } catch { return u; } };
  const want = idxOf(q);
  let j;
  try { j = JSON.parse(await go(['-J', '--no-warnings', ...cookieArgs(), ...(want ? ['--playlist-items', String(want)] : []), q])); }
  catch (e) { throw new Error(friendly(e.message)); }
  if (j._type === 'playlist' || Array.isArray(j.entries)) { // a post with several videos
    const hasVid = e => e && ((e.formats || []).some(f => f.vcodec && f.vcodec !== 'none') || (e.vcodec && e.vcodec !== 'none'));
    const es = (j.entries || []).filter(hasVid);
    if (es.length === 1) j = { ...es[0], webpage_url: want ? q : (es[0].webpage_url || q) };
    else if (es.length > 1 && want && es[want - 1]) j = { ...es[want - 1], webpage_url: q };
    else if (es.length > 1) return { type: 'playlist', title: j.title || 'Facebook videos',
      items: es.map((e, n) => socialEntry(e, /^https?:/.test(e.webpage_url || '') ? e.webpage_url : withIdx(q, n + 1))) };
    else throw new Error(friendly('No video formats found'));
  }
  if (MAX_MIN > 0 && j.duration > MAX_MIN * 60) throw new Error(`This video is longer than ${MAX_MIN} minutes. Please use a shorter one.`);
  const opts = fbOptions(j.formats || [], j.duration);
  console.log(`\n[formats] ${j.id}: yt-dlp returned ${(j.formats || []).length} formats, the list shows ${opts.filter(o => o.kind === 'video').length} video qualities`);
  for (const f of (j.formats || []).slice(0, 60)) console.log('  ' + [f.format_id, (f.width || '?') + 'x' + (f.height || '?'), (f.vcodec || '-').split('.')[0], (f.acodec || '-').split('.')[0], f.protocol || '', f.tbr ? Math.round(f.tbr) + 'k' : ''].join(' | '));
  if (!opts.some(o => o.kind === 'video')) throw new Error(friendly('No video formats found'));
  return { type: 'video', options: opts,
    video: { id: j.id, url: j.webpage_url || q, title: cleanTitle(j.title || j.description, `Facebook video ${j.id || ''}`.trim()), author: j.uploader || j.channel, duration: j.duration, thumb: j.thumbnail, w: j.width, h: j.height } };
}
app.get('/api/resolve', async (req, res) => {
  if (!allow('resolve', RATE_LOOKUPS, 60000, req)) return res.status(429).json({ error: TOO_MANY });
  try { res.json(await resolveQ(String(req.query.q || '').trim(), () => {}, {})); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/formats', async (req, res) => { // DEBUG=1 only: the raw list Facebook gave yt-dlp
  if (process.env.DEBUG !== '1') return res.sendStatus(404);
  try {
    const q = await canon(String(req.query.q || '').trim());
    const j = JSON.parse(await run(['-J', '--no-warnings', ...cookieArgs(), q], null, {}));
    const e = j.entries ? j.entries[0] : j;
    res.json((e.formats || []).map(f => ({ id: f.format_id, ext: f.ext, w: f.width, h: f.height, vcodec: f.vcodec, acodec: f.acodec, tbr: f.tbr, note: f.format_note, proto: f.protocol })));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// Live version: streams real progress events, and cancelling in the browser kills the yt-dlp process
app.get('/api/resolve/stream', async (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }); res.flushHeaders();
  res.write(':' + ' '.repeat(2048) + '\n\n');
  const h = {}; let fin = false; req.on('close', () => { if (!fin && h.p) h.p.kill(); });
  const send = (ev, d) => { if (!res.writableEnded) res.write(`event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`); };
  if (!allow('resolve', RATE_LOOKUPS, 60000, req)) { send('fail', { error: TOO_MANY }); fin = true; return res.end(); }
  try { send('result', await resolveQ(String(req.query.q || '').trim(), d => send('stage', d), h)); }
  catch (e) { send('fail', { error: e.message }); }
  fin = true; res.end();
});

// ---------- download queue ----------
const jobs = new Map(); let active = 0;
const isFinished = j => j.status === 'done' || j.status === 'error';
const pub = ({ proc, dir, file, _lp, _trk, converting, ip, ...j }) => file ? { ...j, name: path.basename(file) } : j;
const push = j => { j._lp = Date.now(); }; // the page polls /api/jobs?ids=... for its own downloads
const pushP = j => { if (Date.now() - (j._lp || 0) >= 200) push(j); }; // progress ticks: at most 5 per second

// One bar that only moves forward: yt-dlp reports video and audio as separate files, so its own percent falls back to 0 for the 2nd file.
function makeTracker(estimate) {
  let file = null, idx = -1, finished = [], lastGot = 0, lastTot = 0, high = 0;
  const num = v => { const n = parseFloat(v); return Number.isFinite(n) && n > 0 ? n : 0; };
  return ({ pct, got, tot, f0, f1, name }) => {
    pct = Math.min(100, num(pct)); got = num(got); tot = num(tot); f0 = num(f0); f1 = num(f1);
    if (name && name !== file) { if (file !== null) finished[idx] = lastTot || lastGot; file = name; idx++; }
    lastGot = got; lastTot = tot || got;
    const split = idx > 0 || /\.f[\w-]+\.[a-z0-9]+(\.part)?$/i.test(name || '');
    let v = pct;
    if (split) {
      const k0 = f0 || finished[0] || (idx === 0 ? lastTot : 0), k1 = f1 || (idx === 1 ? lastTot : 0);
      const W = k0 && k1 ? [k0, k1]
        : estimate > 0 ? (k0 ? [k0, Math.max(estimate - k0, k0 * 0.04)] : [estimate * 0.92, estimate * 0.08])
        : (k0 ? [k0, k0 * 0.08] : [92, 8]);
      const i = Math.min(idx, 1);
      v = ((i ? W[0] : 0) + W[i] * pct / 100) / (W[0] + W[1]) * 100;
    }
    high = Math.max(high, Math.min(v, 100));
    return Math.round(high * 10) / 10;
  };
}

const ARIA = !spawnSync('aria2c', ['--version']).error && process.env.NO_ARIA !== '1';
console.log(ARIA ? 'OK aria2c found (16 connections per download: faster)' : '-- aria2c not found: downloads use one connection (install aria2 for more speed, see README)');
function buildArgs(j) {
  const { kind, container } = j.opts, safe = cleanTitle(j.title, '');
  const tpl = (safe ? safe.replace(/%/g, '%%') : '%(id)s').replace(/[\\/:*?"<>|]/g, '-').replace(/\.\./g, '');
  const a = [...cookieArgs(), '--no-playlist', '--no-warnings', '--newline', '-N', '8',
    '--windows-filenames', '--trim-filenames', '100', '--embed-metadata', '-P', j.dir, '-o', `${tpl}.%(ext)s`,
    '--progress-template', 'download:PROG::%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(info.requested_formats.0.filesize,info.requested_formats.0.filesize_approx)s|%(info.requested_formats.1.filesize,info.requested_formats.1.filesize_approx)s|%(progress.filename)s',
    '--progress-template', 'postprocess:POST::%(progress.postprocessor)s|%(progress.status)s'];
  if (ARIA) a.push('--downloader', 'aria2c', '--downloader-args', 'aria2c:-x 16 -s 16 -k 1M --file-allocation=none');
  const imgIdx = (() => { try { return parseInt(new URL(j.url).searchParams.get('img_index'), 10) || 0; } catch { return 0; } })();
  if (imgIdx) a.push('--playlist-items', String(imgIdx));
  a.push('--embed-thumbnail', '--convert-thumbnails', 'jpg');
  if (kind === 'audio') {
    a.push('-f', 'ba/b', '-x', '--audio-format', 'best'); // the original audio stream, copied as is
  } else {
    a.push('-S', 'res,vcodec:h264,acodec:aac');
    const id = j.opts.fbFormat; // the exact quality that was tapped
    a.push('-f', !id ? 'bestvideo+bestaudio/best' : j.opts.muxed ? `${id}/bestvideo+bestaudio/best` : `${id}+bestaudio/${id}/bestvideo+bestaudio/best`, '--merge-output-format', 'mp4');
  }
  return a;
}

function killTree(p) { // on Windows yt-dlp.exe starts a child process, so the whole tree has to be ended
  if (!p || !p.pid) return;
  if (process.platform === 'win32') { try { spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { try { p.kill(); } catch {} } }
  else { try { p.kill('SIGTERM'); } catch {} }
}
function finalize(j) {
  try {
    const fl = fs.readdirSync(j.dir).filter(f => !/\.(jpe?g|png|webp|vtt|srt|part|ytdl)$/i.test(f))
      .map(f => ({ f, s: fs.statSync(path.join(j.dir, f)).size })).sort((a, b) => b.s - a.s);
    if (!fl.length) throw 0;
    const name = fl[0].f, ext = path.extname(name); let dest = path.join(DIR, name), n = 1;
    while (fs.existsSync(dest)) dest = path.join(DIR, `${path.basename(name, ext)} (${n++})${ext}`);
    fs.renameSync(path.join(j.dir, name), dest); j.file = dest;
    fs.rmSync(j.dir, { recursive: true, force: true }); return true;
  } catch { j.error = 'Downloaded, but the output file was not found.'; return false; }
}

// ---------- make sure the video really plays ----------
// Facebook often serves AV1/VP9/HEVC video that Windows players cannot show (sound, but only the cover picture). Those are converted to H.264.
const exec = (cmd, args, ms = 30000) => new Promise(res => { // never blocks the server; always ends
  let out = '', done = false, c;
  const fin = code => { if (done) return; done = true; clearTimeout(t); res({ code, out }); };
  try { c = spawn(cmd, args, { windowsHide: true }); } catch { return res({ code: 1, out: '' }); }
  const t = setTimeout(() => { try { killTree(c); } catch {} fin(124); }, ms);
  c.stdout.on('data', d => out += d); c.stderr.on('data', d => out += d);
  c.on('error', () => fin(1)); c.on('exit', code => setTimeout(() => fin(code), 50));
});
async function probe(file) {
  const r = await exec(FFMPEG, ['-hide_banner', '-i', file], 30000), out = r.out;
  const v = [];
  for (const m of out.matchAll(/Stream #0:(\d+)[^\n]*?: Video: (\w+)[^\n]*/g)) if (!/attached pic/i.test(m[0])) v.push({ idx: +m[1], codec: m[2].toLowerCase() });
  const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(out);
  return { ok: /Input #0/.test(out), v, dur: d ? (+d[1]) * 3600 + (+d[2]) * 60 + parseFloat(d[3]) : 0 };
}
function ffmpegRun(args, durSec, onProgress) { // FFmpeg with REAL progress
  return new Promise(res => {
    const c = spawn(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', ...args]);
    let buf = '', last = 0; ffmpegRun.err = '';
    c.stdout.on('data', d => {
      const ls = (buf + d).split(/\r?\n/); buf = ls.pop();
      let t = null, sp = null;
      for (const l of ls) { const m = /^out_time_(?:us|ms)=(\d+)/.exec(l); if (m) t = +m[1] / 1e6; const q = /^speed=\s*([\d.]+)x/.exec(l); if (q) sp = +q[1]; }
      if (t !== null && durSec > 0 && onProgress) { const now = Date.now(); if (now - last >= 200) { last = now; onProgress(Math.min(99.9, t / durSec * 100), sp, t); } }
    });
    c.stderr.on('data', d => { ffmpegRun.err = (ffmpegRun.err + d).slice(-600); });
    c.on('error', () => res(1)); c.on('close', res);
  });
}
// Fastest H.264 encoder this PC really has: graphics-card encoders first (very fast), otherwise libx264 ultrafast.
let ENC = null;
async function pickEncoder() {
  if (ENC) return ENC;
  const have = (await exec(FFMPEG, ['-hide_banner', '-encoders'], 10000)).out;
  for (const [name, args] of [['h264_nvenc', ['-preset', 'p1', '-cq', '23']], ['h264_qsv', ['-global_quality', '23']], ['h264_amf', ['-quality', 'speed', '-qp_i', '23', '-qp_p', '23']]]) {
    if (!have.includes(name)) continue;
    const t = await exec(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:d=0.2', '-c:v', name, ...args, '-f', 'null', '-'], 6000);
    if (t.code === 0) { console.log('OK video converter: ' + name + ' (graphics card)'); return ENC = ['-c:v', name, ...args]; }
  }
  console.log('-- video converter: libx264 (CPU)'); return ENC = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24'];
}
async function ensurePlayable(j) {
  const fl = fs.readdirSync(j.dir).filter(f => !/\.(jpe?g|png|webp|vtt|srt|part|ytdl)$/i.test(f))
    .map(f => ({ f, s: fs.statSync(path.join(j.dir, f)).size })).sort((a, b) => b.s - a.s);
  if (!fl.length) return true;
  Object.assign(j, { phase: 'process', stage: 'Checking the video', speed: '', eta: '', measured: false }); push(j);
  const file = path.join(j.dir, fl[0].f), p = await probe(file);
  if (!p.ok) return true;
  if (!p.v.length) { j.error = 'That link only gave sound and a picture, no video stream. Try another link, or log in (see README).'; return false; }
  if (p.v[0].codec === 'h264' || process.env.NO_CONVERT === '1') return true;
  j.converting = true; Object.assign(j, { phase: 'convert', stage: 'Converting to MP4 (H.264)', pct: 0, speed: '', eta: '', measured: p.dur > 0 }); push(j);
  const out = path.join(j.dir, 'converted.mp4');
  const convert = enc => ffmpegRun(['-i', file, '-map', '0:' + p.v[0].idx, '-map', '0:a:0?',
    ...enc, '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out], p.dur,
    (pc, sp, t) => { Object.assign(j, { pct: pc, speed: sp ? sp.toFixed(1) + 'x' : '', eta: sp ? Math.max(0, Math.round((p.dur - t) / sp)) + 's' : '' }); pushP(j); });
  let enc = await pickEncoder(), code = await convert(enc);
  if ((code !== 0 || !fs.existsSync(out)) && enc[1] !== 'libx264') { // the graphics-card encoder could not handle this video: use the CPU one from now on
    console.log('!! ' + enc[1] + ' failed (' + String(ffmpegRun.err).trim().split('\n').pop() + '). Retrying with libx264.');
    try { fs.rmSync(out, { force: true }); } catch {}
    ENC = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24']; enc = ENC;
    Object.assign(j, { pct: 0, speed: '', eta: '' }); push(j);
    code = await convert(enc);
  }
  if (code !== 0) console.log('!! FFmpeg convert failed: ' + String(ffmpegRun.err).trim().split('\n').pop());
  if (code !== 0 || !fs.existsSync(out)) { j.error = 'The video is in a format Windows cannot play and FFmpeg could not convert it.'; return false; }
  const final = path.join(j.dir, path.basename(file, path.extname(file)) + '.mp4');
  fs.rmSync(file, { force: true }); fs.renameSync(out, final); return true;
}

const PP = { // yt-dlp's finishing steps -> [phase, what the person reads]
  Merger: ['merge', 'Joining video and audio'], ExtractAudio: ['extract', 'Converting the audio'], FFmpegExtractAudio: ['extract', 'Converting the audio'],
  EmbedThumbnail: ['process', 'Adding the cover picture'], FFmpegThumbnailsConvertor: ['process', 'Preparing the cover picture'],
  FFmpegMetadata: ['process', 'Adding the details'], MoveFiles: ['process', 'Saving the file'],
  FFmpegVideoConvertor: ['convert', 'Converting the video'], FFmpegVideoRemuxer: ['process', 'Finishing the video']
};
function start(j) {
  active++; j.status = 'downloading'; Object.assign(j, { phase: 'prepare', stage: 'Preparing the download', speed: '', eta: '' }); push(j);
  let done = false, err = '', buf = '';
  const end = async code => {
    if (done) return; done = true;
    if (code === 0 && j.status !== 'canceled' && j.opts.kind !== 'audio') {
      try { if (!(await ensurePlayable(j))) code = 'unplayable'; } catch (e) { console.log('!! playable check failed:', e.message); }
    }
    active--;
    if (j.status !== 'canceled') {
      if (code === 0 && finalize(j)) { j.status = 'done'; j.pct = 100; }
      else if (code === 0 || code === 'unplayable') j.status = 'error';
      else { j.status = 'error'; j.error = friendly(err.split('\n').filter(x => /ERROR/.test(x)).pop() || 'Download failed.'); }
    }
    if (j.status !== 'done') { try { fs.rmSync(j.dir, { recursive: true, force: true }); } catch {} }
    j.finishedAt = Date.now(); j.speed = ''; j.eta = '';
    push(j); next();
  };
  j.proc = spawn(YT, [...buildArgs(j), j.url]);
  j.proc.stdout.on('data', d => {
    const ls = (buf + d).split(/\r?\n/); buf = ls.pop();
    for (const l of ls) {
      if (l.startsWith('PROG::')) {
        const [p, s, e, got, tot, est, f0, f1, ...nm] = l.slice(6).split('|').map(x => x.trim());
        const t = j._trk || (j._trk = makeTracker(+(j.opts && j.opts.size) || 0));
        Object.assign(j, { phase: 'download', stage: '', pct: t({ pct: p, got, tot: tot !== 'NA' ? tot : est, f0, f1, name: nm.join('|') }), speed: s, eta: e }); pushP(j);
      } else if (l.startsWith('POST::')) {
        const [name, st] = l.slice(6).split('|').map(x => x.trim());
        if (/^(started|processing)$/i.test(st)) { const m = PP[name] || ['process', 'Finishing']; Object.assign(j, { phase: m[0], stage: m[1], pct: Math.max(j.pct || 0, 100), speed: '', eta: '', measured: false }); push(j); }
      }
    }
  });
  j.proc.stderr.on('data', d => err += d);
  j.proc.on('error', e => { err = 'ERROR ' + e.message; end(1); });
  j.proc.on('close', end);
  j.proc.on('exit', c => setTimeout(() => end(c), 4000)); // a helper process can keep the pipes open; do not wait for it forever
}
function next() { for (const j of jobs.values()) if (j.status === 'queued' && active < MAX) start(j); }

app.post('/api/download', (req, res) => {
  if (!allow('download', RATE_DOWNLOADS, 3600000, req)) return res.status(429).json({ error: 'Download limit reached for now. Please try again later.' });
  const mine = [...jobs.values()].filter(x => x.ip === req.ip && !isFinished(x) && x.status !== 'canceled').length;
  if (mine >= MAX_PER_IP) return res.status(429).json({ error: `You already have ${MAX_PER_IP} downloads running. Wait for one to finish.` });
  if ([...jobs.values()].filter(x => x.status === 'queued').length >= MAX_QUEUE) return res.status(503).json({ error: 'The server is busy right now. Please try again in a few minutes.' });
  const { url, title, thumb, opts = {} } = req.body || {};
  if (!isUrl(String(url)) || !FB_RE.test(String(url))) return res.status(400).json({ error: 'Only Facebook links are supported.' });
  if (!['mp4', 'm4a', 'mp3'].includes(opts.container)) return res.status(400).json({ error: 'Invalid format' });
  const kind = opts.kind === 'audio' ? 'audio' : 'video';
  const j = { id: crypto.randomUUID(), createdAt: Date.now(), ip: req.ip, url, title: String(title || '').slice(0, 200), thumb,
    opts: { kind, container: kind === 'audio' ? 'm4a' : 'mp4', muxed: !!opts.muxed, fbFormat: /^[\w.:=@~-]{1,100}$/.test(String(opts.fbFormat || '')) ? String(opts.fbFormat) : '',
      kbps: Math.max(0, Math.min(320, Math.round(+opts.kbps) || 0)), size: +opts.size || 0 }, status: 'queued', pct: 0 };
  j.dir = path.join(DIR, '.tmp-' + j.id.slice(0, 8));
  jobs.set(j.id, j); push(j); next(); res.json(pub(j));
});
const drop = j => { jobs.delete(j.id); };
app.get('/api/jobs', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const ids = String(req.query.ids || '').split(',').filter(Boolean).slice(0, 40);
  res.json(ids.map(id => jobs.has(id) ? pub(jobs.get(id)) : { id, status: 'gone' }));
});
function cancelJob(j) {
  if (isFinished(j) || j.status === 'canceled') return;
  if (j.proc && j.status === 'downloading') { j.status = 'canceled'; killTree(j.proc); }
  else if (j.status === 'queued') { j.status = 'canceled'; push(j); }
}
app.delete('/api/jobs/:id', (req, res) => {
  const j = jobs.get(req.params.id); if (!j) return res.sendStatus(404);
  if (isFinished(j)) drop(j); else cancelJob(j);
  res.sendStatus(204);
});

// The page starts this URL as a normal browser download the moment the server has the whole file.
const MIME = { mp4: 'video/mp4', mp3: 'audio/mpeg', m4a: 'audio/mp4' };
app.get('/api/file/:id', (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j) return res.status(404).send('File not found');
  const fileOf = () => { const f = j.file && path.resolve(j.file), r = f && path.relative(DIR, f); return f && !r.startsWith('..') && !path.isAbsolute(r) && fs.existsSync(f) ? f : null; };
  if (j.status === 'done') { const f = fileOf(); return f ? res.download(f) : res.status(404).send('File not found'); }
  if (isFinished(j) || j.status === 'canceled') return res.status(404).send('File not found');
  const ext = j.opts.container, base = String(j.title || 'download').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'download', name = base + '.' + ext;
  res.status(200).set({
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no'
  });
  res.flushHeaders();
  const t = setInterval(() => {
    if (j.status === 'done') {
      clearInterval(t); const f = fileOf(); if (!f) return res.destroy();
      const rs = fs.createReadStream(f); rs.on('error', () => res.destroy()); rs.pipe(res);
    } else if (!['queued', 'downloading'].includes(j.status)) { clearInterval(t); res.destroy(); }
  }, 300);
  res.on('close', () => { clearInterval(t); if (!res.writableEnded) cancelJob(j); }); // cancelled in the browser: stop the work too
});
// The copy on the server is a short hand-off: removed FILE_TTL_MIN minutes (default 15) after it is ready. KEEP_SERVER_COPY=1 keeps every file.
const KEEP_COPY = /^(1|true|yes)$/i.test(process.env.KEEP_SERVER_COPY || '');
const FILE_TTL = Math.max(2, +process.env.FILE_TTL_MIN || 15) * 60000;
if (!KEEP_COPY) setInterval(() => {
  for (const j of [...jobs.values()]) {
    if (!isFinished(j) || Date.now() - (j.finishedAt || 0) < FILE_TTL) continue;
    try { const f = j.file && path.resolve(j.file), r = f && path.relative(DIR, f); if (f && !r.startsWith('..') && !path.isAbsolute(r)) fs.rmSync(f, { force: true }); } catch {}
    drop(j);
  }
}, 60000).unref();
app.listen(PORT, HOST, () => console.log(`\nFB Downloader API listening on ${HOST}:${PORT}`));
