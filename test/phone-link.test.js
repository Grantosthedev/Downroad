const test = require('node:test');
const assert = require('node:assert/strict');

const { CHUNK_BYTES, createChannelClient, roomFromCode, serveChannel } = require('../src/phone-link/protocol');

class FakeChannel extends EventTarget {
  constructor() {
    super();
    this.readyState = 'open';
    this.bufferedAmount = 0;
    this.largest = 0;
    this.peak = 0;
  }

  send(data) {
    const size = typeof data === 'string' ? data.length : data.byteLength;
    const copy = typeof data === 'string' ? data : data.slice().buffer;
    if (typeof data !== 'string') this.largest = Math.max(this.largest, size);
    this.bufferedAmount += size;
    this.peak = Math.max(this.peak, this.bufferedAmount);
    setImmediate(() => {
      this.bufferedAmount -= size;
      if (this.bufferedAmount <= this.bufferedAmountLowThreshold) this.dispatchEvent(new Event('bufferedamountlow'));
      if (this.other.readyState === 'open') this.other.dispatchEvent(Object.assign(new Event('message'), { data: copy }));
    });
  }

  close() {
    for (const side of [this, this.other]) {
      side.readyState = 'closed';
      side.dispatchEvent(new Event('close'));
    }
  }
}

function connect(t, fetchImpl) {
  const mac = new FakeChannel();
  const phone = new FakeChannel();
  mac.other = phone;
  phone.other = mac;
  serveChannel(mac, { baseUrl: 'http://mac.test', fetchImpl });
  const client = createChannelClient(phone);
  t.after(() => mac.close());
  return { mac, phone, client };
}

test('the meeting point and key come from the invite and do not reveal it', async () => {
  const first = await roomFromCode('abc');
  assert.deepEqual(await roomFromCode('abc'), first);
  assert.notEqual((await roomFromCode('abd')).room, first.room);
  assert.notEqual(first.room, first.key);
});

test('requests and answers cross the channel like a normal fetch', async (t) => {
  const seen = [];
  const { client } = connect(t, async (url, options) => {
    seen.push([url, options.method, options.headers, options.body]);
    return Response.json({ ok: true }, { status: 201, headers: { 'Set-Cookie': 'private=1' } });
  });
  await client.ready;
  const res = await client.request('/api/info', {
    method: 'POST',
    headers: { Authorization: 'Bearer x', Origin: 'https://evil.example' },
    body: '{"url":"a"}',
  });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual(seen, [['http://mac.test/api/info', 'POST', { authorization: 'Bearer x' }, '{"url":"a"}']]);
});

test('phones can only reach the API', async (t) => {
  let calls = 0;
  const { client } = connect(t, async () => { calls += 1; return new Response('secret'); });
  for (const path of ['/', '/phone/bridge.html', '/api/../renderer.js', '/api/%2e%2e/x', '//evil.example/api/x', '/api/x?y=1', null]) {
    await assert.rejects(client.request(path), TypeError, String(path));
  }
  assert.equal(calls, 0);
});

test('big files arrive intact, in small pieces, without flooding memory', async (t) => {
  const file = new Uint8Array(6 * 1024 * 1024).map((_, i) => (i * 31) % 251);
  const { client, mac } = connect(t, async () => new Response(file, { status: 206, headers: { 'Content-Range': 'bytes 0-1/2' } }));
  const res = await client.request('/api/downloads/a/file');
  assert.equal(res.status, 206);
  assert.equal(Buffer.compare(Buffer.from(await res.arrayBuffer()), Buffer.from(file)), 0);
  assert.ok(mac.largest <= CHUNK_BYTES + 4 && mac.largest < 65536);
  assert.ok(mac.peak < 2 * 1024 * 1024, `buffered ${mac.peak}`);
});

test('two requests at once do not mix up their data', async (t) => {
  const { client } = connect(t, async url => new Response(url.slice(-1).repeat(300000)));
  const [a, b] = await Promise.all(['a', 'b'].map(async name => (await client.request(`/api/${name}`)).text()));
  assert.equal(a, 'a'.repeat(300000));
  assert.equal(b, 'b'.repeat(300000));
});

test('a dropped connection fails what was in flight and stops the Mac reading', async (t) => {
  let aborted = false;
  const { client, mac } = connect(t, async (_url, { signal }) => {
    signal.addEventListener('abort', () => { aborted = true; });
    return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(10)); } }));
  });
  const res = await client.request('/api/downloads/a/file');
  const waiting = res.arrayBuffer();
  mac.close();
  await assert.rejects(waiting, /Connection lost/);
  assert.equal(aborted, true);
  await assert.rejects(client.request('/api/session'), /Connection lost/);
});

test('cancelling on the phone cancels it on the Mac', async (t) => {
  let aborted = false;
  const { client } = connect(t, (_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
  }));
  const abort = new AbortController();
  const request = client.request('/api/info', { signal: abort.signal });
  setTimeout(() => abort.abort(), 20);
  await assert.rejects(request, TypeError);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(aborted, true);
});
