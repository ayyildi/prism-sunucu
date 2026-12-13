'use strict';
/**
 * Prism Breach 3D — Çevrimiçi 1v1 Oyun Sunucusu
 * ------------------------------------------------------------------
 *  - Sıfır bağımlılık (yalnızca Node.js >= 18). `node server.js` yeterli.
 *  - Aynı porttan index.html'i sunar (gzip/brotli) ve /ws üzerinden WebSocket konuşur.
 *  - Sunucu OTORİTEDİR: sıra, süre, puan, taş canı, rövanş ve kurallar sunucuda tutulur.
 *  - Oyun fiziği istemcide çalıştığı için istemci raporları (turn_end) doğrulanır ve
 *    sınırlandırılır; sırası olmayan oyuncunun hiçbir paketi oyunu etkileyemez.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

// ====================================================================
// AYARLAR (hepsi ortam değişkeniyle değiştirilebilir)
// ====================================================================
const envInt = (name, def) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : def;
};
const CFG = {
  port: envInt('PORT', 3000),
  host: process.env.HOST || '0.0.0.0',
  indexFile: process.env.INDEX_FILE || path.join(__dirname, 'index.html'),
  trustProxy: process.env.TRUST_PROXY !== '0',
  allowedOrigins: (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  allowAnyOrigin: process.env.ALLOW_ANY_ORIGIN === '1',
  disableCsp: process.env.DISABLE_CSP === '1',
  maxConnections: envInt('MAX_CONNECTIONS', 5000),
  maxConnPerIp: envInt('MAX_CONN_PER_IP', 30),
  // Test için süreleri hızlandırır (üretimde 1 bırak)
  timeScale: Number(process.env.TIME_SCALE) > 0 ? Number(process.env.TIME_SCALE) : 1,
  aimTimeoutMs: envInt('AIM_TIMEOUT_MS', 35000), // nişan alıp atış yapmama süresi
  aimGraceAfterExpiryMs: envInt('AIM_GRACE_MS', 10000), // süre bittikten sonra son atış için bekleme
  shotTimeoutMs: envInt('SHOT_TIMEOUT_MS', 22000), // atıştan sonra turn_end beklenecek azami süre
  afkForfeitTurns: envInt('AFK_FORFEIT_TURNS', 3), // art arda kaç boş tur = hükmen yenilgi
  roomWaitMs: envInt('ROOM_WAIT_MS', 10 * 60 * 1000), // kurulan odada rakip bekleme süresi
  rematchWindowMs: envInt('REMATCH_WINDOW_MS', 5 * 60 * 1000),
  crossDurationWaitMs: envInt('CROSS_WAIT_MS', 8000), // farklı süre tercihli eşleşme bekleme
  damagePerOrb: envInt('DAMAGE_PER_ORB', 10), // tur başına makul hasar tavanı (orb başına)
  damageSlack: envInt('DAMAGE_SLACK', 30),
};

const MAX_FRAME = 128 * 1024;
const MAX_MESSAGE = 128 * 1024;
const MAX_WRITE_BUFFER = 2 * 1024 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const HEARTBEAT_MS = 15000;
const DEAD_AFTER_MS = 45000;

// ====================================================================
// OYUN SABİTLERİ (istemciyle birebir uyumlu)
// ====================================================================
const RULES = { orbs: 10, baseDmg: 1, ballSpeedMultiplier: 1.0, fireIntervalMs: 55 };
const FAIR_BASE_BALL_SPEED = 19;
const DURATIONS = [60, 120, 300];
const DEFAULT_DURATION = 120;
const COLS = 8;
const HALF_W = (COLS * 1.05) / 2; // 4.2
const MAX_LAUNCHER_X = HALF_W - 0.65;
const MIN_LIVE_STONES = 12;
const PRANK_KINDS = ['pie', 'gun', 'glove', 'horn', 'slap', 'coffee'];
const PRANK_COOLDOWN_TURNS = 2;
const ORB_IDS = ['normal', 'fire', 'emerald', 'frost', 'bolt', 'titan', 'plasma', 'nova', 'void', 'rainbow'];
const CANNON_IDS = [
  'classic', 'honeycomb', 'dragon_scale', 'frost_rune', 'sakura_bloom',
  'cyber_circuit', 'tiger_stripe', 'pirate_brass', 'galaxy_vortex', 'royal_prism',
];
const CHARACTER_IDS = ['robot', 'pirate', 'chef', 'knight', 'ninja'];
const REFEREE_IDS = ['classic', 'neon', 'red', 'blue', 'green'];
const BLOCKED_SLOTS = new Set(['0,0', `${COLS - 1},0`]); // kenar bumper'lar

// ====================================================================
// YARDIMCILAR
// ====================================================================
const now = () => Date.now();
const log = (...a) => console.log(new Date().toISOString(), ...a);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const num = (v, lo, hi, fb) => (isNum(v) ? clamp(v, lo, hi) : fb);
const pick = (list, v, fb) => (typeof v === 'string' && list.includes(v) ? v : fb);
const scaled = (ms) => Math.max(1, Math.round(ms / CFG.timeScale));

function sanitizeName(raw) {
  const s = String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001F\u007F<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(s).slice(0, 18).join('');
}
function sanitizeAvatar(val, fb = '🎯') {
  if (typeof val !== 'string') return fb;
  const t = val.trim();
  if (!t) return fb;
  if (t.startsWith('data:image/')) {
    return t.length <= 32000 && /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(t) ? t : fb;
  }
  return Array.from(t.replace(/[\u0000-\u001F\u007F<>"]/g, '')).slice(0, 8).join('') || fb;
}
function sanitizeText(raw, max = 90) {
  return Array.from(
    String(raw == null ? '' : raw)
      .replace(/[\u0000-\u001F\u007F<>]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  )
    .slice(0, max)
    .join('');
}
function sanitizeLoadout(l) {
  const o = l && typeof l === 'object' ? l : {};
  return {
    cannonId: pick(CANNON_IDS, o.cannonId, 'classic'),
    cookieId: typeof o.cookieId === 'string' && /^[a-z0-9_]{1,32}$/.test(o.cookieId) ? o.cookieId : null,
    characterId: pick(CHARACTER_IDS, o.characterId, 'robot'),
    refereeId: pick(REFEREE_IDS, o.refereeId, 'classic'),
    orbId: pick(['mix', ...ORB_IDS], o.orbId, 'mix'),
  };
}
const normDuration = (s) => (DURATIONS.includes(Number(s)) ? Number(s) : DEFAULT_DURATION);

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function randomCode(len = 4) {
  let s = '';
  for (let i = 0; i < len; i++) s += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return s;
}

// ====================================================================
// MİNİMAL, SIKI WEBSOCKET (RFC 6455) UYGULAMASI
// ====================================================================
const EMPTY = Buffer.alloc(0);
const utf8 = new TextDecoder('utf-8', { fatal: true });

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

class WSConn {
  constructor(socket, head, ip) {
    this.socket = socket;
    this.ip = ip;
    this.buf = head && head.length ? Buffer.from(head) : EMPTY;
    this.closed = false;
    this.closing = false;
    this.fragOp = 0;
    this.frags = [];
    this.fragLen = 0;
    this.lastRx = now();
    this.pingSentAt = 0;
    this.rttMs = 80;
    this.onMessage = null;
    this.onClose = null;

    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30000);
    socket.setTimeout(0);
    socket.on('data', (c) => this._onData(c));
    socket.on('error', () => this._teardown());
    socket.on('close', () => this._teardown());
    socket.on('end', () => this._teardown());
    if (this.buf.length) this._parse();
  }

  _onData(chunk) {
    if (this.closed) return;
    this.lastRx = now();
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    try {
      this._parse();
    } catch (e) {
      this.fail(1011, 'internal');
    }
  }

  _parse() {
    while (!this.closed) {
      const buf = this.buf;
      if (buf.length < 2) return;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      let len = b1 & 0x7f;
      let off = 2;
      if (b0 & 0x70) return this.fail(1002, 'rsv');
      if (!(b1 & 0x80)) return this.fail(1002, 'unmasked');
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) return this.fail(1009, 'too big');
        len = Number(big);
        off = 10;
      }
      if (len > MAX_FRAME) return this.fail(1009, 'too big');
      const isControl = op >= 0x8;
      if (isControl && (!fin || len > 125)) return this.fail(1002, 'bad control');
      if (!(op === 0 || op === 1 || op === 2 || op === 8 || op === 9 || op === 10)) return this.fail(1002, 'opcode');
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const payload = Buffer.allocUnsafe(len);
      const start = off + 4;
      for (let i = 0; i < len; i++) payload[i] = buf[start + i] ^ mask[i & 3];
      const rest = buf.subarray(start + len);
      this.buf = rest.length ? rest : EMPTY;
      this._frame(fin, op, payload);
    }
  }

  _frame(fin, op, payload) {
    switch (op) {
      case 8: // close
        this.sendClose(1000, '');
        return;
      case 9: // ping
        this._write(encodeFrame(10, payload));
        return;
      case 10: // pong
        if (this.pingSentAt) {
          this.rttMs = clamp(now() - this.pingSentAt, 1, 5000);
          this.pingSentAt = 0;
        }
        return;
      case 1:
      case 2:
        if (this.fragOp) return this.fail(1002, 'frag');
        if (op === 2) return this.fail(1003, 'binary');
        this.fragOp = op;
        this.frags = [payload];
        this.fragLen = payload.length;
        break;
      case 0:
        if (!this.fragOp) return this.fail(1002, 'cont');
        this.fragLen += payload.length;
        if (this.fragLen > MAX_MESSAGE) return this.fail(1009, 'too big');
        this.frags.push(payload);
        break;
      default:
        return;
    }
    if (fin) {
      const data = this.frags.length === 1 ? this.frags[0] : Buffer.concat(this.frags);
      this.fragOp = 0;
      this.frags = [];
      this.fragLen = 0;
      let text;
      try {
        text = utf8.decode(data);
      } catch {
        return this.fail(1007, 'utf8');
      }
      if (this.onMessage) this.onMessage(text);
    }
  }

  _write(buf) {
    if (this.closed) return false;
    if (this.socket.writableLength > MAX_WRITE_BUFFER) {
      this.destroy();
      return false;
    }
    try {
      return this.socket.write(buf);
    } catch {
      this.destroy();
      return false;
    }
  }

  sendText(text) {
    return this._write(encodeFrame(1, Buffer.from(text, 'utf8')));
  }

  sendPing() {
    if (this.closed) return;
    this.pingSentAt = now();
    this._write(encodeFrame(9, Buffer.alloc(0)));
  }

  sendClose(code = 1000, reason = '') {
    if (this.closed || this.closing) return;
    this.closing = true;
    const r = Buffer.from(String(reason).slice(0, 100), 'utf8');
    const p = Buffer.allocUnsafe(2 + r.length);
    p.writeUInt16BE(code, 0);
    r.copy(p, 2);
    try {
      this.socket.write(encodeFrame(8, p));
      this.socket.end();
    } catch {}
    setTimeout(() => this.destroy(), 1500).unref();
  }

  fail(code, reason) {
    this.sendClose(code, reason);
    this.buf = EMPTY;
  }

  destroy() {
    try {
      this.socket.destroy();
    } catch {}
    this._teardown();
  }

  _teardown() {
    if (this.closed) return;
    this.closed = true;
    this.buf = EMPTY;
    this.frags = [];
    if (this.onClose) {
      const cb = this.onClose;
      this.onClose = null;
      try {
        cb();
      } catch (e) {
        log('onClose hatası', e);
      }
    }
  }
}

// ====================================================================
// SUNUCU DURUMU
// ====================================================================
const peers = new Set();
const ipCounts = new Map();
const rooms = new Map(); // code -> Room
let queue = []; // {peer, durationSec, since}
const joinFailsByIp = new Map(); // ip -> {n, until}

function send(peer, obj) {
  if (!peer || !peer.conn || peer.conn.closed) return false;
  return peer.conn.sendText(JSON.stringify(obj));
}

let presenceTimer = null;
let lastPresenceKey = '';
function schedulePresence() {
  if (presenceTimer) return;
  presenceTimer = setTimeout(() => {
    presenceTimer = null;
    const key = `${peers.size}:${queue.length}`;
    if (key === lastPresenceKey) return;
    lastPresenceKey = key;
    const text = JSON.stringify({ type: 'presence', onlineCount: peers.size, queueCount: queue.length });
    for (const p of peers) {
      if (p.room && p.room.phase === 'playing') continue; // maç sırasında gereksiz trafik yok
      if (!p.conn.closed) p.conn.sendText(text);
    }
  }, 1500);
  presenceTimer.unref();
}

class Peer {
  constructor(conn, ip) {
    this.conn = conn;
    this.ip = ip;
    this.id = crypto.randomBytes(6).toString('hex');
    this.name = 'Oyuncu';
    this.avatar = '🎯';
    this.loadout = sanitizeLoadout(null);
    this.durationSec = DEFAULT_DURATION;
    this.room = null;
    this.index = -1;
    this.tokens = 150;
    this.tokensAt = now();
    this.drops = 0;
    this.dropsAt = now();
    this.lastSpeechAt = 0;
    this.micActive = false;
  }
  allow() {
    const t = now();
    this.tokens = Math.min(150, this.tokens + ((t - this.tokensAt) / 1000) * 80);
    this.tokensAt = t;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    if (t - this.dropsAt > 10000) {
      this.drops = 0;
      this.dropsAt = t;
    }
    if (++this.drops > 300) this.conn.fail(1008, 'rate limit');
    return false;
  }
  setProfile(msg) {
    const prof = msg.profile && typeof msg.profile === 'object' ? msg.profile : {};
    this.name = sanitizeName(prof.name || msg.name) || 'Oyuncu';
    this.avatar = sanitizeAvatar(prof.avatar, '🎯');
    this.loadout = sanitizeLoadout(msg.loadout);
    if (msg.durationSec !== undefined) this.durationSec = normDuration(msg.durationSec);
  }
  publicInfo() {
    return {
      name: this.name,
      avatar: this.avatar,
      cannonId: this.loadout.cannonId,
      cookieId: this.loadout.cookieId,
      characterId: this.loadout.characterId,
      refereeId: this.loadout.refereeId,
      orbId: this.loadout.orbId,
      micActive: this.micActive,
    };
  }
}

// ====================================================================
// ODA / MAÇ
// ====================================================================
const stonePoints = (st) => (st.isBonusStone ? 25 : st.type === 'tnt' || st.type === 'laser' ? 15 : st.type === 'ice' ? 12 : 10);
const stonePayload = (st) => ({
  id: st.id,
  col: st.col,
  rowOffset: st.rowOffset,
  type: st.type,
  hp: st.hp,
  maxHp: st.maxHp,
  points: st.points,
  isBonusStone: st.isBonusStone,
});

class Room {
  constructor(code, kind, durationSec) {
    this.code = code;
    this.kind = kind; // 'quick' | 'private'
    this.durationSec = durationSec;
    this.phase = 'waiting'; // waiting | playing | ended
    this.players = [null, null]; // Peer
    this.first = 0;
    this.createdAt = now();
    this.timers = {};
    this.resetMatchState();
    this.rematch = [false, false];
  }

  resetMatchState() {
    this.scores = [0, 0];
    this.counts = [0, 0];
    this.stones = new Map();
    this.nextStoneId = 1;
    this.turn = null;
    this.turnsTaken = [0, 0];
    this.afk = [0, 0];
    this.expired = false;
    this.endAt = 0;
    this.prankUsed = [false, false];
    this.prankCd = [{}, {}];
    this.finalTurn = false;
  }

  peerList() {
    return this.players.filter(Boolean);
  }

  broadcast(obj) {
    const text = JSON.stringify(obj);
    for (const p of this.peerList()) if (!p.conn.closed) p.conn.sendText(text);
  }

  setTimer(name, ms, fn) {
    this.clearTimer(name);
    const t = setTimeout(() => {
      delete this.timers[name];
      try {
        fn();
      } catch (e) {
        log(`[${this.code}] zamanlayıcı hatası (${name})`, e);
      }
    }, ms);
    this.timers[name] = t;
  }
  clearTimer(name) {
    if (this.timers[name]) {
      clearTimeout(this.timers[name]);
      delete this.timers[name];
    }
  }
  clearAllTimers() {
    for (const k of Object.keys(this.timers)) {
      clearTimeout(this.timers[k]);
      clearInterval(this.timers[k]);
    }
    this.timers = {};
  }

  remainingSec() {
    if (!this.endAt) return this.durationSec;
    return Math.max(0, Math.ceil(((this.endAt - now()) * CFG.timeScale) / 1000));
  }

  // ---------- taş üretimi (AI modundaki simetrik mantığın birebir aynısı) ----------
  slotOccupied(col, k) {
    for (const st of this.stones.values()) if (st.col === col && st.rowOffset === k) return true;
    return false;
  }

  spawnWave(initial) {
    const baseHp = Math.max(3, Math.round(RULES.baseDmg * 3.1));
    const minHp = Math.max(2, Math.round(RULES.baseDmg * 1.8));
    const added = [];
    for (const k of [-2, -1, 0]) {
      const isEdgeRow = k === -2;
      for (let c = 0; c < COLS; c++) {
        const mc = COLS - 1 - c;
        if (k === 0 && c >= mc) continue; // merkez satırda her çift yalnızca bir kez
        const mk = -k;
        if (BLOCKED_SLOTS.has(`${c},${k}`) || BLOCKED_SLOTS.has(`${mc},${mk}`)) continue;
        if (this.slotOccupied(c, k) || this.slotOccupied(mc, mk)) continue;
        const skip = initial ? (isEdgeRow ? 0.3 : 0.16) : 0.38;
        if (Math.random() < skip) continue;
        const roll = Math.random();
        let type = 'normal';
        let isBonusStone = false;
        if (roll < 0.12) isBonusStone = true;
        else if (roll < 0.19) type = 'tnt';
        else if (roll < 0.25) type = 'laser';
        else if (roll < 0.33) type = 'ice';
        const mult = isBonusStone ? 1.35 : type === 'tnt' ? 0.85 : type === 'ice' ? 0.88 : 1.0;
        const hp = Math.max(minHp, Math.round(baseHp * mult * (0.78 + Math.random() * 0.44)));
        for (const [col, row] of [[c, k], [mc, mk]]) {
          const st = { id: this.nextStoneId++, col, rowOffset: row, type, isBonusStone, hp, maxHp: hp, points: 0 };
          st.points = stonePoints(st);
          this.stones.set(st.id, st);
          added.push(st);
        }
      }
    }
    return added;
  }

  aliveStones() {
    return [...this.stones.values()].sort((a, b) => a.id - b.id).map(stonePayload);
  }

  // ---------- maç başlat ----------
  startMatch() {
    this.clearAllTimers();
    this.resetMatchState();
    this.phase = 'playing';
    this.rematch = [false, false];
    this.spawnWave(true);
    this.endAt = now() + (this.durationSec * 1000) / CFG.timeScale;
    const [p0, p1] = this.players;
    const infos = [p0.publicInfo(), p1.publicInfo()];
    const profiles = infos.map((i) => ({ name: i.name, avatar: i.avatar }));
    this.beginTurn(this.first, false, true);
    for (let i = 0; i < 2; i++) {
      send(this.players[i], {
        type: 'match_start',
        roomCode: this.kind === 'private' ? this.code : null,
        playerIndex: i,
        isInitiator: i === 0,
        activePlayer: this.first,
        turnId: 1,
        rules: { ...RULES },
        matchDurationSec: this.durationSec,
        remainingSec: this.durationSec,
        scores: [0, 0],
        stoneCounts: [0, 0],
        players: infos,
        opponent: infos[1 - i],
        profiles,
        stones: this.aliveStones(),
        serverTime: now(),
      });
    }
    // süre sayacı + periyodik senkron
    this.setTimer('clock', Math.max(1, this.endAt - now()), () => this.onClockExpired());
    this.timers.sync = setInterval(() => {
      if (this.phase !== 'playing' || this.expired) return;
      this.broadcast({ type: 'timer_sync', timeLeft: this.remainingSec() });
    }, scaled(4000));
    log(`[${this.code}] maç başladı (${this.kind}) ${p0.name} vs ${p1.name} / ${this.durationSec}sn`);
  }

  onClockExpired() {
    if (this.phase !== 'playing' || this.expired) return;
    this.expired = true;
    if (this.timers.sync) {
      clearInterval(this.timers.sync);
      delete this.timers.sync;
    }
    this.broadcast({ type: 'time_expired' });
    if (this.turn && this.turn.phase === 'aim') this.armAimTimer();
  }

  // ---------- tur yönetimi ----------
  beginTurn(active, isFinal, isFirst = false) {
    const id = isFirst ? 1 : this.turn.id + 1;
    this.turn = { id, active, phase: 'aim', startedAt: now(), shot: null };
    this.finalTurn = Boolean(isFinal);
    this.prankUsed = [false, false];
    // bekleme sayaçları: kendi turu başladığında 1 azalır (istemciyle aynı)
    const cd = this.prankCd[active];
    for (const k of Object.keys(cd)) cd[k] = Math.max(0, cd[k] - 1);
    this.armAimTimer();
  }

  armAimTimer() {
    const t = this.turn;
    if (!t || t.phase !== 'aim') return;
    const ms = this.expired ? scaled(CFG.aimGraceAfterExpiryMs) : scaled(CFG.aimTimeoutMs);
    const turnId = t.id;
    this.setTimer('aim', ms, () => {
      if (!this.turn || this.turn.id !== turnId || this.turn.phase !== 'aim') return;
      // Atış yapmadı: turu pas geç
      const a = this.turn.active;
      this.afk[a] += 1;
      log(`[${this.code}] oyuncu ${a} turu boş geçti (${this.afk[a]})`);
      if (this.afk[a] >= CFG.afkForfeitTurns) {
        this.endMatch('forfeit', 1 - a);
        return;
      }
      this.finishTurn(null, null);
    });
  }

  handleAim(p, msg) {
    const t = this.turn;
    if (this.phase !== 'playing' || !t || t.active !== p.index) return;
    if (t.phase !== 'aim' && t.phase !== 'flying') return;
    const dragging = t.phase === 'aim' ? msg.dragging !== false : false;
    const out = {
      type: 'aim',
      playerIndex: p.index,
      x: num(msg.x, -MAX_LAUNCHER_X, MAX_LAUNCHER_X, 0),
      angle: num(msg.angle, -Math.PI, 0, -Math.PI / 2),
      dragging,
    };
    t.lastX = out.x;
    send(this.players[1 - p.index], out);
  }

  handleShoot(p, msg) {
    const t = this.turn;
    if (this.phase !== 'playing' || !t || t.active !== p.index || t.phase !== 'aim') return;
    if (msg.turnId !== undefined && msg.turnId !== t.id) return;
    const x = num(msg.x, -MAX_LAUNCHER_X, MAX_LAUNCHER_X, t.lastX || 0);
    let angle;
    if (isNum(msg.angle)) angle = msg.angle;
    else if (isNum(msg.vx) && isNum(msg.vz)) angle = Math.atan2(msg.vz, msg.vx);
    else angle = -Math.PI / 2;
    angle = clamp(angle, -Math.PI + 0.14, -0.14); // her zaman rakibe doğru
    const speed = FAIR_BASE_BALL_SPEED * RULES.ballSpeedMultiplier;
    let orbs = Array.isArray(msg.orbs) ? msg.orbs.slice(0, RULES.orbs).map((o) => pick(ORB_IDS, o, 'normal')) : [];
    if (orbs.length === 0) orbs = ['normal'];

    t.phase = 'flying';
    t.shot = { x, angle };
    this.afk[p.index] = 0;
    this.clearTimer('aim');
    const turnId = t.id;
    this.setTimer('shot', scaled(CFG.shotTimeoutMs), () => {
      if (!this.turn || this.turn.id !== turnId || this.turn.phase !== 'flying') return;
      log(`[${this.code}] atış zaman aşımı → tur sunucu tarafından kapatıldı`);
      this.finishTurn(null, p.index);
    });
    send(this.players[1 - p.index], {
      type: 'shoot',
      playerIndex: p.index,
      turnId,
      x,
      angle,
      vx: Math.cos(angle) * speed,
      vz: Math.sin(angle) * speed,
      power: 1,
      orbs,
    });
  }

  handleTurnEnd(p, msg) {
    const t = this.turn;
    if (this.phase !== 'playing' || !t || t.active !== p.index || t.phase !== 'flying') return;
    if (msg.turnId !== t.id) return;
    t.phase = 'settling';
    this.clearTimer('shot');
    this.finishTurn(msg, p.index);
  }

  // İstemci raporunu doğrular ve uygular; ardından (küçük bir yerleşme gecikmesiyle) sırayı değiştirir.
  applyReport(shooter, msg) {
    const brokenIds = new Set();
    const hpMap = new Map();
    if (msg) {
      if (Array.isArray(msg.brokenStoneIds)) {
        for (const id of msg.brokenStoneIds.slice(0, 100)) {
          if (typeof id === 'number' || typeof id === 'string') brokenIds.add(String(id));
        }
      }
      if (Array.isArray(msg.stoneStates)) {
        for (const s of msg.stoneStates.slice(0, 200)) {
          if (s && (typeof s.id === 'number' || typeof s.id === 'string') && isNum(Number(s.hp))) {
            hpMap.set(String(s.id), Math.floor(Number(s.hp)));
          }
        }
      }
    }
    let budget = RULES.orbs * RULES.baseDmg * CFG.damagePerOrb + CFG.damageSlack;
    let brokenNow = 0;
    const live = this.stones.size;
    for (const st of [...this.stones.values()].sort((a, b) => a.id - b.id)) {
      const key = String(st.id);
      let newHp = st.hp;
      if (brokenIds.has(key)) newHp = 0;
      else if (hpMap.has(key)) newHp = hpMap.get(key) <= 0 ? 0 : clamp(hpMap.get(key), 1, st.maxHp);
      if (newHp === st.hp) continue;
      if (newHp > st.hp) {
        st.hp = newHp; // iyileştirme (maxHp ile sınırlı)
        continue;
      }
      const loss = st.hp - newHp;
      if (loss > budget) continue; // makul hasar tavanı aşıldı: bu taş değişmeden kalır
      budget -= loss;
      if (newHp <= 0) {
        this.stones.delete(st.id);
        brokenNow++;
        if (shooter !== null && shooter !== undefined) {
          this.scores[shooter] += st.points;
          this.counts[shooter] += st.isBonusStone ? 2 : 1;
        }
      } else {
        st.hp = newHp;
      }
    }
    if (brokenNow >= 10 && brokenNow >= live * 0.6) {
      log(`[${this.code}] dikkat: oyuncu ${shooter} tek turda ${brokenNow}/${live} taş kırdı`);
    }
  }

  finishTurn(msg, shooter) {
    const t = this.turn;
    if (!t) return;
    const active = t.active;
    t.phase = 'settling';
    this.clearTimer('aim');
    this.clearTimer('shot');
    if (msg && shooter === active) this.applyReport(active, msg);
    const lastX = msg && isNum(msg.nextLauncherX) ? clamp(msg.nextLauncherX, -MAX_LAUNCHER_X, MAX_LAUNCHER_X) : undefined;
    const passive = this.players[1 - active];
    const delay = passive ? clamp(150 + passive.conn.rttMs / 2, 150, 450) : 150;
    const turnId = t.id;
    this.setTimer('settle', msg ? delay : 0, () => {
      if (this.phase !== 'playing' || !this.turn || this.turn.id !== turnId) return;
      this.advance(active, lastX);
    });
  }

  advance(prevActive, lastX) {
    this.turnsTaken[prevActive] += 1;
    let next = 1 - prevActive;
    let isFinal = false;
    if (this.expired) {
      if (this.turnsTaken[0] === this.turnsTaken[1]) {
        this.endMatch('time');
        return;
      }
      isFinal = true; // eşitleme: ikinci oyuncu da aynı sayıda tur oynar
    }
    let refreshed = false;
    if (!isFinal && this.stones.size < MIN_LIVE_STONES) refreshed = this.spawnWave(false).length > 0;
    this.beginTurn(next, isFinal);
    this.broadcast({
      type: 'turn_change',
      turnId: this.turn.id,
      activePlayer: next,
      scores: [...this.scores],
      stoneCounts: [...this.counts],
      stones: this.aliveStones(),
      boardRefreshed: false,
      newStones: refreshed,
      remainingSec: this.remainingSec(),
      lastShooterX: lastX,
      lastShooterIndex: prevActive,
      isFinalEqualizingTurn: isFinal,
    });
  }

  // ---------- şaka / ses / mesaj ----------
  handlePrank(p, kind) {
    if (this.phase !== 'playing' || !PRANK_KINDS.includes(kind)) return;
    const i = p.index;
    const cd = this.prankCd[i];
    if (this.prankUsed[i] || (cd[kind] || 0) > 0) {
      send(p, { type: 'prank_cooldown', message: '⏳ Biraz bekle, şaka henüz hazır değil!' });
      return;
    }
    this.prankUsed[i] = true;
    cd[kind] = PRANK_COOLDOWN_TURNS;
    send(this.players[1 - i], { type: 'prank', kind, playerIndex: i });
  }

  // ---------- bitiş ----------
  endMatch(reason, winnerOverride) {
    if (this.phase !== 'playing') return;
    this.clearAllTimers();
    this.phase = 'ended';
    let winner;
    if (winnerOverride === 0 || winnerOverride === 1) winner = winnerOverride;
    else winner = this.scores[0] > this.scores[1] ? 0 : this.scores[0] < this.scores[1] ? 1 : 'draw';
    this.broadcast({
      type: 'match_end',
      reason,
      winner,
      scores: [...this.scores],
      stoneCounts: [...this.counts],
    });
    log(`[${this.code}] maç bitti (${reason}) skor ${this.scores.join('-')} kazanan=${winner}`);
    const forfeit = reason === 'forfeit' || reason === 'opponent_left' || reason === 'disconnect';
    if (forfeit) {
      this.destroy();
      return;
    }
    this.rematch = [false, false];
    this.setTimer('rematchWindow', CFG.rematchWindowMs, () => {
      this.notifyAll('room_error', 'Rövanş süresi doldu.');
      this.destroy();
    });
  }

  notifyAll(type, message) {
    this.broadcast({ type, message });
  }

  handleRematch(p) {
    if (this.phase !== 'ended') {
      send(p, { type: 'room_error', message: 'Rövanş için maçın bitmesi gerekir.' });
      return;
    }
    const other = this.players[1 - p.index];
    if (!other || other.conn.closed) {
      send(p, { type: 'room_error', message: 'Rakip odadan ayrıldı.' });
      return;
    }
    if (this.rematch[p.index]) return;
    this.rematch[p.index] = true;
    if (this.rematch[0] && this.rematch[1]) {
      this.first = 1 - this.first; // başlama hakkı dönüşümlü
      this.clearTimer('rematchWindow');
      this.startMatch();
    } else {
      send(other, { type: 'rematch_requested' });
    }
  }

  // Oyuncu ayrıldı / bağlantı koptu
  onPeerGone(peer, reason) {
    const idx = this.players.indexOf(peer);
    if (idx < 0) return;
    this.players[idx] = null;
    peer.room = null;
    peer.index = -1;
    const other = this.players[1 - idx];
    if (this.phase === 'playing') {
      // hükmen galibiyet (ayrılan oyuncuya paket gönderilmez)
      this.endMatch(reason === 'disconnect' ? 'disconnect' : 'opponent_left', 1 - idx);
      return;
    }
    if (other && !other.conn.closed && this.phase === 'ended') {
      send(other, { type: 'room_error', message: 'Rakip odadan ayrıldı.' });
    }
    this.destroy();
  }

  destroy() {
    this.clearAllTimers();
    rooms.delete(this.code);
    for (let i = 0; i < 2; i++) {
      const p = this.players[i];
      if (p && p.room === this) {
        p.room = null;
        p.index = -1;
      }
      this.players[i] = null;
    }
    this.phase = 'dead';
    schedulePresence();
  }
}

function newRoomCode() {
  for (let i = 0; i < 50; i++) {
    const c = randomCode(4);
    if (!rooms.has(c)) return c;
  }
  return randomCode(6);
}

// ====================================================================
// EŞLEŞTİRME
// ====================================================================
function removeFromQueue(peer) {
  const before = queue.length;
  queue = queue.filter((t) => t.peer !== peer);
  return queue.length !== before;
}

function leaveEverything(peer, reason) {
  const wasQueued = removeFromQueue(peer);
  if (peer.room) peer.room.onPeerGone(peer, reason);
  if (wasQueued) schedulePresence();
}

function tryMatchmaking() {
  queue = queue.filter((t) => !t.peer.conn.closed);
  let matched = true;
  while (matched) {
    matched = false;
    for (let i = 0; i < queue.length && !matched; i++) {
      const a = queue[i];
      let j = queue.findIndex((t, idx) => idx > i && t.durationSec === a.durationSec);
      if (j < 0 && now() - a.since >= CFG.crossDurationWaitMs) j = queue.findIndex((t, idx) => idx > i);
      if (j < 0) continue;
      const b = queue[j];
      queue.splice(j, 1);
      queue.splice(i, 1);
      const room = new Room(newRoomCode(), 'quick', a.durationSec);
      rooms.set(room.code, room);
      room.players = [a.peer, b.peer];
      room.first = crypto.randomInt(2);
      a.peer.room = room;
      a.peer.index = 0;
      b.peer.room = room;
      b.peer.index = 1;
      room.startMatch();
      matched = true;
    }
  }
  schedulePresence();
}

// ====================================================================
// MESAJ İŞLEME
// ====================================================================
const MSG_MAX = {
  quick_match: 40000,
  create_room: 40000,
  join_room: 40000,
  rtc_offer: 16384,
  rtc_answer: 16384,
  rtc_ice: 4096,
  turn_end: 16384,
};
const DEFAULT_MSG_MAX = 2048;

function ipFailBlocked(ip) {
  const f = joinFailsByIp.get(ip);
  return Boolean(f && f.n >= 10 && f.until > now());
}
function ipFailAdd(ip) {
  const t = now();
  let f = joinFailsByIp.get(ip);
  if (!f || f.until <= t) f = { n: 0, until: t + 60000 };
  f.n += 1;
  joinFailsByIp.set(ip, f);
}

function handleMessage(peer, raw) {
  if (!peer.allow()) return;
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') return;
  const type = msg.type;
  if (raw.length > (MSG_MAX[type] || DEFAULT_MSG_MAX)) return;
  const room = peer.room;

  switch (type) {
    case 'ping':
      send(peer, { type: 'pong', t: isNum(msg.t) ? msg.t : undefined });
      return;

    case 'quick_match': {
      if (room && room.phase === 'playing') {
        send(peer, { type: 'room_error', message: 'Zaten bir maçtasın.' });
        return;
      }
      leaveEverything(peer, 'leave');
      peer.setProfile(msg);
      queue.push({ peer, durationSec: peer.durationSec, since: now() });
      send(peer, { type: 'queue_joined', queueCount: queue.length });
      tryMatchmaking();
      return;
    }

    case 'leave_match': {
      const wasQueued = removeFromQueue(peer);
      if (wasQueued) {
        send(peer, { type: 'queue_left' });
        schedulePresence();
      }
      if (room) room.onPeerGone(peer, 'leave');
      return;
    }

    case 'create_room': {
      if (room && room.phase === 'playing') {
        send(peer, { type: 'room_error', message: 'Zaten bir maçtasın.' });
        return;
      }
      leaveEverything(peer, 'leave');
      peer.setProfile(msg);
      const r = new Room(newRoomCode(), 'private', peer.durationSec);
      rooms.set(r.code, r);
      r.players[0] = peer;
      peer.room = r;
      peer.index = 0;
      r.setTimer('waitExpire', CFG.roomWaitMs, () => {
        if (r.phase !== 'waiting') return;
        r.notifyAll('room_error', 'Oda süresi doldu.');
        r.destroy();
      });
      send(peer, { type: 'room_created', code: r.code, roomCode: r.code });
      return;
    }

    case 'join_room': {
      if (room && room.phase === 'playing') {
        send(peer, { type: 'room_error', message: 'Zaten bir maçtasın.' });
        return;
      }
      if (ipFailBlocked(peer.ip)) {
        send(peer, { type: 'room_error', message: 'Çok fazla hatalı deneme. Biraz bekle.' });
        return;
      }
      const code = String(msg.code || msg.roomCode || '')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 8);
      const target = rooms.get(code);
      if (!target || target.kind !== 'private') {
        ipFailAdd(peer.ip);
        send(peer, { type: 'room_error', message: 'Oda bulunamadı. Kodu kontrol et.' });
        return;
      }
      if (target.players[0] === peer) {
        send(peer, { type: 'room_error', message: 'Kendi odana katılamazsın.' });
        return;
      }
      if (target.phase !== 'waiting' || target.players[1]) {
        send(peer, { type: 'room_error', message: 'Oda dolu veya maç başladı.' });
        return;
      }
      if (!target.players[0] || target.players[0].conn.closed) {
        send(peer, { type: 'room_error', message: 'Oda sahibi ayrıldı.' });
        target.destroy();
        return;
      }
      leaveEverything(peer, 'leave');
      peer.setProfile(msg);
      target.clearTimer('waitExpire');
      target.players[1] = peer;
      peer.room = target;
      peer.index = 1;
      target.first = crypto.randomInt(2);
      target.startMatch();
      return;
    }

    case 'rematch':
      if (room) room.handleRematch(peer);
      else send(peer, { type: 'room_error', message: 'Rakip odadan ayrıldı.' });
      return;

    case 'aim':
      if (room) room.handleAim(peer, msg);
      return;
    case 'shoot':
      if (room) room.handleShoot(peer, msg);
      return;
    case 'turn_end':
      if (room) room.handleTurnEnd(peer, msg);
      return;

    case 'prank':
      if (room) room.handlePrank(peer, String(msg.kind || msg.prank || ''));
      return;

    case 'speech_text': {
      if (!room || room.phase === 'waiting' || room.phase === 'dead') return;
      const t = now();
      if (t - peer.lastSpeechAt < 600) return;
      const text = sanitizeText(msg.text, 90);
      if (!text) return;
      peer.lastSpeechAt = t;
      send(room.players[1 - peer.index], { type: 'opp_speech', text, sender: peer.name });
      return;
    }

    case 'voice_state': {
      if (!room || room.phase === 'waiting' || room.phase === 'dead') return;
      peer.micActive = Boolean(msg.active);
      send(room.players[1 - peer.index], {
        type: 'opp_voice_state',
        active: peer.micActive,
        speaking: peer.micActive && Boolean(msg.speaking),
      });
      return;
    }

    case 'rtc_offer':
    case 'rtc_answer':
    case 'rtc_ice': {
      if (!room || room.phase === 'waiting' || room.phase === 'dead') return;
      if (!msg.payload || typeof msg.payload !== 'object') return;
      send(room.players[1 - peer.index], { type, payload: msg.payload });
      return;
    }

    default: {
      // prank_pie, prank_gun, ... biçimi
      if (type.startsWith('prank_') && room) {
        room.handlePrank(peer, String(msg.kind || msg.prank || type.slice(6)));
      }
    }
  }
}

// ====================================================================
// HTTP: index.html + sağlık kontrolü
// ====================================================================
let indexCache = null;
function loadIndex() {
  try {
    const st = fs.statSync(CFG.indexFile);
    if (indexCache && indexCache.mtimeMs === st.mtimeMs) return indexCache;
    const raw = fs.readFileSync(CFG.indexFile);
    indexCache = {
      mtimeMs: st.mtimeMs,
      raw,
      gzip: zlib.gzipSync(raw, { level: 9 }),
      br: zlib.brotliCompressSync(raw, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length },
      }),
      etag: '"' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 20) + '"',
    };
    log(`index.html yüklendi (${(raw.length / 1024).toFixed(0)} KB)`);
    return indexCache;
  } catch (e) {
    return null;
  }
}

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "connect-src 'self' ws: wss: data: blob: https://cdn.jsdelivr.net",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ');

function baseHeaders(extra = {}) {
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'microphone=(self), camera=(), geolocation=(), payment=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    ...extra,
  };
  if (!CFG.disableCsp) h['Content-Security-Policy'] = CSP;
  return h;
}

function clientIp(req) {
  if (CFG.trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff) return xff.split(',')[0].trim().slice(0, 64);
  }
  return req.socket.remoteAddress || 'unknown';
}

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, baseHeaders({ Allow: 'GET, HEAD' }));
    return res.end();
  }
  if (url === '/' || url === '/index.html') {
    const f = loadIndex();
    if (!f) {
      res.writeHead(500, baseHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }));
      return res.end('index.html bulunamadı. server.js ile aynı klasöre koy.');
    }
    const headers = baseHeaders({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      ETag: f.etag,
      Vary: 'Accept-Encoding',
    });
    if (req.headers['if-none-match'] === f.etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    const ae = String(req.headers['accept-encoding'] || '');
    let body = f.raw;
    if (/\bbr\b/.test(ae)) {
      body = f.br;
      headers['Content-Encoding'] = 'br';
    } else if (/\bgzip\b/.test(ae)) {
      body = f.gzip;
      headers['Content-Encoding'] = 'gzip';
    }
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    return res.end(req.method === 'HEAD' ? undefined : body);
  }
  if (url === '/healthz') {
    res.writeHead(200, baseHeaders({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }));
    return res.end(JSON.stringify({ ok: true, online: peers.size, queue: queue.length, rooms: rooms.size }));
  }
  if (url === '/favicon.ico') {
    res.writeHead(204, baseHeaders());
    return res.end();
  }
  res.writeHead(404, baseHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }));
  res.end('Bulunamadı');
});
server.headersTimeout = 15000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 10000;
server.maxHeadersCount = 60;

function originAllowed(req) {
  if (CFG.allowAnyOrigin) return true;
  const origin = req.headers.origin;
  if (!origin) return true; // tarayıcı dışı istemciler
  if (CFG.allowedOrigins.length) return CFG.allowedOrigins.includes(origin);
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function rejectUpgrade(socket, code, text) {
  try {
    socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {}
  socket.destroy();
}

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  const url = (req.url || '').split('?')[0];
  if (url !== '/ws' && url !== '/ws/') return rejectUpgrade(socket, 404, 'Not Found');
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') return rejectUpgrade(socket, 400, 'Bad Request');
  if (!/\bupgrade\b/i.test(String(req.headers.connection || ''))) return rejectUpgrade(socket, 400, 'Bad Request');
  if (req.headers['sec-websocket-version'] !== '13') return rejectUpgrade(socket, 426, 'Upgrade Required');
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || Buffer.from(key, 'base64').length !== 16) return rejectUpgrade(socket, 400, 'Bad Request');
  if (!originAllowed(req)) return rejectUpgrade(socket, 403, 'Forbidden');
  const ip = clientIp(req);
  if (peers.size >= CFG.maxConnections) return rejectUpgrade(socket, 503, 'Service Unavailable');
  if ((ipCounts.get(ip) || 0) >= CFG.maxConnPerIp) return rejectUpgrade(socket, 429, 'Too Many Requests');

  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const conn = new WSConn(socket, head, ip);
  const peer = new Peer(conn, ip);
  peers.add(peer);
  ipCounts.set(ip, (ipCounts.get(ip) || 0) + 1);
  conn.onMessage = (text) => {
    try {
      handleMessage(peer, text);
    } catch (e) {
      log(`mesaj işleme hatası (${peer.id})`, e);
    }
  };
  conn.onClose = () => {
    peers.delete(peer);
    const n = (ipCounts.get(ip) || 1) - 1;
    if (n <= 0) ipCounts.delete(ip);
    else ipCounts.set(ip, n);
    try {
      leaveEverything(peer, 'disconnect');
    } catch (e) {
      log('ayrılma hatası', e);
    }
    schedulePresence();
  };
  send(peer, { type: 'welcome', peerId: peer.id, onlineCount: peers.size, queueCount: queue.length });
  schedulePresence();
});

// ====================================================================
// PERİYODİK İŞLER
// ====================================================================
setInterval(() => {
  const t = now();
  for (const p of peers) {
    if (t - p.conn.lastRx > DEAD_AFTER_MS) {
      p.conn.destroy();
    } else {
      p.conn.sendPing();
    }
  }
  for (const [ip, f] of joinFailsByIp) if (f.until <= t) joinFailsByIp.delete(ip);
}, HEARTBEAT_MS).unref();

setInterval(tryMatchmaking, 1000).unref();

// ====================================================================
// BAŞLAT / KAPAT
// ====================================================================
let shuttingDown = false;
function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${sig} alındı, kapatılıyor...`);
  server.close();
  for (const p of peers) p.conn.sendClose(1001, 'server restarting');
  setTimeout(() => process.exit(0), 2500).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (e) => log('uncaughtException', e));
process.on('unhandledRejection', (e) => log('unhandledRejection', e));

if (require.main === module) {
  loadIndex();
  server.listen(CFG.port, CFG.host, () => {
    log(`Sunucu hazır → http://localhost:${CFG.port}  (WebSocket: /ws)`);
    if (!fs.existsSync(CFG.indexFile)) log(`UYARI: ${CFG.indexFile} bulunamadı`);
  });
}

module.exports = { server, rooms, peers, CFG };
