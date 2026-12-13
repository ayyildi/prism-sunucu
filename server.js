 const http = require('http');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3000;

// --- ADİL 1v1 SABİT KURALLARI (Tek oyunculu güç farkını sıfırlar) ---
const MATCH_RULES = {
  orbs: 10,              // Her iki oyuncu için sabit top sayısı
  baseDmg: 1,            // Her iki oyuncu için sabit vuruş hasarı
  ballSpeed: 1.0,        // Eşit top hızı çarpanı
  turnTimeSec: 20,       // Nişan alma süresi (AFK kilidi)
  shotTimeoutSec: 18,    // Atış sonrası turn_end gelmezse güvenlik kilidi
  matchDurationSec: 120, // Maç süresi (bitince eşit tur hakkı tamamlanır)
  prankCooldownMs: 10000 // Ense vurma / kahve bekleme süresi (10 sn)
};

// Render sağlık kontrolü (HTTP)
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

function generateRoomCode() {
  let code;
  do {
    code = String(Math.floor(1000 + Math.random() * 9000));
  } while (rooms.has(code));
  return code;
}

// --- 180° SİMETRİK MASA ÜRETİCİ (İki tarafa da birebir eşit taş/TNT/bonus) ---
function generateSymmetricStones(roundNumber = 1) {
  const stones = [];
  let idCounter = 1;

  // Yarım masada 7 taş üretip diğer yarıya 180° aynalar -> toplam 14 eşit taş
  // nx: [-0.82, 0.82], nz: [-0.78, 0.78] (client kendi masa ölçüsüne çarpar)
  const slots = [
    { nx: -0.62, nz: -0.58 },
    { nx: -0.18, nz: -0.62 },
    { nx:  0.34, nz: -0.54 },
    { nx: -0.52, nz: -0.26 },
    { nx:  0.00, nz: -0.32 },
    { nx:  0.54, nz: -0.24 },
    { nx: -0.22, nz: -0.10 }
  ];

  // Her yeni masada küçük adil varyasyon (ama iki tarafa birebir aynı uygulanır)
  const jitterX = (Math.random() - 0.5) * 0.08;
  const jitterZ = (Math.random() - 0.5) * 0.06;
  const baseHp = 4 + Math.min(roundNumber * 2, 10);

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

    // 1. Yarı taş
    stones.push({
      id: `r${roundNumber}_s${idCounter++}`,
      nx,
      nz,
      hp,
      maxHp: hp,
      type,
      points,
      alive: true
    });

    // 2. Yarı birebir 180° ayna taşı
    stones.push({
      id: `r${roundNumber}_s${idCounter++}`,
      nx: Number((-nx).toFixed(3)),
      nz: Number((-nz).toFixed(3)),
      hp,
      maxHp: hp,
      type,
      points,
      alive: true
    });
  });

  return stones;
}

function serializeStones(stones) {
  return stones
    .filter((s) => s.alive)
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

function startTurnTimer(room, durationMs, timeoutReason) {
  if (room.turnTimer) clearTimeout(room.turnTimer);
  room.turnTimer = setTimeout(() => {
    if (!rooms.has(room.code) || room.finished) return;
    advanceTurn(room, [], timeoutReason);
  }, durationMs);
}

function finishMatch(room, reason = 'equal_turns_complete') {
  if (room.finished) return;
  room.finished = true;
  clearRoomTimers(room);

  let winner = -1; // -1 = berabere
  if (room.scores[0] > room.scores[1]) winner = 0;
  else if (room.scores[1] > room.scores[0]) winner = 1;

  broadcast(room, {
    type: 'match_over',
    reason,
    scores: room.scores,
    turnsTaken: room.turnsTaken,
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
  room.turnState = 'aiming'; // 'aiming' | 'shooting'
  room.scores = [0, 0];
  room.turnsTaken = [0, 0];
  room.stones = generateSymmetricStones(room.boardRound);
  room.rematchVotes = new Set();
  room.startedAt = Date.now();
  room.matchEndAt = room.startedAt + MATCH_RULES.matchDurationSec * 1000;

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
      scores: room.scores,
      turnsTaken: room.turnsTaken,
      stones: serializeStones(room.stones),
      matchDurationSec: MATCH_RULES.matchDurationSec,
      serverNow: Date.now()
    });
  });

  // Süre bitince hemen kesmez; iki tarafın tur sayısı eşitlenince bitirir
  room.matchTimer = setTimeout(() => {
    if (!rooms.has(room.code) || room.finished) return;
    room.timeExpired = true;
    broadcast(room, {
      type: 'time_expired',
      turnsTaken: room.turnsTaken,
      activePlayer: room.activePlayer
    });
  }, MATCH_RULES.matchDurationSec * 1000);

  startTurnTimer(room, (MATCH_RULES.turnTimeSec + 2) * 1000, 'aim_timeout');
}

function advanceTurn(room, brokenStoneIds = [], reason = 'normal') {
  if (room.finished) return;

  const shooter = room.activePlayer;

  // Sunucu taraflı tekil skor doğrulama (aynı taş iki kez puan veremez)
  if (Array.isArray(brokenStoneIds) && brokenStoneIds.length > 0) {
    const stoneMap = new Map(room.stones.map((s) => [s.id, s]));
    const uniqueIds = new Set(brokenStoneIds);
    uniqueIds.forEach((id) => {
      const st = stoneMap.get(id);
      if (st && st.alive) {
        st.alive = false;
        room.scores[shooter] += st.points;
      }
    });
  }

  room.turnsTaken[shooter] += 1;

  // Eşit hamle kontrolü: Süre dolduysa ve iki oyuncunun tur sayısı eşitse maçı bitir
  if (room.timeExpired && room.turnsTaken[0] === room.turnsTaken[1]) {
    finishMatch(room, 'time_up_equal_turns');
    return;
  }

  // Tüm taşlar kırıldıysa yeni 180° simetrik masa üret
  const aliveCount = room.stones.filter((s) => s.alive).length;
  let refreshedStones = null;
  if (aliveCount === 0) {
    room.boardRound += 1;
    room.stones = generateSymmetricStones(room.boardRound);
    refreshedStones = serializeStones(room.stones);
  }

  // Bir sonraki sıraya geç (tek otorite turnId)
  room.turnId += 1;
  room.activePlayer = 1 - shooter;
  room.turnState = 'aiming';

  const isFinalEqualizingTurn =
    room.timeExpired && room.turnsTaken[room.activePlayer] < room.turnsTaken[shooter];

  const remainingSec = Math.max(0, Math.ceil((room.matchEndAt - Date.now()) / 1000));

  broadcast(room, {
    type: 'turn_change',
    turnId: room.turnId,
    activePlayer: room.activePlayer,
    scores: room.scores,
    turnsTaken: room.turnsTaken,
    remainingSec,
    reason,
    isFinalEqualizingTurn,
    aliveStoneIds: room.stones.filter((s) => s.alive).map((s) => s.id),
    refreshedStones
  });

  startTurnTimer(room, (MATCH_RULES.turnTimeSec + 2) * 1000, 'aim_timeout');
}

function createRoomWithPlayers(ws0, ws1 = null) {
  const code = generateRoomCode();
  const room = {
    code,
    players: [{ ws: ws0, lastAimAt: 0, lastPrankAt: 0 }],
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
    room.players.push({ ws: ws1, lastAimAt: 0, lastPrankAt: 0 });
    ws1.roomCode = code;
    ws1.playerIndex = 1;
  }

  rooms.set(code, room);
  return room;
}

function removeFromQueue(ws) {
  quickMatchQueue = quickMatchQueue.filter((client) => client !== ws && client.readyState === WebSocket.OPEN);
}

// --- WEBSOCKET BAĞLANTI YÖNETİMİ ---
wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.roomCode = null;
  ws.playerIndex = null;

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

    // 1. Canlı Ping Ölçümü
    if (msg.type === 'ping') {
      safeSend(ws, { type: 'pong', t: msg.t, serverNow: Date.now() });
      return;
    }

    // 2. Hızlı Eşleşme
    if (msg.type === 'quick_match' || msg.type === 'find_match') {
      removeFromQueue(ws);
      if (ws.roomCode) cleanupRoom(ws.roomCode);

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

    // 3. Özel Oda Kurma
    if (msg.type === 'create_room') {
      removeFromQueue(ws);
      if (ws.roomCode) cleanupRoom(ws.roomCode);

      const room = createRoomWithPlayers(ws);
      safeSend(ws, { type: 'room_created', roomCode: room.code });
      return;
    }

    // 4. Özel Odaya Katılma
    if (msg.type === 'join_room') {
      removeFromQueue(ws);
      const code = String(msg.roomCode || msg.code || '').trim();
      const room = rooms.get(code);

      if (!room || room.started || room.players.length >= 2) {
        safeSend(ws, { type: 'room_error', message: 'Oda bulunamadı veya dolu.' });
        return;
      }

      ws.roomCode = code;
      ws.playerIndex = 1;
      room.players.push({ ws, lastAimAt: 0, lastPrankAt: 0 });
      startMatch(room);
      return;
    }

    // --- ODA İÇİ MAÇ MESAJLARI ---
    const room = ws.roomCode ? rooms.get(ws.roomCode) : null;
    if (!room || !room.started) return;

    const pIdx = ws.playerIndex;
    const player = room.players[pIdx];
    const opponent = room.players[1 - pIdx];
    if (!player || !opponent) return;

    // 5. Nişan Senkronu (Gecikmeyi önlemek için sunucu tarafı 75ms koruma)
    if (msg.type === 'aim') {
      if (room.finished || pIdx !== room.activePlayer || room.turnState !== 'aiming') return;
      const now = Date.now();
      if (now - player.lastAimAt < 75) return;
      player.lastAimAt = now;

      safeSend(opponent.ws, {
        type: 'aim',
        turnId: room.turnId,
        x: msg.x,
        angle: msg.angle,
        aimX: msg.aimX,
        aimZ: msg.aimZ
      });
      return;
    }

    // 6. Atış (Sadece sırası gelen oyuncu + geçerli turnId + 'aiming' durumu)
    if (msg.type === 'shoot') {
      if (room.finished) return;
      if (pIdx !== room.activePlayer) return;
      if (msg.turnId !== undefined && msg.turnId !== room.turnId) return;
      if (room.turnState !== 'aiming') return;

      room.turnState = 'shooting';
      // Atış uzun sürerse veya istemci donarsa 18sn sonra sıra kilitlenmeden ilerlesin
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

    // 7. Sıra Bitişi (turnId kilidi: çift/gecikmiş paketler sırayı ASLA atlatamaz)
    if (msg.type === 'turn_end') {
      if (room.finished) return;
      if (pIdx !== room.activePlayer) return;
      if (msg.turnId !== room.turnId) return;

      advanceTurn(room, msg.brokenStoneIds || [], 'normal');
      return;
    }

    // 8. Emoji / Şaka İletimi (Ense vurma, kahve vb. - 10sn spam kilidi)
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

    // 9. Rövanş
    if (msg.type === 'rematch' && room.finished) {
      room.rematchVotes.add(pIdx);
      safeSend(opponent.ws, { type: 'rematch_requested', by: pIdx });
      if (room.rematchVotes.size === 2) {
        // Rövanşta başlayan oyuncuyu değiştir (tam adalet)
        startMatch(room, 1 - (room.turnsTaken[0] > 0 ? 0 : 1));
      }
    }
  });

  ws.on('close', () => {
    removeFromQueue(ws);
    if (!ws.roomCode) return;

    const room = rooms.get(ws.roomCode);
    if (!room) return;

    const opponent = room.players.find((p) => p.ws !== ws);
    if (opponent) {
      safeSend(opponent.ws, { type: 'opponent_left' });
    }
    cleanupRoom(ws.roomCode);
  });
});

// Render bağlantısını canlı tutma (25 saniyede bir heartbeat)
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
