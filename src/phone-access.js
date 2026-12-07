const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const PHONE_PORT = 48273;
const JOB_TTL_MS = 30 * 60 * 1000;
const MAX_JOB_MS = 2 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_FILE_SIZE = '2G';
const MIN_FREE_BYTES = 5 * 1024 * 1024 * 1024;
const MAX_ACTIVE_PER_FRIEND = 2;
const MAX_ACTIVE_TOTAL = 3;
const MAX_PHONE_HEIGHT = 1080;
const TIME_FORMAT = /^\d{2}:\d{2}:\d{2}$/;
const QUALITY_HEIGHT = /^\d{3,4}$/;
const PROXY_IMAGE_HOSTS = /(?:^|\.)(?:ytimg\.com|ggpht\.com|cdninstagram\.com|fbcdn\.net|tiktokcdn\.com|tiktokcdn-us\.com|twimg\.com)$/i;

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.avif': 'image/avif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};
const COMPRESSIBLE = /^(?:text\/|image\/svg|application\/manifest)/;
const STATIC_BLOCKED = new Set(['sentry-renderer.js', 'sentry-renderer.js.map']);

const FILE_TYPES = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
};

class PhoneError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

// Unguessable, because it is all anyone needs to reach the Mac. It only ever travels inside the invite link.
function createPasscode() {
  return crypto.randomBytes(18).toString('base64url');
}

// Random enough that a fast hash is safe, and it is never stored in the clear.
function hashPasscode(code) {
  return crypto.createHash('sha256').update(String(code || '')).digest('hex');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function findFriendByPasscode(friends, code) {
  const hash = hashPasscode(code);
  let match = null;
  for (const friend of friends) {
    if (safeEqual(friend.hash, hash)) match = friend;
  }
  return match;
}

function createRateLimiter({ limit, windowMs, now = Date.now }) {
  const hits = new Map();
  return {
    allow(key) {
      const time = now();
      const entry = hits.get(key);
      if (!entry || entry.resetAt <= time) {
        if (hits.size > 5000) hits.clear();
        hits.set(key, { count: 1, resetAt: time + windowMs });
        return true;
      }
      entry.count += 1;
      return entry.count <= limit;
    },
  };
}

// Downloading above 1080p usually means a slow re-encode on the Mac for no gain on a phone screen.
function phoneQuality(quality) {
  if (quality === 'audio') return 'audio';
  if (QUALITY_HEIGHT.test(String(quality)) && Number(quality) < MAX_PHONE_HEIGHT) return String(quality);
  return String(MAX_PHONE_HEIGHT);
}

function limitFormatsForPhone(formats) {
  return (formats || []).filter(format => !format.height || format.height <= MAX_PHONE_HEIGHT);
}

function isAllowedProxyImage(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && PROXY_IMAGE_HOSTS.test(parsed.hostname);
  } catch {
    return false;
  }
}

// Phones introduce themselves, so nobody has to type a name. Only known words are accepted from them.
const DEVICE_NAMES = new Set(['iPhone', 'iPad', 'Android']);

function nameForPhone(device, takenNames) {
  const base = DEVICE_NAMES.has(device) ? device : 'Phone';
  if (!takenNames.includes(base)) return base;
  let number = 2;
  while (takenNames.includes(`${base} ${number}`)) number += 1;
  return `${base} ${number}`;
}

// Turns the desktop index.html into the phone page: no Sentry bundle, which needs Electron IPC.
function buildPhoneIndex(html) {
  return html
    .replace('<meta name="viewport" content="width=device-width, initial-scale=1.0">', [
      '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
      '<meta name="apple-mobile-web-app-capable" content="yes">',
      '<meta name="mobile-web-app-capable" content="yes">',
      '<meta name="apple-mobile-web-app-title" content="Downroad">',
      '<meta name="robots" content="noindex">',
      '<link rel="manifest" href="phone/manifest.webmanifest">',
      '<link rel="apple-touch-icon" href="phone/icon-180.png">',
    ].join('\n  '))
    .replace('<link rel="stylesheet" href="fonts/hugeicons/icons.css">', '<link rel="stylesheet" href="fonts/hugeicons/icons.css">\n  <link rel="stylesheet" href="phone/phone.css">')
    .replace('<script src="sentry-renderer.js"></script>', '<script src="phone/link.js"></script>\n  <script src="phone/web-api.js"></script>')
    // The relays that introduce a phone to its Mac are ordinary secure websockets.
    .replace("connect-src 'self'", "connect-src 'self' wss:");
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new PhoneError(413, 'too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(body && typeof body === 'object' ? body : {});
      } catch {
        reject(new PhoneError(400, 'bad_request'));
      }
    });
  });
}

function publicJob(job) {
  return {
    id: job.id,
    status: job.status,
    percent: job.percent,
    speed: job.speed,
    eta: job.eta,
    statusKey: job.statusKey,
    title: job.title,
    fileName: job.fileName,
    size: job.size,
    mimeType: job.mimeType,
    error: job.error,
    code: job.code,
  };
}

function createPhoneServer({
  getFriends,
  rendererDir,
  tempRoot = path.join(os.tmpdir(), 'downroad-phone'),
  port = PHONE_PORT,
  handlers,
  onPhoneSeen = () => {},
  now = Date.now,
}) {
  const jobs = new Map();
  const lookupsByFriend = createRateLimiter({ limit: 60, windowMs: 60 * 1000, now });
  let server = null;
  let sweepTimer = null;
  let indexCache = null;
  const compressed = new Map();

  function authenticate(req) {
    const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
    return bearer ? findFriendByPasscode(getFriends(), bearer[1]) : null;
  }

  function assertSameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return;
    let originHost = '';
    try { originHost = new URL(origin).host; } catch { /* rejected below */ }
    const hosts = [req.headers.host, req.headers['x-forwarded-host']].filter(Boolean);
    if (!hosts.includes(originHost)) throw new PhoneError(403, 'bad_origin');
  }

  function sendJson(res, status, body) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(body));
  }

  function activeJobs(friendId) {
    let friendCount = 0;
    let total = 0;
    for (const job of jobs.values()) {
      if (job.status !== 'downloading') continue;
      total += 1;
      if (job.friendId === friendId) friendCount += 1;
    }
    return { friendCount, total };
  }

  async function createJob(friend, title) {
    const { friendCount, total } = activeJobs(friend.id);
    if (friendCount >= MAX_ACTIVE_PER_FRIEND) throw new PhoneError(429, 'friend_limit');
    if (total >= MAX_ACTIVE_TOTAL) throw new PhoneError(429, 'mac_busy');
    const id = crypto.randomUUID();
    const dir = path.join(tempRoot, id);
    const job = {
      id,
      friendId: friend.id,
      dir,
      status: 'downloading',
      percent: 0,
      speed: '',
      eta: '',
      statusKey: '',
      title: typeof title === 'string' ? title.slice(0, 300) : '',
      fileName: '',
      filePath: '',
      size: 0,
      mimeType: '',
      error: '',
      code: '',
      startedAt: now(),
      finishedAt: 0,
      cancel: null,
    };
    jobs.set(id, job);
    try {
      if (handlers.freeBytes && await handlers.freeBytes(tempRoot) < MIN_FREE_BYTES) {
        throw new PhoneError(507, 'mac_disk_full');
      }
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      jobs.delete(id);
      throw error;
    }
    return job;
  }

  function finishJob(job, status, fields = {}) {
    if (job.status !== 'downloading') return;
    Object.assign(job, fields, { status, finishedAt: now(), cancel: null });
    if (status !== 'complete') removeJobFiles(job);
  }

  function removeJobFiles(job) {
    fs.rm(job.dir, { recursive: true, force: true }, () => {});
  }

  function completeJob(job, filePath) {
    if (job.status !== 'downloading') return;
    const resolved = filePath ? path.resolve(filePath) : '';
    const inside = resolved.startsWith(`${path.resolve(job.dir)}${path.sep}`);
    let size = 0;
    try { size = inside ? fs.statSync(resolved).size : 0; } catch { /* treated as missing below */ }
    if (!size) {
      finishJob(job, 'error', { code: 'no_file', error: 'No file came back. It may be over the 2 GB limit.' });
      return;
    }
    finishJob(job, 'complete', {
      percent: 100,
      filePath: resolved,
      fileName: path.basename(resolved),
      size,
      mimeType: FILE_TYPES[path.extname(resolved).toLowerCase()] || 'application/octet-stream',
    });
  }

  function jobForFriend(friend, id) {
    const job = jobs.get(id);
    if (!job || job.friendId !== friend.id) throw new PhoneError(404, 'not_found');
    return job;
  }

  async function startVideoJob(friend, body) {
    if (typeof body.url !== 'string' || !body.url) throw new PhoneError(400, 'bad_request');
    for (const time of [body.startTime, body.endTime]) {
      if (time && !TIME_FORMAT.test(time)) throw new PhoneError(400, 'bad_request');
    }
    const job = await createJob(friend, body.title);
    try {
      // The save location always comes from the job, never from the phone.
      job.cancel = await handlers.startVideo({
        url: body.url,
        quality: phoneQuality(body.quality),
        startTime: body.startTime || '',
        endTime: body.endTime || '',
        title: job.title || null,
        outputPath: job.dir,
        maxFileSize: MAX_FILE_SIZE,
      }, {
        onProgress(progress) {
          if (job.status !== 'downloading') return;
          if (typeof progress.percent === 'number') job.percent = progress.percent;
          job.speed = progress.speed || '';
          job.eta = progress.eta || '';
          job.statusKey = progress.status || '';
          // yt-dlp names the separate video and audio files "Title.f137" until they are joined.
          if (progress.title && !job.title) job.title = progress.title.replace(/\.f(?:\d+|hls|dash|http)(?:-[\w-]+)?$/, '');
        },
        onComplete(filePath) { completeJob(job, filePath); },
        onError(message, code) { finishJob(job, 'error', { error: message, code: code || 'download_failed' }); },
      });
    } catch (error) {
      finishJob(job, 'error', { error: error.message, code: 'download_failed' });
      throw new PhoneError(400, 'download_failed', error.message);
    }
    return job;
  }

  async function startMediaJob(friend, body) {
    if (typeof body.url !== 'string' || !isAllowedMediaUrl(body.url)) throw new PhoneError(400, 'bad_request');
    const mediaType = body.mediaType === 'video' ? 'video' : 'image';
    const job = await createJob(friend, body.filename);
    handlers.downloadMedia(body.url, job.dir, job.title || 'image', mediaType)
      .then(result => completeJob(job, result?.filePath))
      .catch(error => finishJob(job, 'error', { error: error.message, code: 'download_failed' }));
    return job;
  }

  function isAllowedMediaUrl(url) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:'
        && /(?:^|\.)(?:cdninstagram\.com|fbcdn\.net|instagram\.com|tiktokcdn\.com|tiktokcdn-us\.com)$/i.test(parsed.hostname);
    } catch {
      return false;
    }
  }

  function streamJobFile(req, res, job) {
    if (job.status !== 'complete') throw new PhoneError(409, 'not_ready');
    // A slow phone may still be collecting this, so the 30 minutes restart on every request.
    job.finishedAt = now();
    const headers = {
      'Content-Type': job.mimeType,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(job.fileName)}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
    };
    let start = 0;
    let end = job.size - 1;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), end);
      } else {
        start = Math.max(job.size - Number(range[2]), 0);
      }
      if (start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${job.size}` });
        res.end();
        return;
      }
      headers['Content-Range'] = `bytes ${start}-${end}/${job.size}`;
    }
    headers['Content-Length'] = end - start + 1;
    res.writeHead(headers['Content-Range'] ? 206 : 200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(job.filePath, { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }

  async function lookup(friend, handler, value) {
    if (typeof value !== 'string' || !value) throw new PhoneError(400, 'bad_request');
    if (!lookupsByFriend.allow(friend.id)) throw new PhoneError(429, 'too_many_requests');
    try {
      return await handler(value);
    } catch (error) {
      throw new PhoneError(400, error.code || 'lookup_failed', error.message);
    }
  }

  async function handleApi(req, res, pathname) {
    assertSameOrigin(req);

    const friend = authenticate(req);
    if (!friend) throw new PhoneError(401, 'not_logged_in');

    if (pathname === '/api/hello' && req.method === 'POST') {
      const body = await readJsonBody(req);
      onPhoneSeen(friend.id, body.device);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/api/session' && req.method === 'GET') {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/api/info' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const info = await lookup(friend, handlers.fetchInfo, body.url);
      sendJson(res, 200, { ...info, formats: limitFormatsForPhone(info.formats) });
      return;
    }
    if (pathname === '/api/media-info' && req.method === 'POST') {
      const body = await readJsonBody(req);
      sendJson(res, 200, await lookup(friend, handlers.fetchMedia, body.url));
      return;
    }
    if (pathname === '/api/carousel' && req.method === 'POST') {
      const body = await readJsonBody(req);
      sendJson(res, 200, await lookup(friend, handlers.fetchCarousel, body.url));
      return;
    }
    if (pathname === '/api/proxy-image' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!isAllowedProxyImage(body.url)) throw new PhoneError(400, 'bad_request');
      sendJson(res, 200, { dataUri: await lookup(friend, handlers.proxyImage, body.url) });
      return;
    }
    if (pathname === '/api/downloads' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const job = body.kind === 'media' ? await startMediaJob(friend, body) : await startVideoJob(friend, body);
      sendJson(res, 200, publicJob(job));
      return;
    }

    const fileMatch = /^\/api\/downloads\/([\w-]+)\/file$/.exec(pathname);
    if (fileMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      streamJobFile(req, res, jobForFriend(friend, fileMatch[1]));
      return;
    }
    const jobMatch = /^\/api\/downloads\/([\w-]+)$/.exec(pathname);
    if (jobMatch && req.method === 'GET') {
      sendJson(res, 200, publicJob(jobForFriend(friend, jobMatch[1])));
      return;
    }
    if (jobMatch && req.method === 'DELETE') {
      const job = jobForFriend(friend, jobMatch[1]);
      try { job.cancel?.(); } catch { /* already stopped */ }
      finishJob(job, 'cancelled');
      sendJson(res, 200, publicJob(job));
      return;
    }
    throw new PhoneError(404, 'not_found');
  }

  // The page is over 1 MB, which is slow on cell data, so unchanged files are never sent twice.
  function sendStatic(req, res, type, data, cacheControl) {
    const etag = `"${crypto.createHash('sha1').update(data).digest('base64url')}"`;
    const headers = {
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': cacheControl,
      ETag: etag,
    };
    // Proxies may mark the tag as weak (W/"...") after recompressing.
    if (String(req.headers['if-none-match'] || '').includes(etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    let body = data;
    if (COMPRESSIBLE.test(type)) {
      headers.Vary = 'Accept-Encoding';
      if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
        if (!compressed.has(etag)) compressed.set(etag, zlib.gzipSync(data));
        body = compressed.get(etag);
        headers['Content-Encoding'] = 'gzip';
      }
    }
    res.writeHead(200, { ...headers, 'Content-Type': type, 'Content-Length': body.length });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new PhoneError(405, 'not_allowed');
    if (pathname === '/' || pathname === '/index.html') {
      if (!indexCache) indexCache = Buffer.from(buildPhoneIndex(fs.readFileSync(path.join(rendererDir, 'index.html'), 'utf8')));
      sendStatic(req, res, 'text/html; charset=utf-8', indexCache, 'no-cache');
      return;
    }
    const root = path.resolve(rendererDir);
    const resolved = path.resolve(root, `.${pathname}`);
    const type = STATIC_TYPES[path.extname(resolved).toLowerCase()];
    if (!resolved.startsWith(`${root}${path.sep}`) || !type || STATIC_BLOCKED.has(path.basename(resolved))) {
      throw new PhoneError(404, 'not_found');
    }
    fs.readFile(resolved, (error, data) => {
      if (error) {
        sendJson(res, 404, { code: 'not_found', error: 'Not found' });
        return;
      }
      // Code must match the running app. Fonts and pictures rarely change.
      sendStatic(req, res, type, data, /^(?:font|image)\//.test(type) ? 'public, max-age=86400' : 'no-cache');
    });
  }

  async function handleRequest(req, res) {
    let pathname = '/';
    try {
      pathname = decodeURIComponent(new URL(`http://phone.local${req.url}`).pathname).replace(/^\/+/, '/');
      if (pathname.startsWith('/api/')) await handleApi(req, res, pathname);
      else serveStatic(req, res, pathname);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const known = error instanceof PhoneError;
      sendJson(res, known ? error.status : 500, {
        code: known ? error.code : 'server_error',
        error: known ? error.message : 'Something broke on the Mac.',
      });
    }
  }

  function sweepJobs() {
    const time = now();
    for (const [id, job] of jobs) {
      if (job.status === 'downloading' && time - job.startedAt > MAX_JOB_MS) {
        try { job.cancel?.(); } catch { /* already stopped */ }
        finishJob(job, 'error', { code: 'timed_out', error: 'That took over 2 hours, so the Mac stopped it.' });
      }
      if (job.finishedAt && time - job.finishedAt > JOB_TTL_MS) {
        removeJobFiles(job);
        jobs.delete(id);
      }
    }
  }

  return {
    async start() {
      if (server) return;
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
      await fs.promises.mkdir(tempRoot, { recursive: true, mode: 0o700 });
      const instance = http.createServer((req, res) => { handleRequest(req, res); });
      await new Promise((resolve, reject) => {
        instance.once('error', reject);
        // Only reachable from this Mac. The bridge window passes on what phones ask for.
        instance.listen(port, '127.0.0.1', () => {
          instance.removeListener('error', reject);
          resolve();
        });
      });
      server = instance;
      sweepTimer = setInterval(sweepJobs, 60 * 1000);
      sweepTimer.unref?.();
    },
    async stop() {
      clearInterval(sweepTimer);
      sweepTimer = null;
      for (const job of jobs.values()) {
        try { job.cancel?.(); } catch { /* already stopped */ }
        finishJob(job, 'cancelled');
      }
      jobs.clear();
      if (server) {
        const closing = server;
        server = null;
        closing.closeAllConnections?.();
        await new Promise(resolve => closing.close(resolve));
      }
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    },
    dropFriend(friendId) {
      for (const [id, job] of jobs) {
        if (job.friendId !== friendId) continue;
        try { job.cancel?.(); } catch { /* already stopped */ }
        finishJob(job, 'cancelled');
        removeJobFiles(job);
        jobs.delete(id);
      }
    },
    get port() { return server?.address()?.port ?? port; },
    get running() { return Boolean(server); },
    sweepJobs,
  };
}

module.exports = {
  MAX_ACTIVE_PER_FRIEND,
  MAX_ACTIVE_TOTAL,
  PHONE_PORT,
  buildPhoneIndex,
  createPasscode,
  createPhoneServer,
  createRateLimiter,
  findFriendByPasscode,
  hashPasscode,
  isAllowedProxyImage,
  limitFormatsForPhone,
  nameForPhone,
  phoneQuality,
};
