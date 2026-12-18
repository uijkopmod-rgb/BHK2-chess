'use strict';

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { Chess } = require('chess.js');

const app = express();
const server = http.createServer(app);
const PORT = Number(process.env.PORT) || 3000;

const allowedOrigins = (process.env.CLIENT_ORIGIN || '*')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);

const corsOrigin = allowedOrigins.includes('*') ? '*' : allowedOrigins;

app.disable('x-powered-by');
app.get('/', (_req, res) => {
  res.status(200).json({
    name: 'BHK2 Chess Server',
    status: 'online',
    matchmaking: 'ready',
    timestamp: new Date().toISOString()
  });
});

app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

const io = new Server(server, {
  cors: {
    origin: corsOrigin,
    methods: ['GET', 'POST']
  },
  transports: ['websocket', 'polling'],
  pingInterval: 25000,
  pingTimeout: 20000
});

const waitingPlayers = [];
const rooms = new Map();
const socketRooms = new Map();

function makeGuestName() {
  return `Guest-${crypto.randomInt(100000, 1000000)}`;
}

function makeRoomId() {
  return crypto.randomBytes(6).toString('hex').toUpperCase();
}

function removeFromQueue(socketId) {
  const index = waitingPlayers.indexOf(socketId);
  if (index !== -1) waitingPlayers.splice(index, 1);
}

function getRoomForSocket(socketId) {
  const roomId = socketRooms.get(socketId);
  return roomId ? rooms.get(roomId) : null;
}

function publicPlayer(player) {
  return { id: player.id, name: player.name, color: player.color };
}

function normalizePlayerName(value) {
  const name = String(value || '').trim();
  return /^[A-Za-z0-9_-]{3,24}$/.test(name) ? name : makeGuestName();
}

function emitQueueCount() {
  io.emit('queue:count', waitingPlayers.length);
}

function sendGameState(room) {
  const chess = room.chess;
  const state = {
    roomId: room.id,
    fen: chess.fen(),
    pgn: chess.pgn(),
    turn: chess.turn(),
    isCheck: chess.isCheck(),
    isCheckmate: chess.isCheckmate(),
    isDraw: chess.isDraw(),
    isGameOver: chess.isGameOver(),
    result: chess.isCheckmate()
      ? (chess.turn() === 'w' ? 'black' : 'white')
      : chess.isDraw() ? 'draw' : null
  };
  io.to(room.id).emit('chess:state', state);
}

function endRoom(room, reason, winnerSocketId = null) {
  if (!room || !rooms.has(room.id)) return;
  const winner = winnerSocketId
    ? room.players.find((player) => player.id === winnerSocketId)
    : null;

  io.to(room.id).emit('match:ended', {
    roomId: room.id,
    reason,
    winner: winner ? publicPlayer(winner) : null
  });

  for (const player of room.players) {
    socketRooms.delete(player.id);
    const playerSocket = io.sockets.sockets.get(player.id);
    if (playerSocket) playerSocket.leave(room.id);
  }
  rooms.delete(room.id);
}

function createMatch(firstSocket, secondSocket) {
  const roomId = makeRoomId();
  const startsAt = Date.now() + 10000;
  const players = [
    { id: firstSocket.id, name: firstSocket.data.playerName || makeGuestName(), color: 'white' },
    { id: secondSocket.id, name: secondSocket.data.playerName || makeGuestName(), color: 'black' }
  ];
  const room = { id: roomId, players, chess: new Chess(), createdAt: Date.now(), startsAt };
  rooms.set(roomId, room);

  for (const playerSocket of [firstSocket, secondSocket]) {
    playerSocket.join(roomId);
    socketRooms.set(playerSocket.id, roomId);
  }

  firstSocket.emit('match:found', {
    roomId,
    color: 'white',
    opponent: publicPlayer(players[1]),
    fen: room.chess.fen(),
    startsAt,
    countdownMs: 10000
  });
  secondSocket.emit('match:found', {
    roomId,
    color: 'black',
    opponent: publicPlayer(players[0]),
    fen: room.chess.fen(),
    startsAt,
    countdownMs: 10000
  });
  sendGameState(room);
}

io.on('connection', (socket) => {
  socket.emit('server:ready', { name: 'BHK2 Chess Server' });

  socket.on('queue:join', (payload = {}) => {
    socket.data.playerName = normalizePlayerName(payload.name);
    if (socketRooms.has(socket.id)) {
      socket.emit('queue:error', { message: 'You are already in a match.' });
      return;
    }
    if (waitingPlayers.includes(socket.id)) {
      socket.emit('queue:waiting', { position: waitingPlayers.indexOf(socket.id) + 1 });
      return;
    }

    let opponentSocket = null;
    while (waitingPlayers.length && !opponentSocket) {
      const opponentId = waitingPlayers.shift();
      const candidate = io.sockets.sockets.get(opponentId);
      if (candidate && candidate.connected && !socketRooms.has(opponentId)) {
        opponentSocket = candidate;
      }
    }

    if (opponentSocket) {
      createMatch(opponentSocket, socket);
    } else {
      waitingPlayers.push(socket.id);
      socket.emit('queue:waiting', { position: waitingPlayers.length });
    }
    emitQueueCount();
  });

  socket.on('queue:leave', () => {
    removeFromQueue(socket.id);
    socket.emit('queue:left');
    emitQueueCount();
  });

  socket.on('chess:move', (payload = {}) => {
    const room = getRoomForSocket(socket.id);
    if (!room) {
      socket.emit('chess:error', { message: 'You are not in a match.' });
      return;
    }

    if (Date.now() < room.startsAt) {
      socket.emit('chess:error', { message: 'เกมยังไม่เริ่ม กรุณารอการนับถอยหลัง' });
      return;
    }

    const player = room.players.find((item) => item.id === socket.id);
    const expectedColor = player && player.color === 'white' ? 'w' : 'b';
    if (!player || room.chess.turn() !== expectedColor) {
      socket.emit('chess:error', { message: 'It is not your turn.' });
      return;
    }

    const from = typeof payload.from === 'string' ? payload.from : '';
    const to = typeof payload.to === 'string' ? payload.to : '';
    const promotion = typeof payload.promotion === 'string' ? payload.promotion : 'q';
    if (!/^[a-h][1-8]$/.test(from) || !/^[a-h][1-8]$/.test(to) || !['q', 'r', 'b', 'n'].includes(promotion)) {
      socket.emit('chess:error', { message: 'Invalid move data.' });
      return;
    }

    try {
      const move = room.chess.move({ from, to, promotion });
      if (!move) {
        socket.emit('chess:error', { message: 'Illegal move.' });
        return;
      }
      io.to(room.id).emit('chess:moved', {
        move: {
          color: move.color,
          from: move.from,
          to: move.to,
          piece: move.piece,
          captured: move.captured || null,
          promotion: move.promotion || null,
          san: move.san
        }
      });
      sendGameState(room);
      if (room.chess.isGameOver()) {
        const reason = room.chess.isCheckmate()
          ? 'checkmate'
          : room.chess.isStalemate() ? 'stalemate' : 'draw';
        setTimeout(() => endRoom(room, reason), 500);
      }
    } catch (_error) {
      socket.emit('chess:error', { message: 'Illegal move.' });
    }
  });

  socket.on('chess:resign', () => {
    const room = getRoomForSocket(socket.id);
    if (!room) return;
    const opponent = room.players.find((player) => player.id !== socket.id);
    endRoom(room, 'resignation', opponent ? opponent.id : null);
  });

  socket.on('match:leave', () => {
    const room = getRoomForSocket(socket.id);
    if (room) endRoom(room, 'player-left');
  });

  socket.on('disconnect', () => {
    removeFromQueue(socket.id);
    const room = getRoomForSocket(socket.id);
    if (room) {
      const opponent = room.players.find((player) => player.id !== socket.id);
      if (opponent) {
        io.to(opponent.id).emit('match:opponent-disconnected');
      }
      endRoom(room, 'disconnect', opponent ? opponent.id : null);
    }
    emitQueueCount();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`BHK2 Chess Server listening on port ${PORT}`);
});
