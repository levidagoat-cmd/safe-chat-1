const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

const FALLBACK_STUN = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' }
];

app.get('/api/turn-credentials', async (req, res) => {
  try {
    const domain = process.env.METERED_DOMAIN;
    const secretKey = process.env.METERED_SECRET_KEY;

    if (!domain || !secretKey) {
      return res.json(FALLBACK_STUN);
    }

    const response = await fetch(
      `https://${domain}/api/v1/turn/credentials?apiKey=${secretKey}`
    );
    const iceServers = await response.json();
    res.json(iceServers);
  } catch (err) {
    console.error('Failed to fetch TURN credentials:', err);
    res.json(FALLBACK_STUN);
  }
});

let waitingQueue = [];

function broadcastOnlineCount() {
  io.emit('online-count', io.engine.clientsCount);
}

io.on('connection', (socket) => {
  broadcastOnlineCount();

  socket.on('find-match', (prefs) => {
    if (!prefs || typeof prefs !== 'object') prefs = {};
    waitingQueue = waitingQueue.filter(user => user.id !== socket.id);

    const currentUser = {
      id: socket.id,
      myGender: prefs.myGender || 'other',
      myCountry: prefs.myCountry || 'GLOBAL',
      prefCountry: prefs.prefCountry || 'ANY',
      joinedAt: Date.now()
    };

    let matchIndex = waitingQueue.findIndex(partner => {
      const countryMatch =
        (currentUser.prefCountry === 'ANY' || currentUser.prefCountry === partner.myCountry) &&
        (partner.prefCountry === 'ANY' || partner.prefCountry === currentUser.myCountry);

      return countryMatch;
    });

    if (matchIndex === -1 && waitingQueue.length > 0 && (Date.now() - waitingQueue[0].joinedAt > 6000)) {
      matchIndex = 0;
    }

    if (matchIndex !== -1) {
      const partner = waitingQueue.splice(matchIndex, 1)[0];
      const partnerSocket = io.sockets.sockets.get(partner.id);

      if (partnerSocket) {
        const roomId = `${socket.id}#${partner.id}`;
        socket.join(roomId);
        partnerSocket.join(roomId);

        socket.emit('match-found', {
          roomId,
          initiator: true,
          partnerGender: partner.myGender,
          partnerCountry: partner.myCountry
        });
        partnerSocket.emit('match-found', {
          roomId,
          initiator: false,
          partnerGender: currentUser.myGender,
          partnerCountry: currentUser.myCountry
        });
      }
    } else {
      waitingQueue.push(currentUser);
      socket.emit('queue-status', { ahead: waitingQueue.length - 1 });
    }
  });

  socket.on('chat-message', (data) => {
    const { roomId, text } = data || {};
    if (typeof roomId === 'string' && socket.rooms.has(roomId) &&
        typeof text === 'string' && text.trim().length > 0 && text.length <= 300) {
      socket.to(roomId).emit('chat-message', text.trim());
    }
  });

  socket.on('leave-chat', () => {
    waitingQueue = waitingQueue.filter(user => user.id !== socket.id);
    socket.emit('queue-status', { ahead: 0 });
    socket.rooms.forEach((room) => {
      if (room !== socket.id) {
        socket.to(room).emit('partner-left');
        socket.leave(room);
      }
    });
  });

  socket.on('signal', (data) => {
    if (data && typeof data.roomId === 'string' && socket.rooms.has(data.roomId)) {
      socket.to(data.roomId).emit('signal', data);
    }
  });

  socket.on('disconnecting', () => {
    waitingQueue = waitingQueue.filter(user => user.id !== socket.id);
    socket.rooms.forEach((room) => {
      if (room !== socket.id) {
        socket.to(room).emit('partner-left');
      }
    });
  });

  socket.on('disconnect', () => {
    waitingQueue = waitingQueue.filter(user => user.id !== socket.id);
    broadcastOnlineCount();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`OffCam running on http://localhost:${PORT}`));
