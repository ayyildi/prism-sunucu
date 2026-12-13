import express from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

// ============================================================================
// PRISM BREACH 3D — BAĞIMSIZ DÜŞÜK GECİKMELİ 1v1 WEBSOCKET SUNUCUSU
// Antrenman (AI) Modu ile %100 Birebir: 8x12 Masa, 180° Simetrik Taşlar, Adil Kurallar
// Kurulum: npm install && npm start (Render / Railway / Fly.io / VPS uyumlu)
// ============================================================================

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

// Antrenman (AI) Modu ile birebir aynı masa ve kural sabitleri
const COLS = 8;
const CELL = 1.05;
const ARENA_W = COLS * CELL; // 8.4
const ARENA_D = 12.0;
const HALF_W = ARENA_W / 2; // 4.2
const HALF_D = ARENA_D / 2; // 6.0
const ROW_CENTER = HALF_D / CELL - 0.5;

const FAIR_RULES = Object.freeze({
  orbs: 10,
  baseDmg: 1,
  ballSpeedMultiplier: 1.0,
  fireIntervalMs: 55,
});

const VALID_DURATIONS = [60, 120, 300];
const DEFAULT_DURATION_SEC = 120;
const PRANK_KINDS = ['pie', 'gun', 'glove', 'horn', 'slap', 'coffee'];

const VALID_ORB_ELEMS = new Set([
  'normal',
  'fire',
  'frost',
  'bolt',
  'poison',
  'plasma',
  'void',
  'solar',
  'sonic',
  'titan',
  'mix',
]);

const VALID_CHARACTERS = new Set(['robot', 'knight', 'cyber', 'alien', 'ninja']);
const VALID_REFEREES = new Set(['classic', 'cyber', 'gold', 'ninja', 'alien']);

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_WS_PAYLOAD_BYTES = 64 * 1024;
const HEARTBEAT_INTERVAL_MS = 20_000;
const VOLLEY_WATCHDOG_MS = 13_500;
const AIM_IDLE_WATCHDOG_MS = 45_000;

// ============================================================================
// GÜVENLİK & VERİ DOĞRULAMA YARDIMCILARI
// ============================================================================

function normalizeDuration(raw) {
  const n = Number(raw);
  return VALID_DURATIONS.includes(n) ? n : DEFAULT_DURATION_SEC;
}

function sanitizeName(raw) {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u001F\u007F<>]/g, '')
    .trim()
    .slice(0, 18);
  return cleaned || 'Oyuncu';
}

function sanitizeAvatar(raw) {
  if (typeof raw !== 'string') return '🎯';
  const trimmed = raw.trim();
  if (!trimmed) return '🎯';
  if (trimmed.startsWith('data:image/')) {
    if (
      trimmed.length <= 48_000 &&
      /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/.test(trimmed)
    ) {
      return trimmed;
    }
    return '🎯';
  }
  return trimmed.replace(/[\u0000-\u001F\u007F<>]/g, '').slice(0, 16) || '🎯';
}

function sanitizeSafeId(raw, fallback, maxLen = 32) {
  const s = String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, maxLen);
  return s || fallback;
}

function sanitizeProfile(rawProfile, fallbackName) {
  const obj = rawProfile && typeof rawProfile === 'object' ? rawProfile : {};
  return {
    name: sanitizeName(obj.name ?? fallbackName),
    avatar: sanitizeAvatar(obj.avatar),
  };
}

function sanitizeLoadout(rawLoadout, profileName) {
  const obj = rawLoadout && typeof rawLoadout === 'object' ? rawLoadout : {};
  const charRaw = sanitizeSafeId(obj.characterId, 'robot', 16).toLowerCase();
  const refRaw = sanitizeSafeId(obj.refereeId, 'classic', 16).toLowerCase();
  const orbRaw = sanitizeSafeId(obj.orbId, 'mix', 16).toLowerCase();
  return {
    name: sanitizeName(obj.name ?? profileName),
    cannonId: sanitizeSafeId(obj.cannonId, 'classic', 32),
    cookieId: obj.cookieId ? sanitizeSafeId(obj.cookieId, '', 32) || null : null,
    characterId: VALID_CHARACTERS.has(charRaw) ? charRaw : 'robot',
    refereeId: VALID_REFEREES.has(refRaw) ? refRaw : 'classic',
    orbId: VALID_ORB_ELEMS.has(orbRaw) ? orbRaw : 'mix',
  };
}

function sanitizeRoomCode(raw) {
  return String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

function makeFreshPrankCd() {
  return { pie: 0, gun: 0, glove: 0, horn: 0, slap: 0, coffee: 0 };
}

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

// ============================================================================
// AI ANTRENMAN MODU İLE BİREBİR 180° SİMETRİK TAŞ DALGASI ÜRETİCİ
// ============================================================================

function stonePointsFor(type, isBonusStone) {
  if (isBonusStone) return 25;
  if (type === 'tnt' || type === 'laser') return 15;
  if (type === 'ice') return 12;
  return 10;
}

function cellToNorm(col, rowOffset) {
  const wx = -HALF_W + (col + 0.5) * CELL;
  const wz = -HALF_D + (ROW_CENTER + rowOffset + 0.5) * CELL;
  return {
    nx: Number((wx / HALF_W).toFixed(5)),
    nz: Number((wz / HALF_D).toFixed(5)),
  };
}

function generateSymmetricWave(match, isInitial) {
  const baseStoneHp = Math.max(3, Math.round(FAIR_RULES.baseDmg * 3.1));
  const minStoneHp = Math.max(2, Math.round(FAIR_RULES.baseDmg * 1.8));

  const occupied = new Set();
  occupied.add('0,0');
  occupied.add(`${COLS - 1},0`);
  for (const st of match.stones.values()) {
    if (st.hp > 0) occupied.add(`${st.col},${st.rowOffset}`);
  }

  const runPass = (skipOverride) => {
    const added = [];
    for (const k of [-2, -1, 0]) {
      const mk = -k;
      const isEdgeRow = k === -2;
      for (let c = 0; c < COLS; c++) {
        const mc = COLS - 1 - c;
        if (k === 0 && c >= mc) continue;
        const keyA = `${c},${k}`;
        const keyB = `${mc},${mk}`;
        if (occupied.has(keyA) || occupied.has(keyB)) continue;

        const skipChance =
          skipOverride !== undefined ? skipOverride : isInitial ? (isEdgeRow ? 0.3 : 0.16) : 0.38;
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
        const points = stonePointsFor(type, isBonusStone);

        const normA = cellToNorm(c, k);
        const normB = cellToNorm(mc, mk);

        const stoneA = {
          id: match.nextStoneId++,
          col: c,
          rowOffset: k,
          nx: normA.nx,
          nz: normA.nz,
          type,
          isBonusStone,
          hp,
          maxHp: hp,
          points,
        };
        const stoneB = {
          id: match.nextStoneId++,
          col: mc,
          rowOffset: mk,
          nx: normB.nx,
          nz: normB.nz,
          type,
          isBonusStone,
          hp,
          maxHp: hp,
          points,
        };

        match.stones.set(stoneA.id, stoneA);
        match.stones.set(stoneB.id, stoneB);
        occupied.add(keyA);
        occupied.add(keyB);
        added.push(stoneA, stoneB);
      }
    }
    return added;
  };

  let created = runPass();
  if ((isInitial && match.stones.size < 14) || (!isInitial && created.length < 6)) {
    created = created.concat(runPass(0.15));
  }
  return created;
}

function serializeStones(match) {
  return Array.from(match.stones.values()).filter((s) => s.hp > 0);
}

// ============================================================================
// SUNUCU DURUMU & MAÇ YÖNETİMİ
// ============================================================================

const clients = new Map();
const queue = [];
const rooms = new Map();
const matches = new Map();

let presenceTimer = null;

function sendJson(client, payload) {
  if (client.ws.readyState !== WebSocket.OPEN) return;
  try {
    client.ws.send(JSON.stringify(payload));
  } catch {}
}

function broadcastPresence() {
  if (presenceTimer) return;
  presenceTimer = setTimeout(() => {
    presenceTimer = null;
    const msg = JSON.stringify({
      type: 'presence',
      onlineCount: clients.size,
      queueCount: queue.length,
    });
    for (const c of clients.values()) {
      if (c.ws.readyState === WebSocket.OPEN) {
        try {
          c.ws.send(msg);
        } catch {}
      }
    }
  }, 60);
}

function removeFromQueue(client) {
  if (!client.inQueue) return;
  client.inQueue = false;
  const idx = queue.indexOf(client.id);
  if (idx !== -1) queue.splice(idx, 1);
}

function removeHostedRoom(client) {
  if (!client.roomCode) return;
  const room = rooms.get(client.roomCode);
  if (room && room.hostId === client.id) {
    rooms.delete(client.roomCode);
  }
  client.roomCode = null;
}

function generateUniqueRoomCode() {
  for (let attempt = 0; attempt < 64; attempt++) {
    let code = '';
    const bytes = crypto.randomBytes(4);
    for (let i = 0; i < 4; i++) {
      code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
    }
    if (!rooms.has(code)) return code;
  }
  return crypto.randomBytes(3).toString('hex').toUpperCase().slice(0, 6);
}

function clearMatchTimers(match) {
  if (match.clockTimer) {
    clearInterval(match.clockTimer);
    match.clockTimer = null;
  }
  if (match.watchdogTimer) {
    clearTimeout(match.watchdogTimer);
    match.watchdogTimer = null;
  }
}

function scheduleTurnWatchdog(match, delayMs) {
  if (match.watchdogTimer) {
    clearTimeout(match.watchdogTimer);
    match.watchdogTimer = null;
  }
  if (match.finished) return;
  const watchedTurnId = match.turnId;
  match.watchdogTimer = setTimeout(() => {
    match.watchdogTimer = null;
    if (match.finished || match.turnId !== watchedTurnId) return;
    advanceTurn(match, match.activePlayer, [], [], null);
  }, delayMs);
}

function buildOpponentPayload(opp) {
  return {
    name: opp.profile.name,
    avatar: opp.profile.avatar,
    cannonId: opp.loadout.cannonId,
    cookieId: opp.loadout.cookieId,
    characterId: opp.loadout.characterId,
    refereeId: opp.loadout.refereeId,
    orbId: opp.loadout.orbId,
    micActive: false,
  };
}

function startMatch(p0, p1, durationSec, roomCode, firstStarter = 0) {
  removeFromQueue(p0);
  removeFromQueue(p1);
  if (roomCode) rooms.delete(roomCode);

  const matchId = crypto.randomUUID();
  const safeDuration = normalizeDuration(durationSec);

  const match = {
    id: matchId,
    roomCode,
    players: [p0, p1],
    durationSec: safeDuration,
    remainingSec: safeDuration,
    firstStarter,
    activePlayer: firstStarter,
    turnId: 1,
    turnShooting: false,
    isFinalEqualizingTurn: false,
    finished: false,
    scores: [0, 0],
    stoneCounts: [0, 0],
    prankCd: [makeFreshPrankCd(), makeFreshPrankCd()],
    prankUsedThisTurn: [false, false],
    rematchReady: [false, false],
    nextStoneId: 1,
    stones: new Map(),
    clockTimer: null,
    watchdogTimer: null,
  };

  p0.matchId = matchId;
  p0.playerIndex = 0;
  p0.roomCode = roomCode;
  p1.matchId = matchId;
  p1.playerIndex = 1;
  p1.roomCode = roomCode;

  generateSymmetricWave(match, true);
  matches.set(matchId, match);

  const stonesArr = serializeStones(match);
  const profiles = [p0.profile, p1.profile];
  const playersInfo = [buildOpponentPayload(p0), buildOpponentPayload(p1)];

  for (const idx of [0, 1]) {
    const me = match.players[idx];
    const opp = match.players[1 - idx];
    sendJson(me, {
      type: 'match_start',
      matchId,
      roomCode,
      playerIndex: idx,
      isInitiator: idx === 0,
      activePlayer: match.activePlayer,
      turnId: match.turnId,
      matchDurationSec: safeDuration,
      remainingSec: safeDuration,
      rules: FAIR_RULES,
      scores: [...match.scores],
      stoneCounts: [...match.stoneCounts],
      profiles,
      players: playersInfo,
      opponent: buildOpponentPayload(opp),
      stones: stonesArr,
    });
  }

  match.clockTimer = setInterval(() => {
    if (match.finished) {
      clearMatchTimers(match);
      return;
    }
    if (match.remainingSec > 0) {
      match.remainingSec = Math.max(0, match.remainingSec - 1);
      if (match.remainingSec <= 10 || match.remainingSec % 5 === 0) {
        for (const p of match.players) {
          sendJson(p, { type: 'timer_sync', timeLeft: match.remainingSec });
        }
      }
      if (match.remainingSec === 0) {
        if (match.activePlayer === match.firstStarter && !match.isFinalEqualizingTurn) {
          for (const p of match.players) {
            sendJson(p, { type: 'time_expired' });
          }
        } else if (!match.turnShooting) {
          finishMatch(match, 'time', null);
        }
      }
    }
  }, 1000);

  scheduleTurnWatchdog(match, AIM_IDLE_WATCHDOG_MS);
  broadcastPresence();
  return match;
}

function finishMatch(match, reason, forcedWinner) {
  if (match.finished) return;
  match.finished = true;
  clearMatchTimers(match);

  let winner;
  if (forcedWinner === 0 || forcedWinner === 1) {
    winner = forcedWinner;
  } else if (match.scores[0] > match.scores[1]) {
    winner = 0;
  } else if (match.scores[1] > match.scores[0]) {
    winner = 1;
  } else {
    winner = 'draw';
  }

  for (const p of match.players) {
    if (p.ws.readyState === WebSocket.OPEN) {
      sendJson(p, {
        type: 'match_over',
        reason,
        winner,
        scores: [...match.scores],
        stoneCounts: [...match.stoneCounts],
      });
    }
  }

  if (reason !== 'time') {
    detachAndDeleteMatch(match);
  }
}

function detachAndDeleteMatch(match) {
  clearMatchTimers(match);
  for (const p of match.players) {
    if (p.matchId === match.id) {
      p.matchId = null;
      p.playerIndex = null;
      p.roomCode = null;
    }
  }
  matches.delete(match.id);
}

function advanceTurn(match, shooterIdx, brokenStoneIds, stoneStates, nextLauncherX) {
  if (match.finished) return;
  if (match.watchdogTimer) {
    clearTimeout(match.watchdogTimer);
    match.watchdogTimer = null;
  }

  let brokeBonus = false;
  const processedBroken = new Set();

  if (Array.isArray(brokenStoneIds)) {
    for (const rawId of brokenStoneIds.slice(0, 64)) {
      const id = Number(rawId);
      if (!Number.isInteger(id) || processedBroken.has(id)) continue;
      const st = match.stones.get(id);
      if (!st || st.hp <= 0) continue;
      processedBroken.add(id);
      st.hp = 0;
      match.stones.delete(id);
      match.scores[shooterIdx] += st.points;
      match.stoneCounts[shooterIdx] += st.isBonusStone ? 2 : 1;
      if (st.isBonusStone) brokeBonus = true;
    }
  }

  if (Array.isArray(stoneStates)) {
    for (const entry of stoneStates.slice(0, 64)) {
      if (!entry || typeof entry !== 'object') continue;
      const id = Number(entry.id);
      const hp = Math.round(Number(entry.hp));
      if (!Number.isInteger(id) || !Number.isFinite(hp)) continue;
      const st = match.stones.get(id);
      if (!st) continue;
      if (hp >= 1 && hp < st.hp) {
        st.hp = hp;
      }
    }
  }

  if (brokeBonus) {
    for (const k of PRANK_KINDS) {
      match.prankCd[shooterIdx][k] = 0;
    }
  }

  if (match.remainingSec <= 0) {
    const secondPlayer = match.firstStarter === 0 ? 1 : 0;
    if (match.isFinalEqualizingTurn || shooterIdx === secondPlayer) {
      finishMatch(match, 'time', null);
      return;
    }
    match.isFinalEqualizingTurn = true;
  }

  let boardRefreshed = false;
  if (match.stones.size === 0) {
    generateSymmetricWave(match, false);
    boardRefreshed = true;
  } else if (match.stones.size < 12) {
    generateSymmetricWave(match, false);
  }

  const nextActive = shooterIdx === 0 ? 1 : 0;
  match.turnId += 1;
  match.activePlayer = nextActive;
  match.turnShooting = false;
  match.prankUsedThisTurn = [false, false];
  for (const k of PRANK_KINDS) {
    match.prankCd[nextActive][k] = Math.max(0, match.prankCd[nextActive][k] - 1);
  }

  const clampedX =
    nextLauncherX !== null && isFiniteNum(nextLauncherX)
      ? clamp(nextLauncherX, -HALF_W + 0.65, HALF_W - 0.65)
      : null;

  const payload = {
    type: 'turn_change',
    turnId: match.turnId,
    activePlayer: match.activePlayer,
    scores: [...match.scores],
    stoneCounts: [...match.stoneCounts],
    stones: serializeStones(match),
    boardRefreshed,
    remainingSec: match.remainingSec,
    isFinalEqualizingTurn: match.isFinalEqualizingTurn,
    lastShooterIndex: shooterIdx,
    lastShooterX: clampedX,
  };

  for (const p of match.players) {
    sendJson(p, payload);
  }

  scheduleTurnWatchdog(match, AIM_IDLE_WATCHDOG_MS);
}

function tryMatchQueue(joining) {
  for (let i = queue.length - 1; i >= 0; i--) {
    const cand = clients.get(queue[i]);
    if (!cand || cand.ws.readyState !== WebSocket.OPEN || cand.matchId || !cand.inQueue) {
      queue.splice(i, 1);
    }
  }

  let matchIdx = queue.findIndex((id) => {
    if (id === joining.id) return false;
    const c = clients.get(id);
    return c && c.preferredDuration === joining.preferredDuration;
  });
  if (matchIdx === -1) {
    matchIdx = queue.findIndex((id) => id !== joining.id);
  }

  if (matchIdx === -1) return false;
  const oppId = queue.splice(matchIdx, 1)[0];
  const opp = clients.get(oppId);
  if (!opp) return false;

  opp.inQueue = false;
  joining.inQueue = false;
  startMatch(opp, joining, opp.preferredDuration, null, 0);
  return true;
}

function handleClientLeaveOrDisconnect(client, isDisconnect) {
  removeFromQueue(client);
  removeHostedRoom(client);

  if (client.matchId) {
    const match = matches.get(client.matchId);
    if (match) {
      if (!match.finished) {
        const oppIdx = client.playerIndex === 0 ? 1 : 0;
        finishMatch(match, isDisconnect ? 'disconnect' : 'opponent_left', oppIdx);
      } else {
        detachAndDeleteMatch(match);
      }
    } else {
      client.matchId = null;
      client.playerIndex = null;
    }
  }
}

// ============================================================================
// WEBSOCKET MESAJ YÖNLENDİRİCİSİ
// ============================================================================

function handleMessage(client, raw) {
  const now = Date.now();
  if (now - client.rateWindowStart >= 1000) {
    client.rateWindowStart = now;
    client.rateCount = 1;
  } else {
    client.rateCount += 1;
    if (client.rateCount > 90) return;
  }

  let msg;
  try {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    msg = parsed;
  } catch {
    return;
  }

  const type = typeof msg.type === 'string' ? msg.type : '';
  if (!type) return;

  if (type === 'ping') {
    sendJson(client, {
      type: 'pong',
      t: isFiniteNum(msg.t) ? msg.t : now,
      serverTime: now,
    });
    return;
  }

  switch (type) {
    case 'quick_match': {
      handleClientLeaveOrDisconnect(client, false);
      client.profile = sanitizeProfile(msg.profile, msg.name);
      client.loadout = sanitizeLoadout(msg.loadout, client.profile.name);
      client.preferredDuration = normalizeDuration(msg.durationSec ?? msg.matchDurationSec);

      if (!tryMatchQueue(client)) {
        client.inQueue = true;
        queue.push(client.id);
        sendJson(client, { type: 'queue_joined', queueCount: queue.length });
        broadcastPresence();
      }
      return;
    }

    case 'create_room': {
      handleClientLeaveOrDisconnect(client, false);
      client.profile = sanitizeProfile(msg.profile, msg.name);
      client.loadout = sanitizeLoadout(msg.loadout, client.profile.name);
      client.preferredDuration = normalizeDuration(msg.durationSec ?? msg.matchDurationSec);

      const code = generateUniqueRoomCode();
      rooms.set(code, {
        code,
        hostId: client.id,
        durationSec: client.preferredDuration,
        createdAt: now,
      });
      client.roomCode = code;
      sendJson(client, {
        type: 'room_created',
        code,
        roomCode: code,
        durationSec: client.preferredDuration,
      });
      return;
    }

    case 'join_room': {
      const code = sanitizeRoomCode(msg.code ?? msg.roomCode);
      if (code.length < 4) {
        sendJson(client, { type: 'room_error', message: 'Geçersiz oda kodu.' });
        return;
      }
      const room = rooms.get(code);
      if (!room) {
        sendJson(client, { type: 'room_error', message: 'Oda bulunamadı veya kapandı.' });
        return;
      }
      if (room.hostId === client.id) {
        sendJson(client, { type: 'room_error', message: 'Kendi odana zaten bağlısın.' });
        return;
      }
      const host = clients.get(room.hostId);
      if (!host || host.ws.readyState !== WebSocket.OPEN || host.matchId) {
        rooms.delete(code);
        sendJson(client, { type: 'room_error', message: 'Oda sahibi çevrimdışı.' });
        return;
      }

      handleClientLeaveOrDisconnect(client, false);
      client.profile = sanitizeProfile(msg.profile, msg.name);
      client.loadout = sanitizeLoadout(msg.loadout, client.profile.name);
      startMatch(host, client, room.durationSec, code, 0);
      return;
    }

    case 'leave_match': {
      handleClientLeaveOrDisconnect(client, false);
      sendJson(client, { type: 'queue_left' });
      broadcastPresence();
      return;
    }

    case 'rematch': {
      if (!client.matchId || client.playerIndex === null) return;
      const match = matches.get(client.matchId);
      if (!match || !match.finished) return;

      const myIdx = client.playerIndex;
      const opp = match.players[1 - myIdx];
      if (!opp || opp.ws.readyState !== WebSocket.OPEN || opp.matchId !== match.id) {
        sendJson(client, { type: 'room_error', message: 'Rakip odadan ayrıldı.' });
        detachAndDeleteMatch(match);
        return;
      }

      match.rematchReady[myIdx] = true;
      if (match.rematchReady[0] && match.rematchReady[1]) {
        const [p0, p1] = match.players;
        const nextStarter = match.firstStarter === 0 ? 1 : 0;
        const dur = match.durationSec;
        const rc = match.roomCode;
        detachAndDeleteMatch(match);
        startMatch(p0, p1, dur, rc, nextStarter);
      } else {
        sendJson(opp, { type: 'opp_rematch' });
      }
      return;
    }

    default:
      break;
  }

  if (!client.matchId || client.playerIndex === null) return;
  const match = matches.get(client.matchId);
  if (!match || match.finished) return;

  const myIdx = client.playerIndex;
  const opp = match.players[1 - myIdx];

  switch (type) {
    case 'aim': {
      const x = isFiniteNum(msg.x) ? clamp(msg.x, -HALF_W + 0.5, HALF_W - 0.5) : null;
      const angle = isFiniteNum(msg.angle) ? clamp(msg.angle, -Math.PI, Math.PI) : null;
      const dragging = Boolean(msg.dragging);
      sendJson(opp, { type: 'opp_aim', playerIndex: myIdx, x, angle, dragging });
      return;
    }

    case 'shoot': {
      if (match.activePlayer !== myIdx || match.turnShooting) return;
      const reqTurnId = Number(msg.turnId);
      if (Number.isFinite(reqTurnId) && reqTurnId !== match.turnId) return;

      const x = isFiniteNum(msg.x) ? clamp(msg.x, -HALF_W + 0.5, HALF_W - 0.5) : 0;
      const angle = isFiniteNum(msg.angle) ? clamp(msg.angle, -Math.PI + 0.12, -0.12) : -Math.PI / 2;
      const vx = isFiniteNum(msg.vx) ? clamp(msg.vx, -60, 60) : Math.cos(angle) * 19;
      const vz = isFiniteNum(msg.vz) ? clamp(msg.vz, -60, 60) : Math.sin(angle) * 19;

      const rawOrbs = Array.isArray(msg.orbs) ? msg.orbs : [];
      const sanitizedOrbs = [];
      for (let i = 0; i < FAIR_RULES.orbs; i++) {
        const candidate = typeof rawOrbs[i] === 'string' ? rawOrbs[i] : 'normal';
        sanitizedOrbs.push(VALID_ORB_ELEMS.has(candidate) ? candidate : 'normal');
      }

      match.turnShooting = true;
      scheduleTurnWatchdog(match, VOLLEY_WATCHDOG_MS);

      sendJson(opp, {
        type: 'opp_shoot',
        turnId: match.turnId,
        playerIndex: myIdx,
        x,
        angle,
        vx,
        vz,
        power: 1,
        orbs: sanitizedOrbs,
      });
      return;
    }

    case 'turn_end': {
      if (match.activePlayer !== myIdx) return;
      const reqTurnId = Number(msg.turnId);
      if (Number.isFinite(reqTurnId) && reqTurnId !== match.turnId) return;

      const brokenIds = Array.isArray(msg.brokenStoneIds) ? msg.brokenStoneIds : [];
      const stoneStates = Array.isArray(msg.stoneStates) ? msg.stoneStates : [];
      const nextLauncherX = isFiniteNum(msg.nextLauncherX) ? msg.nextLauncherX : null;

      advanceTurn(match, myIdx, brokenIds, stoneStates, nextLauncherX);
      return;
    }

    case 'prank':
    case 'prank_pie':
    case 'prank_gun':
    case 'prank_glove':
    case 'prank_horn':
    case 'prank_slap':
    case 'prank_coffee': {
      const rawKind = (type === 'prank' ? String(msg.kind ?? msg.prank ?? '') : type.slice(6))
        .replace(/^prank_/, '')
        .toLowerCase();
      if (!PRANK_KINDS.includes(rawKind)) return;

      if (match.prankUsedThisTurn[myIdx] || match.prankCd[myIdx][rawKind] > 0) {
        sendJson(client, {
          type: 'prank_cooldown',
          kind: rawKind,
          cooldown: match.prankCd[myIdx][rawKind],
          message: '⏳ Bu tur şaka hakkını zaten kullandın!',
        });
        return;
      }

      match.prankUsedThisTurn[myIdx] = true;
      match.prankCd[myIdx][rawKind] = 2;
      sendJson(opp, { type: 'prank', kind: rawKind, playerIndex: myIdx });
      return;
    }

    case 'speech_text': {
      const text = String(msg.text ?? '')
        .replace(/[\u0000-\u001F\u007F]/g, '')
        .trim()
        .slice(0, 90);
      if (!text) return;
      sendJson(opp, { type: 'opp_speech', sender: client.profile.name, text });
      return;
    }

    case 'voice_state': {
      sendJson(opp, {
        type: 'opp_voice_state',
        active: Boolean(msg.active),
        speaking: Boolean(msg.speaking),
      });
      return;
    }

    case 'rtc_offer':
    case 'rtc_answer':
    case 'rtc_ice': {
      if (!msg.payload || typeof msg.payload !== 'object') return;
      sendJson(opp, { type, payload: msg.payload });
      return;
    }

    default:
      return;
  }
}

// ============================================================================
// HTTP + WEBSOCKET SUNUCU BAŞLATMA
// ============================================================================

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Harici HTML istemcilerinden /health erişimi için CORS
app.use((_req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  next();
});

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    status: 'ok',
    online: clients.size,
    queue: queue.length,
    rooms: rooms.size,
    activeMatches: matches.size,
    uptimeSec: Math.round(process.uptime()),
  });
});

// İstersen tek HTML dosyasını bu klasöre "index.html" veya "public/index.html" olarak koyarsan otomatik sunar
const publicDir = path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir, { maxAge: '1h' }));
}

app.get('/', (_req, res) => {
  const candidates = [
    path.join(__dirname, 'public', 'index.html'),
    path.join(__dirname, 'index.html'),
    path.join(__dirname, 'prism-breach-3d.html'),
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) {
      res.sendFile(file);
      return;
    }
  }
  res.json({
    ok: true,
    service: 'Prism Breach 3D 1v1 WebSocket Server',
    wsEndpoint: '/ws',
    online: clients.size,
  });
});

const server = http.createServer(app);

const wss = new WebSocketServer({
  server,
  path: '/ws',
  perMessageDeflate: false,
  maxPayload: MAX_WS_PAYLOAD_BYTES,
});

wss.on('connection', (ws, req) => {
  try {
    req.socket.setNoDelay(true);
  } catch {}

  const id = crypto.randomUUID();
  const session = {
    id,
    ws,
    isAlive: true,
    profile: { name: 'Oyuncu', avatar: '🎯' },
    loadout: {
      name: 'Oyuncu',
      cannonId: 'classic',
      cookieId: null,
      characterId: 'robot',
      refereeId: 'classic',
      orbId: 'mix',
    },
    preferredDuration: DEFAULT_DURATION_SEC,
    inQueue: false,
    roomCode: null,
    matchId: null,
    playerIndex: null,
    rateWindowStart: Date.now(),
    rateCount: 0,
  };

  clients.set(id, session);

  sendJson(session, {
    type: 'welcome',
    peerId: id,
    onlineCount: clients.size,
    queueCount: queue.length,
  });
  broadcastPresence();

  ws.on('pong', () => {
    session.isAlive = true;
  });

  ws.on('message', (data) => {
    session.isAlive = true;
    handleMessage(session, data);
  });

  ws.on('close', () => {
    handleClientLeaveOrDisconnect(session, true);
    clients.delete(id);
    broadcastPresence();
  });

  ws.on('error', () => {});
});

const heartbeat = setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (now - room.createdAt > 15 * 60 * 1000) {
      rooms.delete(code);
    }
  }
  for (const session of clients.values()) {
    if (!session.isAlive) {
      try {
        session.ws.terminate();
      } catch {}
      continue;
    }
    session.isAlive = false;
    try {
      session.ws.ping();
    } catch {}
  }
}, HEARTBEAT_INTERVAL_MS);

wss.on('close', () => {
  clearInterval(heartbeat);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[Prism Breach 3D] 1v1 Server listening on http://0.0.0.0:${PORT} (WS: /ws)`);
});
