'use strict';

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { Chess } = require('chess.js');
const checkersEngine = require('./checkers-engine');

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
    name: 'BHK2 Game Server',
    status: 'online',
    matchmaking: 'ready',
    games: ['chess', 'checkers'],
    timestamp: new Date().toISOString()
  });
});
app.get('/health', (_req, res) => res.status(200).json({ status: 'ok' }));

const io = new Server(server, {
  cors: { origin: corsOrigin, methods: ['GET', 'POST'] },
  transports: ['websocket', 'polling'],
  pingInterval: 25000,
  pingTimeout: 20000
});

const waitingPlayers = { chess: [], checkers: [] };
const rooms = new Map();
const socketRooms = new Map();

function makeGuestName() {
  return `Guest-${crypto.randomInt(100000, 1000000)}`;
}
function makeRoomId() {
  return crypto.randomBytes(6).toString('hex').toUpperCase();
}
function normalizeGame(value) {
  return value === 'checkers' ? 'checkers' : 'chess';
}
function normalizePlayerName(value) {
  const name = String(value || '').trim();
  return /^[A-Za-z0-9_-]{3,24}$/.test(name) ? name : makeGuestName();
}
function removeFromQueue(socketId) {
  for (const game of Object.keys(waitingPlayers)) {
    const index = waitingPlayers[game].indexOf(socketId);
    if (index !== -1) waitingPlayers[game].splice(index, 1);
  }
}
function getRoomForSocket(socketId) {
  const roomId = socketRooms.get(socketId);
  return roomId ? rooms.get(roomId) : null;
}
function publicPlayer(player) {
  return { id: player.id, name: player.name, color: player.color };
}
function emitQueueCount() {
  io.emit('queue:count', waitingPlayers.chess.length);
  io.emit('queue:count:checkers', waitingPlayers.checkers.length);
}

function publicCheckersState(room) {
  const game = room.checkers;
  const moves = checkersEngine.getLegalMoves(game);
  return {
    roomId: room.id,
    board: game.board,
    turn: game.turn,
    forcedFrom: game.forcedFrom,
    moveNumber: game.moveNumber,
    moves: moves.map((move) => ({ from: move.from, to: move.to, capture: move.capture })),
    lastMove: game.lastMove,
    gameOver: game.gameOver,
    winner: game.winner
  };
}
function sendGameState(room) {
  if (room.game === 'checkers') {
    io.to(room.id).emit('checkers:state', publicCheckersState(room));
    return;
  }
  const chess = room.chess;
  io.to(room.id).emit('chess:state', {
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
  });
}
function endRoom(room, reason, winnerSocketId = null) {
  if (!room || !rooms.has(room.id)) return;
  const winner = winnerSocketId
    ? room.players.find((player) => player.id === winnerSocketId)
    : null;
  io.to(room.id).emit('match:ended', {
    roomId: room.id,
    game: room.game,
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
function createMatch(firstSocket, secondSocket, game) {
  const roomId = makeRoomId();
  const startsAt = Date.now() + 10000;
  const players = [
    { id: firstSocket.id, name: firstSocket.data.playerName || makeGuestName(), color: 'white' },
    { id: secondSocket.id, name: secondSocket.data.playerName || makeGuestName(), color: 'black' }
  ];
  const room = {
    id: roomId,
    game,
    players,
    chess: game === 'chess' ? new Chess() : null,
    checkers: game === 'checkers' ? checkersEngine.createInitialState() : null,
    createdAt: Date.now(),
    startsAt
  };
  rooms.set(roomId, room);
  for (const playerSocket of [firstSocket, secondSocket]) {
    playerSocket.join(roomId);
    socketRooms.set(playerSocket.id, roomId);
  }
  const matchData = (self, opponent) => ({
    game,
    roomId,
    color: self.color,
    opponent: publicPlayer(opponent),
    ...(game === 'chess' ? { fen: room.chess.fen() } : {
      board: room.checkers.board,
      turn: room.checkers.turn
    }),
    startsAt,
    countdownMs: 10000
  });
  firstSocket.emit('match:found', matchData(players[0], players[1]));
  secondSocket.emit('match:found', matchData(players[1], players[0]));
  sendGameState(room);
}

function handleQueueJoin(socket, payload = {}) {
  const game = normalizeGame(payload.game);
  socket.data.playerName = normalizePlayerName(payload.name);
  if (socketRooms.has(socket.id)) {
    socket.emit('queue:error', { message: 'You are already in a match.' });
    return;
  }
  if (Object.values(waitingPlayers).some((queue) => queue.includes(socket.id))) {
    const activeQueue = Object.keys(waitingPlayers).find((key) => waitingPlayers[key].includes(socket.id));
    if (activeQueue === game) {
      socket.emit('queue:waiting', { position: waitingPlayers[game].indexOf(socket.id) + 1, game });
    } else {
      socket.emit('queue:error', { message: 'You are already waiting in another game queue.' });
    }
    return;
  }
  let opponentSocket = null;
  while (waitingPlayers[game].length && !opponentSocket) {
    const opponentId = waitingPlayers[game].shift();
    const candidate = io.sockets.sockets.get(opponentId);
    if (candidate && candidate.connected && !socketRooms.has(opponentId)) opponentSocket = candidate;
  }
  if (opponentSocket) createMatch(opponentSocket, socket, game);
  else {
    waitingPlayers[game].push(socket.id);
    socket.emit('queue:waiting', { position: waitingPlayers[game].length, game });
  }
  emitQueueCount();
}

io.on('connection', (socket) => {
  socket.emit('server:ready', { name: 'BHK2 Game Server', games: ['chess', 'checkers'] });

  socket.on('queue:join', (payload = {}) => handleQueueJoin(socket, payload));
  socket.on('queue:leave', () => {
    removeFromQueue(socket.id);
    socket.emit('queue:left');
    emitQueueCount();
  });

  socket.on('chess:move', (payload = {}) => {
    const room = getRoomForSocket(socket.id);
    if (!room || room.game !== 'chess') {
      socket.emit('chess:error', { message: 'You are not in a chess match.' });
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
          color: move.color, from: move.from, to: move.to, piece: move.piece,
          captured: move.captured || null, promotion: move.promotion || null, san: move.san
        }
      });
      sendGameState(room);
      if (room.chess.isGameOver()) {
        const reason = room.chess.isCheckmate() ? 'checkmate' : room.chess.isStalemate() ? 'stalemate' : 'draw';
        setTimeout(() => endRoom(room, reason), 500);
      }
    } catch (_error) {
      socket.emit('chess:error', { message: 'Illegal move.' });
    }
  });

  socket.on('chess:resign', () => {
    const room = getRoomForSocket(socket.id);
    if (!room || room.game !== 'chess') return;
    const opponent = room.players.find((player) => player.id !== socket.id);
    endRoom(room, 'resignation', opponent ? opponent.id : null);
  });

  socket.on('checkers:move', (payload = {}) => {
    const room = getRoomForSocket(socket.id);
    if (!room || room.game !== 'checkers') {
      socket.emit('checkers:error', { message: 'You are not in a checkers match.' });
      return;
    }
    if (Date.now() < room.startsAt) {
      socket.emit('checkers:error', { message: 'เกมยังไม่เริ่ม กรุณารอการนับถอยหลัง' });
      return;
    }
    const player = room.players.find((item) => item.id === socket.id);
    if (!player || room.checkers.turn !== player.color) {
      socket.emit('checkers:error', { message: 'ยังไม่ใช่ตาของคุณ' });
      return;
    }
    const from = Number(payload.from);
    const to = Number(payload.to);
    try {
      const result = checkersEngine.applyMove(room.checkers, from, to);
      if (!result.ok) {
        socket.emit('checkers:error', { message: result.message || 'เดินหมากไม่ถูกต้อง' });
        return;
      }
      sendGameState(room);
      if (room.checkers.gameOver) {
        const winner = room.players.find((item) => item.color === room.checkers.winner);
        setTimeout(() => endRoom(room, 'no-legal-moves', winner ? winner.id : null), 500);
      }
    } catch (_error) {
      socket.emit('checkers:error', { message: 'เดินหมากไม่ถูกต้อง' });
    }
  });

  socket.on('checkers:resign', () => {
    const room = getRoomForSocket(socket.id);
    if (!room || room.game !== 'checkers') return;
    const opponent = room.players.find((player) => player.id !== socket.id);
    endRoom(room, 'resignation', opponent ? opponent.id : null);
  });

  socket.on('match:leave', () => {
    const room = getRoomForSocket(socket.id);
    if (room) {
      const opponent = room.players.find((player) => player.id !== socket.id);
      endRoom(room, 'player-left', opponent ? opponent.id : null);
    }
  });

  socket.on('disconnect', () => {
    removeFromQueue(socket.id);
    const room = getRoomForSocket(socket.id);
    if (room) {
      const opponent = room.players.find((player) => player.id !== socket.id);
      if (opponent) io.to(opponent.id).emit('match:opponent-disconnected');
      endRoom(room, 'disconnect', opponent ? opponent.id : null);
    }
    emitQueueCount();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`BHK2 Game Server listening on port ${PORT}`);
});
