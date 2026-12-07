// Carries web requests over a WebRTC data channel between a phone and the Mac.
// JSON messages start and end a request. Binary messages are body bytes, led by the request's number.

const API_CHANNEL = 900;
const FILE_CHANNEL = 901;
const APP_ID = 'github.com/Grantosthedev/Downroad';

// Safari refuses messages over 64 KB, and the request number takes 4 bytes.
const CHUNK_BYTES = 60 * 1024;
const BUFFER_HIGH_BYTES = 1024 * 1024;
const BUFFER_LOW_BYTES = 256 * 1024;
const MAX_REQUESTS_PER_CHANNEL = 24;
const GREET_MS = 400;
const REQUEST_HEADERS = ['authorization', 'content-type', 'range'];
const RESPONSE_HEADERS = ['content-type', 'content-range'];

async function digest(text) {
  const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

// The meeting point and its encryption key both come from the invite, so only its holder can find the Mac.
async function roomFromCode(code) {
  return { room: await digest(`downroad-room:${code}`), key: await digest(`downroad-key:${code}`) };
}

function pickHeaders(headers, allowed) {
  const picked = {};
  for (const name of allowed) {
    const value = headers.get(name);
    if (value) picked[name] = value;
  }
  return picked;
}

function frame(id, bytes) {
  const message = new Uint8Array(4 + bytes.length);
  new DataView(message.buffer).setUint32(0, id);
  message.set(bytes, 4);
  return message;
}

function waitForRoom(channel) {
  if (channel.bufferedAmount <= BUFFER_HIGH_BYTES) return null;
  return new Promise((resolve) => {
    const done = () => {
      channel.removeEventListener('bufferedamountlow', done);
      channel.removeEventListener('close', done);
      resolve();
    };
    channel.addEventListener('bufferedamountlow', done);
    channel.addEventListener('close', done);
  });
}

// Mac side: answers requests by passing them to the local phone server.
function serveChannel(channel, { baseUrl, fetchImpl = fetch }) {
  const running = new Map();
  channel.binaryType = 'arraybuffer';
  channel.bufferedAmountLowThreshold = BUFFER_LOW_BYTES;

  const isOpen = () => channel.readyState === 'open';
  const send = (message) => { if (isOpen()) channel.send(JSON.stringify(message)); };

  async function answer({ id, method, path, headers, body }) {
    // Only the API is reachable from a phone, whatever else the local server offers.
    if (!Number.isInteger(id) || running.has(id) || typeof path !== 'string' || !/^\/api\/[\w/-]+$/.test(path)
      || running.size >= MAX_REQUESTS_PER_CHANNEL) {
      send({ type: 'failed', id });
      return;
    }
    const abort = new AbortController();
    running.set(id, abort);
    try {
      const response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: pickHeaders(new Headers(headers), REQUEST_HEADERS),
        body: typeof body === 'string' ? body : undefined,
        signal: abort.signal,
      });
      send({ type: 'response', id, status: response.status, headers: pickHeaders(response.headers, RESPONSE_HEADERS) });
      const reader = response.body?.getReader();
      while (reader && isOpen()) {
        const { done, value } = await reader.read();
        if (done) break;
        for (let offset = 0; offset < value.length && isOpen(); offset += CHUNK_BYTES) {
          await waitForRoom(channel);
          if (abort.signal.aborted || !isOpen()) return;
          channel.send(frame(id, value.subarray(offset, offset + CHUNK_BYTES)));
        }
      }
      send({ type: 'end', id });
    } catch {
      send({ type: 'failed', id });
    } finally {
      abort.abort();
      running.delete(id);
    }
  }

  channel.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === 'greet') send({ type: 'mac' });
    else if (message.type === 'request') answer(message);
    else if (message.type === 'cancel') running.get(message.id)?.abort();
  });
  channel.addEventListener('close', () => {
    for (const abort of running.values()) abort.abort();
  });
}

// Phone side: request() works like fetch() and returns a normal Response.
function createChannelClient(channel) {
  const waiting = new Map();
  let nextId = 1;
  channel.binaryType = 'arraybuffer';

  const lost = () => new TypeError('Connection lost');

  function fail(id, error) {
    const entry = waiting.get(id);
    if (!entry) return;
    waiting.delete(id);
    entry.cleanup();
    if (entry.stream) entry.stream.error(error);
    else entry.reject(error);
  }

  let greeted = () => {};
  // Another phone using the same invite can be in the room, so wait for the one that says it is the Mac.
  const ready = new Promise((resolve) => { greeted = resolve; });
  const greet = setInterval(() => {
    if (channel.readyState === 'open') channel.send(JSON.stringify({ type: 'greet' }));
  }, GREET_MS);

  channel.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') {
      const id = new DataView(event.data).getUint32(0);
      waiting.get(id)?.stream?.enqueue(new Uint8Array(event.data, 4));
      return;
    }
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === 'mac') {
      clearInterval(greet);
      greeted();
      return;
    }
    const entry = waiting.get(message.id);
    if (!entry) return;
    if (message.type === 'response') {
      const body = new ReadableStream({
        start(controller) { entry.stream = controller; },
        cancel() { entry.cancel(); },
      });
      entry.resolve(new Response(body, { status: message.status, headers: message.headers }));
    } else if (message.type === 'end') {
      waiting.delete(message.id);
      entry.cleanup();
      entry.stream?.close();
    } else if (message.type === 'failed') {
      fail(message.id, lost());
    }
  });
  channel.addEventListener('close', () => {
    clearInterval(greet);
    for (const id of [...waiting.keys()]) fail(id, lost());
  });

  function request(path, { method = 'GET', headers = {}, body, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted || channel.readyState !== 'open') {
        reject(lost());
        return;
      }
      const id = nextId++;
      const tellMac = () => {
        if (channel.readyState === 'open') channel.send(JSON.stringify({ type: 'cancel', id }));
      };
      const onAbort = () => { tellMac(); fail(id, lost()); };
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      const cancel = () => { tellMac(); waiting.delete(id); cleanup(); };
      waiting.set(id, { resolve, reject, cleanup, cancel, stream: null });
      signal?.addEventListener('abort', onAbort);
      channel.send(JSON.stringify({ type: 'request', id, method, path, headers, body }));
    });
  }

  return { ready, request };
}

module.exports = { API_CHANNEL, APP_ID, CHUNK_BYTES, FILE_CHANNEL, createChannelClient, roomFromCode, serveChannel };
