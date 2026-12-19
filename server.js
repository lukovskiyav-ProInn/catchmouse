// Мини-API для «Кот-ловец»: игроки, рейтинг, группы друзей. Без зависимостей, Node 18+.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data.json');
const LIMIT = 20;
const MIN_TICK = { A: 260, B: 230 }; // самый быстрый тик игры, мс: быстрее ловить мышей нельзя
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, ''); // https-адрес сервера, нужен для вебхука оплаты
const TG_API = process.env.TG_API || 'https://api.telegram.org';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || crypto.createHash('sha256').update('wh' + BOT_TOKEN).digest('hex').slice(0, 32);
const PAYMENTS = !!(BOT_TOKEN && PUBLIC_URL);

let db = { players: {}, groups: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
db.purchases = db.purchases || {};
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
const ERR = { 'Введите имя (до 16 символов)': 'name_required', 'Нужна регистрация': 'unauthorized', 'Игра не найдена или уже завершена': 'game_not_found',
  'Некорректный счёт': 'bad_score', 'Счёт не сходится со временем игры': 'score_mismatch', 'Группа с таким кодом не найдена': 'group_not_found',
  'Группа не найдена': 'group_not_found', 'Вы не в этой группе': 'not_member', 'Нет такого метода': 'no_route', 'Ошибка сервера': 'server_error',
  'Неверная подпись Telegram': 'bad_signature' };
const fail = (res, code, error) => send(res, code, { error, code: ERR[error] });
const E = (res, status, key) => send(res, status, { error: key, code: key }); // ошибка с кодом, перевод делает клиент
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
route('GET', /^\/api\/me$/, true, (req, res, m, u, me) => send(res, 200, view(me)));

route('POST', /^\/api\/games$/, true, async (req, res, m, u, me) => {
  const body = await readBody(req), mode = body.mode === 'B' ? 'B' : 'A';
  const want = [...new Set(Array.isArray(body.boosters) ? body.boosters : [])].filter(b => ROUND_BOOST.includes(b) && me.inv[b] > 0);
  want.forEach(b => me.inv[b]--); if (want.length) save();   // бустеры списываются при старте раунда
  const now = Date.now();
  for (const [k, g] of pending) if (now - g.t > 3600e3) pending.delete(k);
  const gameId = rnd(8); pending.set(gameId, { pid: me.id, mode, t: now, boost: want, continues: 0 });
  send(res, 201, { gameId, boosters: want, inv: me.inv });
});
route('POST', /^\/api\/games\/(\w+)\/finish$/, true, async (req, res, m, u, me) => {
  const g = pending.get(m[1]);
  if (!g || g.pid !== me.id) return fail(res, 404, 'Игра не найдена или уже завершена');
  pending.delete(m[1]);
  const score = (await readBody(req)).score;
  if (!Number.isInteger(score) || score < 0 || score > 9999) return fail(res, 400, 'Некорректный счёт');
  // античит: за время раунда нельзя поймать больше мышей, чем позволяет скорость игры
  const dbl = g.boost && g.boost.includes('double') ? Math.ceil(RULES.doubleMs / MIN_TICK[g.mode]) + 1 : 0; // «двойной счёт» даёт лишние очки
  const maxScore = Math.max(0, Math.floor((Date.now() - g.t - 500) / MIN_TICK[g.mode]) - 3) + dbl;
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

// ---------- магазин и Telegram Stars ----------
const RULES = { freezeMs: 10000, doubleMs: 20000, continueMisses: 1, maxContinues: 1 }; // правила бустеров, их читает и клиент
const ITEMS = { skin_tabby: 'skin', skin_ginger: 'skin', skin_black: 'skin', skin_white: 'skin', basket_wicker: 'basket', basket_metal: 'basket', basket_gold: 'basket',
  freeze: 'booster', double: 'booster', shield: 'booster', continue: 'booster' };
const ROUND_BOOST = ['freeze', 'double', 'shield'];
function prices() { // prices.json + переменная PRICES; 0 или нет значения = бесплатно
  let f = {}; try { f = JSON.parse(fs.readFileSync(path.join(__dirname, 'prices.json'), 'utf8')); } catch {}
  try { Object.assign(f, JSON.parse(process.env.PRICES || '{}')); } catch {}
  const out = {}; for (const id in ITEMS) { const v = Math.floor(Number(f[id])); out[id] = v > 0 ? Math.min(v, 10000) : 0; }
  return out;
}
function ensure(p) {
  p.owned = p.owned || { skin_tabby: 1, basket_wicker: 1 };
  p.equip = p.equip || { skin: 'tabby', basket: 'wicker' };
  p.inv = p.inv || { freeze: 0, double: 0, shield: 0, continue: 0 };
  return p;
}
const view = p => ({ id: p.id, name: p.name, best: p.best, games: p.games, groups: groupsOf(p), owned: p.owned, equip: p.equip, inv: p.inv });
function grant(p, item) { ensure(p); if (ITEMS[item] === 'booster') p.inv[item] = (p.inv[item] || 0) + 1; else p.owned[item] = 1; }
const tg = (method, body) => fetch(`${TG_API}/bot${BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  .then(r => r.json()).catch(e => ({ ok: false, description: String(e) }));

route('GET', /^\/api\/shop$/, false, (req, res) => {
  const pr = prices();
  send(res, 200, { payments: PAYMENTS, rules: RULES, items: Object.keys(ITEMS).map(id => ({ id, type: ITEMS[id], price: pr[id] })) });
});
route('POST', /^\/api\/shop\/buy$/, true, async (req, res, m, u, me) => {
  const b = await readBody(req), item = String(b.item || '');
  if (!ITEMS[item]) return E(res, 400, 'unknown_item');
  if (ITEMS[item] !== 'booster' && me.owned[item]) return E(res, 409, 'already_owned');
  const price = prices()[item];
  if (!price) { grant(me, item); save(); return send(res, 200, { granted: true }); } // бесплатно: выдаём сразу
  if (!PAYMENTS) return E(res, 503, 'payments_unavailable');
  const now = Date.now();
  for (const k in db.purchases) if (db.purchases[k].status === 'pending' && now - db.purchases[k].t > 3600e3) delete db.purchases[k];
  const id = rnd(12), title = String(b.title || item).slice(0, 32);
  db.purchases[id] = { id, pid: me.id, item, price, status: 'pending', t: now }; save();
  const r = await tg('createInvoiceLink', { title, description: String(b.description || title).slice(0, 255), payload: id, provider_token: '', currency: 'XTR', prices: [{ label: title, amount: price }] });
  if (!r.ok) { console.error('createInvoiceLink', r.description); return E(res, 502, 'payment_failed'); }
  send(res, 200, { invoice: r.result });
});
route('POST', /^\/api\/shop\/equip$/, true, async (req, res, m, u, me) => {
  const item = String((await readBody(req)).item || ''), type = ITEMS[item];
  if (type !== 'skin' && type !== 'basket') return E(res, 400, 'unknown_item');
  if (!me.owned[item]) return E(res, 403, 'not_owned');
  me.equip[type] = item.slice(type.length + 1); save();
  send(res, 200, view(me));
});
route('POST', /^\/api\/games\/(\w+)\/continue$/, true, (req, res, m, u, me) => {
  const g = pending.get(m[1]);
  if (!g || g.pid !== me.id) return fail(res, 404, 'Игра не найдена или уже завершена');
  if (g.continues >= RULES.maxContinues) return E(res, 409, 'already_continued');
  if (!(me.inv.continue > 0)) return E(res, 402, 'no_credit');
  me.inv.continue--; g.continues++; save();
  send(res, 200, { misses: RULES.continueMisses, inv: me.inv });
});
route('POST', /^\/api\/telegram-webhook$/, false, async (req, res) => {
  if (req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET) return E(res, 403, 'forbidden');
  const up = await readBody(req); send(res, 200, {});
  const pq = up.pre_checkout_query;
  if (pq) { // Telegram ждёт ответ не дольше 10 секунд
    const pu = db.purchases[pq.invoice_payload], p = pu && db.players[pu.pid];
    const ok = !!(pu && pu.status === 'pending' && pq.currency === 'XTR' && pq.total_amount === pu.price && p && (!p.tgId || p.tgId === String(pq.from.id)));
    tg('answerPreCheckoutQuery', ok ? { pre_checkout_query_id: pq.id, ok: true } : { pre_checkout_query_id: pq.id, ok: false, error_message: 'Order expired / Заказ устарел' });
  }
  const sp = up.message && up.message.successful_payment;
  if (sp) {
    const pu = db.purchases[sp.invoice_payload];
    if (pu && pu.status === 'pending' && sp.currency === 'XTR' && sp.total_amount === pu.price && db.players[pu.pid]) {
      pu.status = 'paid'; pu.charge = sp.telegram_payment_charge_id; // charge_id нужен для возврата Stars
      grant(db.players[pu.pid], pu.item); save();
    }
  }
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
  if (me) ensure(me);
  for (const r of routes) {
    const m = r.method === req.method && u.pathname.match(r.re);
    if (!m) continue;
    if (r.auth === true && !me) return fail(res, 401, 'Нужна регистрация');
    try { return await r.fn(req, res, m, u, me); } catch (e) { console.error(e); return fail(res, 500, 'Ошибка сервера'); }
  }
  fail(res, 404, 'Нет такого метода');
}).listen(PORT, () => {
  console.log(`Кот-ловец: http://localhost:${PORT}`);
  if (PAYMENTS) tg('setWebhook', { url: PUBLIC_URL + '/api/telegram-webhook', secret_token: WEBHOOK_SECRET, allowed_updates: ['pre_checkout_query', 'message'] })
    .then(r => console.log('Webhook Telegram:', r.ok ? 'ok' : r.description));
  else console.log('Оплата Stars выключена (нужны BOT_TOKEN и PUBLIC_URL). Бесплатные предметы работают.');
});
