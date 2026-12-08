// Lost Horizon : serveur multijoueur (Express + WebSocket + Postgres)
// Remplace les services room / db / user de Claude avec la même API côté jeu (voir public/shim.js).
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server listening on ${PORT}`);
});
const SECRET = process.env.SECRET || 'dev-secret-change-me';
const DBURL = process.env.DATABASE_URL || '';

/* ---------- stockage : tout en mémoire, écrit dans Postgres (ou data.json en local) ---------- */
const DOCS = new Map(); // "col/id" -> objet
const USERS = new Map(); // nom en minuscules -> {id,name,salt,hash}
const USER_BY_ID = new Map();
let pool = null;

async function initStore() {
  if (DBURL) {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: DBURL, ssl: DBURL.includes('localhost') ? false : { rejectUnauthorized: false } });
    await pool.query('CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, data JSONB NOT NULL, updated BIGINT NOT NULL)');
    await pool.query('CREATE TABLE IF NOT EXISTS users (lname TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, name TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, created BIGINT NOT NULL)');
    for (const r of (await pool.query('SELECT path,data FROM docs')).rows) DOCS.set(r.path, r.data);
    for (const r of (await pool.query('SELECT * FROM users')).rows) addUser(r);
    console.log('Postgres : ' + DOCS.size + ' documents, ' + USERS.size + ' joueurs');
  } else {
    try {
      const j = JSON.parse(fs.readFileSync('data.json', 'utf8'));
      for (const k in j.docs) DOCS.set(k, j.docs[k]);
      for (const u of j.users || []) addUser(u);
    } catch (e) {}
    console.log('Mode local (data.json) : ' + DOCS.size + ' documents');
  }
}
function addUser(u) { const o = { id: u.id, name: u.name, salt: u.salt, hash: u.hash, lname: u.lname }; USERS.set(o.lname, o); USER_BY_ID.set(o.id, o); }
let localT = null;
function saveLocal() { if (pool || localT) return; localT = setTimeout(() => { localT = null; fs.writeFileSync('data.json', JSON.stringify({ docs: Object.fromEntries(DOCS), users: [...USERS.values()] })); }, 1000); }
async function persist(p, v) {
  if (!pool) return saveLocal();
  try {
    if (v === undefined) await pool.query('DELETE FROM docs WHERE path=$1', [p]);
    else await pool.query('INSERT INTO docs(path,data,updated) VALUES($1,$2,$3) ON CONFLICT(path) DO UPDATE SET data=$2, updated=$3', [p, v, Date.now()]);
  } catch (e) { console.error('persist', p, e.message); }
}

/* ---------- comptes ---------- */
const hashPass = (pass, salt) => crypto.scryptSync(pass, salt, 32).toString('hex');
const sign = id => id + '.' + crypto.createHmac('sha256', SECRET).update(id).digest('hex').slice(0, 32);
function verifyToken(t) {
  if (typeof t !== 'string') return null; const i = t.lastIndexOf('.'); if (i < 0) return null;
  const id = t.slice(0, i); if (sign(id) !== t) return null; return USER_BY_ID.get(id) || null;
}
const NAME_RE = /^[A-Za-z0-9_\-À-ÿ ]{3,16}$/;

/* ---------- règles d'écriture et anti-triche de base ---------- */
const MAXDOC = 200000; // octets
function canWrite(user, p) {
  const [col, id, extra] = p.split('/');
  if (!id || extra !== undefined) return false;
  if (col === 'scores') return id === user.id; // chacun ne modifie que sa sauvegarde
  return col === 'bases' || col === 'market';
}
const SUSPECT = new Map();
const LASTW = new Map(); // dernière écriture acceptée par joueur (gains proportionnels au temps)
function reject(user, why, info) {
  SUSPECT.set(user.id, (SUSPECT.get(user.id) || 0) + 1);
  console.warn('[anti-triche] refusé', user.name, why, info || '');
  return false;
}
function checkScore(user, prev, next) {
  if (!next) return true;
  if (typeof next !== 'object' || Array.isArray(next)) return reject(user, 'format');
  if (JSON.stringify(next).length > 60000) return reject(user, 'taille');
  const n = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
  // plafonds absolus (valeurs impossibles en jeu)
  if (n(next.lvl) > 500 || n(next.coins) > 5e7 || n(next.tot) > 5e8 || n(next.kills) > 1e6) return reject(user, 'plafond', { lvl: next.lvl, coins: next.coins });
  if (n(next.cbd) > 24000 || n(next.fcs) > 9000 || n(next.pxp) > 200000 || n(next.wk) > 1e5) return reject(user, 'événements', { cbd: next.cbd, fcs: next.fcs, pxp: next.pxp });
  if (n(next.coins) < 0 || n(next.tot) < 0) return reject(user, 'négatif');
  if (!prev) return !(n(next.coins) > 20000 || n(next.lvl) > 5 || n(next.tot) > 20000) || reject(user, 'nouveau compte'); // nouveau compte
  const now = Date.now(), last = LASTW.get(user.id) || 0, mins = Math.min(120, Math.max(0.25, (now - last) / 60000));
  const dc = n(next.coins) - n(prev.coins), dl = n(next.lvl) - n(prev.lvl), dt = n(next.tot) - n(prev.tot), dk = n(next.kills) - n(prev.kills);
  // gains proportionnels au temps écoulé depuis la dernière écriture acceptée (une vente au marché reste possible)
  const cap = Math.min(80000, 30000 + 6000 * mins);
  if (dc > cap || dt > cap || dl > 4 || dk > 10 + 5 * mins) return reject(user, 'gain trop rapide', { dc, dt, dl, dk, mins: +mins.toFixed(1) });
  const own = (x) => (Array.isArray(x) ? x.length : 0);
  if (own(next.own) - own(prev.own) > 3) return reject(user, 'tenues');
  LASTW.set(user.id, now);
  return true;
}

/* ---------- requêtes et abonnements ---------- */
function snapshotCol(q) {
  let L = [];
  const pre = q.col + '/';
  for (const [k, v] of DOCS) if (k.startsWith(pre)) L.push({ id: k.slice(pre.length), data: v });
  if (q.ob) {
    L = L.filter(d => d.data && d.data[q.ob] !== undefined && d.data[q.ob] !== null);
    const s = q.dir === 'desc' ? -1 : 1;
    L.sort((a, b) => (a.data[q.ob] > b.data[q.ob] ? s : a.data[q.ob] < b.data[q.ob] ? -s : 0));
  }
  if (q.lim) L = L.slice(0, q.lim);
  return L;
}
const SUBS = new Map(); // ws -> Map(subId -> q)
const dirty = new Set();
function markDirty(p) { dirty.add(p.split('/')[0]); dirty.add('doc:' + p); }
setInterval(() => {
  if (!dirty.size) return;
  const D = new Set(dirty); dirty.clear();
  for (const [ws, m] of SUBS) for (const [sid, q] of m) {
    if (q.doc ? D.has('doc:' + q.doc) : D.has(q.col)) send(ws, { t: 'snap', sid, ...(q.doc ? { doc: { id: q.doc.split('/')[1], data: DOCS.get(q.doc) } } : { docs: snapshotCol(q) }) });
  }
}, 150);

/* ---------- verrous (acquire) ---------- */
const LEASES = new Map();
function acquire(p, holder, ttl) {
  const now = Date.now(), l = LEASES.get(p);
  if (l && l.until > now && l.holder !== holder) return false;
  LEASES.set(p, { holder, until: now + Math.min(Math.max(ttl || 3000, 500), 30000) });
  return true;
}

/* ---------- salle temps réel ---------- */
const PEERS = new Map(); // ws -> {peer, by, presence}
let peersDirty = false;
function broadcastPeers() {
  if (!peersDirty) return; peersDirty = false;
  const all = [...PEERS.values()];
  for (const [ws, me] of PEERS) send(ws, { t: 'peers', peers: all.map(p => ({ peer: p.peer, by: p.by, presence: p.presence, sameTab: p.peer === me.peer })) });
}
setInterval(broadcastPeers, 100);

function send(ws, o) { if (ws.readyState === 1) ws.send(JSON.stringify(o)); }

/* ---------- HTTP ---------- */
const app = express();
app.use(express.json({ limit: '20kb' }));
const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
  .replace('<meta charset="utf-8">', '<meta charset="utf-8"><script src="/shim.js"></script>');
app.get('/', (req, res) => res.type('html').send(page));
app.get('/shim.js', (req, res) => res.sendFile(path.join(__dirname, 'public', 'shim.js')));
app.get('/health', (req, res) => res.send('ok'));
const tries = new Map();
app.post('/api/login', (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress, t = tries.get(ip) || { n: 0, at: Date.now() };
  if (Date.now() - t.at > 600000) { t.n = 0; t.at = Date.now(); }
  if (++t.n > 30) return res.status(429).json({ err: 'Trop d’essais, réessaie dans 10 minutes' });
  tries.set(ip, t);
  const name = String(req.body.name || '').trim(), pass = String(req.body.pass || '');
  if (!NAME_RE.test(name)) return res.status(400).json({ err: 'Pseudo : 3 à 16 caractères (lettres, chiffres, _ -)' });
  if (pass.length < 6 || pass.length > 100) return res.status(400).json({ err: 'Mot de passe : 6 caractères minimum' });
  const lname = name.toLowerCase();
  let u = USERS.get(lname);
  if (u) {
    if (hashPass(pass, u.salt) !== u.hash) return res.status(401).json({ err: 'Mot de passe incorrect pour ce pseudo' });
  } else {
    const salt = crypto.randomBytes(16).toString('hex');
    u = { id: 'u' + crypto.randomBytes(8).toString('hex'), name, lname, salt, hash: hashPass(pass, salt) };
    addUser(u);
    if (pool) pool.query('INSERT INTO users(lname,id,name,salt,hash,created) VALUES($1,$2,$3,$4,$5,$6)', [lname, u.id, name, u.salt, u.hash, Date.now()]).catch(e => console.error(e.message));
    else saveLocal();
  }
  res.json({ token: sign(u.id), id: u.id, name: u.name });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });
wss.on('connection', (ws, req) => {
  const tok = new URL(req.url, 'http://x').searchParams.get('token');
  const user = verifyToken(tok);
  if (!user) { send(ws, { t: 'auth', ok: false }); return ws.close(); }
  const me = { peer: 'p' + crypto.randomBytes(6).toString('hex'), by: user.id, presence: {} };
  PEERS.set(ws, me); SUBS.set(ws, new Map()); peersDirty = true;
  send(ws, { t: 'auth', ok: true, id: user.id, name: user.name, peer: me.peer });
  let budget = 60, last = Date.now(); // limite de messages : ~60 par seconde
  ws.on('message', raw => {
    const now = Date.now(); budget = Math.min(120, budget + (now - last) * 0.06); last = now;
    if (--budget < 0) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    const reply = (o) => send(ws, { t: 'res', rid: m.rid, ...o });
    const p = typeof m.path === 'string' ? m.path.slice(0, 200) : '';
    switch (m.t) {
      case 'presence': {
        if (m.v && typeof m.v === 'object' && !Array.isArray(m.v) && JSON.stringify(m.v).length < 24000) { me.presence = m.v; peersDirty = true; } // remplace (le jeu envoie toujours l'état complet)
        return reply({ ok: true });
      }
      case 'emit': {
        const topic = String(m.topic || '').slice(0, 20);
        if (!['hit', 'kill'].includes(topic)) return reply({ ok: false });
        // anti-triche : dégâts plafonnés côté serveur
        if (topic === 'hit' && m.data) m.data.d = Math.max(0, Math.min(80, +m.data.d || 0));
        for (const [w, o] of PEERS) if (w !== ws) send(w, { t: 'evt', topic, data: m.data, peer: me.peer, by: me.by });
        return reply({ ok: true });
      }
      case 'get': return reply({ ok: true, exists: DOCS.has(p), data: DOCS.get(p) ?? null });
      case 'set': case 'update': {
        if (!canWrite(user, p)) return reply({ ok: false, err: 'not_granted' });
        const v = m.t === 'update' ? { ...(DOCS.get(p) || {}), ...(m.v || {}) } : m.v;
        if (!v || typeof v !== 'object' || JSON.stringify(v).length > MAXDOC) return reply({ ok: false, err: 'invalid' });
        if (p.startsWith('scores/') && !checkScore(user, DOCS.get(p), v)) return reply({ ok: false, err: 'rejected' });
        DOCS.set(p, v); persist(p, v); markDirty(p);
        return reply({ ok: true });
      }
      case 'delete': {
        if (!canWrite(user, p)) return reply({ ok: false, err: 'not_granted' });
        DOCS.delete(p); persist(p, undefined); markDirty(p);
        return reply({ ok: true });
      }
      case 'acquire': return reply({ ok: true, acquired: canWrite(user, p) && acquire(p, String(m.holder || user.id), +m.ttl) });
      case 'sub': {
        const q = m.doc ? { doc: String(m.doc).slice(0, 200) } : { col: String(m.col || '').slice(0, 40), ob: m.ob ? String(m.ob).slice(0, 40) : '', dir: m.dir === 'desc' ? 'desc' : 'asc', lim: Math.min(500, +m.lim || 500) };
        SUBS.get(ws).set(m.sid, q);
        send(ws, { t: 'snap', sid: m.sid, ...(q.doc ? { doc: { id: q.doc.split('/')[1], data: DOCS.get(q.doc) } } : { docs: snapshotCol(q) }) });
        return;
      }
      case 'unsub': SUBS.get(ws).delete(m.sid); return;
      case 'profiles': {
        const o = {}; for (const id of (Array.isArray(m.ids) ? m.ids.slice(0, 300) : [])) { const u = USER_BY_ID.get(id); if (u) o[id] = { name: u.name }; }
        return reply({ ok: true, profiles: o });
      }
    }
  });
  ws.on('close', () => { PEERS.delete(ws); SUBS.delete(ws); peersDirty = true; });
});

initStore().then(() => server.listen(PORT, () => console.log('Lost Horizon en ligne sur le port ' + PORT)));
