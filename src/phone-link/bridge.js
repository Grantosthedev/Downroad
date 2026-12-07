// Runs in a hidden window on the Mac, because WebRTC only exists in a browser page.
import { getRelaySockets, joinRoom } from 'trystero';
import { API_CHANNEL, APP_ID, FILE_CHANNEL, serveChannel } from './protocol';

const HEALTH_MS = 5000;
const REMOVED_GRACE_MS = 60000;
const OFFLINE_AFTER_CHECKS = 3;
const rooms = new Map();
let failedChecks = 0;

function join({ id, room, key }) {
  const joined = joinRoom({ appId: APP_ID, password: key, identity: 'none' }, room);
  rooms.set(id, joined);
  joined.onPeerJoin(({ peerId }) => {
    const connection = joined.getPeers()[peerId]?.connection;
    if (!connection) return;
    for (const channelId of [API_CHANNEL, FILE_CHANNEL]) {
      serveChannel(connection.createDataChannel('downroad', { negotiated: true, id: channelId }), { baseUrl: window.location.origin });
    }
  });
}

// One room per invite, so people who were invited separately never meet each other.
window.phoneBridge.onRooms((wanted) => {
  for (const [id, joined] of rooms) {
    if (wanted.some(item => item.id === id)) continue;
    rooms.delete(id);
    // The server already refuses a removed phone. Staying a moment lets it find out why.
    setTimeout(() => joined.leave(), REMOVED_GRACE_MS);
  }
  for (const item of wanted) {
    if (!rooms.has(item.id)) join(item);
  }
});

setInterval(() => {
  const online = !rooms.size || Object.values(getRelaySockets()).some(socket => socket.readyState === WebSocket.OPEN);
  failedChecks = online ? 0 : failedChecks + 1;
  window.phoneBridge.reportOnline(failedChecks < OFFLINE_AFTER_CHECKS);
}, HEALTH_MS);

window.phoneBridge.ready();
