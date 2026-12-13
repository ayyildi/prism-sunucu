import express from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

// =====================================================================
// AI TRAINING ("ANTRENMAN (AI)") İLE 1:1 AYNI ARENA & KURAL SABİTLERİ
// =====================================================================
const FAIR_MATCH_STATS = Object.freeze({
  orbs: 10,
  baseDmg: 1,
  ballSpeed: 1.0,
  fireIntervalMs: 110,
});

const ARENA = Object.freeze({
  COLS: 8,
  CELL: 1.05,
  ARENA_W: 8 * 1.05, // 8.4
  ARENA_D: 12.0,
  HALF_W: (8 * 1.05) / 2, // 4.2
  HALF_D: 6.0,
  RC: 6.0 / 1.05 - 0.5, // 5.214285714285714 (bumper & merkez satırı)
});

const VALID_DURATIONS = new Set([60, 120, 300]);
const DEFAULT_DURATION = 120;
const PRANK_KINDS = ['pie', 'gun', 'glove', 'horn', 'slap', 'coffee'];
const CHARACTER_IDS = ['robot', 'pirate', 'chef', 'knight', 'ninja'];

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function sanitizeText(raw, maxLen = 24, fallback = '') {
  const cleaned = String(raw || '')
    .replace(/[\u0000-\u001F\u007F<>"]/g, '')
    .trim()
    .slice(0, maxLen);
  return cleaned || fallback;
}

function sanitizeAvatar(raw, fallback = '🎯') {
  const cleaned = String(raw || '')
    .replace(/[\u0000-\u001F\u007F<>"]/g, '')
    .trim()
    .slice(0, 8);
  return cleaned || fallback;
}

function sanitizeRoomCode(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

function sanitizeLoadout(raw = {}, fallbackName = 'Oyuncu') {
  const profile = raw.profile && typeof raw.profile === 'object' ? raw.profile : {};
  const loadout = raw.loadout && typeof raw.loadout === 'object' ? raw.loadout : {};
  const name = sanitizeText(raw.name || profile.name || loadout.name, 18, fallbackName);
  const avatar = sanitizeAvatar(profile.avatar || loadout.avatar, '🎯');
  const cannonId = sanitizeText(loadout.cannonId, 32, 'classic');
  const cookieId = loadout.cookieId ? sanitizeText(loadout.cookieId, 32, '') : null;
  const refereeId = sanitizeText(loadout.refereeId, 32, 'classic');
  const rawChar = sanitizeText(loadout.characterId, 16, 'robot');
  const characterId = CHARACTER_IDS.includes(rawChar) ? rawChar : 'robot';
  return {
    name,
    profile: { name, avatar },
    loadout: {
      name,
      avatar,
      cannonId,
      cookieId,
      characterId,
      refereeId,
      micActive: Boolean(loadout.micActive),
    },
  };
}

function normalizeDuration(sec) {
  const n = Number(sec);
  return VALID_DURATIONS.has(n) ? n : DEFAULT_DURATION;
}

function gridToWorld(col, row) {
  return {
    x: -ARENA.HALF_W + (col + 0.5) * ARENA.CELL,
    z: -ARENA.HALF_D + (row + 0.5) * ARENA.CELL,
  };
}

const BUMPERS = [
  gridToWorld(0, ARENA.RC),
  gridToWorld(ARENA.COLS - 1, ARENA.RC),
];

function getStonePoints(stone) {
  if (typeof stone.points === 'number') return stone.points;
  if (stone.isBonusStone) return 25;
  if (stone.type === 'tnt' || stone.type === 'laser') return 15;
  if (stone.type === 'ice') return 12;
  return 10;
}

// Yapay zeka eğitim sahasındaki spawnVersusStoneWave ile 1:1 birebir simetrik taş üreteci
function generateVersusStoneWave(room, isInitial = false) {
  const baseStoneHp = Math.max(3, Math.round(FAIR_MATCH_STATS.baseDmg * 3.1)); // 3
  const minStoneHp = Math.max(2, Math.round(FAIR_MATCH_STATS.baseDmg * 1.8)); // 2
  const added = [];

  const isFree = (pos) =>
    !BUMPERS.some((ob) => Math.hypot(ob.x - pos.x, ob.z - pos.z) < 0.9) &&
    !room.stones.some((st) => st.hp > 0 && Math.hypot(st.x - pos.x, st.z - pos.z) < 0.9);

  for (const k of [-2, -1, 0]) {
    const rowIdx = ARENA.RC + k;
    const mRow = 2 * ARENA.RC - rowIdx;
    const isEdgeRow = k === -2;

    for (let c = 0; c < ARENA.COLS; c++) {
      const mc = ARENA.COLS - 1 - c;
      if (k === 0 && c >= mc) continue;

      const pos = gridToWorld(c, rowIdx);
      const mPos = gridToWorld(mc, mRow);
      if (!isFree(pos) || !isFree(mPos)) continue;

      const skipChance = isInitial ? (isEdgeRow ? 0.3 : 0.16) : 0.38;
      if (Math.random() < skipChance) continue;

      const roll = Math.random();
      let type = 'normal';
      let isBonusStone = false;
      if (roll < 0.12) {
        isBonusStone = true;
      } else if (roll < 0.19) {
        type = 'tnt';
      } else if (roll < 0.25) {
        type = 'laser';
      } else if (roll < 0.33) {
        type = 'ice';
      }

      const mult = isBonusStone ? 1.35 : type === 'tnt' ? 0.85 : type === 'ice' ? 0.88 : 1.0;
      const hp = Math.max(minStoneHp, Math.round(baseStoneHp * mult * (0.78 + Math.random() * 0.44)));
      const points = getStonePoints({ type, isBonusStone });

      const s1 = {
        id: `s_${room.nextStoneSeq++}`,
        col: c,
        row: rowIdx,
        x: pos.x,
        z: pos.z,
        type,
        isBonusStone,
        hp,
        maxHp: hp,
        points,
      };
      const s2 = {
        id: `s_${room.nextStoneSeq++}`,
        col: mc,
        row: mRow,
        x: mPos.x,
        z: mPos.z,
        type,
        isBonusStone,
        hp,
        maxHp: hp,
        points,
      };
      room.stones.push(s1, s2);
      added.push(s1, s2);
    }
  }

  return added;
}

function projectStoneForPlayer(st, playerIndex) {
  const isP1 = playerIndex === 1;
  const col = isP1 ? ARENA.COLS - 1 - st.col : st.col;
  const row = isP1 ? 2 * ARENA.RC - st.row : st.row;
  const x = isP1 ? -st.x : st.x;
  const z = isP1 ? -st.z : st.z;
  return {
    id: st.id,
    col,
    row,
    nx: x / ARENA.HALF_W,
    nz: z / ARENA.HALF_D,
    type: st.type,
    isBonusStone: st.isBonusStone,
    hp: st.hp,
    maxHp: st.maxHp,
    points: st.points,
  };
}

// =====================================================================
// EXPRESS HTTP + WEBSOCKET SERVER
// =====================================================================
const app = express();
app.disable('x-powered-by');

const publicDir = path.join(__dirname, 'public');
const distDir = path.join(__dirname, 'dist');
const distIndexPath = path.join(distDir, 'index.html');
const rootIndexPath = path.join(__dirname, 'index.html');

const useDist = process.env.NODE_ENV === 'production' && fs.existsSync(distIndexPath);

if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir, { index: false }));
}
if (useDist) {
  app.use(express.static(distDir, { index: false }));
}

const peers = new Map(); // peerId -> peer
const quickQueue = []; // array of peerId
const rooms = new Map(); // roomCode -> room

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    onlineCount: peers.size,
    queueCount: quickQueue.length,
    roomsCount: rooms.size,
  });
});

app.get('*', (_req, res) => {
  const target = useDist ? distIndexPath : rootIndexPath;
  res.sendFile(target);
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 128 * 1024 });

function sendJson(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Bağlantı kapanırken oluşan hataları yoksay
  }
}

function broadcastPresence() {
  const msg = {
    type: 'presence',
    onlineCount: peers.size,
    queueCount: quickQueue.length,
  };
  for (const peer of peers.values()) {
    sendJson(peer.ws, msg);
  }
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 30; attempt++) {
    let code = '';
    for (let i = 0; i < 4; i++) {
      code += chars[crypto.randomInt(0, chars.length)];
    }
    if (!rooms.has(code)) return code;
  }
  return crypto.randomBytes(2).toString('hex').toUpperCase();
}

function makeCooldownMap() {
  return Object.fromEntries(PRANK_KINDS.map((k) => [k, 0]));
}

function removeFromQueue(peerId) {
  const idx = quickQueue.indexOf(peerId);
  if (idx !== -1) {
    quickQueue.splice(idx, 1);
    return true;
  }
  return false;
}

function clearRoomTimers(room) {
  if (room.timerInterval) {
    clearInterval(room.timerInterval);
    room.timerInterval = null;
  }
  if (room.shotSafetyTimer) {
    clearTimeout(room.shotSafetyTimer);
    room.shotSafetyTimer = null;
  }
}

function destroyRoom(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;
  clearRoomTimers(room);
  for (const pid of room.playerIds) {
    const p = peers.get(pid);
    if (p && p.roomCode === roomCode) {
      p.roomCode = null;
      p.playerIndex = -1;
    }
  }
  rooms.delete(roomCode);
}

function getRoomPeer(room, idx) {
  const pid = room.playerIds[idx];
  return pid ? peers.get(pid) || null : null;
}

function sendToRoom(room, payloadBuilder) {
  for (let idx = 0; idx < 2; idx++) {
    const p = getRoomPeer(room, idx);
    if (!p) continue;
    const msg = typeof payloadBuilder === 'function' ? payloadBuilder(idx, p) : payloadBuilder;
    if (msg) sendJson(p.ws, msg);
  }
}

function startRoomMatch(room) {
  clearRoomTimers(room);
  room.status = 'playing';
  room.turnId = 1;
  room.activePlayer = 0;
  room.shotInFlight = false;
  room.turnEndProcessedTurnId = 0;
  room.completedTurns = [0, 0];
  room.isFinalEqualizingTurn = false;
  room.scores = [0, 0];
  room.stoneCounts = [0, 0];
  room.timeLeft = room.duration;
  room.prankUsedThisTurn = [false, false];
  room.prankCooldowns = [makeCooldownMap(), makeCooldownMap()];
  room.rematchRequests = [false, false];
  room.stones = [];
  room.nextStoneSeq = 1;

  generateVersusStoneWave(room, true);

  const p0 = getRoomPeer(room, 0);
  const p1 = getRoomPeer(room, 1);
  if (!p0 || !p1) return;

  const profiles = [p0.profile, p1.profile];
  const players = [p0.loadout, p1.loadout];

  sendToRoom(room, (idx) => ({
    type: 'match_start',
    roomCode: room.code,
    code: room.code,
    playerIndex: idx,
    activePlayer: room.activePlayer,
    turnId: room.turnId,
    duration: room.duration,
    rules: { ...FAIR_MATCH_STATS },
    profiles,
    players,
    opponent: players[1 - idx],
    scores: [...room.scores],
    stoneCounts: [...room.stoneCounts],
    stones: room.stones.map((st) => projectStoneForPlayer(st, idx)),
  }));

  room.timerInterval = setInterval(() => {
    if (room.status !== 'playing') return;
    room.timeLeft = Math.max(0, room.timeLeft - 1);
    sendToRoom(room, { type: 'timer_sync', timeLeft: room.timeLeft });

    if (room.timeLeft <= 0) {
      if (room.shotInFlight) return;
      // İki oyuncu da eşit sayıda atış tamamladıysa maçı bitir; P0 fazlaysa P1'e son eşitleme atışı ver
      if (room.completedTurns[0] > room.completedTurns[1] && !room.isFinalEqualizingTurn) {
        grantEqualizingTurn(room);
      } else {
        finishRoomMatch(room, 'time');
      }
    }
  }, 1000);
}

function grantEqualizingTurn(room) {
  if (room.status !== 'playing') return;
  room.activePlayer = 1;
  room.isFinalEqualizingTurn = true;
  room.turnId += 1;
  room.shotInFlight = false;
  room.prankUsedThisTurn = [false, false];
  for (const k of PRANK_KINDS) {
    room.prankCooldowns[1][k] = Math.max(0, (room.prankCooldowns[1][k] || 0) - 1);
  }
  const aliveIds = room.stones.map((s) => s.id);
  sendToRoom(room, (idx) => ({
    type: 'turn_change',
    turnId: room.turnId,
    activePlayer: room.activePlayer,
    scores: [...room.scores],
    stoneCounts: [...room.stoneCounts],
    timeLeft: room.timeLeft,
    isFinalEqualizingTurn: true,
    aliveStoneIds: aliveIds,
    stones: room.stones.map((st) => projectStoneForPlayer(st, idx)),
    refreshedStones: [],
    waveSpawned: false,
  }));
}

function finishRoomMatch(room, reason = 'time', forcedWinner = null) {
  if (!room || room.status === 'finished') return;
  room.status = 'finished';
  clearRoomTimers(room);

  let winner = forcedWinner;
  if (winner === null) {
    if (room.scores[0] > room.scores[1]) winner = 0;
    else if (room.scores[1] > room.scores[0]) winner = 1;
    else winner = 'draw';
  }

  sendToRoom(room, {
    type: 'match_over',
    winner,
    reason,
    scores: [...room.scores],
    stoneCounts: [...room.stoneCounts],
  });
}

function advanceRoomTurn(room, msg = {}, pIdx) {
  if (!room || room.status !== 'playing') return;
  if (room.activePlayer !== pIdx) return;
  const reqTurnId = typeof msg.turnId === 'number' ? msg.turnId : room.turnId;
  if (reqTurnId !== room.turnId || room.turnEndProcessedTurnId === room.turnId) return;

  room.turnEndProcessedTurnId = room.turnId;
  room.shotInFlight = false;
  if (room.shotSafetyTimer) {
    clearTimeout(room.shotSafetyTimer);
    room.shotSafetyTimer = null;
  }

  // Kırılan taşları otorite olarak doğrula ve puanla
  const brokenIds = Array.isArray(msg.brokenStoneIds)
    ? new Set(msg.brokenStoneIds.map((id) => String(id)))
    : new Set();

  let brokeBonus = false;
  const nextStones = [];
  for (const st of room.stones) {
    if (brokenIds.has(String(st.id))) {
      room.scores[pIdx] += getStonePoints(st);
      room.stoneCounts[pIdx] += st.isBonusStone ? 2 : 1;
      if (st.isBonusStone) brokeBonus = true;
    } else {
      nextStones.push(st);
    }
  }
  room.stones = nextStones;

  if (brokeBonus) {
    for (const k of PRANK_KINDS) room.prankCooldowns[pIdx][k] = 0;
  }

  // Kırılmayan ama hasar alan taşların canını aktif atıcıdan güncelle
  if (Array.isArray(msg.stoneStates)) {
    const byId = new Map(room.stones.map((st) => [String(st.id), st]));
    for (const entry of msg.stoneStates) {
      if (!entry || entry.id === undefined || entry.id === null) continue;
      const st = byId.get(String(entry.id));
      if (!st) continue;
      const hp = Math.round(Number(entry.hp));
      if (Number.isFinite(hp) && hp >= 1) {
        st.hp = clamp(hp, 1, st.maxHp);
      }
    }
  }

  room.completedTurns[pIdx] += 1;

  // Süre dolmuş veya son eşitleme atışı tamamlanmışsa maçı bitir
  if (room.isFinalEqualizingTurn) {
    finishRoomMatch(room, 'time');
    return;
  }

  if (room.timeLeft <= 0) {
    if (room.completedTurns[0] > room.completedTurns[1]) {
      grantEqualizingTurn(room);
    } else {
      finishRoomMatch(room, 'time');
    }
    return;
  }

  // AI Training ile 1:1 aynı: canlı taş sayısı 12'nin altına düştüyse turlar arasında yeni simetrik dalga üret
  let newWave = [];
  if (room.stones.length < 12) {
    newWave = generateVersusStoneWave(room, false);
  }
  const waveSpawned = newWave.length > 0;

  room.activePlayer = 1 - room.activePlayer;
  room.turnId += 1;
  room.prankUsedThisTurn = [false, false];
  const nextActive = room.activePlayer;
  for (const k of PRANK_KINDS) {
    room.prankCooldowns[nextActive][k] = Math.max(0, (room.prankCooldowns[nextActive][k] || 0) - 1);
  }

  const aliveIds = room.stones.map((s) => s.id);
  sendToRoom(room, (idx) => ({
    type: 'turn_change',
    turnId: room.turnId,
    activePlayer: room.activePlayer,
    scores: [...room.scores],
    stoneCounts: [...room.stoneCounts],
    timeLeft: room.timeLeft,
    isFinalEqualizingTurn: false,
    aliveStoneIds: aliveIds,
    stones: room.stones.map((st) => projectStoneForPlayer(st, idx)),
    refreshedStones: newWave.map((st) => projectStoneForPlayer(st, idx)),
    waveSpawned,
  }));
}

function handlePeerLeave(peer, reason = 'opponent_left') {
  const removedFromQueue = removeFromQueue(peer.id);
  if (removedFromQueue) {
    sendJson(peer.ws, { type: 'queue_left' });
  }

  if (peer.roomCode) {
    const code = peer.roomCode;
    const room = rooms.get(code);
    if (room) {
      const idx = room.playerIds.indexOf(peer.id);
      if (room.status === 'waiting') {
        destroyRoom(code);
      } else if (room.status === 'playing' && idx !== -1) {
        const oppIdx = 1 - idx;
        finishRoomMatch(room, reason, oppIdx);
        destroyRoom(code);
      } else {
        const opp = idx !== -1 ? getRoomPeer(room, 1 - idx) : null;
        if (opp) {
          sendJson(opp.ws, { type: 'room_error', message: 'Rakip odadan ayrıldı.' });
        }
        destroyRoom(code);
      }
    }
    peer.roomCode = null;
    peer.playerIndex = -1;
  }

  broadcastPresence();
}

wss.on('connection', (ws) => {
  const peerId = crypto.randomUUID();
  const peer = {
    id: peerId,
    ws,
    alive: true,
    name: 'Oyuncu',
    profile: { name: 'Oyuncu', avatar: '🎯' },
    loadout: { name: 'Oyuncu', avatar: '🎯', cannonId: 'classic', cookieId: null, characterId: 'robot', refereeId: 'classic', micActive: false },
    roomCode: null,
    playerIndex: -1,
    durationPref: DEFAULT_DURATION,
  };
  peers.set(peerId, peer);

  sendJson(ws, {
    type: 'welcome',
    peerId,
    onlineCount: peers.size,
    queueCount: quickQueue.length,
  });
  broadcastPresence();

  ws.on('pong', () => {
    peer.alive = true;
  });

  ws.on('message', (rawBuf) => {
    let msg;
    try {
      msg = JSON.parse(rawBuf.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const type = String(msg.type || '');

    switch (type) {
      case 'ping':
        sendJson(ws, { type: 'pong', t: typeof msg.t === 'number' ? msg.t : Date.now() });
        break;

      case 'quick_match': {
        handlePeerLeave(peer, 'opponent_left');
        const info = sanitizeLoadout(msg, 'Oyuncu');
        peer.name = info.name;
        peer.profile = info.profile;
        peer.loadout = info.loadout;
        peer.durationPref = normalizeDuration(msg.duration);

        // Sırada bekleyen başka geçerli oyuncu bul
        let opp = null;
        while (quickQueue.length > 0) {
          const candId = quickQueue.shift();
          if (candId === peer.id) continue;
          const cand = peers.get(candId);
          if (cand && cand.ws.readyState === WebSocket.OPEN && !cand.roomCode) {
            opp = cand;
            break;
          }
        }

        if (opp) {
          const code = generateRoomCode();
          const room = {
            code,
            status: 'playing',
            duration: opp.durationPref || peer.durationPref || DEFAULT_DURATION,
            playerIds: [opp.id, peer.id],
            turnId: 1,
            activePlayer: 0,
            shotInFlight: false,
            turnEndProcessedTurnId: 0,
            completedTurns: [0, 0],
            isFinalEqualizingTurn: false,
            scores: [0, 0],
            stoneCounts: [0, 0],
            timeLeft: opp.durationPref || DEFAULT_DURATION,
            prankUsedThisTurn: [false, false],
            prankCooldowns: [makeCooldownMap(), makeCooldownMap()],
            rematchRequests: [false, false],
            stones: [],
            nextStoneSeq: 1,
            timerInterval: null,
            shotSafetyTimer: null,
          };
          rooms.set(code, room);
          opp.roomCode = code;
          opp.playerIndex = 0;
          peer.roomCode = code;
          peer.playerIndex = 1;
          startRoomMatch(room);
        } else {
          quickQueue.push(peer.id);
          sendJson(ws, { type: 'queue_joined' });
        }
        broadcastPresence();
        break;
      }

      case 'create_room': {
        handlePeerLeave(peer, 'opponent_left');
        const info = sanitizeLoadout(msg, 'Oda Kurucu');
        peer.name = info.name;
        peer.profile = info.profile;
        peer.loadout = info.loadout;
        const duration = normalizeDuration(msg.duration);

        const code = generateRoomCode();
        const room = {
          code,
          status: 'waiting',
          duration,
          playerIds: [peer.id, null],
          turnId: 1,
          activePlayer: 0,
          shotInFlight: false,
          turnEndProcessedTurnId: 0,
          completedTurns: [0, 0],
          isFinalEqualizingTurn: false,
          scores: [0, 0],
          stoneCounts: [0, 0],
          timeLeft: duration,
          prankUsedThisTurn: [false, false],
          prankCooldowns: [makeCooldownMap(), makeCooldownMap()],
          rematchRequests: [false, false],
          stones: [],
          nextStoneSeq: 1,
          timerInterval: null,
          shotSafetyTimer: null,
        };
        rooms.set(code, room);
        peer.roomCode = code;
        peer.playerIndex = 0;

        sendJson(ws, { type: 'room_created', code, roomCode: code });
        broadcastPresence();
        break;
      }

      case 'join_room': {
        const code = sanitizeRoomCode(msg.code || msg.roomCode);
        if (code.length < 4) {
          sendJson(ws, { type: 'room_error', message: 'Lütfen geçerli 4 haneli oda kodunu gir!' });
          break;
        }
        const room = rooms.get(code);
        if (!room || room.status !== 'waiting' || room.playerIds[1] !== null) {
          sendJson(ws, { type: 'room_error', message: 'Oda bulunamadı veya dolu!' });
          break;
        }
        if (room.playerIds[0] === peer.id) {
          sendJson(ws, { type: 'room_error', message: 'Zaten bu odadasın!' });
          break;
        }

        handlePeerLeave(peer, 'opponent_left');
        const info = sanitizeLoadout(msg, 'Misafir');
        peer.name = info.name;
        peer.profile = info.profile;
        peer.loadout = info.loadout;

        room.playerIds[1] = peer.id;
        peer.roomCode = code;
        peer.playerIndex = 1;
        startRoomMatch(room);
        broadcastPresence();
        break;
      }

      case 'leave_match':
        handlePeerLeave(peer, 'opponent_left');
        break;

      case 'aim': {
        const room = peer.roomCode ? rooms.get(peer.roomCode) : null;
        if (!room || room.status !== 'playing') break;
        const pIdx = peer.playerIndex;
        if (pIdx !== 0 && pIdx !== 1) break;
        if (room.activePlayer !== pIdx) break;
        const opp = getRoomPeer(room, 1 - pIdx);
        if (!opp) break;
        const x = typeof msg.x === 'number' && Number.isFinite(msg.x) ? clamp(msg.x, -ARENA.HALF_W + 0.65, ARENA.HALF_W - 0.65) : 0;
        const angle = typeof msg.angle === 'number' && Number.isFinite(msg.angle) ? msg.angle : -Math.PI / 2;
        sendJson(opp.ws, {
          type: 'aim',
          playerIndex: pIdx,
          x,
          angle,
          dragging: Boolean(msg.dragging),
        });
        break;
      }

      case 'shoot': {
        const room = peer.roomCode ? rooms.get(peer.roomCode) : null;
        if (!room || room.status !== 'playing') break;
        const pIdx = peer.playerIndex;
        if (pIdx !== 0 && pIdx !== 1) break;
        if (room.activePlayer !== pIdx || room.shotInFlight) break;
        if (typeof msg.turnId === 'number' && msg.turnId !== room.turnId) break;

        room.shotInFlight = true;
        const shotTurnId = room.turnId;
        if (room.shotSafetyTimer) clearTimeout(room.shotSafetyTimer);
        room.shotSafetyTimer = setTimeout(() => {
          if (room.status === 'playing' && room.turnId === shotTurnId && room.shotInFlight) {
            advanceRoomTurn(room, { turnId: shotTurnId, brokenStoneIds: [] }, pIdx);
          }
        }, 22000);

        const opp = getRoomPeer(room, 1 - pIdx);
        if (!opp) break;

        const x = typeof msg.x === 'number' && Number.isFinite(msg.x) ? clamp(msg.x, -ARENA.HALF_W + 0.65, ARENA.HALF_W - 0.65) : 0;
        const angle = typeof msg.angle === 'number' && Number.isFinite(msg.angle) ? msg.angle : -Math.PI / 2;
        const vx = typeof msg.vx === 'number' && Number.isFinite(msg.vx) ? msg.vx : Math.cos(angle) * 15.8;
        const vz = typeof msg.vz === 'number' && Number.isFinite(msg.vz) ? msg.vz : Math.sin(angle) * 15.8;
        const orbs = Array.isArray(msg.orbs)
          ? msg.orbs.slice(0, FAIR_MATCH_STATS.orbs).map((o) => sanitizeText(o, 20, 'normal'))
          : Array.from({ length: FAIR_MATCH_STATS.orbs }, () => 'normal');

        sendJson(opp.ws, {
          type: 'shoot',
          playerIndex: pIdx,
          turnId: room.turnId,
          x,
          angle,
          vx,
          vz,
          power: 1,
          orbs,
        });
        break;
      }

      case 'turn_end': {
        const room = peer.roomCode ? rooms.get(peer.roomCode) : null;
        if (!room || room.status !== 'playing') break;
        const pIdx = peer.playerIndex;
        if (pIdx !== 0 && pIdx !== 1) break;
        advanceRoomTurn(room, msg, pIdx);
        break;
      }

      case 'rematch': {
        const room = peer.roomCode ? rooms.get(peer.roomCode) : null;
        if (!room || room.status !== 'finished') break;
        const pIdx = peer.playerIndex;
        if (pIdx !== 0 && pIdx !== 1) break;
        if (room.rematchRequests[pIdx]) break;
        room.rematchRequests[pIdx] = true;

        const opp = getRoomPeer(room, 1 - pIdx);
        if (room.rematchRequests[0] && room.rematchRequests[1]) {
          startRoomMatch(room);
        } else if (opp) {
          sendJson(opp.ws, { type: 'rematch_requested' });
        }
        break;
      }

      case 'voice_state': {
        const room = peer.roomCode ? rooms.get(peer.roomCode) : null;
        if (!room) break;
        const opp = getRoomPeer(room, 1 - peer.playerIndex);
        if (opp) {
          sendJson(opp.ws, {
            type: 'opp_voice_state',
            active: Boolean(msg.active),
            speaking: Boolean(msg.speaking),
          });
        }
        break;
      }

      case 'speech_text': {
        const room = peer.roomCode ? rooms.get(peer.roomCode) : null;
        if (!room) break;
        const opp = getRoomPeer(room, 1 - peer.playerIndex);
        const text = sanitizeText(msg.text, 90, '');
        if (opp && text) {
          sendJson(opp.ws, {
            type: 'opp_speech',
            sender: peer.name,
            text,
          });
        }
        break;
      }

      case 'rtc_offer':
      case 'rtc_answer':
      case 'rtc_ice': {
        const room = peer.roomCode ? rooms.get(peer.roomCode) : null;
        if (!room || !msg.payload) break;
        const opp = getRoomPeer(room, 1 - peer.playerIndex);
        if (opp) {
          sendJson(opp.ws, { type, payload: msg.payload });
        }
        break;
      }

      default: {
        // Şaka paketleri: prank veya prank_<kind>
        if (type === 'prank' || type.startsWith('prank_')) {
          const room = peer.roomCode ? rooms.get(peer.roomCode) : null;
          if (!room || room.status !== 'playing') break;
          const pIdx = peer.playerIndex;
          if (pIdx !== 0 && pIdx !== 1) break;

          const kind = type.startsWith('prank_')
            ? type.slice(6)
            : String(msg.kind || msg.prank || '').replace(/^prank_/, '');
          if (!PRANK_KINDS.includes(kind)) break;

          if (room.prankUsedThisTurn[pIdx]) {
            sendJson(ws, {
              type: 'prank_cooldown',
              message: '⏳ Bu turda zaten bir şaka kullandın!',
            });
            break;
          }
          const cd = room.prankCooldowns[pIdx][kind] || 0;
          if (cd > 0) {
            sendJson(ws, {
              type: 'prank_cooldown',
              cooldown: cd,
              message: `⏳ Bu şaka ${cd} tur bekleme süresinde!`,
            });
            break;
          }

          room.prankCooldowns[pIdx][kind] = 2;
          room.prankUsedThisTurn[pIdx] = true;
          const opp = getRoomPeer(room, 1 - pIdx);
          if (opp) {
            sendJson(opp.ws, {
              type: 'prank',
              playerIndex: pIdx,
              kind,
              prank: kind,
            });
          }
        }
        break;
      }
    }
  });

  ws.on('close', () => {
    peers.delete(peerId);
    handlePeerLeave(peer, 'disconnect');
  });

  ws.on('error', () => {
    peers.delete(peerId);
    handlePeerLeave(peer, 'disconnect');
  });
});

// WebSocket canlılık taraması (25 saniyede bir)
const heartbeatTimer = setInterval(() => {
  for (const [peerId, peer] of peers.entries()) {
    if (!peer.alive) {
      peers.delete(peerId);
      handlePeerLeave(peer, 'disconnect');
      try {
        peer.ws.terminate();
      } catch {
        // yoksay
      }
      continue;
    }
    peer.alive = false;
    try {
      peer.ws.ping();
    } catch {
      // yoksay
    }
  }
}, 25000);

wss.on('close', () => {
  clearInterval(heartbeatTimer);
});

server.listen(PORT, HOST, () => {
  console.log(`Prism Breach 3D server listening on http://${HOST}:${PORT}`);
});
