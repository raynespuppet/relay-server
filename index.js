// Relay Server - Device code pairing + command relay over WebSocket
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: { origin: '*' },
  maxHttpBufferSize: 1e7,
  pingInterval: 25000,
  pingTimeout: 30000
});

app.use(express.json());

// Devices: code -> { id, type, socketId, hostname, online, stableId?, userLabel?, customName?, userOffline? }
const devices = new Map();
const stableIdMap = new Map();
const deviceNames = new Map();

function generateDeviceCode(prefix) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = (prefix || 'RCS') + '-';
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', devices: devices.size });
});

app.get('/api/device/:code', (req, res) => {
  const device = devices.get(req.params.code.toUpperCase());
  if (!device) {
    return res.status(404).json({ error: 'Device not found or offline' });
  }
  const displayName = device.customName || device.userLabel || device.hostname;
  res.json({
    code: device.code,
    online: device.online,
    hostname: device.hostname,
    type: device.type,
    stableId: device.stableId,
    userLabel: device.userLabel,
    customName: device.customName,
    userOffline: Boolean(device.userOffline),
    displayName
  });
});

app.post('/api/device-name', (req, res) => {
  const { stableId, name } = req.body;
  if (!stableId || !name) {
    return res.status(400).json({ error: 'stableId and name are required' });
  }
  deviceNames.set(stableId, name);

  for (const [, d] of devices.entries()) {
    if (d.stableId === stableId && d.type === 'client') {
      d.customName = name;
    }
  }

  console.log(`[RELAY] Device name set: stableId=${stableId} -> ${name}`);
  res.json({ status: 'ok', stableId, name });
});

app.get('/api/device-name/:stableId', (req, res) => {
  const name = deviceNames.get(req.params.stableId);
  if (!name) {
    return res.status(404).json({ error: 'No custom name set for this device' });
  }
  res.json({ stableId: req.params.stableId, name });
});

app.get('/api/online-clients', (req, res) => {
  const clients = [];
  for (const [, d] of devices.entries()) {
    if (d.online && d.type === 'client') {
      const displayName = d.customName || d.userLabel || d.hostname;
      clients.push({
        code: d.code,
        hostname: d.hostname,
        type: d.type,
        stableId: d.stableId,
        userLabel: d.userLabel,
        customName: d.customName,
        userOffline: Boolean(d.userOffline),
        displayName
      });
    }
  }
  res.json({ clients });
});

io.on('connection', (socket) => {
  let device = null;

  socket.on('register', ({ type, hostname, stableId, userLabel, controllerName, userOffline }) => {
    // If this socket already registered (e.g., userOffline toggle), update in place instead of minting a new code
    if (device && device.socketId === socket.id && device.type === type) {
      if (typeof userOffline === 'boolean') device.userOffline = userOffline;
      if (userLabel) device.userLabel = userLabel;
      if (hostname) device.hostname = hostname;
      console.log(`[RELAY] ${device.code} updated registration (userOffline=${Boolean(device.userOffline)})`);
      return;
    }

    // Evict any stale older socket for the same stableId so reconnects don't create duplicate online entries
    if (stableId && type === 'client') {
      for (const [oldCode, existing] of devices.entries()) {
        if (existing.type === 'client' && existing.stableId === stableId && existing.socketId !== socket.id) {
          existing.online = false;
          devices.delete(oldCode);
          console.log(`[RELAY] Evicted stale session ${oldCode} for stableId=${stableId}`);
        }
      }
    }

    const code = generateDeviceCode(type === 'controller' ? 'GL' : undefined);
    device = {
      code,
      id: socket.id,
      type,
      socketId: socket.id,
      hostname: hostname || 'unknown',
      online: true,
      stableId: stableId || null,
      userLabel: userLabel || null,
      customName: null,
      userOffline: Boolean(userOffline),
      controllerName: controllerName || null
    };

    let displayName = null;
    if (stableId && type === 'client') {
      stableIdMap.set(stableId, code);
      const savedName = deviceNames.get(stableId);
      if (savedName) {
        device.customName = savedName;
        displayName = savedName;
      }
    }

    devices.set(code, device);

    if (type === 'client') {
      for (const [, d] of devices.entries()) {
        if (d.online && d.type === 'controller') {
          socket.emit('controller-online', {
            controllerName: d.controllerName || d.hostname || d.code,
            code: d.code
          });
        }
      }
    }

    console.log(`[RELAY] ${code} registered as ${type} (${hostname}) stableId=${stableId || '-'} userOffline=${device.userOffline}`);

    socket.emit('registered', {
      code,
      hostname,
      stableId,
      userLabel,
      userOffline: device.userOffline,
      customName: displayName || null,
      displayName: displayName || userLabel || hostname
    });

    if (type === 'controller') {
      socket.join('controllers');
      const ctrlName = device.controllerName || device.hostname || code;
      io.emit('controller-online', { controllerName: ctrlName, code: device.code });
    } else if (type === 'client') {
      socket.join('clients');
    }
  });

  socket.on('lookup', ({ code }) => {
    const target = devices.get(String(code || '').toUpperCase());
    if (!target || !target.online) {
      socket.emit('lookup-result', { code, found: false, error: target ? 'Device offline' : 'Device not found' });
    } else {
      const displayName = target.customName || target.userLabel || target.hostname;
      socket.emit('lookup-result', {
        code,
        found: true,
        hostname: target.hostname,
        targetCode: target.code,
        stableId: target.stableId,
        userLabel: target.userLabel,
        customName: target.customName,
        userOffline: Boolean(target.userOffline),
        displayName
      });
    }
  });

  socket.on('connect-to-target', ({ targetCode }) => {
    const upper = String(targetCode || '').toUpperCase();
    const target = devices.get(upper);
    if (!target || !target.online) {
      socket.emit('connect-result', { targetCode: upper, ok: false, error: target ? 'Offline' : 'Not found' });
    } else {
      console.log(`[RELAY] Controller ${socket.id} connected to target ${upper}`);
      socket.emit('connect-result', { targetCode: upper, ok: true, hostname: target.hostname });
      socket.to(target.socketId).emit('controller-connected', {
        controllerCode: device?.code || 'unknown',
        controllerName: device?.controllerName || device?.hostname || device?.code || 'Controller'
      });
    }
  });

  socket.on('command', ({ targetCode, action, payload, fromController }) => {
    const upper = String(targetCode || '').toUpperCase();
    const target = devices.get(upper);
    if (!target || !target.online) {
      socket.emit('command-status', { targetCode: upper, action, status: 'error', message: 'Target offline or not found' });
      return;
    }
    console.log(`[RELAY] Command ${action} -> ${upper}` + (fromController ? ` (from ${fromController})` : ''));
    socket.to(target.socketId).emit('command', { action, payload, fromController });
  });

  socket.on('command-result', ({ action, success, message, data, output, userOffline }) => {
    if (device && device.type === 'client') {
      if (typeof userOffline === 'boolean') {
        device.userOffline = userOffline;
      }
      const displayName = device.customName || device.userLabel || device.hostname;
      io.to('controllers').emit('command-result-from-client', {
        fromCode: device.code,
        fromHostname: device.hostname,
        fromStableId: device.stableId,
        userOffline: Boolean(device.userOffline),
        action,
        success,
        message,
        data,
        output,
        displayName
      });
    }
  });

  socket.on('camera-frame', ({ frame }) => {
    if (device && device.type === 'client' && frame) {
      io.to('controllers').emit('camera-frame-from-client', {
        fromCode: device.code,
        fromHostname: device.hostname,
        fromStableId: device.stableId,
        frame
      });
    }
  });

  socket.on('disconnect', () => {
    const disconnectingType = device?.type;
    const disconnectingControllerName = device?.controllerName || device?.hostname;

    for (const [code, d] of devices.entries()) {
      if (d.socketId === socket.id) {
        d.online = false;
        console.log(`[RELAY] ${code} disconnected`);

        if (disconnectingType === 'controller') {
          const ctrlName = disconnectingControllerName || code;
          io.emit('controller-offline', { controllerName: ctrlName, code });
        }

        setTimeout(() => {
          if (!d.online) {
            devices.delete(code);
            if (d.stableId && stableIdMap.get(d.stableId) === code) {
              stableIdMap.delete(d.stableId);
            }
          }
        }, 60000);
        break;
      }
    }
  });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`\n  Remote Control Relay Server running on port ${PORT}\n`);
});