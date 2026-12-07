const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildPhoneIndex,
  createPasscode,
  createPhoneServer,
  hashPasscode,
  isAllowedProxyImage,
  limitFormatsForPhone,
  nameForPhone,
  phoneQuality,
} = require('../src/phone-access');

test('invite codes are unguessable and stored only as a hash', () => {
  const code = createPasscode();
  assert.match(code, /^[\w-]{24}$/);
  assert.notEqual(createPasscode(), code);
  assert.notEqual(hashPasscode(code), code);
  assert.notEqual(hashPasscode(code.toLowerCase()), hashPasscode(code));
});

test('phones are capped at 1080p but audio and lower qualities are kept', () => {
  assert.equal(phoneQuality('best'), '1080');
  assert.equal(phoneQuality('2160'), '1080');
  assert.equal(phoneQuality('720'), '720');
  assert.equal(phoneQuality('audio'), 'audio');
  assert.equal(phoneQuality('--exec=evil'), '1080');
  assert.deepEqual(
    limitFormatsForPhone([{ height: 2160 }, { height: 1080 }, { height: 720 }]).map(f => f.height),
    [1080, 720],
  );
});

test('image proxy only reaches known media hosts over https', () => {
  assert.equal(isAllowedProxyImage('https://pbs.twimg.com/a.jpg'), true);
  assert.equal(isAllowedProxyImage('https://i.ytimg.com/vi/a/b.jpg'), true);
  assert.equal(isAllowedProxyImage('https://scontent.cdninstagram.com/a.jpg'), true);
  assert.equal(isAllowedProxyImage('http://i.ytimg.com/a.jpg'), false);
  assert.equal(isAllowedProxyImage('https://169.254.169.254/latest'), false);
  assert.equal(isAllowedProxyImage('https://ytimg.com.evil.example/a.jpg'), false);
  assert.equal(isAllowedProxyImage('not a url'), false);
});

test('the phone page drops the Electron Sentry bundle and adds the web adapter', () => {
  const html = buildPhoneIndex('<meta name="viewport" content="width=device-width, initial-scale=1.0">\n<link rel="stylesheet" href="fonts/hugeicons/icons.css">\n<script src="sentry-renderer.js"></script>');
  assert.doesNotMatch(html, /sentry-renderer/);
  assert.match(html, /phone\/web-api\.js/);
  assert.match(html, /phone\/phone\.css/);
  assert.match(html, /phone\/link\.js/);
  assert.match(html, /viewport-fit=cover/);
});

async function startServer(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'downroad-phone-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rendererDir = path.join(root, 'renderer');
  fs.mkdirSync(path.join(rendererDir, 'phone'), { recursive: true });
  fs.writeFileSync(path.join(rendererDir, 'index.html'), '<title>app</title><script src="sentry-renderer.js"></script>');
  fs.writeFileSync(path.join(rendererDir, 'styles.css'), 'body{}');
  fs.writeFileSync(path.join(rendererDir, 'sentry-renderer.js'), 'secret');
  fs.writeFileSync(path.join(rendererDir, 'notes.txt'), 'not allowed type');
  fs.writeFileSync(path.join(root, 'outside.css'), 'outside');

  const codes = { a: createPasscode(), b: createPasscode() };
  const friends = [
    { id: 'a', name: 'Alex', hash: hashPasscode(codes.a) },
    { id: 'b', name: 'Blake', hash: hashPasscode(codes.b) },
  ];
  const starts = [];
  const running = [];
  const seen = [];
  const server = createPhoneServer({
    getFriends: () => friends,
    rendererDir,
    tempRoot: path.join(root, 'jobs'),
    port: 0,
    onPhoneSeen: (id, device) => seen.push([id, device]),
    handlers: {
      fetchInfo: async () => ({ title: 'Clip', formats: [{ height: 2160 }, { height: 1080 }] }),
      fetchMedia: async () => ({ type: 'image' }),
      fetchCarousel: async () => [],
      proxyImage: async () => 'data:image/png;base64,AA==',
      downloadMedia: async (url, dir, filename) => {
        const filePath = path.join(dir, `${filename}.jpg`);
        fs.writeFileSync(filePath, 'jpeg');
        return { filePath };
      },
      startVideo: async (options, callbacks) => {
        starts.push(options);
        const entry = { options, callbacks, cancelled: false };
        running.push(entry);
        return () => { entry.cancelled = true; };
      },
      ...overrides,
    },
  });
  await server.start();
  t.after(() => server.stop());

  const base = `http://127.0.0.1:${server.port}`;
  const call = (pathname, { method = 'GET', body, headers = {}, auth } = {}) => fetch(`${base}${pathname}`, {
    method,
    redirect: 'manual',
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(auth ? { Authorization: auth } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const login = async code => `Bearer ${code}`;
  return { server, call, login, codes, starts, running, seen, friends, root, base };
}

test('only allowed page files are served', async (t) => {
  const { call } = await startServer(t);
  assert.equal((await call('/')).status, 200);
  assert.doesNotMatch(await (await call('/')).text(), /sentry-renderer/);
  assert.equal((await call('/styles.css')).status, 200);
  assert.equal((await call('/sentry-renderer.js')).status, 404);
  assert.equal((await call('/notes.txt')).status, 404);
  assert.equal((await call('/%2e%2e/outside.css')).status, 404);
  assert.equal((await call('/..%2foutside.css')).status, 404);
  assert.equal((await call('/%2e%2e%2foutside.css')).status, 404);
});

test('a link with an extra slash still opens the page', async (t) => {
  const { base } = await startServer(t);
  assert.equal((await fetch(`${base}//`)).status, 200);
});

test('every API needs a valid invite, and a phone introduces itself', async (t) => {
  const { call, login, codes, seen } = await startServer(t);
  for (const [pathname, method] of [
    ['/api/hello', 'POST'],
    ['/api/session', 'GET'],
    ['/api/info', 'POST'],
    ['/api/media-info', 'POST'],
    ['/api/carousel', 'POST'],
    ['/api/proxy-image', 'POST'],
    ['/api/downloads', 'POST'],
    ['/api/downloads/x', 'GET'],
    ['/api/downloads/x/file', 'GET'],
    ['/api/downloads/x', 'DELETE'],
  ]) {
    assert.equal((await call(pathname, { method })).status, 401, pathname);
    assert.equal((await call(pathname, { method, auth: 'Bearer wrong' })).status, 401, pathname);
  }
  assert.deepEqual(seen, []);
  const auth = await login(codes.b);
  assert.equal((await call('/api/hello', { method: 'POST', auth, body: { device: 'iPhone' } })).status, 200);
  assert.deepEqual(seen, [['b', 'iPhone']]);
});

test('requests from another website are refused', async (t) => {
  const { call, login, codes } = await startServer(t);
  const auth = await login(codes.a);
  const res = await call('/api/downloads', {
    method: 'POST',
    auth,
    headers: { Origin: 'https://evil.example' },
    body: { url: 'https://youtu.be/a' },
  });
  assert.equal(res.status, 403);
});

test('a phone cannot choose where the Mac saves or request above 1080p', async (t) => {
  const { call, login, codes, starts, root } = await startServer(t);
  const auth = await login(codes.a);
  const res = await call('/api/downloads', {
    method: 'POST',
    auth,
    body: { url: 'https://youtu.be/a', quality: '2160', outputPath: '/Users/victim', title: 'Clip' },
  });
  assert.equal(res.status, 200);
  assert.ok(starts[0].outputPath.startsWith(path.join(root, 'jobs')));
  assert.equal(starts[0].quality, '1080');
  assert.equal(starts[0].maxFileSize, '2G');
});

test('info responses hide qualities above the phone cap', async (t) => {
  const { call, login, codes } = await startServer(t);
  const auth = await login(codes.a);
  const res = await call('/api/info', { method: 'POST', auth, body: { url: 'https://youtu.be/a' } });
  assert.deepEqual((await res.json()).formats.map(f => f.height), [1080]);
});

test('friends cannot see or cancel each other\'s downloads, and files stream with ranges', async (t) => {
  const { call, login, codes, running } = await startServer(t);
  const alex = await login(codes.a);
  const blake = await login(codes.b);
  const job = await (await call('/api/downloads', { method: 'POST', auth: alex, body: { url: 'https://youtu.be/a' } })).json();

  assert.equal((await call(`/api/downloads/${job.id}`, { auth: blake })).status, 404);
  assert.equal((await call(`/api/downloads/${job.id}`, { method: 'DELETE', auth: blake })).status, 404);
  assert.equal(running[0].cancelled, false);
  assert.equal((await call(`/api/downloads/${job.id}/file`, { auth: alex })).status, 409);

  const filePath = path.join(running[0].options.outputPath, 'Clip.mp4');
  fs.writeFileSync(filePath, '0123456789');
  running[0].callbacks.onProgress({ percent: 50, speed: '1MiB/s', status: 'merging', title: 'Clip.fhls-audio-64000-Audio' });
  const half = await (await call(`/api/downloads/${job.id}`, { auth: alex })).json();
  assert.equal(half.percent, 50);
  assert.equal(half.title, 'Clip');
  running[0].callbacks.onComplete(filePath);

  const status = await (await call(`/api/downloads/${job.id}`, { auth: alex })).json();
  assert.equal(status.status, 'complete');
  assert.equal(status.size, 10);
  assert.equal(status.mimeType, 'video/mp4');
  assert.equal(status.filePath, undefined);

  assert.equal((await call(`/api/downloads/${job.id}/file`, { auth: blake })).status, 404);
  const whole = await call(`/api/downloads/${job.id}/file`, { auth: alex });
  assert.equal(await whole.text(), '0123456789');
  assert.match(whole.headers.get('content-disposition'), /Clip\.mp4/);
  const part = await call(`/api/downloads/${job.id}/file`, { auth: alex, headers: { Range: 'bytes=2-4' } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), '234');
  const tooFar = await call(`/api/downloads/${job.id}/file`, { auth: alex, headers: { Range: 'bytes=50-' } });
  assert.equal(tooFar.status, 416);
});

test('a finished path outside the job folder is never served', async (t) => {
  const { call, login, codes, running, root } = await startServer(t);
  const auth = await login(codes.a);
  const job = await (await call('/api/downloads', { method: 'POST', auth, body: { url: 'https://youtu.be/a' } })).json();
  running[0].callbacks.onComplete(path.join(root, 'outside.css'));
  const status = await (await call(`/api/downloads/${job.id}`, { auth })).json();
  assert.equal(status.status, 'error');
  assert.equal(status.code, 'no_file');
  assert.equal((await call(`/api/downloads/${job.id}/file`, { auth })).status, 409);
});

test('download limits apply per friend and across the Mac', async (t) => {
  const { call, login, codes } = await startServer(t);
  const alex = await login(codes.a);
  const blake = await login(codes.b);
  const start = (auth) => call('/api/downloads', { method: 'POST', auth, body: { url: 'https://youtu.be/a' } });

  assert.equal((await start(alex)).status, 200);
  assert.equal((await start(alex)).status, 200);
  const third = await start(alex);
  assert.equal(third.status, 429);
  assert.equal((await third.json()).code, 'friend_limit');

  assert.equal((await start(blake)).status, 200);
  const fourth = await start(blake);
  assert.equal(fourth.status, 429);
  assert.equal((await fourth.json()).code, 'mac_busy');
});

test('a low disk on the Mac refuses new downloads', async (t) => {
  const { call, login, codes } = await startServer(t, { freeBytes: async () => 1024 });
  const auth = await login(codes.a);
  const res = await call('/api/downloads', { method: 'POST', auth, body: { url: 'https://youtu.be/a' } });
  assert.equal(res.status, 507);
  assert.equal((await res.json()).code, 'mac_disk_full');
});

test('cancelling stops the download and removes its files', async (t) => {
  const { call, login, codes, running } = await startServer(t);
  const auth = await login(codes.a);
  const job = await (await call('/api/downloads', { method: 'POST', auth, body: { url: 'https://youtu.be/a' } })).json();
  const dir = running[0].options.outputPath;
  assert.equal(fs.existsSync(dir), true);

  const res = await call(`/api/downloads/${job.id}`, { method: 'DELETE', auth });
  assert.equal((await res.json()).status, 'cancelled');
  assert.equal(running[0].cancelled, true);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(fs.existsSync(dir), false);
});

test('removing a friend cuts off access and stops their downloads', async (t) => {
  const { server, call, login, codes, running, friends } = await startServer(t);
  const auth = await login(codes.a);
  const job = await (await call('/api/downloads', { method: 'POST', auth, body: { url: 'https://youtu.be/a' } })).json();

  friends.shift();
  server.dropFriend('a');

  assert.equal(running[0].cancelled, true);
  assert.equal((await call('/api/session', { auth })).status, 401);
  assert.equal((await call(`/api/downloads/${job.id}`, { auth })).status, 401);
});

test('media downloads only fetch from known media hosts', async (t) => {
  const { call, login, codes } = await startServer(t);
  const auth = await login(codes.a);
  const refused = await call('/api/downloads', {
    method: 'POST',
    auth,
    body: { kind: 'media', url: 'http://169.254.169.254/latest', filename: 'x' },
  });
  assert.equal(refused.status, 400);

  const res = await call('/api/downloads', {
    method: 'POST',
    auth,
    body: { kind: 'media', url: 'https://scontent.cdninstagram.com/a.jpg', filename: 'photo', mediaType: 'image' },
  });
  const job = await res.json();
  await new Promise(resolve => setTimeout(resolve, 50));
  const status = await (await call(`/api/downloads/${job.id}`, { auth })).json();
  assert.equal(status.status, 'complete');
  assert.equal(status.mimeType, 'image/jpeg');
});

test('unchanged page files are not sent to the phone twice', async (t) => {
  const { call } = await startServer(t);
  for (const page of ['/', '/styles.css']) {
    const first = await call(page);
    assert.equal(first.headers.get('content-encoding'), 'gzip');
    assert.ok((await first.text()).length > 0);
    const etag = first.headers.get('etag');
    const repeat = await call(page, { headers: { 'If-None-Match': `W/${etag}` } });
    assert.equal(repeat.status, 304);
    assert.equal((await call(page, { headers: { 'If-None-Match': '"old"' } })).status, 200);
  }
});

test('phones name themselves from a fixed list', () => {
  assert.equal(nameForPhone('iPhone', []), 'iPhone');
  assert.equal(nameForPhone('iPhone', ['iPhone', 'iPhone 2']), 'iPhone 3');
  assert.equal(nameForPhone('<img src=x>', []), 'Phone');
  assert.equal(nameForPhone(undefined, ['Phone']), 'Phone 2');
});
