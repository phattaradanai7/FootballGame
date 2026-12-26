'use strict';

require('dotenv').config();

const crypto = require('node:crypto');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { Server } = require('socket.io');
const pool = require('./db');
const { createAuthRouter, verifyToken } = require('./auth');

const app = express();
const server = http.createServer(app);
const allowedOrigins = (process.env.ALLOWED_ORIGIN || '').split(',').map((origin) => origin.trim()).filter(Boolean);
const io = new Server(server, {
  cors: {
    origin(origin, callback) {
      // Same-origin requests omit Origin; cross-origin browser clients must be explicitly allowed.
      callback(null, !origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin));
    },
  },
});
const PORT = Number(process.env.PORT) || 3000;
const rooms = new Map();
const socketPlayers = new Map();
const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_TTL_MS = 30 * 60 * 1000;
const RATE_WINDOW_MS = 10 * 1000;
const RATE_MAX_EVENTS = 40;
const TURN_LENGTHS = [30, 45, 60];
const ROUND_LENGTHS = [1, 2, 3];
const CATEGORIES = ['all', 'L', 'M', 'P', 'custom'];

app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => res.json({ ok: true, rooms: rooms.size }));
app.use('/api', createAuthRouter(pool));

// Every game socket is tied to a verified MySQL account; never trust a client-supplied player ID.
io.use((socket, next) => {
  const user = verifyToken(socket.handshake.auth?.token);
  if (!user) return next(new Error('กรุณาเข้าสู่ระบบใหม่'));
  socket.data.user = user;
  return next();
});

// Tags: L = legends, M = modern era, P = Premier League.
const PLAYERS = `L|Pelé|FW|Brazil
L|Maradona|AM|Argentina
L|Cruyff|FW|Netherlands
L|Zidane|MF|France
L|Ronaldo Nazário|FW|Brazil
L|Ronaldinho|AM|Brazil
L|Pirlo|MF|Italy
L|Maldini|DF|Italy
L|Beckenbauer|DF|Germany
L|Iniesta|MF|Spain
L|Xavi|MF|Spain
L|Kaká|AM|Brazil
L|Buffon|GK|Italy
L|Puskás|FW|Hungary
L|Roberto Carlos|DF|Brazil
L|Zlatan Ibrahimović|FW|Sweden
L|Eto'o|FW|Cameroon
LP|Henry|FW|France
LP|Beckham|MF|England
LP|Gerrard|MF|England
LP|Lampard|MF|England
LP|Rooney|FW|England
LP|Scholes|MF|England
LP|Drogba|FW|Ivory Coast
LP|Cantona|FW|France
LP|Vieira|MF|France
LMP|Cristiano Ronaldo|FW|Portugal
LM|Messi|FW|Argentina
M|Mbappé|FW|France
MP|Haaland|FW|Norway
MP|Salah|FW|Egypt
MP|De Bruyne|MF|Belgium
M|Vinícius Jr.|FW|Brazil
M|Bellingham|MF|England
M|Neymar|FW|Brazil
M|Lewandowski|FW|Poland
M|Modrić|MF|Croatia
MP|Kane|FW|England
MP|Son Heung-min|FW|South Korea
MP|Saka|FW|England
MP|Van Dijk|DF|Netherlands
MP|Rodri|MF|Spain
MP|Ødegaard|MF|Norway
MP|Bruno Fernandes|MF|Portugal
MP|Foden|MF|England
MP|Kanté|MF|France
M|Lamine Yamal|FW|Spain
M|Pedri|MF|Spain
M|Courtois|GK|Belgium
P|Agüero|FW|Argentina
P|Vardy|FW|England
P|Kompany|DF|Belgium
P|Terry|DF|England
P|Shearer|FW|England`.split('\n').map((line) => {
  const [tags, name, position, country] = line.split('|');
  return { tags, name, info: [position, country] };
});

function randomCode() {
  let code;
  do {
    code = Array.from({ length: 5 }, () => ROOM_CHARS[crypto.randomInt(ROOM_CHARS.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function playerCount(room) {
  return Object.keys(room.players).length;
}

function onlinePlayerCount(room) {
  return Object.values(room.players).filter((player) => Boolean(player.socketId)).length;
}

  function findActiveRoom(playerId) {
    for (const room of rooms.values()) {
      if (room.players[playerId]?.socketId) return room;
    }
    return null;
  }

function validPayload(payload) {
  return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
}

function cleanName(name) {
  if (typeof name !== 'string') return '';
  return Array.from(name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()).slice(0, 18).join('');
}

function publicState(room) {
  const players = Object.entries(room.players).map(([id, player]) => ({
    id,
    name: player.name,
    online: Boolean(player.socketId),
    isHost: id === room.hostId,
  }));
  const state = {
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    settings: { ...room.settings },
    players,
    serverNow: Date.now(),
  };
  if (room.game) {
    state.game = {
      order: [...room.game.order],
      turnIndex: room.game.turnIndex,
      turnEndAt: room.game.turnEndAt,
      round: Math.floor(room.game.turnIndex / room.game.order.length) + 1,
      votedIds: Object.keys(room.game.votes),
      result: room.phase === 'result' ? {
        word: room.game.word,
        info: [...room.game.info],
        imposterIds: [...room.game.imposterIds],
        votes: { ...room.game.votes },
        winner: room.game.winner,
      } : null,
    };
  }
  return state;
}

function broadcast(room) {
  io.to(room.code).emit('room:state', publicState(room));
}

function sendPrivateState(room, playerId) {
  const player = room.players[playerId];
  if (!player?.socketId || !room.game) return;
  const socket = io.sockets.sockets.get(player.socketId);
  if (!socket) return;
  if (room.phase === 'play') {
    socket.emit('game:role', room.game.imposterIds.includes(playerId)
      ? { type: 'imposter' }
      : { type: 'crew', name: room.game.word, info: room.settings.showHints ? room.game.info : [] });
  }
  if (room.phase === 'vote' || room.phase === 'result') {
    socket.emit('vote:private', { target: room.game.votes[playerId] || null });
  }
}

function sendError(socket, message) {
  socket.emit('app:error', message);
}

function getSession(socket) {
  const session = socketPlayers.get(socket.id);
  if (!session) {
    sendError(socket, 'เชื่อมต่อห้องก่อนเริ่มเล่น');
    return null;
  }
  const room = rooms.get(session.roomCode);
  if (!room || !room.players[session.playerId]) {
    sendError(socket, 'ไม่พบข้อมูลห้อง กรุณาเข้าห้องอีกครั้ง');
    return null;
  }
  return { ...session, room, player: room.players[session.playerId] };
}

function setPhase(room, phase) {
  room.phase = phase;
  if (phase !== 'play') clearTimeout(room.turnTimer);
}

function finishGame(room) {
  if (!room.game) return;
  clearTimeout(room.turnTimer);
  const totals = Object.create(null);
  Object.values(room.game.votes).forEach((target) => {
    totals[target] = (totals[target] || 0) + 1;
  });
  const highest = Math.max(0, ...Object.values(totals));
  const topTargets = Object.keys(totals).filter((id) => totals[id] === highest);
  // With multiple imposters, Crew wins only if every imposter is tied for or has the highest vote count.
  // A tie at the top counts as identifying each player in that tied group; no votes means Imposters win.
  const allImpostersFound = highest > 0 && room.game.imposterIds.every((id) => topTargets.includes(id));
  room.game.winner = allImpostersFound ? 'crew' : 'imposter';
  setPhase(room, 'result');
  broadcast(room);
  Object.keys(room.players).forEach((id) => sendPrivateState(room, id));
}

function startTurnTimer(room) {
  clearTimeout(room.turnTimer);
  if (room.phase !== 'play' || !room.game) return;
  const expectedIndex = room.game.turnIndex;
  const expectedEnd = room.game.turnEndAt;
  room.turnTimer = setTimeout(() => {
    if (room.phase !== 'play' || !room.game || room.game.turnIndex !== expectedIndex || room.game.turnEndAt !== expectedEnd) return;
    advanceTurn(room, expectedIndex);
  }, Math.max(0, expectedEnd - Date.now()));
}

function advanceTurn(room, expectedIndex) {
  if (room.phase !== 'play' || !room.game || room.game.turnIndex !== expectedIndex) return false;
  const totalTurns = room.game.order.length * room.settings.rounds;
  room.game.turnIndex += 1;
  if (room.game.turnIndex >= totalTurns) {
    setPhase(room, 'vote');
    room.game.turnEndAt = null;
  } else {
    room.game.turnEndAt = Date.now() + room.settings.turnSeconds * 1000;
    startTurnTimer(room);
  }
  broadcast(room);
  return true;
}

function selectedFootballer(settings) {
  const custom = settings.customNames
    .split(/[\n,]/)
    .map((name) => name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, 100)
    .map((name) => ({ name, info: [], tags: '' }));
  const pool = settings.category === 'custom'
    ? custom
    : [...PLAYERS.filter((player) => settings.category === 'all' || player.tags.includes(settings.category)), ...custom];
  if (pool.length === 0) return null;
  return pool[crypto.randomInt(pool.length)];
}

function resetToLobby(room) {
  clearTimeout(room.turnTimer);
  room.game = null;
  setPhase(room, 'lobby');
  broadcast(room);
}

function attachPlayer(socket, room, playerId, name) {
  const priorSocketId = room.players[playerId].socketId;
  if (priorSocketId && priorSocketId !== socket.id) {
    const priorSocket = io.sockets.sockets.get(priorSocketId);
    if (priorSocket) {
      socketPlayers.delete(priorSocketId);
      priorSocket.leave(room.code);
      priorSocket.emit('session:replaced');
    }
  }
  room.players[playerId].socketId = socket.id;
  room.emptySince = null;
  if (name) room.players[playerId].name = name;
  socketPlayers.set(socket.id, { roomCode: room.code, playerId });
  socket.join(room.code);
  socket.emit('room:state', publicState(room));
  sendPrivateState(room, playerId);
  broadcast(room);
}

io.on('connection', (socket) => {
  const eventTimes = [];
  socket.use((packet, next) => {
    const now = Date.now();
    while (eventTimes.length && eventTimes[0] <= now - RATE_WINDOW_MS) eventTimes.shift();
    if (eventTimes.length >= RATE_MAX_EVENTS) {
      sendError(socket, 'ส่งคำสั่งถี่เกินไป กรุณารอสักครู่');
      return next(new Error('Socket event rate limit exceeded'));
    }
    eventTimes.push(now);
    next();
  });

  socket.on('room:create', (payload) => {
    const { name } = validPayload(payload);
    const playerId = String(socket.data.user.id);
    if (socketPlayers.has(socket.id) || findActiveRoom(playerId)) return sendError(socket, 'บัญชีนี้อยู่ในห้องที่เชื่อมต่ออยู่แล้ว');
    const cleanPlayerName = cleanName(name);
    if (!cleanPlayerName) return sendError(socket, 'กรอกชื่อเล่นก่อนนะ');
    const code = randomCode();
    const room = {
      code,
      hostId: playerId,
      phase: 'lobby',
      settings: { imposters: 1, category: 'all', turnSeconds: 45, rounds: 2, showHints: true, customNames: '' },
      players: Object.assign(Object.create(null), { [playerId]: { name: cleanPlayerName, socketId: null } }),
      game: null,
      turnTimer: null,
      emptySince: null,
    };
    rooms.set(code, room);
    attachPlayer(socket, room, playerId, cleanPlayerName);
  });

  socket.on('room:join', (payload) => {
    const { name, code } = validPayload(payload);
    const playerId = String(socket.data.user.id);
    if (socketPlayers.has(socket.id)) return sendError(socket, 'ออกจากห้องปัจจุบันก่อนเข้าห้องใหม่');
    const cleanPlayerName = cleanName(name);
    const cleanCode = typeof code === 'string' ? code.trim().toUpperCase() : '';
    if (!cleanPlayerName) return sendError(socket, 'กรอกชื่อเล่นก่อนนะ');
    if (cleanCode.length !== 5 || [...cleanCode].some((char) => !ROOM_CHARS.includes(char))) return sendError(socket, 'รหัสห้องไม่ถูกต้อง');
    const room = rooms.get(cleanCode);
    if (!room) return sendError(socket, 'ไม่พบห้องนี้ ลองเช็กรหัสอีกครั้ง');
    if (findActiveRoom(playerId) && findActiveRoom(playerId) !== room) return sendError(socket, 'บัญชีนี้เชื่อมต่ออยู่ในห้องอื่นแล้ว');
    if (room.players[playerId]) return attachPlayer(socket, room, playerId, cleanPlayerName);
    if (room.phase !== 'lobby') return sendError(socket, 'เกมกำลังเล่นอยู่ รอรอบถัดไปนะ');
    if (playerCount(room) >= 20) return sendError(socket, 'ห้องเต็มแล้ว (สูงสุด 20 คน)');
    room.players[playerId] = { name: cleanPlayerName, socketId: null };
    attachPlayer(socket, room, playerId, cleanPlayerName);
  });

  socket.on('room:reconnect', (payload) => {
    const { code } = validPayload(payload);
    const playerId = String(socket.data.user.id);
    if (typeof code !== 'string' || code.length !== 5) return sendError(socket, 'ข้อมูลสำหรับเชื่อมต่อใหม่ไม่ถูกต้อง');
    const cleanCode = code.trim().toUpperCase();
    if ([...cleanCode].some((char) => !ROOM_CHARS.includes(char))) return sendError(socket, 'รหัสห้องไม่ถูกต้อง');
    const room = rooms.get(cleanCode);
    if (!room?.players[playerId]) return sendError(socket, 'ไม่พบห้องเดิม กรุณาสร้างหรือเข้าห้องใหม่');
    if (findActiveRoom(playerId) && findActiveRoom(playerId) !== room) return sendError(socket, 'บัญชีนี้เชื่อมต่ออยู่ในห้องอื่นแล้ว');
    attachPlayer(socket, room, playerId);
  });

  socket.on('settings:update', (update) => {
    const session = getSession(socket);
    if (!session) return;
    const { room, playerId } = session;
    if (room.hostId !== playerId || room.phase !== 'lobby' || !update || typeof update !== 'object') return;
    const count = playerCount(room);
    const maxImposters = Math.max(1, Math.floor((count - 1) / 2));
    if (Number.isInteger(update.imposters)) room.settings.imposters = Math.max(1, Math.min(maxImposters, update.imposters));
    if (CATEGORIES.includes(update.category)) room.settings.category = update.category;
    if (TURN_LENGTHS.includes(update.turnSeconds)) room.settings.turnSeconds = update.turnSeconds;
    if (ROUND_LENGTHS.includes(update.rounds)) room.settings.rounds = update.rounds;
    if (typeof update.showHints === 'boolean') room.settings.showHints = update.showHints;
    if (typeof update.customNames === 'string') room.settings.customNames = update.customNames.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '').slice(0, 4000);
    broadcast(room);
  });

  socket.on('game:start', () => {
    const session = getSession(socket);
    if (!session) return;
    const { room, playerId } = session;
    if (room.hostId !== playerId || room.phase !== 'lobby') return;
    if (playerCount(room) < 3) return sendError(socket, 'ต้องมีผู้เล่นอย่างน้อย 3 คน');
    const footballer = selectedFootballer(room.settings);
    if (!footballer) return sendError(socket, 'หมวดเฉพาะที่เพิ่มเองยังไม่มีรายชื่อ');
    const ids = Object.keys(room.players);
    const imposterCount = Math.min(room.settings.imposters, Math.max(1, Math.floor((ids.length - 1) / 2)));
    room.game = {
      word: footballer.name,
      info: footballer.info,
      imposterIds: shuffle(ids).slice(0, imposterCount),
      order: shuffle(ids),
      turnIndex: 0,
      turnEndAt: Date.now() + room.settings.turnSeconds * 1000,
      votes: Object.create(null),
      winner: null,
    };
    setPhase(room, 'play');
    startTurnTimer(room);
    broadcast(room);
    ids.forEach((id) => sendPrivateState(room, id));
  });

  socket.on('turn:next', (payload) => {
    const session = getSession(socket);
    if (!session) return;
    const { turnIndex } = validPayload(payload);
    const { room, playerId } = session;
    if (room.phase !== 'play' || !room.game || turnIndex !== room.game.turnIndex) return;
    const currentPlayer = room.game.order[room.game.turnIndex % room.game.order.length];
    if (playerId !== currentPlayer && playerId !== room.hostId) return sendError(socket, 'ส่งเทิร์นได้เฉพาะคนที่กำลังใบ้หรือ Host');
    advanceTurn(room, turnIndex);
  });

  socket.on('vote:cast', (payload) => {
    const session = getSession(socket);
    if (!session) return;
    const { targetId } = validPayload(payload);
    const { room, playerId } = session;
    if (room.phase !== 'vote' || !room.game || typeof targetId !== 'string' || !room.players[targetId] || targetId === playerId) return;
    room.game.votes[playerId] = targetId;
    if (Object.keys(room.game.votes).filter((id) => room.players[id]?.socketId).length >= onlinePlayerCount(room)) finishGame(room);
    else {
      broadcast(room);
      sendPrivateState(room, playerId);
    }
  });

  socket.on('vote:close', () => {
    const session = getSession(socket);
    if (!session) return;
    if (session.room.hostId !== session.playerId || session.room.phase !== 'vote') return;
    finishGame(session.room);
  });

  socket.on('game:again', () => {
    const session = getSession(socket);
    if (!session) return;
    if (session.room.hostId !== session.playerId || session.room.phase !== 'result') return;
    resetToLobby(session.room);
  });

  socket.on('game:lobby', () => {
    const session = getSession(socket);
    if (!session) return;
    if (session.room.hostId !== session.playerId || session.room.phase !== 'result') return;
    resetToLobby(session.room);
  });

  socket.on('room:leave', () => {
    const session = getSession(socket);
    if (!session) return;
    const { room, playerId } = session;
    clearTimeout(room.turnTimer);
    delete room.players[playerId];
    socketPlayers.delete(socket.id);
    socket.leave(room.code);
    if (room.hostId === playerId) room.hostId = Object.keys(room.players)[0] || null;
    if (playerCount(room) === 0) {
      rooms.delete(room.code);
      return socket.emit('session:left');
    }
    if (room.phase !== 'lobby') resetToLobby(room);
    else broadcast(room);
    socket.emit('session:left');
  });

  socket.on('disconnect', () => {
    const session = socketPlayers.get(socket.id);
    if (!session) return;
    socketPlayers.delete(socket.id);
    eventTimes.length = 0;
    const room = rooms.get(session.roomCode);
    const player = room?.players[session.playerId];
    if (player?.socketId === socket.id) {
      player.socketId = null;
      if (room.phase === 'vote' && room.game) {
        // Offline players are not eligible voters: remove their ballot and complete once every online player has voted.
        delete room.game.votes[session.playerId];
        if (onlinePlayerCount(room) > 0 && Object.keys(room.game.votes).filter((id) => room.players[id]?.socketId).length >= onlinePlayerCount(room)) finishGame(room);
        else broadcast(room);
      } else broadcast(room);
      if (onlinePlayerCount(room) === 0) room.emptySince = Date.now();
    }
  });
});

// Keep disconnected rooms available briefly for refresh/reconnect, then release their game timers and memory.
const roomCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (onlinePlayerCount(room) > 0) {
      room.emptySince = null;
      continue;
    }
    room.emptySince ??= now;
    if (now - room.emptySince >= ROOM_TTL_MS) {
      clearTimeout(room.turnTimer);
      rooms.delete(code);
    }
  }
}, 60 * 1000);
roomCleanupTimer.unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Imposter FC is running on http://localhost:${PORT}`);
  pool.query('SELECT 1')
    .then(() => console.log('MySQL connected'))
    .catch((err) => console.error('MySQL connection failed:', err.message));
});
