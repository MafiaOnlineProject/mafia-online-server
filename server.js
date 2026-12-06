const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { run, get, all, hashToken, initDb } = require('./db');
const { 
  BOT_NAMES,
  normalizeSettings,
  isMafiaTeam,
  startGame, 
  resetRoomToWaiting, 
  checkWinCondition, 
  handlePlayerLeaveInPhase,
  advancePhaseIfExpired, 
  registerAction,
  pushLog
} = require('./gameEngine');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

function generateToken() {
  return crypto.randomBytes(24).toString('hex');
}

function generateRoomCode() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

const SEEN_UPDATE_MS = 10 * 1000;
const OFFLINE_MS = 90 * 1000;
const SERVER_STARTED_AT = Date.now();

async function authMiddleware(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
  if (!token) return res.status(401).json({ error: 'Требуется авторизация' });

  const user = await get(
    'SELECT id, username, last_seen_at FROM users WHERE token_hash = ?',
    [hashToken(token)]
  );
  if (!user) return res.status(401).json({ error: 'Недействительная сессия' });

  const now = Date.now();
  if (now - user.last_seen_at > SEEN_UPDATE_MS) {
    await run('UPDATE users SET last_seen_at = ? WHERE id = ?', [now, user.id]);
  }

  req.user = { id: user.id, username: user.username };
  next();
}

async function removeFromRoom(row, state, player) {
  if (row.status === 'WAITING') {
    state.players = state.players.filter((p) => p.id !== player.id);
  } else {
    player.isAlive = false;
    player.isLeft = true;
    delete state.dayVotes[player.id];

    if (state.phase !== 'GAME_OVER') {
      pushLog(state, `Игрок ${player.username} покинул игру.`, { type: 'leave' });
      const winMessage = checkWinCondition(state.players);
      if (winMessage) {
        state.phase = 'GAME_OVER';
        state.phaseEndsAt = null;
        state.lastAnnouncement = winMessage;
        pushLog(state, winMessage, { type: 'end' });
      } else {
        state = handlePlayerLeaveInPhase(state);
      }
    }
  }

  const humans = state.players.filter((p) => !p.isBot && !p.isLeft);
  if (!humans.length) {
    await run('DELETE FROM rooms WHERE id = ?', [row.id]);
    await run('DELETE FROM room_messages WHERE room_id = ?', [row.id]);
    return null;
  }

  if (!humans.some((p) => p.id === row.host_id)) row.host_id = humans[0].id;
  await run(
    'UPDATE rooms SET host_id = ?, game_state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [row.host_id, JSON.stringify(state), row.id]
  );
  return state;
}

async function dropOfflinePlayers(row, state) {
  if (Date.now() - SERVER_STARTED_AT < OFFLINE_MS) return state;

  const humans = state.players.filter((p) => !p.isBot && !p.isLeft);
  if (!humans.length) return state;

  const marks = humans.map(() => '?').join(',');
  const online = await all(
    `SELECT id FROM users WHERE id IN (${marks}) AND last_seen_at > ?`,
    [...humans.map((p) => p.id), Date.now() - OFFLINE_MS]
  );
  const onlineIds = new Set(online.map((u) => u.id));

  for (const player of humans) {
    if (onlineIds.has(player.id)) continue;
    state = await removeFromRoom(row, state, player);
    if (!state) return null;
  }
  return state;
}

async function sweepRooms() {
  const rooms = await all('SELECT id FROM rooms');

  for (const { id } of rooms) {
    await withRoomLock(id, async () => {
      const row = await get('SELECT * FROM rooms WHERE id = ?', [id]);
      if (!row) return;
      await dropOfflinePlayers(row, JSON.parse(row.game_state));
    });
  }
}

function getWriteChannel(state, userId) {
  const me = state.players.find((p) => p.id === userId && !p.isLeft);
  if (!me) return null;
  if (state.phase === 'WAITING' || state.phase === 'GAME_OVER') return 'public';
  if (!me.isAlive) return 'dead';
  if (state.phase === 'DAY_VOTING' || state.phase === 'DAY_RESULTS') return 'public';
  return isMafiaTeam(me.role) ? 'mafia' : null;
}

function getReadChannels(state, userId) {
  const me = state.players.find((p) => p.id === userId && !p.isLeft);
  if (!me) return [];
  if (state.phase === 'GAME_OVER') return ['public', 'mafia', 'dead'];
  const channels = ['public'];
  if (isMafiaTeam(me.role)) channels.push('mafia');
  if (!me.isAlive && state.phase !== 'WAITING') channels.push('dead');
  return channels;
}

async function flushBotChat(roomId, state) {
  if (!state.botChat?.length) return false;

  for (const m of state.botChat) {
    await run(
      `INSERT INTO room_messages (room_id, user_id, username, channel, text, day, created_at)
       VALUES (?, ?, ?, 'public', ?, ?, ?)`,
      [roomId, m.userId, m.username, m.text, m.day, Date.now()]
    );
  }
  state.botChat = [];
  return true;
}

async function findActiveRoom(userId) {
  const rows = await all('SELECT * FROM rooms ORDER BY id DESC');
  for (const row of rows) {
    try {
      const state = JSON.parse(row.game_state);
      if (state.players.some((p) => p.id === userId && !p.isLeft)) return { row, state };
    } catch {}
  }
  return null;
}

function roomSummary(row, state) {
  return {
    id: row.id,
    name: row.name,
    code: row.code,
    status: row.status,
    phase: state.phase,
    playerCount: state.players.filter((p) => !p.isLeft).length,
    maxPlayers: state.settings?.maxPlayers || 12,
    isPrivate: Boolean(state.settings?.isPrivate)
  };
}

const codeAttempts = new Map();
function codeRateLimited(userId) {
  const now = Date.now();
  const list = (codeAttempts.get(userId) || []).filter((t) => now - t < 60 * 1000);
  if (list.length >= 15) return true;
  list.push(now);
  codeAttempts.set(userId, list);
  return false;
}

const lastMsgAt = new Map();

function sanitizeRoomForUser(row, state, userId) {
  const me = state.players.find((p) => p.id === userId);
  const amIMafia = me && isMafiaTeam(me.role);
  const isGameOver = state.phase === 'GAME_OVER';
  const hideRoles = normalizeSettings(state.settings).hideRoles;

  const safePlayers = state.players.map((p) => {
    const isMe = p.id === userId;
    const isFellowMafia = amIMafia && isMafiaTeam(p.role);
    const canSeeRole = isGameOver || (!p.isAlive && !hideRoles) || isMe || isFellowMafia;

    return {
      id: p.id,
      username: p.username,
      isAlive: p.isAlive,
      isBot: Boolean(p.isBot),
      isLeft: Boolean(p.isLeft),
      role: canSeeRole ? p.role : null
    };
  });

  const safeNightActions = {
    MISTRESS: me?.role === 'MISTRESS' ? state.nightActions?.MISTRESS || null : null,
    DOCTOR: me?.role === 'DOCTOR' ? state.nightActions?.DOCTOR || null : null,
    MAFIA: amIMafia ? state.nightActions?.MAFIA || null : null,
    MANIAC: me?.role === 'MANIAC' ? state.nightActions?.MANIAC || null : null,
    DETECTIVE: me?.role === 'DETECTIVE' ? state.nightActions?.DETECTIVE || null : null
  };

  const revealVotes = state.phase === 'DAY_RESULTS' || state.phase === 'GAME_OVER';
  const myVote = state.dayVotes?.[userId];

  return {
    id: row.id,
    name: row.name,
    code: row.code,
    hostId: row.host_id,
    status: row.status,
    phase: state.phase,
    dayNumber: state.dayNumber,
    phaseEndsAt: state.phaseEndsAt,
    lastAnnouncement: state.lastAnnouncement,
    settings: normalizeSettings(state.settings),
    dayAlibiId: state.dayAlibiId || null,
    lastTargets: {
      MISTRESS: me?.role === 'MISTRESS' ? state.lastTargets?.MISTRESS || null : null,
      DOCTOR: me?.role === 'DOCTOR' ? state.lastTargets?.DOCTOR || null : null
    },
    players: safePlayers,
    nightActions: safeNightActions,
    dayVotes: revealVotes ? (state.dayVotes || {}) : (myVote ? { [userId]: myVote } : {}),
    chatChannel: getWriteChannel(state, userId),
    log: (state.log || [])
      .filter((e) => {
        if (e.visibleTo && e.visibleTo !== userId) return false;
        if (e.channel === 'mafia') return amIMafia;
        return e.channel === 'public';
      })
      .map(({ visibleTo, ...rest }) => rest)
  };
}

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const roomLocks = new Map();
function withRoomLock(roomId, fn) {
  const key = String(roomId);
  const prev = roomLocks.get(key) || Promise.resolve();
  const result = prev.then(fn);
  const tail = result.catch(() => {});
  roomLocks.set(key, tail);
  tail.then(() => { if (roomLocks.get(key) === tail) roomLocks.delete(key); });
  return result;
}

const roomRoute = (fn) => ah((req, res) => withRoomLock(req.params.id, () => fn(req, res)));

const auth = ah(authMiddleware);

app.set('trust proxy', 1);

// Отправка в чат
app.post('/api/rooms/:id/messages', auth, roomRoute(async (req, res) => {
  const row = await get('SELECT * FROM rooms WHERE id = ?', [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Комната закрыта' });

  const state = JSON.parse(row.game_state);
  const channel = getWriteChannel(state, req.user.id);
  if (!channel) return res.status(403).json({ error: 'Сейчас писать нельзя' });

  const text = String(req.body.text ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return res.status(400).json({ error: 'Пустое сообщение' });
  if (text.length > 200) return res.status(400).json({ error: 'Сообщение длиннее 200 символов' });

  const now = Date.now();
  const key = `${row.id}:${req.user.id}`;
  if (now - (lastMsgAt.get(key) || 0) < 1000) {
    return res.status(429).json({ error: 'Не так быстро' });
  }
  lastMsgAt.set(key, now);

  const result = await run(
    `INSERT INTO room_messages (room_id, user_id, username, channel, text, day, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [row.id, req.user.id, req.user.username, channel, text, state.dayNumber || 0, now]
  );

  await run(
    `DELETE FROM room_messages WHERE room_id = ? AND id NOT IN
       (SELECT id FROM room_messages WHERE room_id = ? ORDER BY id DESC LIMIT 300)`,
    [row.id, row.id]
  );

  res.json({ ok: true, id: result.id });
}));

// Чтение чата (только новые, по after)
app.get('/api/rooms/:id/messages', auth, ah(async (req, res) => {
  const roomId = Number(req.params.id);
  const row = await get('SELECT game_state FROM rooms WHERE id = ?', [roomId]);
  if (!row) return res.status(404).json({ error: 'Комната закрыта' });

  const state = JSON.parse(row.game_state);
  const channels = getReadChannels(state, req.user.id);
  if (!channels.length) return res.status(403).json({ error: 'Вы не в этой комнате' });

  const scope = channels.join(',');
  const after = req.query.scope === scope
    ? Math.max(0, parseInt(req.query.after, 10) || 0)
    : 0;

  const marks = channels.map(() => '?').join(',');
  const rows = await all(
    `SELECT id, user_id AS userId, username, channel, text, day, created_at AS at
       FROM room_messages
      WHERE room_id = ? AND id > ? AND channel IN (${marks})
      ORDER BY id DESC LIMIT 100`,
    [roomId, after, ...channels]
  );

  res.json({ scope, messages: rows.reverse() });
}));

const regAttempts = new Map();
function registerLimiter(req, res, next) {
  const now = Date.now();
  const windowMs = 60 * 1000;
  const max = 8;
  const list = (regAttempts.get(req.ip) || []).filter((t) => now - t < windowMs);
  if (list.length >= max) {
    return res.status(429).json({ error: 'Слишком много попыток, подождите минуту' });
  }
  list.push(now);
  regAttempts.set(req.ip, list);
  next();
}

//Регистрация
app.post('/api/auth/register', registerLimiter, ah(async (req, res) => {
  const username = typeof req.body.username === 'string'
    ? req.body.username.trim().replace(/\s+/g, ' ')
    : '';

  if (username.length < 2 || username.length > 16) {
    return res.status(400).json({ error: 'Имя должно быть от 2 до 16 символов' });
  }
  if (/^бот(\s|$)/i.test(username)) {
    return res.status(400).json({ error: 'Это имя зарезервировано за ботами' });
  }

  const existing = await get('SELECT id FROM users WHERE username = ? COLLATE NOCASE', [username]);
  if (existing) return res.status(400).json({ error: 'Это имя уже занято' });

  const token = generateToken();
  try {
    const result = await run(
      'INSERT INTO users (username, token_hash, last_seen_at) VALUES (?, ?, ?)',
      [username, hashToken(token), Date.now()]
    );
    res.json({ token, user: { id: result.id, username } });
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT') {
      return res.status(400).json({ error: 'Это имя уже занято' });
    }
    throw err;
  }
}));

app.post('/api/auth/logout', auth, ah(async (req, res) => {
  await run('DELETE FROM users WHERE id = ?', [req.user.id]);
  res.json({ ok: true });
}));

// Проверка сессии
app.get('/api/me', auth, ah(async (req, res) => {
  const found = await findActiveRoom(req.user.id);
  const activeRoom = found
    ? sanitizeRoomForUser(found.row, found.state, req.user.id)
    : null;

  res.json({ serverTime: Date.now(), user: req.user, activeRoom });
}));

// Список комнат без частных
app.get('/api/rooms', auth, ah(async (req, res) => {
  const rows = await all('SELECT * FROM rooms ORDER BY id DESC');
  const rooms = rows
    .map((r) => ({ r, state: JSON.parse(r.game_state) }))
    .filter(({ state }) => !state.settings?.isPrivate)
    .map(({ r, state }) => roomSummary(r, state));

  res.json({ rooms });
}));

// Создание комнаты
app.post('/api/rooms', auth, ah(async (req, res) => {
  if (await findActiveRoom(req.user.id)) {
    return res.status(400).json({ error: 'Вы уже в другой комнате, обновите страницу' });
  }

  const rawName = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const name = rawName.slice(0, 30) || `Комната ${req.user.username}`;
  const settings = normalizeSettings(req.body.settings);
  const code = generateRoomCode();
  const initialState = {
    phase: 'WAITING',
    dayNumber: 0,
    phaseEndsAt: null,
    lastAnnouncement: '',
    settings,
    players: [{ id: req.user.id, username: req.user.username, role: null, isAlive: true }],
    nightActions: {},
    dayVotes: {}
  };

  const result = await run(
    'INSERT INTO rooms (name, code, host_id, status, game_state) VALUES (?, ?, ?, ?, ?)',
    [name, code, req.user.id, 'WAITING', JSON.stringify(initialState)]
  );

  const row = {
    id: result.id,
    name,
    code,
    host_id: req.user.id,
    status: 'WAITING'
  };

  res.json({
    serverTime: Date.now(),
    room: sanitizeRoomForUser(row, initialState, req.user.id)
  });
}));

async function doJoin(req, res, roomId, viaCode) {
  const row = await get('SELECT * FROM rooms WHERE id = ?', [roomId]);
  if (!row) return res.status(404).json({ error: 'Комната не найдена' });

  const state = JSON.parse(row.game_state);
  const me = state.players.find((p) => p.id === req.user.id);

  if (me && !me.isLeft) {
    return res.json({ serverTime: Date.now(), room: sanitizeRoomForUser(row, state, req.user.id) });
  }

  if (state.settings?.isPrivate && !viaCode) {
    return res.status(403).json({ error: 'Частная комната: вход только по коду' });
  }

  if (await findActiveRoom(req.user.id)) {
    return res.status(400).json({ error: 'Вы уже в другой комнате, обновите страницу' });
  }

  if (row.status !== 'WAITING') {
    return res.status(400).json({ error: 'Игра уже началась' });
  }

  const maxPlayers = state.settings?.maxPlayers || 12;
  if (state.players.length >= maxPlayers) {
    return res.status(400).json({ error: `Комната заполнена (максимум ${maxPlayers} игроков)` });
  }

  state.players.push({ id: req.user.id, username: req.user.username, role: null, isAlive: true });
  await run(
    'UPDATE rooms SET game_state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [JSON.stringify(state), row.id]
  );

  res.json({ serverTime: Date.now(), room: sanitizeRoomForUser(row, state, req.user.id) });
}

// Вход из лобби (только открытые комнаты)
app.post('/api/rooms/:id/join', auth, roomRoute((req, res) =>
  doJoin(req, res, req.params.id, false)));

// Вход по коду (открытые и частные)
app.post('/api/rooms/join-by-code', auth, ah(async (req, res) => {
  const code = String(req.body?.code ?? '').trim();
  if (!/^\d{4}$/.test(code)) {
    return res.status(400).json({ error: 'Код состоит из 4 цифр' });
  }
  if (codeRateLimited(req.user.id)) {
    return res.status(429).json({ error: 'Слишком много попыток, подождите минуту' });
  }

  const found = await get('SELECT id FROM rooms WHERE code = ?', [code]);
  if (!found) return res.status(404).json({ error: 'Комната с таким кодом не найдена' });

  await withRoomLock(found.id, () => doJoin(req, res, found.id, true));
}));

// Выход из комнаты
app.post('/api/rooms/:id/leave', auth, roomRoute(async (req, res) => {
  const row = await get('SELECT * FROM rooms WHERE id = ?', [req.params.id]);
  if (!row) return res.json({ ok: true });

  let state = JSON.parse(row.game_state);
  const leavingPlayer = state.players.find((p) => p.id === req.user.id && !p.isLeft);
  if (!leavingPlayer) return res.json({ ok: true });

  await removeFromRoom(row, state, leavingPlayer);
  res.json({ ok: true });
}));

// Узнаём состояние комнаты
app.get('/api/rooms/:id', auth, roomRoute(async (req, res) => {
  const row = await get('SELECT * FROM rooms WHERE id = ?', [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Комната закрыта' });

  let state = JSON.parse(row.game_state);

  state = await dropOfflinePlayers(row, state);
  if (!state) return res.status(404).json({ error: 'Комната закрыта' });

  const check = advancePhaseIfExpired(state);
  state = check.state;
  const sent = await flushBotChat(row.id, state);

  if (check.changed || sent) {
    await run('UPDATE rooms SET game_state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [
      JSON.stringify(state),
      row.id
    ]);
  }

  res.json({
    serverTime: Date.now(),
    room: sanitizeRoomForUser(row, state, req.user.id)
  });
}));

// Добавление бота в комнату ожидания (только хост)
app.post('/api/rooms/:id/add-bot', auth, roomRoute(async (req, res) => {
  const row = await get('SELECT * FROM rooms WHERE id = ?', [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Комната не найдена' });
  if (row.host_id !== req.user.id) {
    return res.status(403).json({ error: 'Только создатель может добавлять ботов' });
  }
  if (row.status !== 'WAITING') {
    return res.status(400).json({ error: 'Игра уже началась' });
  }

  const state = JSON.parse(row.game_state);
  const maxPlayers = state.settings?.maxPlayers || 12;
  if (state.players.length >= maxPlayers) {
    return res.status(400).json({ error: `Комната заполнена (максимум ${maxPlayers} игроков)` });
  }

  const usedNames = new Set(state.players.map((p) => p.username));
  const freeName =
    BOT_NAMES.find((name) => !usedNames.has(name)) || `Бот #${state.players.length + 1}`;

  
  const minBotId = state.players.reduce((min, p) => (p.id < min ? p.id : min), 0);
  const botId = minBotId - 1;

  state.players.push({
    id: botId,
    username: freeName,
    role: null,
    isAlive: true,
    isBot: true
  });

  await run('UPDATE rooms SET game_state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [JSON.stringify(state), row.id]);

  res.json({ room: sanitizeRoomForUser(row, state, req.user.id) });
}));

// Исключение игрока или бота хостом (только в комнате ожидания)
app.post('/api/rooms/:id/kick', auth, roomRoute(async (req, res) => {
  const row = await get('SELECT * FROM rooms WHERE id = ?', [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Комната не найдена' });

  if (row.host_id !== req.user.id) {
    return res.status(403).json({ error: 'Только создатель комнаты может исключать игроков' });
  }

  if (row.status !== 'WAITING') {
    return res.status(400).json({ error: 'Нельзя исключать игроков после начала игры' });
  }

  const targetId = Number(req.body.targetId);
  if (targetId === req.user.id) {
    return res.status(400).json({ error: 'Нельзя исключить самого себя' });
  }

  const state = JSON.parse(row.game_state);
  const exists = state.players.some((p) => p.id === targetId);
  if (!exists) {
    return res.status(404).json({ error: 'Игрок не найден в комнате' });
  }

  state.players = state.players.filter((p) => p.id !== targetId);

  await run(
    'UPDATE rooms SET game_state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [JSON.stringify(state), row.id]
  );

  res.json({
    serverTime: Date.now(),
    room: sanitizeRoomForUser(row, state, req.user.id)
  });
}));

// Обновление настроек комнаты хостом (только в комнате ожидания)
app.patch('/api/rooms/:id/settings', auth, roomRoute(async (req, res) => {
  const row = await get('SELECT * FROM rooms WHERE id = ?', [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Комната не найдена' });

  if (row.host_id !== req.user.id) {
    return res.status(403).json({ error: 'Только создатель может менять настройки комнаты' });
  }

  if (row.status !== 'WAITING') {
    return res.status(400).json({ error: 'Нельзя менять настройки во время игры' });
  }

  const state = JSON.parse(row.game_state);
  const newSettings = normalizeSettings({ ...state.settings, ...(req.body.settings || {}) });

  if (state.players.length > newSettings.maxPlayers) {
    return res.status(400).json({
      error: `В комнате уже ${state.players.length} игроков — сначала исключите лишних или выберите больший размер`
    });
  }

  const rawName = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const newName = rawName.slice(0, 30) || row.name;
  state.settings = newSettings;

  await run(
    'UPDATE rooms SET name = ?, game_state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [newName, JSON.stringify(state), row.id]
  );

  res.json({
    serverTime: Date.now(),
    room: sanitizeRoomForUser({ ...row, name: newName }, state, req.user.id)
  });
}));

// Старт игры (только хост)
app.post('/api/rooms/:id/start', auth, roomRoute(async (req, res) => {
  const row = await get('SELECT * FROM rooms WHERE id = ?', [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Комната не найдена' });
  if (row.host_id !== req.user.id) {
    return res.status(403).json({ error: 'Только создатель может начать игру' });
  }

  if (row.status !== 'WAITING') {
    return res.status(400).json({ error: 'Игра уже запущена' });
  }

  let state = JSON.parse(row.game_state);
  if (state.players.length < 4) {
    return res.status(400).json({ error: 'Нужно минимум 4 игрока' });
  }

  state = startGame(state);
  await run('UPDATE rooms SET status = ?, game_state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [
    'PLAYING',
    JSON.stringify(state),
    row.id
  ]);

  await run("DELETE FROM room_messages WHERE room_id = ?", [row.id]);

  res.json({
    serverTime: Date.now(),
    room: sanitizeRoomForUser({ ...row, status: 'PLAYING' }, state, req.user.id)
  });
}));

// Перезапуск игры после завершения (только хост)
app.post('/api/rooms/:id/restart', auth, roomRoute(async (req, res) => {
  const row = await get('SELECT * FROM rooms WHERE id = ?', [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Комната не найдена' });
  if (row.host_id !== req.user.id) {
    return res.status(403).json({ error: 'Только создатель может перезапустить игру' });
  }

  let state = JSON.parse(row.game_state);
  if (state.phase !== 'GAME_OVER') {
    return res.status(400).json({ error: 'Нельзя перезапустить игру до её завершения' });
  }
  state = resetRoomToWaiting(state);

  await run('UPDATE rooms SET status = ?, game_state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [
    'WAITING',
    JSON.stringify(state),
    row.id
  ]);

  await run("DELETE FROM room_messages WHERE room_id = ?", [row.id]);

  res.json({ room: sanitizeRoomForUser({ ...row, status: 'WAITING' }, state, req.user.id) });
}));

// Отправка ночного хода или дневного голоса
app.post('/api/rooms/:id/action', auth, roomRoute(async (req, res) => {
  const row = await get('SELECT * FROM rooms WHERE id = ?', [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Комната не найдена' });

  let state = JSON.parse(row.game_state);
  if (row.status !== 'PLAYING' || state.phase === 'WAITING' || state.phase === 'GAME_OVER') {
    return res.status(400).json({ error: 'Сейчас нельзя совершать игровые действия' });
  }

  const phaseCheck = advancePhaseIfExpired(state);
  let currentState = phaseCheck.state;
  let accepted = false;
  let errorMsg = '';

  if (phaseCheck.advanced) {
    errorMsg = 'Фаза уже сменилась';
  } else {
    const actionRes = registerAction(currentState, req.user.id, Number(req.body.targetId));
    currentState = actionRes.state;
    accepted = actionRes.accepted;
    if (!accepted) {
      errorMsg = 'Недопустимое действие или цель для текущей фазы';
    }
  }

  if (phaseCheck.changed || accepted) {
    await run(
      'UPDATE rooms SET game_state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [JSON.stringify(currentState), row.id]
    );
  }

  const payload = { 
    serverTime: Date.now(), 
    room: sanitizeRoomForUser(row, currentState, req.user.id) 
  };

  if (!accepted) {
    return res.status(400).json({
      error: errorMsg,
      ...payload
    });
  }

  res.json(payload);
}));

app.use((err, req, res, next) => {
  console.error(err);
  if (!res.headersSent) res.status(500).json({ error: 'Ошибка сервера' });
});

initDb().then(() => {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Сервер Mafia запущен на http://0.0.0.0:${PORT}`);
  });

  setInterval(async () => {
    try {
      const stale = await all("SELECT id FROM rooms WHERE datetime(updated_at) < datetime('now','-30 minutes')");
      for (const { id } of stale) {
        await withRoomLock(id, () =>
          run("DELETE FROM rooms WHERE id = ? AND datetime(updated_at) < datetime('now','-30 minutes')", [id]));
      }

      await run('DELETE FROM users WHERE last_seen_at < ?', [Date.now() - 24 * 60 * 60 * 1000]);

      const cutoff = Date.now() - 60 * 1000;
      for (const [ip, list] of regAttempts) {
        if (!list.some((t) => t > cutoff)) regAttempts.delete(ip);
      }

      for (const [id, list] of codeAttempts) {
        if (!list.some((t) => t > cutoff)) codeAttempts.delete(id);
      }

      await run('DELETE FROM room_messages WHERE room_id NOT IN (SELECT id FROM rooms)');
      for (const [k, t] of lastMsgAt) if (Date.now() - t > 60000) lastMsgAt.delete(k);
    } catch (e) { console.error(e); }
  }, 5 * 60 * 1000);

  setInterval(() => {
    sweepRooms().catch((e) => console.error(e));
  }, 30 * 1000);
});
