'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 10000);
const WS_PATH = '/ws';
const MATCH_SECONDS = new Set([60, 120, 300]);
const RULES = Object.freeze({ orbs: 10, baseDmg: 1, ballSpeed: 1, fireIntervalMs: 110 });
const MAX_CLIENT_MESSAGE = 16 * 1024;
const MAX_NAME = 20;
const MAX_CHAT = 90;
const rooms = new Map();
const clients = new Map();
const queue = [];
let onlineCounter = 0;

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/health' || req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true, service: 'prism-breach-multiplayer', online: clients.size, queued: queue.length, rooms: rooms.size }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error: 'not_found' }));
});

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_CLIENT_MESSAGE,
  perMessageDeflate: false,
});

server.on('upgrade', (req, socket, head) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { socket.destroy(); return; }
  if (pathname !== WS_PATH) { socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

function safeText(value, max = MAX_NAME, fallback = '') {
  const clean = String(value ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);
  return clean || fallback;
}
function safeProfile(input = {}, fallbackName = 'Oyuncu') {
  return {
    name: safeText(input.name || fallbackName, MAX_NAME, fallbackName),
    avatar: safeText(input.avatar || '🎯', 8, '🎯'),
  };
}
function safeLoadout(input = {}, profile) {
  const allowed = (v, fallback, max = 40) => safeText(v || fallback, max, fallback);
  return {
    name: safeText(input.name || profile.name, MAX_NAME, profile.name),
    cannonId: allowed(input.cannonId, 'classic'),
    cookieId: input.cookieId ? allowed(input.cookieId, 'classic') : null,
    characterId: allowed(input.characterId, 'robot'),
    refereeId: allowed(input.refereeId, 'default'),
    orbId: allowed(input.orbId, 'mix'),
  };
}
function send(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}
function sendError(ws, message) { send(ws, { type: 'room_error', message }); }
function broadcast(room, payload) { for (const player of room.players) if (player) send(player.ws, payload); }
function getRoomFor(ws) { const c = clients.get(ws); return c?.roomCode ? rooms.get(c.roomCode) : null; }
function presence() {
  const payload = { type: 'presence', onlineCount: clients.size, queueCount: queue.length };
  for (const ws of clients.keys()) send(ws, payload);
}
function profilePayload(client) {
  return { ...client.profile, ...client.loadout, micActive: Boolean(client.micActive) };
}
function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = '';
    for (let i = 0; i < 5; i++) code += chars[crypto.randomInt(chars.length)];
    if (!rooms.has(code)) return code;
  }
  throw new Error('Oda kodu üretilemedi.');
}
function normalizeDuration(value) {
  const n = Number(value);
  return MATCH_SECONDS.has(n) ? n : 120;
}

// AI eğitim arenasındaki simetrik taş üretiminin sunucu tarafındaki karşılığı.
// AI ve online artık aynı 8 sütun / 1.05 hücre / 12 birim derinlik ölçüsündedir.
function generateStoneWave(room, initial = false) {
  const cols = 8, cell = 1.05, arenaDepth = 12;
  const halfW = cols * cell / 2, halfD = arenaDepth / 2;
  const rc = halfD / cell - 0.5;
  const baseStoneHp = Math.max(3, Math.round(RULES.baseDmg * 3.1));
  const minStoneHp = Math.max(2, Math.round(RULES.baseDmg * 1.8));
  const grid = (col, row) => ({ x: -halfW + (col + 0.5) * cell, z: -halfD + (row + 0.5) * cell });
  const obstacleA = grid(0, rc), obstacleB = grid(cols - 1, rc);
  const free = (pos) =>
    Math.hypot(obstacleA.x - pos.x, obstacleA.z - pos.z) >= 0.9 &&
    Math.hypot(obstacleB.x - pos.x, obstacleB.z - pos.z) >= 0.9 &&
    !room.stones.some(st => st.alive && Math.hypot(st.x - pos.x, st.z - pos.z) < 0.9);
  const added = [];
  for (const k of [-2, -1, 0]) {
    const row = rc + k;
    const mirrorRow = 2 * rc - row;
    const edge = k === -2;
    for (let col = 0; col < cols; col++) {
      const mirrorCol = cols - 1 - col;
      if (k === 0 && col >= mirrorCol) continue;
      const pos = grid(col, row), mirrorPos = grid(mirrorCol, mirrorRow);
      if (!free(pos) || !free(mirrorPos)) continue;
      if (Math.random() < (initial ? (edge ? 0.16 : 0.12) : 0.16)) continue;
      const roll = Math.random();
      let type = 'normal', isBonusStone = false;
      if (roll < 0.12) isBonusStone = true;
      else if (roll < 0.19) type = 'tnt';
      else if (roll < 0.25) type = 'laser';
      else if (roll < 0.33) type = 'ice';
      const mult = isBonusStone ? 1.35 : type === 'tnt' ? 0.85 : type === 'ice' ? 0.88 : 1;
      const hp = Math.max(minStoneHp, Math.round(baseStoneHp * mult * (0.78 + Math.random() * 0.44)));
      for (const [c, r, p] of [[col, row, pos], [mirrorCol, mirrorRow, mirrorPos]]) {
        const id = `${room.id}-${++room.stoneSeq}`;
        const stone = { id, col: c, row: r, x: p.x, z: p.z, nx: p.x / halfW, nz: p.z / halfD, type, isBonusStone, hp, maxHp: hp, points: isBonusStone ? 25 : (type === 'tnt' || type === 'laser' ? 15 : type === 'ice' ? 12 : 10), alive: true };
        room.stones.push(stone); added.push(publicStone(stone));
      }
    }
  }
  return added;
}
function publicStone(stone) {
  const { id, col, row, nx, nz, type, isBonusStone, hp, maxHp, points } = stone;
  return { id, col, row, nx, nz, type, isBonusStone, hp, maxHp, points };
}
function aliveIds(room) { return room.stones.filter(s => s.alive).map(s => s.id); }
function scores(room) { return [room.scores[0], room.scores[1]]; }
function finishRoom(room, reason = 'time', forcedWinner = undefined) {
  if (!room || room.finished) return;
  room.finished = true;
  if (room.timer) clearInterval(room.timer);
  if (room.pendingTurn?.timer) clearTimeout(room.pendingTurn.timer);
  room.pendingTurn = null;
  const winner = forcedWinner !== undefined ? forcedWinner : room.scores[0] === room.scores[1] ? 'draw' : room.scores[0] > room.scores[1] ? 0 : 1;
  broadcast(room, { type: 'match_over', reason, winner, scores: scores(room) });
  room.players.forEach((player) => {
    if (player) {
      const c = clients.get(player.ws);
      if (c) { c.roomCode = room.code; c.rematch = false; }
    }
  });
}
function startRoom(room) {
  room.started = true;
  room.finished = false;
  room.activePlayer = 0;
  room.turnId = 1;
  room.timeLeft = room.duration;
  room.scores = [0, 0];
  room.stones = [];
  room.stoneSeq = 0;
  room.lastTurnAt = Date.now();
  room.pendingTurn = null;
  room.startedAt = Date.now();
  const initialStones = generateStoneWave(room, true);
  const players = room.players.map(profilePayload);
  room.players.forEach((player, index) => {
    const opponent = players[1 - index];
    send(player.ws, {
      type: 'match_start',
      playerIndex: index,
      activePlayer: room.activePlayer,
      turnId: room.turnId,
      isInitiator: index === 0,
      roomCode: room.code,
      duration: room.duration,
      rules: RULES,
      profiles: room.players.map(p => ({ ...p.profile, name: p.profile.name })),
      players,
      opponent,
      stones: initialStones,
      scores: scores(room),
    });
  });
  room.timer = setInterval(() => {
    if (room.finished) return;
    const elapsed = Math.floor((Date.now() - room.startedAt) / 1000);
    room.timeLeft = Math.max(0, room.duration - elapsed);
    broadcast(room, { type: 'timer_sync', timeLeft: room.timeLeft });
    if (room.timeLeft <= 0) finishRoom(room, 'time');
  }, 1000);
}
function makeRoom(a, b, code = makeCode()) {
  const room = {
    id: crypto.randomUUID(), code, players: [a, b], started: false, finished: false,
    activePlayer: 0, turnId: 1, duration: 120, timeLeft: 120, scores: [0, 0],
    stones: [], stoneSeq: 0, timer: null, lastTurnAt: Date.now(),
  };
  rooms.set(code, room);
  a.roomCode = code; b.roomCode = code;
  a.rematch = false; b.rematch = false;
  return room;
}
function removeFromQueue(client) {
  const index = queue.indexOf(client);
  if (index >= 0) queue.splice(index, 1);
}
function clearClientRoom(client, notifyOpponent = true) {
  removeFromQueue(client);
  const room = client.roomCode ? rooms.get(client.roomCode) : null;
  if (!room) { client.roomCode = null; return; }
  if (room.timer) clearInterval(room.timer);
  if (room.pendingTurn?.timer) clearTimeout(room.pendingTurn.timer);
  rooms.delete(room.code);
  const opponent = room.players.find(p => p && p !== client);
  client.roomCode = null;
  if (opponent) {
    opponent.roomCode = null;
    if (notifyOpponent && room.started && !room.finished) {
      const winner = room.players.indexOf(opponent);
      send(opponent.ws, { type: 'match_over', reason: 'opponent_left', winner, scores: scores(room) });
    } else if (notifyOpponent) send(opponent.ws, { type: 'room_error', message: 'Rakip odadan ayrıldı.' });
  }
}
function joinQuickMatch(client) {
  removeFromQueue(client);
  if (client.roomCode) clearClientRoom(client, false);
  const opponentIndex = queue.findIndex(other => other.ws.readyState === WebSocket.OPEN && !other.roomCode && other !== client);
  if (opponentIndex < 0) {
    queue.push(client);
    send(client.ws, { type: 'queue_joined', queueCount: queue.length });
    presence();
    return;
  }
  const opponent = queue.splice(opponentIndex, 1)[0];
  const room = makeRoom(opponent, client);
  room.duration = normalizeDuration(client.duration || opponent.duration);
  startRoom(room);
  presence();
}
function createPrivateRoom(client) {
  removeFromQueue(client);
  if (client.roomCode) clearClientRoom(client, false);
  const code = makeCode();
  const room = { id: crypto.randomUUID(), code, players: [client, null], started: false, finished: false, activePlayer: 0, turnId: 1, duration: 120, timeLeft: 120, scores: [0, 0], stones: [], stoneSeq: 0, timer: null, lastTurnAt: Date.now() };
  rooms.set(code, room); client.roomCode = code;
  send(client.ws, { type: 'room_created', code, roomCode: code });
  presence();
}
function joinPrivateRoom(client, code) {
  removeFromQueue(client);
  const room = rooms.get(String(code || '').toUpperCase());
  if (!room || room.players[1] || room.started || room.finished) return sendError(client.ws, 'Oda bulunamadı veya dolu.');
  if (client.roomCode) clearClientRoom(client, false);
  room.players[1] = client; client.roomCode = room.code;
  room.duration = normalizeDuration(client.duration || room.duration);
  startRoom(room);
  presence();
}
function ensurePendingTurn(room) {
  if (!room.pendingTurn || room.pendingTurn.turnId !== room.turnId) {
    if (room.pendingTurn?.timer) clearTimeout(room.pendingTurn.timer);
    room.pendingTurn = {
      turnId: room.turnId,
      shooterDone: false,
      receiverDone: false,
      brokenStoneIds: [],
      timer: null,
    };
    // Kötü bağlantı/uygulama kapanması halinde maç sonsuza dek kilitlenmesin.
    // Normal akışta iki cihaz da onay verdiği anda bu zamanlayıcı temizlenir.
    room.pendingTurn.timer = setTimeout(() => {
      if (room.pendingTurn?.turnId === room.turnId) completeTurn(room);
    }, 30000);
    room.pendingTurn.timer.unref?.();
  }
  return room.pendingTurn;
}
function completeTurn(room) {
  if (!room || !room.started || room.finished || !room.pendingTurn) return;
  const pending = room.pendingTurn;
  if (pending.turnId !== room.turnId) return;
  if (pending.timer) clearTimeout(pending.timer);
  room.pendingTurn = null;

  const index = room.activePlayer;
  for (const id of pending.brokenStoneIds) {
    const stone = room.stones.find(s => s.alive && String(s.id) === String(id));
    if (!stone) continue;
    stone.alive = false;
    room.scores[index] += stone.points;
  }
  // Her iki cihaz da misketlerin durduğunu onayladıktan sonra yeni tur açılır.
  for (const stone of room.stones) stone.alive = false;
  room.stones = [];
  const refreshedStones = generateStoneWave(room, false);
  room.activePlayer = 1 - room.activePlayer;
  room.turnId += 1;
  room.lastTurnAt = Date.now();
  room.timeLeft = Math.max(0, room.duration - Math.floor((Date.now() - room.startedAt) / 1000));
  broadcast(room, {
    type: 'turn_change', turnId: room.turnId, activePlayer: room.activePlayer,
    scores: scores(room), timeLeft: room.timeLeft, aliveStoneIds: aliveIds(room),
    refreshedStones,
  });
}
function processTurnEnd(client, msg) {
  const room = getRoomFor(client.ws);
  if (!room || !room.started || room.finished) return;
  const index = room.players.indexOf(client);
  if (index < 0 || index !== room.activePlayer || Number(msg.turnId) !== room.turnId) return;
  const pending = ensurePendingTurn(room);
  if (pending.shooterDone) return;
  pending.shooterDone = true;
  pending.brokenStoneIds = Array.isArray(msg.brokenStoneIds) ? msg.brokenStoneIds.slice(0, 100) : [];
  if (pending.receiverDone) completeTurn(room);
}
function processTurnSettled(client, msg) {
  const room = getRoomFor(client.ws);
  if (!room || !room.started || room.finished || Number(msg.turnId) !== room.turnId) return;
  const index = room.players.indexOf(client);
  if (index < 0 || index !== 1 - room.activePlayer) return;
  const pending = ensurePendingTurn(room);
  if (pending.receiverDone) return;
  pending.receiverDone = true;
  if (pending.shooterDone) completeTurn(room);
}

function relayToOpponent(client, msg, typeOverride = null) {
  const room = getRoomFor(client.ws);
  if (!room || !room.started || room.finished) return;
  const index = room.players.indexOf(client);
  if (index < 0) return;
  const opponent = room.players[1 - index];
  if (!opponent) return;
  const payload = { ...msg, type: typeOverride || msg.type, playerIndex: index };
  delete payload.profile;
  delete payload.loadout;
  send(opponent.ws, payload);
}
function handleRematch(client) {
  const room = getRoomFor(client.ws);
  if (!room || !room.finished) return sendError(client.ws, 'Rövanş için maçın bitmiş olması gerekiyor.');
  client.rematch = true;
  const opponent = room.players.find(p => p && p !== client);
  send(client.ws, { type: 'rematch_waiting' });
  if (!opponent) return;
  send(opponent.ws, { type: 'rematch_requested' });
  if (opponent.rematch) {
    const a = room.players[0], b = room.players[1];
    room.finished = false; room.started = false;
    room.players = [a, b]; room.duration = normalizeDuration(a.duration || b.duration);
    a.rematch = false; b.rematch = false;
    startRoom(room);
  }
}
function handleMessage(ws, msg) {
  const client = clients.get(ws);
  if (!client || !msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
  switch (msg.type) {
    case 'ping': send(ws, { type: 'pong', t: Number(msg.t) || Date.now() }); break;
    case 'quick_match': {
      const profile = safeProfile(msg.profile || {}, msg.name || 'Oyuncu');
      client.profile = profile; client.loadout = safeLoadout(msg.loadout || {}, profile);
      client.duration = normalizeDuration(msg.duration);
      joinQuickMatch(client); break;
    }
    case 'create_room': {
      const profile = safeProfile(msg.profile || {}, msg.name || 'Oyuncu');
      client.profile = profile; client.loadout = safeLoadout(msg.loadout || {}, profile);
      client.duration = normalizeDuration(msg.duration);
      createPrivateRoom(client); break;
    }
    case 'join_room': {
      const profile = safeProfile(msg.profile || {}, msg.name || 'Oyuncu');
      client.profile = profile; client.loadout = safeLoadout(msg.loadout || {}, profile);
      client.duration = normalizeDuration(msg.duration);
      joinPrivateRoom(client, msg.code || msg.roomCode); break;
    }
    case 'leave_match': clearClientRoom(client, true); send(ws, { type: 'queue_left' }); presence(); break;
    case 'turn_end': processTurnEnd(client, msg); break;
    case 'turn_settled': processTurnSettled(client, msg); break;
    case 'aim':
    case 'shoot':
    case 'prank':
    case 'prank_pie': case 'prank_gun': case 'prank_glove': case 'prank_horn': case 'prank_slap': case 'prank_coffee':
    case 'rtc_offer': case 'rtc_answer': case 'rtc_ice':
    case 'voice_state': case 'speech_text':
      relayToOpponent(client, msg); break;
    case 'rematch': handleRematch(client); break;
    default: break;
  }
}

wss.on('connection', (ws) => {
  const client = { ws, id: crypto.randomUUID(), profile: safeProfile({}, 'Oyuncu'), loadout: safeLoadout({}, safeProfile({}, 'Oyuncu')), roomCode: null, rematch: false, micActive: false, duration: 120 };
  clients.set(ws, client);
  onlineCounter++;
  send(ws, { type: 'welcome', peerId: client.id, onlineCount: clients.size, queueCount: queue.length });
  presence();
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    handleMessage(ws, msg);
  });
  ws.on('close', () => {
    clearClientRoom(client, true);
    clients.delete(ws);
    presence();
  });
  ws.on('error', () => {});
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
wss.on('connection', ws => { ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; }); });

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Prism Breach multiplayer server listening on ${PORT}`);
});

function shutdown() {
  clearInterval(heartbeat);
  for (const room of rooms.values()) if (room.timer) clearInterval(room.timer);
  for (const ws of wss.clients) ws.close(1001, 'Server shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
