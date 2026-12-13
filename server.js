// Кривой телефон — сервер для игры по сети. Без зависимостей: только встроенный Node.js.
// Запуск: node server.js  (потом открыть адрес, который он напишет в консоли)

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const INDEX = path.join(__dirname, 'public', 'index.html');
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 8;

// Режимы игры. pattern: 'chain' — фраза → рисунок → угадывание, 'sketch' — фраза → рисунки по кругу.
const MODES = {
  classic: { name: 'Классика', pattern: 'chain', write: 30, draw: 60, guess: 30 },
  fast:    { name: 'Быстрая', pattern: 'chain', write: 15, draw: 30, guess: 15 },
  long:    { name: 'Долгая',  pattern: 'chain', write: 60, draw: 90, guess: 45 },
  sketch:  { name: 'Только рисунки', pattern: 'sketch', write: 30, draw: 60, guess: 0 },
};

const rooms = new Map();   // код комнаты -> комната
const players = new Map(); // pid -> игрок

const mod = (a, n) => ((a % n) + n) % n;
const uid = () => crypto.randomBytes(16).toString('hex');

function stageOf(room, s) {
  if (s === 0) return 'write';
  if (room.cfg.pattern === 'sketch') return 'draw';
  return s % 2 === 1 ? 'draw' : 'guess';
}

function newCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c;
  do {
    c = '';
    for (let i = 0; i < 4; i++) c += A[crypto.randomInt(A.length)];
  } while (rooms.has(c));
  return c;
}

function send(p, event, data) {
  if (p && p.sse) p.sse.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function broadcast(room, event, data) { room.players.forEach((p) => send(p, event, data)); }
function broadcastLobby(room) {
  room.players.forEach((p) => send(p, 'players', lobbyInfo(room, p)));
}
function lobbyInfo(room, p) {
  return {
    code: room.code,
    phase: room.phase,
    host: room.players[0] === p,
    mode: room.modeKey,
    modeName: MODES[room.modeKey].name,
    modes: Object.entries(MODES).map(([key, m]) => ({ key, name: m.name })),
    players: room.players.map((x) => ({ name: x.name, online: !!x.sse })),
  };
}

function sanitize(stage, value) {
  if (stage === 'draw') {
    if (typeof value !== 'string' || !value.startsWith('data:image/png;base64,') || value.length > 2000000) return null;
    return value;
  }
  const t = typeof value === 'string' ? value.trim().slice(0, 80) : '';
  if (t) return t;
  return stage === 'write' ? 'Что-то непонятное' : 'Не знаю';
}

function record(room, p, value) {
  const s = room.step;
  const stage = stageOf(room, s);
  room.chains[p.chain].items[s] = {
    type: stage === 'draw' ? 'draw' : 'text',
    value: sanitize(stage, value),
  };
  room.submitted.add(p.pid);
}

function taskFor(room, p) {
  const s = room.step;
  const stage = stageOf(room, s);
  const t = { step: s, stage, deadline: room.deadline };
  if (s > 0) {
    const prev = room.chains[p.chain].items[s - 1];
    // предыдущая запись — текст (показываем фразу) или рисунок (показываем картинку)
    if (prev.type === 'text') t.prompt = prev.value;
    else t.image = prev.value; // может быть null, если рисунок не сдали
  }
  return t;
}

function statusFor(room) {
  return {
    step: room.step,
    stage: stageOf(room, room.step),
    total: room.n,
    deadline: room.deadline,
    waiting: room.players.filter((p) => !room.submitted.has(p.pid)).map((p) => p.name),
  };
}

function revealData(room) {
  return {
    chains: room.chains.map((ch) => ({
      owner: room.players[ch.owner].name,
      items: Array.from({ length: room.n }, (_, i) => ({
        type: ch.items[i].type,
        value: ch.items[i].value,
        who: room.players[(ch.owner + i) % room.n].name,
      })),
    })),
  };
}

function startGame(room) {
  room.cfg = MODES[room.modeKey];
  room.n = room.players.length;
  room.chains = room.players.map((_, i) => ({ owner: i, items: [] }));
  room.step = 0;
  room.phase = 'play';
  broadcast(room, 'phase', { phase: 'play' });
  startStep(room);
}

function startStep(room) {
  clearTimeout(room.timer);
  if (room.step >= room.n) return finish(room);
  const stage = stageOf(room, room.step);
  const sec = room.cfg[stage];
  room.submitted = new Set();
  room.deadline = Date.now() + sec * 1000;
  room.players.forEach((p, pi) => {
    p.chain = mod(pi - room.step, room.n); // чья цепочка сейчас у этого игрока
    send(p, 'task', taskFor(room, p));
  });
  broadcast(room, 'status', statusFor(room));
  room.timer = setTimeout(() => {
    // время вышло: неотправленное заменяем заглушкой
    room.players.forEach((p) => { if (!room.submitted.has(p.pid)) record(room, p, null); });
    room.step++;
    startStep(room);
  }, sec * 1000 + 800);
}

function finish(room) {
  room.phase = 'reveal';
  broadcast(room, 'phase', { phase: 'reveal' });
  broadcast(room, 'reveal', revealData(room));
}

function addPlayer(room, name) {
  const p = { pid: uid(), name, room, sse: null, chain: 0 };
  players.set(p.pid, p);
  room.players.push(p);
  return p;
}

function removePlayer(room, p) {
  room.players = room.players.filter((x) => x !== p);
  players.delete(p.pid);
  if (room.players.length === 0) {
    clearTimeout(room.timer);
    rooms.delete(room.code);
  } else {
    broadcastLobby(room);
  }
}

function onEvents(req, res, url) {
  const p = players.get(url.searchParams.get('pid'));
  if (!p) return json(res, 404, { error: 'Сессия не найдена' });
  const room = p.room;
  if (p.sse) p.sse.end();
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });
  res.write('\n');
  p.sse = res;

  send(p, 'hello', { ...lobbyInfo(room, p), you: p.name });
  if (room.phase === 'play' && room.step < room.n) {
    send(p, 'status', statusFor(room));
    if (!room.submitted.has(p.pid)) send(p, 'task', taskFor(room, p));
  }
  if (room.phase === 'reveal') send(p, 'reveal', revealData(room));
  broadcastLobby(room);

  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => {
    clearInterval(ping);
    if (p.sse === res) p.sse = null;
    if (room.phase === 'lobby') {
      // даём 8 секунд на переподключение (например, после перезагрузки вкладки)
      setTimeout(() => {
        if (!p.sse && room.phase === 'lobby' && players.has(p.pid)) removePlayer(room, p);
      }, 8000);
    }
    broadcastLobby(room);
  });
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 6000000) { reject(new Error('too big')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); }
    });
  });
}

const cleanName = (n) => String(n || '').trim().slice(0, 20);

function handleApi(pathname, b, res) {
  if (pathname === '/api/create') {
    const name = cleanName(b.name);
    if (!name) return json(res, 400, { error: 'Введите имя' });
    const code = newCode();
    const room = { code, phase: 'lobby', modeKey: 'classic', cfg: MODES.classic, players: [], chains: [], step: 0, n: 0, submitted: new Set(), timer: null, deadline: 0 };
    rooms.set(code, room);
    const p = addPlayer(room, name);
    return json(res, 200, { pid: p.pid, code });
  }

  if (pathname === '/api/join') {
    const name = cleanName(b.name);
    const code = String(b.code || '').toUpperCase().trim();
    if (!name) return json(res, 400, { error: 'Введите имя' });
    const room = rooms.get(code);
    if (!room) return json(res, 404, { error: 'Комната с таким кодом не найдена' });
    const old = players.get(b.pid);
    if (old && old.room === room) return json(res, 200, { pid: old.pid, code });
    if (room.players.some((x) => x.name === name)) return json(res, 409, { error: name + ' уже в этой комнате' });
    if (room.phase !== 'lobby') return json(res, 409, { error: 'Игра в этой комнате уже идёт' });
    if (room.players.length >= MAX_PLAYERS) return json(res, 409, { error: 'В комнате уже 8 игроков' });
    const p = addPlayer(room, name);
    broadcastLobby(room);
    return json(res, 200, { pid: p.pid, code });
  }

  const p = players.get(b.pid);
  if (!p) return json(res, 401, { error: 'Сессия не найдена, войдите заново' });
  const room = p.room;

  if (pathname === '/api/mode') {
    if (room.players[0] !== p) return json(res, 403, { error: 'Режим выбирает создатель комнаты' });
    if (room.phase !== 'lobby') return json(res, 409, { error: 'Игра уже идёт' });
    if (!MODES[b.mode]) return json(res, 400, { error: 'Неизвестный режим' });
    room.modeKey = b.mode;
    broadcastLobby(room);
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/start') {
    if (room.players[0] !== p) return json(res, 403, { error: 'Начинает создатель комнаты' });
    if (room.phase !== 'lobby') return json(res, 409, { error: 'Игра уже идёт' });
    if (room.players.length < MIN_PLAYERS) return json(res, 409, { error: 'Нужно хотя бы 2 игрока' });
    startGame(room);
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/submit') {
    if (room.phase !== 'play') return json(res, 409, { error: 'Сейчас нет активного хода' });
    if (b.step !== room.step) return json(res, 409, { error: 'Этап уже закрыт' });
    if (room.submitted.has(p.pid)) return json(res, 409, { error: 'Вы уже отправили ответ' });
    record(room, p, b.value);
    if (room.submitted.size === room.n) {
      room.step++;
      startStep(room);
    } else {
      broadcast(room, 'status', statusFor(room));
    }
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/again') {
    if (room.players[0] !== p) return json(res, 403, { error: 'Только создатель комнаты' });
    if (room.phase !== 'reveal') return json(res, 409, { error: 'Игра ещё идёт' });
    room.phase = 'lobby';
    broadcast(room, 'phase', { phase: 'lobby' });
    broadcastLobby(room);
    return json(res, 200, { ok: true });
  }

  json(res, 404, { error: 'Нет такого метода' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  // страница на GitHub Pages обращается к серверу с другого домена
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return fs.readFile(INDEX, (err, buf) => {
        if (err) { res.writeHead(500); return res.end('Не найден public/index.html'); }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buf);
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/events') return onEvents(req, res, url);
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      const body = await readBody(req);
      return handleApi(url.pathname, body, res);
    }
    res.writeHead(404);
    res.end('Not found');
  } catch (e) {
    json(res, 400, { error: 'Некорректный запрос' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('Кривой телефон запущен.');
  console.log('  На этом компьютере:  http://localhost:' + PORT);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) console.log('  В той же сети:      http://' + i.address + ':' + PORT);
    }
  }
});
