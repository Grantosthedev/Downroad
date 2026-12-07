// Runs on the phone page. Finds the Mac that made the invite and gives web-api.js a fetch() that reaches it.
import { joinRoom } from 'trystero';
import { API_CHANNEL, APP_ID, FILE_CHANNEL, createChannelClient, roomFromCode } from './protocol';

const CONNECT_MS = 25000;
const PROBE_MS = 4000;

function linkError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function createLink(code) {
  let current = null;

  function drop(attempt) {
    if (current === attempt) current = null;
    attempt.closed = true;
    attempt.room?.leave();
  }

  function connect() {
    const attempt = { room: null, closed: false, connection: null, ready: null };
    attempt.ready = new Promise((resolve, reject) => {
      let blocked = false;
      const timer = setTimeout(() => {
        drop(attempt);
        // Finding the Mac but failing to connect means the network refuses direct connections.
        reject(linkError(blocked ? 'blocked' : 'unreachable'));
      }, CONNECT_MS);
      roomFromCode(code).then(({ room, key }) => {
        if (attempt.closed) return;
        attempt.room = joinRoom({ appId: APP_ID, password: key, identity: 'none' }, room);
        attempt.room.onError((error) => { if (error.code === 'peer-connect-failed') blocked = true; });
        attempt.room.onPeerJoin(async ({ peerId }) => {
          const connection = attempt.room.getPeers()[peerId]?.connection;
          if (!connection) return;
          const open = (id) => connection.createDataChannel('downroad', { negotiated: true, id });
          const apiChannel = open(API_CHANNEL);
          const api = createChannelClient(apiChannel);
          const files = createChannelClient(open(FILE_CHANNEL));
          await Promise.all([api.ready, files.ready]);
          clearTimeout(timer);
          attempt.connection = connection;
          apiChannel.addEventListener('close', () => drop(attempt));
          resolve({ api, files });
        });
      }, reject);
    });
    attempt.ready.catch(() => {});
    return attempt;
  }

  async function linkFetch(path, options = {}) {
    current ||= connect();
    const attempt = current;
    const aborted = options.signal && new Promise((_, reject) => {
      options.signal.addEventListener('abort', () => reject(linkError('unreachable')), { once: true });
    });
    const { api, files } = await (aborted ? Promise.race([attempt.ready, aborted]) : attempt.ready);
    // Files get their own channel so progress checks are not stuck behind a big transfer.
    return (path.endsWith('/file') ? files : api).request(path, options);
  }

  // iOS freezes the page in the background, and the connection can come back dead but still say "connected".
  async function wake() {
    const attempt = current;
    if (!attempt?.connection) return;
    if (attempt.connection.connectionState !== 'connected') {
      drop(attempt);
      return;
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), PROBE_MS);
    try {
      const { api } = await attempt.ready;
      await api.request('/api/session', { signal: abort.signal });
    } catch {
      drop(attempt);
    } finally {
      clearTimeout(timer);
    }
  }

  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); });
  window.addEventListener('pagehide', () => { if (current) drop(current); });

  return { fetch: linkFetch, close: () => { if (current) drop(current); } };
}

window.createDownroadLink = createLink;
