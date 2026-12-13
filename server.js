'use strict';
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const DURATION = 120; // maç süresi (saniye), en fazla 300

// Oyundaki çevrimiçi arena ile aynı ölçüler
const COLS = 11;
const ROWS = [3.35, 4.35, 5.35, 6.35, 7.35];

const clients = new Set();
const rooms = new Map(); // oda kodu -> odayı kuran
let queue = [];

// Render sağlık kontrolü
const server = http.createServer((req, res) => {
  const ok = req.url.split('?')[0] === '/';
  res.writeHead(ok ? 200 : 404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(ok ? 'OK' : 'Not found');
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 128 * 1024 });

const send = (ws, msg) => {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
};
const counts = () => ({ onlineCount: clients.size, queueCount: queue.length });
const presence = () => clients.forEach((c) => send(c, { type: 'presence', ...counts() }));

// Tüm alanlar korunur (karakter, hakem, ID ve küçük profil fotoğrafı)
const cleanLoadout = (l = {}) => {
  const safe = {
    ...l,
    name: String(l.name || 'Oyuncu').replace(/[<>]/g, '').slice(0, 18),
  };
  if (safe.playerId != null) {
    safe.playerId = String(safe.playerId).replace(/[<>]/g, '').slice(0, 24);
  }
  // 40 KB üstündeki bozuk/büyük görselleri reddet ki maçta donma olmasın
  if (typeof safe.avatar !== 'string' || safe.avatar.length > 40000) {
    delete safe.avatar;
  }
  return safe;
};

// ---------------- Taşlar ----------------
function makeStones(match, initial) {
  const added = [];
  const used = new Set([...match.stones.values()].map((s) => `${s.col}:${s.row}`));
  for (const row of ROWS) {
    for (let col = 0; col < COLS; col++) {
      if (row === 5.35 && (col === 0 || col === COLS - 1)) continue; // tampon yerleri
      if (used.has(`${col}:${row}`)) continue;
      const edge = row === ROWS[0] || row === ROWS[ROWS.length - 1];
      if (Math.random() < (initial ? (edge ? 0.3 : 0.16) : 0.38)) continue;

      const roll = Math.random();
      const isBonusStone = roll < 0.12;
      const type = isBonusStone ? 'normal' : roll < 0.19 ? 'tnt' : roll < 0.25 ? 'laser' : roll < 0.33 ? 'ice' : 'normal';
      const mult = isBonusStone ? 1.35 : type === 'tnt' ? 0.85 : type === 'ice' ? 0.88 : 1;
      const hp = Math.max(18, Math.round(match.baseHp * mult * (0.78 + Math.random() * 0.44)));
      const stone = { id: `s${++match.nextId}`, col, row, type, isBonusStone, hp, maxHp: hp };
      match.stones.set(stone.id, stone);
      added.push(stone);
    }
  }
  return added;
}

// İkinci oyuncu masaya karşıdan bakar: taşlar 180 derece döndürülür
const viewFor = (stones, seat) =>
  seat === 0
    ? stones
    : stones.map((s) => ({ ...s, col: COLS - 1 - s.col, row: ROWS[ROWS.length - 1 - ROWS.indexOf(s.row)] }));

function spawnWaveNow(match) {
  if (!match || match.ended || match.stones.size >= 12) return;
  clearTimeout(match.waveTimer);
  match.waveTimer = null;
  const wave = makeStones(match, false);
  if (!wave.length) return;
  match.players.forEach((p, seat) => send(p, { type: 'stones_wave', stones: viewFor(wave, seat) }));
}

function scheduleWaveAfterShot(match) {
  if (!match || match.ended || match.stones.size >= 12) return;
  clearTimeout(match.waveTimer);
  // Masa tamamen boşaldıysa hemen indir; aksi halde atışın bitmesini bekle
  if (match.stones.size === 0) {
    spawnWaveNow(match);
    return;
  }
  match.waveTimer = setTimeout(() => spawnWaveNow(match), 1800);
}

// ---------------- Maç ----------------
function startMatch(a, b, roomCode) {
  const baseDmg = ((Number(a.loadout.baseDmg) || 10) + (Number(b.loadout.baseDmg) || 10)) / 2;
  const match = {
    players: [a, b],
    stones: new Map(),
    nextId: 0,
    baseHp: Math.max(24, Math.round(baseDmg * 3.1)),
    endsAt: Date.now() + DURATION * 1000,
    waveTimer: null,
    ended: false,
  };
  const stones = makeStones(match, true);

  match.players.forEach((p, seat) => {
    p.match = match;
    send(p, {
      type: 'match_start',
      roomCode,
      isInitiator: seat === 0,
      opponent: match.players[1 - seat].loadout,
      duration: DURATION,
      stones: viewFor(stones, seat),
    });
  });

  match.timer = setInterval(() => {
    const timeLeft = Math.max(0, Math.ceil((match.endsAt - Date.now()) / 1000));
    match.players.forEach((p) => send(p, { type: 'timer_sync', timeLeft }));
    if (timeLeft === 0) endMatch(match, 'time');
  }, 1000);
}

function endMatch(match, reason, quitter) {
  if (match.ended) return;
  match.ended = true;
  clearInterval(match.timer);
  clearTimeout(match.waveTimer);
  match.players.forEach((p) => {
    p.match = null;
    if (p !== quitter) send(p, { type: 'match_end', reason, winner: quitter ? 'player' : 'draw' });
  });
}

// Oyuncuyu sıradan, odadan ve maçtan çıkarır
function leave(ws, reason = 'opponent_left') {
  queue = queue.filter((c) => c !== ws);
  if (ws.room) {
    rooms.delete(ws.room);
    ws.room = null;
  }
  if (ws.match) endMatch(ws.match, reason, ws);
}

// ---------------- Mesajlar ----------------
function handle(ws, m) {
  const match = ws.match;
  const opp = match && match.players.find((p) => p !== ws);

  switch (m.type) {
    case 'join_queue': {
      leave(ws);
      ws.loadout = cleanLoadout(m.loadout);
      const other = queue.shift();
      if (other) startMatch(other, ws, null);
      else {
        queue.push(ws);
        send(ws, { type: 'queue_joined' });
      }
      presence();
      break;
    }
    case 'create_room': {
      leave(ws);
      ws.loadout = cleanLoadout(m.loadout);
      let code;
      do code = String(Math.floor(1000 + Math.random() * 9000));
      while (rooms.has(code));
      rooms.set(code, ws);
      ws.room = code;
      send(ws, { type: 'room_created', code });
      presence();
      break;
    }
    case 'join_room': {
      const code = String(m.code || '').trim();
      const host = rooms.get(code);
      if (!host || host === ws) {
        send(ws, { type: 'room_error', message: 'Oda bulunamadı. Kodu kontrol et.' });
        break;
      }
      leave(ws);
      rooms.delete(code);
      host.room = null;
      ws.loadout = cleanLoadout(m.loadout);
      startMatch(host, ws, code);
      presence();
      break;
    }
    case 'leave_match':
      leave(ws);
      send(ws, { type: 'queue_left' });
      presence();
      break;

    // Karşı tarafın açısı ve konumu kendi ekranına göre çevrilir
    case 'aim':
    case 'fire': {
      if (!opp || !Number.isFinite(m.x) || !Number.isFinite(m.angle)) break;
      const mirrored = { x: -m.x, angle: m.angle + Math.PI };
      if (m.type === 'aim') {
        send(opp, { type: 'opp_aim', ...mirrored, dragging: Boolean(m.dragging) });
        break;
      }
      // Atış anında bekleyen taş yenileme varsa ertele (asla atışa çarpma)
      if (match.waveTimer) {
        clearTimeout(match.waveTimer);
        match.waveTimer = null;
      }
      send(opp, { type: 'opp_fire', ...mirrored, orbs: Array.isArray(m.orbs) ? m.orbs.slice(0, 28) : ['normal'] });
      break;
    }
    case 'turn_end': {
      if (match && match.stones.size < 12) spawnWaveNow(match);
      break;
    }
    case 'stone_damage': {
      const stone = match && match.stones.get(m.stoneId);
      const dmg = Number(m.dmg);
      if (!stone || !(dmg > 0)) break;
      stone.hp -= dmg;
      const broken = stone.hp <= 0;
      if (broken) match.stones.delete(stone.id);
      match.players.forEach((p) =>
        send(p, {
          type: 'stone_sync',
          stoneId: stone.id,
          hp: Math.max(0, stone.hp),
          broken,
          by: p === ws ? 'player' : 'rival',
        })
      );
      if (broken && match.stones.size < 12) scheduleWaveAfterShot(match);
      break;
    }
    case 'speech_text':
      send(opp, { type: 'opp_speech', text: String(m.text || '').slice(0, 90), sender: ws.loadout?.name });
      break;
    case 'voice_state':
      send(opp, { type: 'opp_voice_state', active: Boolean(m.active), speaking: Boolean(m.speaking) });
      break;

    // Şakalar (prank_slap dahil), WebRTC sinyalleri ve hakem mesajları olduğu gibi iletilir
    default:
      if (/^(prank_|rtc_|referee_)/.test(m.type)) send(opp, m);
  }
}

wss.on('connection', (ws) => {
  if (ws._socket && typeof ws._socket.setNoDelay === 'function') {
    ws._socket.setNoDelay(true);
  }
  ws.isAlive = true;
  clients.add(ws);
  send(ws, { type: 'welcome', peerId: Math.random().toString(36).slice(2, 10), ...counts() });
  presence();

  ws.on('pong', () => (ws.isAlive = true));
  ws.on('error', () => {});
  ws.on('message', (data) => {
    try {
      const m = JSON.parse(data);
      if (m && typeof m.type === 'string') handle(ws, m);
    } catch (err) {
      console.error('Mesaj hatası:', err.message);
    }
  });
  ws.on('close', () => {
    clients.delete(ws);
    leave(ws, 'disconnect');
    presence();
  });
});

// Kopan (cevap vermeyen) oyuncuları temizle
setInterval(() => {
  clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 25000);

server.listen(PORT, '0.0.0.0', () => console.log(`Sunucu ${PORT} portunda hazır`));
