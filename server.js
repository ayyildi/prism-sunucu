const http = require('http');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3000;

const MATCH_RULES = {
  orbs: 10,
  baseDmg: 1,
  ballSpeedMultiplier: 1.0, // Ham hız değil, sadece orijinal hızın çarpanı
  fireIntervalMs: 55,       // Eski seri atış ritmi
  turnTimeSec: 20,
  shotTimeoutSec: 15,
  matchDurationSec: 120,
  prankCooldownMs: 10000
};

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Prizma Ihlali 3D Server OK');
});

const wss = new WebSocket.Server({ server });

const rooms = new Map();
let quickMatchQueue = [];

function safeSend(ws, data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function broadcast(room, data) {
  room.players.forEach((p) => safeSend(p.ws, data));
}

function sanitizeProfile(raw, fallbackName = 'Oyuncu') {
  const safe = { name: fallbackName, avatar: '' };
  if (!raw || typeof raw !== 'object') return safe;

  if (typeof raw.name === 'string') {
    const cleaned = raw.name.replace(/[<>]/g, '').trim().slice(0, 18);
    if (cleaned.length >= 2) safe.name = cleaned;
  }

  if (typeof raw.avatar === 'string') {
    const trimmed = raw.avatar.trim();
    if (
      (trimmed.startsWith('data:image/') && trimmed.length <= 25000) ||
      trimmed.length <= 16
    ) {
      safe.avatar = trimmed;
    }
  }

  return safe;
}

function generateRoomCode() {
  let code;
  do {
    code = String(Math.floor(1000 + Math.random() * 9000));
  } while (rooms.has(code));
  return code;
}

function generateSymmetricStones(roundNumber = 1) {
  const stones = [];
  let idCounter = 1;

  const slots = [
    { nx: -0.62, nz: -0.58 },
    { nx: -0.18, nz: -0.62 },
    { nx:  0.34, nz: -0.54 },
    { nx: -0.52, nz: -0.26 },
    { nx:  0.00, nz: -0.32 },
    { nx:  0.54, nz: -0.24 },
    { nx: -0.22, nz: -0.10 }
  ];

  const jitterX = (Math.random() - 0.5) * 0.08;
  const jitterZ = (Math.random() - 0.5) * 0.06;
  const baseHp = 4 + Math.min((roundNumber - 1) * 2, 10);

  slots.forEach((slot, idx) => {
    let type = 'normal';
    let hp = baseHp + (idx % 3) * 2;
    let points = 10;

    if (idx === 4) {
      type = 'tnt';
      hp = Math.max(3, Math.floor(baseHp * 0.75));
      points = 25;
    } else if (idx === 1) {
      type = 'bonus';
      hp = baseHp + 2;
      points = 20;
    }

    const nx = Math.max(-0.82, Math.min(0.82, Number((slot.nx + jitterX).toFixed(3))));
    const nz = Math.max(-0.78, Math.min(-0.08, Number((slot.nz + jitterZ).toFixed(3))));

    const base = { hp, maxHp: hp, type, points, alive: true };
    stones.push({ id: `r${roundNumber}_s${idCounter++}`, nx, nz, ...base });
    stones.push({
      id: `r${roundNumber}_s${idCounter++}`,
      nx: Number((-nx).toFixed(3)),
      nz: Number((-nz).toFixed(3)),
      ...base
    });
  });

  return stones;
}

function serializeStones(stones) {
  return stones
    .filter((s) => s.alive && s.hp > 0)
    .map(({ id, nx, nz, hp, maxHp, type, points }) => ({
      id, nx, nz, hp, maxHp, type, points
    }));
}

function clearRoomTimers(room) {
  if (room.turnTimer) {
    clearTimeout(room.turnTimer);
    room.turnTimer = null;
  }
  if (room.matchTimer) {
    clearTimeout(room.matchTimer);
    room.matchTimer = null;
  }
}

function cleanupRoom(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;
  clearRoomTimers(room);
  room.players.forEach((p) => {
    if (p.ws) {
      p.ws.roomCode = null;
      p.ws.playerIndex = null;
    }
  });
  rooms.delete(roomCode);
}

// Oyuncu çıkınca (buton ya da bağlantı kopması) rakip hükmen kazanır
function leaveRoom(ws) {
  removeFromQueue(ws);
  const room = ws.roomCode ? rooms.get(ws.roomCode) : null;
  if (!room) return;
  const idx = room.players.findIndex((p) => p.ws === ws);
  const opponent = room.players[1 - idx];
  if (opponent && room.started && !room.finished) {
    safeSend(opponent.ws, {
      type: 'match_over',
      reason: 'opponent_left',
      scores: room.scores,
      turnsTaken: room.turnsTaken,
      profiles: room.players.map((p) => p.profile),
      winner: 1 - idx
    });
  }
  cleanupRoom(room.code);
}

function startTurnTimer(room, durationMs, timeoutReason) {
  if (room.turnTimer) clearTimeout(room.turnTimer);
  room.turnTimer = setTimeout(() => {
    if (!rooms.has(room.code) || room.finished) return;
    advanceTurn(room, [], null, timeoutReason);
  }, durationMs);
}

function finishMatch(room, reason = 'equal_turns_complete') {
  if (room.finished) return;
  room.finished = true;
  clearRoomTimers(room);

  let winner = -1;
  if (room.scores[0] > room.scores[1]) winner = 0;
  else if (room.scores[1] > room.scores[0]) winner = 1;

  broadcast(room, {
    type: 'match_over',
    reason,
    scores: room.scores,
    turnsTaken: room.turnsTaken,
    profiles: room.players.map((p) => p.profile),
    winner
  });
}

function startMatch(room, startingPlayer = Math.floor(Math.random() * 2)) {
  clearRoomTimers(room);

  room.started = true;
  room.finished = false;
  room.timeExpired = false;
  room.boardRound = 1;
  room.turnId = 1;
  room.activePlayer = startingPlayer;
  room.turnState = 'aiming';
  room.scores = [0, 0];
  room.turnsTaken = [0, 0];
  room.stones = generateSymmetricStones(room.boardRound);
  room.rematchVotes = new Set();
  room.startedAt = Date.now();
  room.matchEndAt = room.startedAt + MATCH_RULES.matchDurationSec * 1000;

  const profiles = room.players.map((p) => p.profile);
  const currentStones = serializeStones(room.stones);

  room.players.forEach((p, idx) => {
    p.lastAimAt = 0;
    p.lastPrankAt = 0;
    safeSend(p.ws, {
      type: 'match_start',
      roomCode: room.code,
      playerIndex: idx,
      activePlayer: room.activePlayer,
      turnId: room.turnId,
      rules: MATCH_RULES,
      profiles,
      scores: room.scores,
      turnsTaken: room.turnsTaken,
      stones: currentStones,
      remainingSec: MATCH_RULES.matchDurationSec,
      matchDurationSec: MATCH_RULES.matchDurationSec,
      serverNow: Date.now()
    });
  });

  room.matchTimer = setTimeout(() => {
    if (!rooms.has(room.code) || room.finished) return;
    room.timeExpired = true;
    broadcast(room, {
      type: 'time_expired',
      turnsTaken: room.turnsTaken,
      activePlayer: room.activePlayer,
      remainingSec: 0
    });
  }, MATCH_RULES.matchDurationSec * 1000);

  startTurnTimer(room, (MATCH_RULES.turnTimeSec + 2) * 1000, 'aim_timeout');
}

function advanceTurn(room, brokenStoneIds = [], stoneStates = null, reason = 'normal') {
  if (room.finished) return;

  const shooter = room.activePlayer;
  const stoneMap = new Map(room.stones.map((s) => [s.id, s]));
  const breakStone = (st) => {
    st.alive = false;
    st.hp = 0;
    room.scores[shooter] += st.points;
  };

  // 1. Önce kırıldığı bildirilen taşları düş
  if (Array.isArray(brokenStoneIds)) {
    new Set(brokenStoneIds).forEach((id) => {
      const st = stoneMap.get(id);
      if (st && st.alive) breakStone(st);
    });
  }

  // 2. Atış yapanın bildirdiği kesin masa durumunu senkronla
  if (Array.isArray(stoneStates)) {
    const aliveFromShooter = new Map();
    stoneStates.forEach((item) => {
      if (item && typeof item.id === 'string') {
        aliveFromShooter.set(item.id, Number(item.hp));
      }
    });

    room.stones.forEach((st) => {
      if (!st.alive) return;
      if (!aliveFromShooter.has(st.id)) {
        breakStone(st);
        return;
      }
      const reportedHp = Math.floor(aliveFromShooter.get(st.id));
      if (Number.isNaN(reportedHp)) return;
      if (reportedHp <= 0) breakStone(st);
      else st.hp = Math.min(st.hp, reportedHp); // Can sadece düşebilir
    });
  }

  room.turnsTaken[shooter] += 1;

  if (room.timeExpired && room.turnsTaken[0] === room.turnsTaken[1]) {
    finishMatch(room, 'time_up_equal_turns');
    return;
  }

  // 3. Masa tamamen temizlendiyse yeni 180° simetrik taşlar üret
  let boardRefreshed = false;
  if (!room.stones.some((s) => s.alive && s.hp > 0)) {
    room.boardRound += 1;
    room.stones = generateSymmetricStones(room.boardRound);
    boardRefreshed = true;
  }

  room.turnId += 1;
  room.activePlayer = 1 - shooter;
  room.turnState = 'aiming';

  const isFinalEqualizingTurn =
    room.timeExpired && room.turnsTaken[room.activePlayer] < room.turnsTaken[shooter];

  const remainingSec = Math.max(0, Math.ceil((room.matchEndAt - Date.now()) / 1000));
  const syncedStones = serializeStones(room.stones);

  broadcast(room, {
    type: 'turn_change',
    turnId: room.turnId,
    activePlayer: room.activePlayer,
    scores: room.scores,
    turnsTaken: room.turnsTaken,
    remainingSec,
    reason,
    isFinalEqualizingTurn,
    boardRefreshed,
    stones: syncedStones,
    refreshedStones: boardRefreshed ? syncedStones : null
  });

  startTurnTimer(room, (MATCH_RULES.turnTimeSec + 2) * 1000, 'aim_timeout');
}

function createRoomWithPlayers(ws0, ws1 = null) {
  const code = generateRoomCode();
  const room = {
    code,
    players: [{
      ws: ws0,
      profile: ws0.profile || sanitizeProfile(null, 'Oyuncu 1'),
      lastAimAt: 0,
      lastPrankAt: 0
    }],
    started: false,
    finished: false,
    timeExpired: false,
    boardRound: 1,
    turnId: 0,
    activePlayer: 0,
    turnState: 'aiming',
    scores: [0, 0],
    turnsTaken: [0, 0],
    stones: [],
    turnTimer: null,
    matchTimer: null,
    rematchVotes: new Set()
  };

  ws0.roomCode = code;
  ws0.playerIndex = 0;

  if (ws1) {
    room.players.push({
      ws: ws1,
      profile: ws1.profile || sanitizeProfile(null, 'Oyuncu 2'),
      lastAimAt: 0,
      lastPrankAt: 0
    });
    ws1.roomCode = code;
    ws1.playerIndex = 1;
  }

  rooms.set(code, room);
  return room;
}

function removeFromQueue(ws) {
  quickMatchQueue = quickMatchQueue.filter((client) => client !== ws && client.readyState === WebSocket.OPEN);
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.roomCode = null;
  ws.playerIndex = null;
  ws.profile = sanitizeProfile(null, 'Oyuncu');

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'ping') {
      safeSend(ws, { type: 'pong', t: msg.t, serverNow: Date.now() });
      return;
    }

    if (msg.type === 'update_profile') {
      ws.profile = sanitizeProfile(msg.profile, ws.profile.name);
      return;
    }

    if (msg.type === 'leave_match') {
      leaveRoom(ws);
      return;
    }

    if (msg.type === 'quick_match' || msg.type === 'find_match') {
      leaveRoom(ws);
      if (msg.profile) ws.profile = sanitizeProfile(msg.profile, 'Oyuncu');

      if (quickMatchQueue.length > 0) {
        const opponent = quickMatchQueue.shift();
        if (opponent && opponent !== ws && opponent.readyState === WebSocket.OPEN) {
          const room = createRoomWithPlayers(opponent, ws);
          startMatch(room);
          return;
        }
      }

      quickMatchQueue.push(ws);
      safeSend(ws, { type: 'waiting_match' });
      return;
    }

    if (msg.type === 'create_room') {
      leaveRoom(ws);
      if (msg.profile) ws.profile = sanitizeProfile(msg.profile, 'Oyuncu 1');

      const room = createRoomWithPlayers(ws);
      safeSend(ws, { type: 'room_created', roomCode: room.code });
      return;
    }

    if (msg.type === 'join_room') {
      removeFromQueue(ws);
      if (msg.profile) ws.profile = sanitizeProfile(msg.profile, 'Oyuncu 2');
      const code = String(msg.roomCode || msg.code || '').trim();
      const room = rooms.get(code);

      if (!room || room.started || room.players.length >= 2 || room.players[0].ws === ws) {
        safeSend(ws, { type: 'room_error', message: 'Oda bulunamadı veya dolu.' });
        return;
      }

      leaveRoom(ws);
      ws.roomCode = code;
      ws.playerIndex = 1;
      room.players.push({
        ws,
        profile: ws.profile,
        lastAimAt: 0,
        lastPrankAt: 0
      });
      startMatch(room);
      return;
    }

    const room = ws.roomCode ? rooms.get(ws.roomCode) : null;
    if (!room || !room.started) return;

    const pIdx = ws.playerIndex;
    const player = room.players[pIdx];
    const opponent = room.players[1 - pIdx];
    if (!player || !opponent) return;

    // Sohbet ve sesli görüşme iletimi
    if (msg.type === 'speech_text') {
      const text = String(msg.text || '').slice(0, 90);
      safeSend(opponent.ws, { type: 'opp_speech', text, sender: player.profile.name });
      return;
    }
    if (msg.type === 'voice_state') {
      safeSend(opponent.ws, { type: 'opp_voice_state', active: !!msg.active, speaking: !!msg.speaking });
      return;
    }
    if (['rtc_offer', 'rtc_answer', 'rtc_ice'].includes(msg.type)) {
      safeSend(opponent.ws, { type: msg.type, payload: msg.payload });
      return;
    }

    if (msg.type === 'aim') {
      if (room.finished || pIdx !== room.activePlayer || room.turnState !== 'aiming') return;
      const now = Date.now();
      // Nişan bırakma paketi (dragging: false) asla elenmez
      if (msg.dragging !== false && now - player.lastAimAt < 75) return;
      player.lastAimAt = now;

      safeSend(opponent.ws, {
        type: 'aim',
        turnId: room.turnId,
        x: msg.x,
        angle: msg.angle,
        aimX: msg.aimX,
        aimZ: msg.aimZ,
        dragging: msg.dragging
      });
      return;
    }

    if (msg.type === 'shoot') {
      if (room.finished) return;
      if (pIdx !== room.activePlayer) return;
      if (msg.turnId !== undefined && msg.turnId !== room.turnId) return;
      if (room.turnState !== 'aiming') return;

      room.turnState = 'shooting';
      startTurnTimer(room, MATCH_RULES.shotTimeoutSec * 1000, 'shot_timeout');

      safeSend(opponent.ws, {
        type: 'shoot',
        turnId: room.turnId,
        playerIndex: pIdx,
        x: msg.x,
        angle: msg.angle,
        vx: msg.vx,
        vz: msg.vz,
        power: msg.power
      });
      return;
    }

    if (msg.type === 'turn_end') {
      if (room.finished) return;
      if (pIdx !== room.activePlayer) return;
      if (msg.turnId !== room.turnId) return;

      const states = Array.isArray(msg.stoneStates) ? msg.stoneStates : null;
      advanceTurn(room, msg.brokenStoneIds || [], states, 'normal');
      return;
    }

    if (msg.type === 'prank' || msg.type.startsWith('prank_')) {
      const now = Date.now();
      if (now - player.lastPrankAt < MATCH_RULES.prankCooldownMs) {
        safeSend(ws, {
          type: 'prank_cooldown',
          remainingMs: MATCH_RULES.prankCooldownMs - (now - player.lastPrankAt)
        });
        return;
      }
      player.lastPrankAt = now;
      safeSend(opponent.ws, { ...msg, fromPlayer: pIdx });
      return;
    }

    if (msg.type === 'rematch' && room.finished) {
      room.rematchVotes.add(pIdx);
      safeSend(opponent.ws, { type: 'rematch_requested', by: pIdx });
      if (room.rematchVotes.size === 2) {
        startMatch(room);
      }
    }
  });

  ws.on('close', () => leaveRoom(ws));
});

const keepAliveInterval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 25000);

wss.on('close', () => clearInterval(keepAliveInterval));

server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
