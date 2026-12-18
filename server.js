// Мини-API для «Кот-ловец»: игроки, рейтинг, группы друзей. Без зависимостей, Node 18+.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data.json');
const LIMIT = 20;
const MIN_TICK = { A: 260, B: 230 }; // самый быстрый тик игры, мс: быстрее ловить мышей нельзя
const BOT_TOKEN = process.env.BOT_TOKEN || '';

let db = { players: {}, groups: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
const byToken = new Map(Object.values(db.players).map(p => [p.token, p]));
const pending = new Map(); // gameId -> { pid, mode, t }
let timer = null;
const save = () => { clearTimeout(timer); timer = setTimeout(() => fs.writeFile(DB_FILE, JSON.stringify(db), () => {}), 200); };
const rnd = n => crypto.randomBytes(n).toString('hex');
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(crypto.randomBytes(6), b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
const cleanName = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 16);

function send(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  res.end(JSON.stringify(obj));
}
const fail = (res, code, error) => send(res, code, { error });
const readBody = req => new Promise(ok => {
  let s = ''; req.on('data', c => { s += c; if (s.length > 1e4) req.destroy(); });
  req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch { ok({}); } });
});

function board(ids, mode, me) {
  const all = ids.map(i => db.players[i]).filter(p => p && p.best[mode] > 0)
    .sort((a, b) => b.best[mode] - a.best[mode] || a.at[mode] - b.at[mode])
    .map((p, i) => ({ rank: i + 1, name: p.name, score: p.best[mode], me: !!me && p.id === me.id }));
  return { mode, total: all.length, entries: all.slice(0, LIMIT), me: all.find(e => e.me) || null };
}
const groupsOf = p => Object.values(db.groups).filter(g => g.members.includes(p.id)).map(g => ({ code: g.code, name: g.name, members: g.members.length }));
const modeOf = u => (u.searchParams.get('mode') === 'B' ? 'B' : 'A');

function verifyInitData(initData) {
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const dataCheckString = [...params.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const calc = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');
    if (calc !== hash) return null;
    const user = JSON.parse(params.get('user'));
    return user;
  } catch (e) {
    return null;
  }
}
const routes = [];
const route = (method, re, auth, fn) => routes.push({ method, re, auth, fn });

route('POST', /^\/api\/players$/, false, async (req, res) => {
  const name = cleanName((await readBody(req)).name);
  if (!name) return fail(res, 400, 'Введите имя (до 16 символов)');
  const p = { id: rnd(6), token: rnd(24), name, best: { A: 0, B: 0 }, at: { A: 0, B: 0 }, games: 0 };
  db.players[p.id] = p; byToken.set(p.token, p); save();
  send(res, 201, { id: p.id, name: p.name, token: p.token });
});
route('POST', /^\/api\/telegram-auth$/, false, async (req, res) => {
  const { initData } = await readBody(req);
  const user = verifyInitData(initData);
  if (!user) return fail(res, 401, 'Неверная подпись Telegram');
  const params = new URLSearchParams(initData);
  const startParam = params.get('start_param') || '';
  const tgId = String(user.id);
  let p = Object.values(db.players).find(p => p.tgId === tgId);
  if (!p) {
    const name = cleanName([user.first_name, user.last_name].filter(Boolean).join(' ')) || user.username || 'Игрок';
    p = { id: rnd(6), tgId, token: rnd(24), name, best: { A: 0, B: 0 }, at: { A: 0, B: 0 }, games: 0 };
    db.players[p.id] = p;
    byToken.set(p.token, p);
    save();
  }
    if (startParam) {
    const g = db.groups[startParam.toUpperCase()];
    if (g && !g.members.includes(p.id)) {
      g.members.push(p.id);
      save();
    }
  }
  send(res, 200, { id: p.id, name: p.name, token: p.token, best: p.best });
});
route('GET', /^\/api\/me$/, true, (req, res, m, u, me) =>
  send(res, 200, { id: me.id, name: me.name, best: me.best, games: me.games, groups: groupsOf(me) }));

route('POST', /^\/api\/games$/, true, async (req, res, m, u, me) => {
  const mode = (await readBody(req)).mode === 'B' ? 'B' : 'A';
  const now = Date.now();
  for (const [k, g] of pending) if (now - g.t > 3600e3) pending.delete(k);
  const gameId = rnd(8); pending.set(gameId, { pid: me.id, mode, t: now });
  send(res, 201, { gameId });
});
route('POST', /^\/api\/games\/(\w+)\/finish$/, true, async (req, res, m, u, me) => {
  const g = pending.get(m[1]);
  if (!g || g.pid !== me.id) return fail(res, 404, 'Игра не найдена или уже завершена');
  pending.delete(m[1]);
  const score = (await readBody(req)).score;
  if (!Number.isInteger(score) || score < 0 || score > 9999) return fail(res, 400, 'Некорректный счёт');
  // античит: за время раунда нельзя поймать больше мышей, чем позволяет скорость игры
  const maxScore = Math.max(0, Math.floor((Date.now() - g.t - 500) / MIN_TICK[g.mode]) - 3);
  if (score > maxScore) return fail(res, 422, 'Счёт не сходится со временем игры');
  me.games++;
  const newBest = score > me.best[g.mode];
  if (newBest) { me.best[g.mode] = score; me.at[g.mode] = Date.now(); }
  save();
  send(res, 200, { score, newBest, best: me.best[g.mode] });
});

route('GET', /^\/api\/leaderboard$/, 'opt', (req, res, m, u, me) =>
  send(res, 200, board(Object.keys(db.players), modeOf(u), me)));

route('POST', /^\/api\/groups$/, true, async (req, res, m, u, me) => {
  const name = cleanName((await readBody(req)).name) || `Друзья ${me.name}`;
  let code; do code = newCode(); while (db.groups[code]);
  db.groups[code] = { code, name, members: [me.id] }; save();
  send(res, 201, { code, name });
});
route('POST', /^\/api\/groups\/(\w+)\/join$/, true, (req, res, m, u, me) => {
  const g = db.groups[m[1].toUpperCase()];
  if (!g) return fail(res, 404, 'Группа с таким кодом не найдена');
  if (!g.members.includes(me.id)) { g.members.push(me.id); save(); }
  send(res, 200, { code: g.code, name: g.name, members: g.members.length });
});
route('GET', /^\/api\/groups\/(\w+)\/leaderboard$/, true, (req, res, m, u, me) => {
  const g = db.groups[m[1].toUpperCase()];
  if (!g) return fail(res, 404, 'Группа не найдена');
  if (!g.members.includes(me.id)) return fail(res, 403, 'Вы не в этой группе');
  send(res, 200, { ...board(g.members, modeOf(u), me), group: { code: g.code, name: g.name } });
});

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
  return fs.readFile(path.join(__dirname, 'public', 'index.html'), (e, d) => {
    if (e) return fail(res, 404, 'not found');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(d);
  });
}
if (req.method === 'GET' && u.pathname === '/telegram-web-app.js') {
  return fs.readFile(path.join(__dirname, 'public', 'telegram-web-app.js'), (e, d) => {
    if (e) return fail(res, 404, 'not found');
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }); res.end(d);
  });
}
  const token = (req.headers.authorization || '').replace(/^Bearer /, '');
  const me = byToken.get(token) || null;
  for (const r of routes) {
    const m = r.method === req.method && u.pathname.match(r.re);
    if (!m) continue;
    if (r.auth === true && !me) return fail(res, 401, 'Нужна регистрация');
    try { return await r.fn(req, res, m, u, me); } catch (e) { console.error(e); return fail(res, 500, 'Ошибка сервера'); }
  }
  fail(res, 404, 'Нет такого метода');
}).listen(PORT, () => console.log(`Кот-ловец: http://localhost:${PORT}`));
