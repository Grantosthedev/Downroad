const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('phoneBridge', {
  onRooms: (callback) => ipcRenderer.on('phone-bridge-rooms', (_event, rooms) => callback(rooms)),
  ready: () => ipcRenderer.send('phone-bridge-ready'),
  reportOnline: (online) => ipcRenderer.send('phone-bridge-online', online),
});
