// Lost Horizon : serveur multijoueur (Express + WebSocket + Postgres)
// Remplace les services room / db / user de Claude avec la même API côté jeu (voir public/shim.js).
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080; // Fly.io attend le port 8080 par défaut
const SECRET = process.env.SECRET || 'dev-secret-change-me';
if (!process.env.SECRET) console.warn('⚠ Variable SECRET absente : définis-la (fly secrets set SECRET=…) sinon les jetons de connexion ne sont pas sûrs');
const DBURL = process.env.DATABASE_URL || '';
const STRIPE_KEY = process.env.STRIPE_SECRET_KEY || '';      // clé secrète Stripe (sk_live_… ou sk_test_…)
const STRIPE_WH = process.env.STRIPE_WEBHOOK_SECRET || '';   // facultatif : secret du webhook (whsec_…)
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, ''); // ex. https://lost-horizon.onrender.com
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const DISCORD_WH = String(process.env.DISCORD_WEBHOOK_URL || '').trim().replace(/^['"<]+|['">]+$/g, ''); // salon Discord qui reçoit les signalements de bugs
if (DISCORD_WH && !/^https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(DISCORD_WH)) console.warn('[discord] DISCORD_WEBHOOK_URL ne ressemble pas à un lien de webhook Discord (https://discord.com/api/webhooks/…) : vérifie le secret');
if (!DISCORD_WH) console.warn('[discord] DISCORD_WEBHOOK_URL absent : les signalements ne seront pas transmis à Discord');
const PASS_PRICE = 499; // 4,99 € en centimes
const PASS_SEASON = 's1';

/* ---------- stockage : tout en mémoire, écrit dans Postgres (ou data.json en local) ---------- */
const DOCS = new Map(); // "col/id" -> objet
const USERS = new Map(); // nom en minuscules -> {id,name,salt,hash}
const USER_BY_ID = new Map();
let pool = null;

async function initStore() {
  if (DBURL) {
    const { Pool } = require('pg');
    const noSsl = /localhost|127\.0\.0\.1|\.flycast|\.internal|sslmode=disable/.test(DBURL) || process.env.PGSSL === 'off';
    pool = new Pool({ connectionString: DBURL, ssl: noSsl ? false : { rejectUnauthorized: false } });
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
function addUser(u) { const o = { id: u.id, name: u.name, salt: u.salt, hash: u.hash, lname: u.lname, created: u.created || null }; USERS.set(o.lname, o); USER_BY_ID.set(o.id, o); }
let localT = null;
function saveLocal() { if (pool || localT) return; localT = setTimeout(() => { localT = null; fs.writeFileSync('data.json', JSON.stringify({ docs: Object.fromEntries(DOCS), users: [...USERS.values()] })); }, 1000); }
async function persist(p, v) {
  if (!pool) return saveLocal();
  try {
    if (v === undefined) await pool.query('DELETE FROM docs WHERE path=$1', [p]);
    else await pool.query('INSERT INTO docs(path,data,updated) VALUES($1,$2,$3) ON CONFLICT(path) DO UPDATE SET data=$2, updated=$3', [p, v, Date.now()]);
  } catch (e) { console.error('persist', p, e.message); }
}
async function writeStoredDoc(p, v) {
  if (pool) {
    if (v === undefined) await pool.query('DELETE FROM docs WHERE path=$1', [p]);
    else await pool.query('INSERT INTO docs(path,data,updated) VALUES($1,$2,$3) ON CONFLICT(path) DO UPDATE SET data=$2, updated=$3', [p, v, Date.now()]);
  }
  if (v === undefined) DOCS.delete(p); else DOCS.set(p, v);
  if (!pool) saveLocal();
}
function trimStoredPrefix(prefix, max) {
  const rows = [...DOCS].filter(([p]) => p.startsWith(prefix + '/')).sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
  for (const [p] of rows.slice(max)) { DOCS.delete(p); persist(p, undefined); }
}
function saveAuditRecord(prefix, id, value, max) {
  const p = prefix + '/' + id;
  if (DOCS.has(p)) return;
  DOCS.set(p, value);
  persist(p, value);
  trimStoredPrefix(prefix, max);
}
function moderationFor(id) {
  return DOCS.get('moderation/' + id) || { userId: id, ban: null, mute: null };
}
function ruleActive(rule, now = Date.now()) {
  return !!rule && (rule.until == null || rule.until > now);
}
function applyModerationToConnections(userId) {
  const moderation = moderationFor(userId), banned = ruleActive(moderation.ban), muted = ruleActive(moderation.mute);
  for (const [ws, peer] of PEERS) {
    if (peer.by !== userId) continue;
    if (muted && peer.presence) delete peer.presence.m;
    send(ws, { t: 'moderation', banned, muted, ban: moderation.ban, mute: moderation.mute });
    peersDirty = true;
    if (banned) {
      send(ws, { t: 'auth', ok: false, err: 'Compte banni' + (moderation.ban.reason ? ' : ' + moderation.ban.reason : '') });
      ws.close(4003, 'banned');
    }
  }
}
function recordMarketTrade(listingId, listing, buyer, at) {
  const pairCount = [...DOCS.values()].filter(d => d && d.kind === 'market_trade' &&
    d.sellerId === listing.s && d.buyerId === buyer.id && at - d.at <= 60 * 60 * 1000).length + 1;
  const flags = [];
  if (+listing.p >= 100000) flags.push('Montant élevé (100 000 pièces ou plus)');
  if (pairCount >= 3) flags.push('Au moins 3 échanges entre ces joueurs en 1 heure');
  saveAuditRecord('market_audit', listingId, {
    kind: 'market_trade', listingId, sellerId: listing.s, buyerId: buyer.id,
    item: listing.k, quantity: listing.q, price: +listing.p || 0,
    offeredItem: listing.wk || '', offeredQuantity: +listing.wq || 0,
    at, flagged: flags.length > 0, flags, reviewed: false, reviewNote: ''
  }, 2000);
}
function auditOffer(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length > 12) return null;
  const offer = {};
  for (const key of keys) {
    if (!/^[a-z0-9_]{1,32}$/i.test(key)) return null;
    const amount = Number(value[key]), max = key === 'coins' ? 10000000 : 99999;
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > max) return null;
    offer[key] = amount;
  }
  return offer;
}
function canonicalOffer(offer) {
  return Object.keys(offer).sort().map(key => key + ':' + offer[key]).join(',');
}
function recordPeerTrade(peer, at) {
  const trade = peer.presence && peer.presence.tr;
  if (!trade || trade.f !== 1 || trade.ok !== 1 || typeof trade.w !== 'string' || typeof trade.id !== 'string' || trade.id.length > 80) return;
  const other = [...PEERS.values()].find(candidate => candidate.peer === trade.w);
  const reciprocal = other && other.presence && other.presence.tr;
  if (!other || other.by === peer.by || !reciprocal || reciprocal.w !== peer.peer || reciprocal.id !== trade.id || reciprocal.f !== 1 || reciprocal.ok !== 1) return;
  const offerA = auditOffer(trade.o), offerB = auditOffer(reciprocal.o);
  if (!offerA || !offerB || (!Object.keys(offerA).length && !Object.keys(offerB).length) ||
      trade.s !== canonicalOffer(offerA) + '|' + canonicalOffer(offerB) ||
      reciprocal.s !== canonicalOffer(offerB) + '|' + canonicalOffer(offerA)) return;
  const pair = [peer.by, other.by].sort(), pairCount = [...DOCS.values()].filter(d => d && d.kind === 'peer_trade' &&
    [d.playerAId, d.playerBId].sort().join(':') === pair.join(':') && at - d.at <= 60 * 60 * 1000).length + 1;
  const flags = [];
  if ((offerA.coins || 0) + (offerB.coins || 0) >= 100000) flags.push('100 000 pièces ou plus dans un échange');
  if (pairCount >= 3) flags.push('Au moins 3 échanges entre ces joueurs en 1 heure');
  const id = crypto.createHash('sha256').update(pair.join(':') + ':' + trade.id).digest('hex');
  saveAuditRecord('market_audit', id, {
    kind: 'peer_trade', listingId: id, tradeId: trade.id,
    playerAId: peer.by, playerBId: other.by, offerA, offerB,
    at, flagged: flags.length > 0, flags, reviewed: false, reviewNote: ''
  }, 2000);
}

/* ---------- achats (passe premium) : gardés côté serveur, jamais modifiables par le jeu ---------- */
const PRIV = p => /^(pay|bug|moderation|admin_audit|market_audit)(\/|$)/.test(p || '');
const hasPass = (uid, season = PASS_SEASON) => { const d = DOCS.get('pay/' + uid); return !!(d && d[season]); };
/* achats donnés à la main depuis le panel admin (packs, cosmétiques premium, styles et skins mythiques) */
let PAID = []; try { PAID = require('./catalog.json'); } catch (e) { console.error('[admin] catalog.json illisible', e.message); }
const PAID_IDS = new Set(PAID.map(x => x.id));
const paidFor = uid => { const d = DOCS.get('pay/' + uid) || {}; return { items: Object.keys(d.items || {}).filter(k => PAID_IDS.has(k)), rev: (Array.isArray(d.rev) ? d.rev : []).filter(k => PAID_IDS.has(k)) }; };
const ownedInSave = uid => { const s = DOCS.get('scores/' + uid) || {}, a = v => Array.isArray(v) ? v : []; return new Set([...a(s.cos && s.cos.o), ...a(s.im), ...a(s.own)].filter(k => PAID_IDS.has(k))); };
const arr = v => Array.isArray(v) ? v : [];
const PSKIN = new Map(); for (const x of PAID) for (const k of arr(x.skins)) PSKIN.set(k, [...(PSKIN.get(k) || []), x.id]);
const STYLE_IX = new Map(PAID.filter(x => x.kind === 'style' && x.ix).map(x => [x.ix, x.id]));
const cents = x => Math.round(parseFloat(String(x.eur || '').replace(',', '.')) * 100) || 0;
function grantItem(uid, id, info) {
  if (!USER_BY_ID.get(uid) || !PAID_IDS.has(id)) return false;
  const p = 'pay/' + uid, d = { ...(DOCS.get(p) || {}) }, items = { ...(d.items || {}) };
  if (!items[id]) items[id] = { at: Date.now(), ...info };
  d.items = items; d.rev = arr(d.rev).filter(k => k !== id);
  DOCS.set(p, d); persist(p, d);
  console.log('[achat]', id, USER_BY_ID.get(uid).name, info && (info.sid || info.by));
  return true;
}
/* la sauvegarde ne garde un objet payant que s'il a été payé, donné, activé par code, ou s'il y était déjà avant ce contrôle */
function sanitizePaid(uid, prev, next) {
  const d = DOCS.get('pay/' + uid) || {}, items = d.items || {}, rev = new Set(arr(d.rev));
  const had = new Set(prev ? [...arr(prev.cos && prev.cos.o), ...arr(prev.im), ...arr(prev.own)] : []);
  const okId = k => !rev.has(k) && !!(items[k] || had.has(k));
  const ok = k => PSKIN.has(k) ? PSKIN.get(k).some(okId) : !PAID_IDS.has(k) || okId(k);
  let cut = 0; const keep = L => { const r = L.filter(k => typeof k !== 'string' || ok(k)); cut += L.length - r.length; return r; };
  if (next.cos && typeof next.cos === 'object' && Array.isArray(next.cos.o)) next.cos.o = keep(next.cos.o);
  if (Array.isArray(next.im)) next.im = keep(next.im);
  if (Array.isArray(next.own)) next.own = keep(next.own);
  if (typeof next.skin === 'string' && !ok(next.skin)) { next.skin = 'base'; cut++; }
  if (next.is && typeof next.is === 'object') for (const k in next.is) { const id = STYLE_IX.get(next.is[k]); if (id && !ok(id)) { next.is[k] = 0; cut++; } }
  if (cut) console.warn('[achats] retiré de la sauvegarde de', (USER_BY_ID.get(uid) || {}).name, ':', cut, 'objet(s) non payé(s)');
}
/* codes signés : vérifiés aussi par le serveur (clé publique, la clé privée n'est jamais ici) */
let MYPUBKEY = null; try { MYPUBKEY = crypto.createPublicKey({ key: require('./mypub.json'), format: 'jwk' }); } catch (e) { console.error('[codes] mypub.json illisible', e.message); }
function codeItem(uid, code) {
  const m = /^LH-([a-z0-9_]+)-([A-Za-z0-9_-]+)$/.exec(String(code || '').trim());
  if (!m || !MYPUBKEY || !PAID_IDS.has(m[1])) return null;
  try { return crypto.verify('sha256', Buffer.from(m[1] + '|' + uid), { key: MYPUBKEY, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[2], 'base64url')) ? m[1] : null; } catch (e) { return null; }
}
/* pièces offertes (panel admin, parrainage) : réclamées par le jeu, tolérées par l'anti-triche */
const COIN_ALLOW = new Map();
function giftCoins(uid, n, note) {
  const p = 'pay/' + uid, d = { ...(DOCS.get(p) || {}) };
  d.gifts = [...arr(d.gifts).slice(-50), { id: crypto.randomUUID(), n, note: note || '', at: Date.now() }];
  DOCS.set(p, d); persist(p, d);
}
function grantPass(uid, season, info) {
  if (!USER_BY_ID.get(uid)) return false;
  const p = 'pay/' + uid, d = { ...(DOCS.get(p) || {}) };
  if (d[season]) return true;
  d[season] = { at: Date.now(), ...info };
  DOCS.set(p, d); persist(p, d);
  console.log('[achat] passe premium', season, USER_BY_ID.get(uid).name, info && info.sid);
  return true;
}
async function stripe(method, url, form) {
  const r = await fetch((process.env.STRIPE_API_BASE || 'https://api.stripe.com/v1/') + url, { method, headers: { Authorization: 'Bearer ' + STRIPE_KEY, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form ? new URLSearchParams(form).toString() : undefined });
  const j = await r.json(); if (!r.ok) throw new Error((j.error && j.error.message) || 'Stripe ' + r.status); return j;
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
  // le passe premium ne s'active que s'il a été payé (ou s'il était déjà actif avant la vente en euros)
  if (next.bp && typeof next.bp === 'object' && next.bp.pr && !(prev && prev.bp && prev.bp.pr) && !hasPass(user.id, next.bp.s || PASS_SEASON)) next.bp.pr = 0;
  sanitizePaid(user.id, prev, next);
  const allow = COIN_ALLOW.get(user.id) || 0;
  if (!prev) return !(n(next.coins) > 20000 + allow || n(next.lvl) > 5 || n(next.tot) > 20000) || reject(user, 'nouveau compte'); // nouveau compte
  const now = Date.now(), last = LASTW.get(user.id) || 0, mins = Math.min(120, Math.max(0.25, (now - last) / 60000));
  const dc = n(next.coins) - n(prev.coins), dl = n(next.lvl) - n(prev.lvl), dt = n(next.tot) - n(prev.tot), dk = n(next.kills) - n(prev.kills);
  // gains proportionnels au temps écoulé depuis la dernière écriture acceptée (une vente au marché reste possible)
  const cap = Math.min(80000, 30000 + 6000 * mins) + allow;
  if (dc > cap || dt > cap || dl > 4 || dk > 10 + 5 * mins) return reject(user, 'gain trop rapide', { dc, dt, dl, dk, mins: +mins.toFixed(1) });
  const own = (x) => (Array.isArray(x) ? x.length : 0);
  if (own(next.own) - own(prev.own) > 3) return reject(user, 'tenues');
  LASTW.set(user.id, now); COIN_ALLOW.delete(user.id);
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
  for (const [ws, me] of PEERS) send(ws, { t: 'peers', peers: all.map(p => ({ peer: p.peer, by: p.by, presence: p.presence, sameTab: p.peer === me.peer || p.by === me.by })) });
}
setInterval(broadcastPeers, 100);

function send(ws, o) { if (ws.readyState === 1) ws.send(JSON.stringify(o)); }

/* ---------- HTTP ---------- */
const app = express();
/* webhook Stripe : corps brut pour vérifier la signature */
app.post('/api/stripe/webhook', express.raw({ type: '*/*', limit: '200kb' }), (req, res) => {
  if (!STRIPE_WH) return res.status(400).send('webhook non configuré');
  const raw = req.body.toString('utf8'), sig = String(req.headers['stripe-signature'] || '');
  const parts = Object.fromEntries(sig.split(',').map(x => x.split('=')).filter(x => x.length === 2).map(([k, v]) => [k, v]));
  const t = +parts.t, v1 = sig.split(',').filter(x => x.startsWith('v1=')).map(x => x.slice(3));
  const exp = crypto.createHmac('sha256', STRIPE_WH).update(t + '.' + raw).digest('hex');
  if (!t || Math.abs(Date.now() / 1000 - t) > 600 || !v1.some(v => v.length === exp.length && crypto.timingSafeEqual(Buffer.from(v), Buffer.from(exp)))) return res.status(400).send('signature invalide');
  let ev; try { ev = JSON.parse(raw); } catch (e) { return res.status(400).send('json'); }
  if (ev.type === 'checkout.session.completed' || ev.type === 'checkout.session.async_payment_succeeded') {
    const se = ev.data && ev.data.object;
    if (se && se.payment_status === 'paid' && se.metadata && se.metadata.kind === 'pass') grantPass(se.client_reference_id, se.metadata.season || PASS_SEASON, { sid: se.id, amount: se.amount_total });
    if (se && se.payment_status === 'paid' && se.metadata && se.metadata.kind === 'item') grantItem(se.client_reference_id, se.metadata.item, { by: 'stripe', sid: se.id, amount: se.amount_total });
  }
  res.json({ received: true });
});
app.use(express.json({ limit: '20kb' }));
const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
  .replace('<meta charset="utf-8">', '<meta charset="utf-8"><script src="/shim.js"></script>');
app.get('/', (req, res) => res.type('html').send(page));
app.get('/shim.js', (req, res) => res.sendFile(path.join(__dirname, 'public', 'shim.js')));
app.get('/favicon.png', (req, res) => res.sendFile(path.join(__dirname, 'public', 'favicon.png')));
app.get('/health', (req, res) => res.send('ok'));
app.get('/cgv', (req, res) => res.sendFile(path.join(__dirname, 'public', 'cgv.html')));
const authUser = req => {
  const u = verifyToken(String(req.headers.authorization || '').replace(/^Bearer /, ''));
  return u && !ruleActive(moderationFor(u.id).ban) ? u : null;
};
const adminFailures = new Map();
function adminAuth(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!ADMIN_KEY) return res.status(503).json({ err: 'Administration non configurée' });
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  const attempt = adminFailures.get(ip) || { count: 0, at: Date.now() };
  if (Date.now() - attempt.at > 600000) { attempt.count = 0; attempt.at = Date.now(); }
  if (attempt.count >= 15) return res.status(429).json({ err: 'Trop de tentatives admin, réessaie dans 10 minutes' });
  const key = String(req.headers['x-admin-key'] || ''), supplied = Buffer.from(key), expected = Buffer.from(ADMIN_KEY);
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    attempt.count++; adminFailures.set(ip, attempt);
    return res.status(401).json({ err: 'Clé admin invalide' });
  }
  adminFailures.delete(ip);
  next();
}
const baseUrl = req => PUBLIC_URL || ((String(req.headers['x-forwarded-proto'] || '').split(',')[0] || req.protocol || 'https') + '://' + req.headers.host);
app.get('/api/pass', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ err: 'non connecté' });
  const pd = DOCS.get('pay/' + u.id) || {};
  res.json({ enabled: !!STRIPE_KEY, price: PASS_PRICE, season: PASS_SEASON, owned: hasPass(u.id), ...paidFor(u.id), gifts: arr(pd.gifts).filter(g => !g.claimed).length, ref: pd.ref ? ((USER_BY_ID.get(pd.ref.by) || {}).name || '?') : null, refs: arr(pd.refs).length, canRef: !pd.ref && Date.now() - ((USER_BY_ID.get(u.id) || {}).created || 0) < REF_DAYS * 864e5 });
});
app.post('/api/pass/checkout', async (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ err: 'Connecte-toi d’abord' });
  if (!STRIPE_KEY) return res.status(503).json({ err: 'Le paiement n’est pas encore ouvert' });
  if (hasPass(u.id)) return res.json({ owned: true });
  if (!req.body || req.body.cgv !== true) return res.status(400).json({ err: 'Accepte les conditions de vente' });
  try {
    const b = baseUrl(req);
    const se = await stripe('POST', 'checkout/sessions', {
      mode: 'payment', 'line_items[0][quantity]': '1', 'line_items[0][price_data][currency]': 'eur', 'line_items[0][price_data][unit_amount]': String(PASS_PRICE),
      'line_items[0][price_data][product_data][name]': 'Lost Horizon : Passe de combat Premium (Saison 1)',
      'line_items[0][price_data][product_data][description]': 'Ligne premium du passe de combat Saison 1 pour le compte ' + u.name,
      client_reference_id: u.id, 'metadata[kind]': 'pass', 'metadata[season]': PASS_SEASON, 'metadata[uid]': u.id, 'metadata[name]': u.name,
      success_url: b + '/?pass=ok&session_id={CHECKOUT_SESSION_ID}', cancel_url: b + '/?pass=cancel', locale: 'fr'
    });
    res.json({ url: se.url });
  } catch (e) { console.error('[stripe]', e.message); res.status(502).json({ err: 'Paiement indisponible pour le moment' }); }
});
app.post('/api/pass/verify', async (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ err: 'non connecté' });
  if (hasPass(u.id)) return res.json({ owned: true });
  const sid = String((req.body && req.body.session_id) || ''); if (!STRIPE_KEY || !/^cs_[A-Za-z0-9_]+$/.test(sid)) return res.status(400).json({ err: 'session' });
  try {
    const se = await stripe('GET', 'checkout/sessions/' + encodeURIComponent(sid));
    if (se.payment_status === 'paid' && se.client_reference_id === u.id && se.metadata && se.metadata.kind === 'pass') { grantPass(u.id, se.metadata.season || PASS_SEASON, { sid: se.id, amount: se.amount_total }); return res.json({ owned: true }); }
    res.json({ owned: false });
  } catch (e) { console.error('[stripe]', e.message); res.status(502).json({ err: 'Vérification impossible' }); }
});
/* ---------- boutique : packs et cosmétiques par carte, codes, pièces offertes, parrainage ---------- */
app.post('/api/shop/checkout', async (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ err: 'Connecte-toi d’abord' });
  if (!STRIPE_KEY) return res.status(503).json({ err: 'Le paiement n’est pas encore ouvert' });
  if (!req.body || req.body.cgv !== true) return res.status(400).json({ err: 'Tu dois accepter les conditions de vente' });
  const it = PAID.find(x => x.id === String(req.body.id || '') && x.kind !== 'gift'), price = it ? cents(it) : 0;
  if (!it || price < 50) return res.status(400).json({ err: 'Objet inconnu' });
  if (paidFor(u.id).items.includes(it.id)) return res.json({ owned: true });
  try {
    const b = baseUrl(req);
    const se = await stripe('POST', 'checkout/sessions', {
      mode: 'payment', 'line_items[0][quantity]': '1', 'line_items[0][price_data][currency]': 'eur', 'line_items[0][price_data][unit_amount]': String(price),
      'line_items[0][price_data][product_data][name]': 'Lost Horizon : ' + it.n,
      'line_items[0][price_data][product_data][description]': 'Contenu cosmétique pour le compte ' + u.name,
      client_reference_id: u.id, 'metadata[kind]': 'item', 'metadata[item]': it.id, 'metadata[uid]': u.id, 'metadata[name]': u.name,
      success_url: b + '/?shop=ok&session_id={CHECKOUT_SESSION_ID}', cancel_url: b + '/?shop=cancel', locale: 'fr'
    });
    res.json({ url: se.url });
  } catch (e) { console.error('[stripe]', e.message); res.status(502).json({ err: 'Paiement indisponible pour le moment' }); }
});
app.post('/api/shop/verify', async (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ err: 'non connecté' });
  const sid = String((req.body && req.body.session_id) || ''); if (!STRIPE_KEY || !/^cs_[A-Za-z0-9_]+$/.test(sid)) return res.status(400).json({ err: 'session' });
  try {
    const se = await stripe('GET', 'checkout/sessions/' + encodeURIComponent(sid));
    if (se.payment_status === 'paid' && se.client_reference_id === u.id && se.metadata && se.metadata.kind === 'item' && grantItem(u.id, se.metadata.item, { by: 'stripe', sid: se.id, amount: se.amount_total })) return res.json({ owned: true, id: se.metadata.item });
    res.json({ owned: false });
  } catch (e) { console.error('[stripe]', e.message); res.status(502).json({ err: 'Vérification impossible' }); }
});
const redeemFails = new Map();
const giftClaimsInProgress = new Set();
app.post('/api/redeem', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ err: 'non connecté' });
  const f = redeemFails.get(u.id) || { n: 0, at: Date.now() }; if (Date.now() - f.at > 600000) { f.n = 0; f.at = Date.now(); }
  if (f.n >= 10) return res.status(429).json({ err: 'Trop d’essais, réessaie dans 10 minutes' });
  const id = codeItem(u.id, req.body && req.body.code);
  if (!id) { f.n++; redeemFails.set(u.id, f); return res.status(400).json({ err: 'Ce code n’est pas valable pour ton compte' }); }
  if (arr((DOCS.get('pay/' + u.id) || {}).rev).includes(id)) return res.status(403).json({ err: 'Cet achat a été retiré de ton compte : contacte l’équipe sur Discord' });
  grantItem(u.id, id, { by: 'code' });
  res.json({ ok: true, id });
});
app.post('/api/gift/claim', async (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ err: 'non connecté' });
  if (giftClaimsInProgress.has(u.id)) return res.status(409).json({ err: 'Réclamation déjà en cours' });
  giftClaimsInProgress.add(u.id);
  try {
    const p = 'pay/' + u.id, d = { ...(DOCS.get(p) || {}) }, open = arr(d.gifts).filter(g => !g.claimed);
    if (!open.length) return res.json({ coins: 0, notes: [] });
    const coins = open.reduce((a, g) => a + (+g.n || 0), 0);
    d.gifts = arr(d.gifts).map(g => g.claimed ? g : { ...g, claimed: Date.now() });
    await writeStoredDoc(p, d);
    COIN_ALLOW.set(u.id, (COIN_ALLOW.get(u.id) || 0) + coins);
    res.json({ coins, notes: open.map(g => g.note).filter(Boolean) });
  } catch (e) {
    console.error('[cadeau] réclamation', e.message);
    res.status(500).json({ err: 'Réessaie dans un instant' });
  } finally {
    giftClaimsInProgress.delete(u.id);
  }
});
const REF_DAYS = 14, REF_LVL = 3, REF_MAX = 20, REF_COINS = 1000, REF_ITEM = 'c_em_parrain';
const referralLocks = new Set();
app.post('/api/referral', async (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ err: 'non connecté' });
  const name = String(req.body && req.body.name || '').trim().toLowerCase(), sp = USERS.get(name);
  if (!sp || sp.id === u.id) return res.status(400).json({ err: 'Aucun joueur ne porte ce pseudo' });
  if (referralLocks.has(u.id) || referralLocks.has(sp.id)) return res.status(409).json({ err: 'Un parrainage est déjà en cours pour ce compte' });
  referralLocks.add(u.id); referralLocks.add(sp.id);
  try {
    const p = 'pay/' + u.id, d = { ...(DOCS.get(p) || {}) };
    if (d.ref) return res.status(400).json({ err: 'Tu as déjà un parrain' });
    if (Date.now() - ((USER_BY_ID.get(u.id) || {}).created || 0) > REF_DAYS * 864e5) return res.status(400).json({ err: 'Le parrainage est réservé aux comptes de moins de ' + REF_DAYS + ' jours' });
    if ((+((DOCS.get('scores/' + u.id) || {}).lvl) || 0) < REF_LVL) return res.status(400).json({ err: 'Atteins le niveau ' + REF_LVL + ' pour valider ton parrain' });
    const sd0 = DOCS.get('pay/' + sp.id) || {};
    if (sd0.ref && sd0.ref.by === u.id) return res.status(400).json({ err: 'Ce joueur est déjà ton filleul' });
    if (arr(sd0.refs).length >= REF_MAX) return res.status(400).json({ err: 'Ce joueur a déjà atteint le maximum de filleuls' });
    d.ref = { by: sp.id, at: Date.now() }; await writeStoredDoc(p, d);
    const sp_ = 'pay/' + sp.id, sd = { ...(DOCS.get(sp_) || {}) }; sd.refs = [...arr(sd.refs), { id: u.id, at: Date.now() }]; await writeStoredDoc(sp_, sd);
    grantItem(u.id, REF_ITEM, { by: 'parrainage' }); grantItem(sp.id, REF_ITEM, { by: 'parrainage' });
    giftCoins(u.id, REF_COINS, 'Parrainage : bienvenue !'); giftCoins(sp.id, REF_COINS, 'Parrainage : ' + u.name + ' t’a choisi comme parrain');
    res.json({ ok: true, sponsor: sp.name });
  } catch (e) { console.error('[parrainage]', e.message); res.status(500).json({ err: 'Réessaie dans un instant' }); }
  finally { referralLocks.delete(u.id); referralLocks.delete(sp.id); }
});
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/api/admin/bugs', adminAuth, (req, res) => {
  const reports = [...DOCS].filter(([p]) => p.startsWith('bug/')).map(([p, b]) => ({ id: p.slice(4), ...b, status: b.status || 'open' }))
    .sort((a, b) => b.at - a.at).slice(0, 500);
  res.json({ reports });
});
app.patch('/api/admin/bugs/:id', adminAuth, async (req, res) => {
  const status = String(req.body && req.body.status || '');
  if (!['open', 'resolved', 'ignored'].includes(status)) return res.status(400).json({ err: 'Statut invalide' });
  const p = 'bug/' + String(req.params.id || '');
  const report = DOCS.get(p);
  if (!report) return res.status(404).json({ err: 'Signalement introuvable' });
  const updated = { ...report, status, handledAt: Date.now() };
  try {
    await writeStoredDoc(p, updated);
    const audit = { id: crypto.randomUUID(), action: 'bug_' + status, target: p.slice(4), reason: '', at: Date.now() };
    await writeStoredDoc('admin_audit/' + audit.id, audit);
    trimStoredPrefix('admin_audit', 1000);
    res.json({ ok: true });
  } catch (e) { console.error('[admin] mise à jour signalement', e.message); res.status(500).json({ err: 'Impossible d’enregistrer le changement' }); }
});
app.get('/api/admin/players', adminAuth, (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const players = [...USERS.values()].filter(u => !q || u.name.toLowerCase().includes(q) || u.id.toLowerCase() === q)
    .map(u => {
      const score = DOCS.get('scores/' + u.id) || {};
      const moderation = moderationFor(u.id);
      return { id: u.id, name: u.name, created: u.created || null, level: +score.lvl || 0, coins: +score.coins || 0, kills: +score.kills || 0,
        banned: ruleActive(moderation.ban), ban: moderation.ban, muted: ruleActive(moderation.mute), mute: moderation.mute, pass: hasPass(u.id), items: paidFor(u.id).items, saved: [...ownedInSave(u.id)] };
    }).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 300);
  res.json({ players });
});
app.post('/api/admin/players/:id/moderation', adminAuth, async (req, res) => {
  const id = String(req.params.id || ''), action = String(req.body && req.body.action || '');
  const user = USER_BY_ID.get(id);
  if (!user) return res.status(404).json({ err: 'Joueur introuvable' });
  if (!['ban', 'unban', 'mute', 'unmute'].includes(action)) return res.status(400).json({ err: 'Action invalide' });
  const reason = String(req.body && req.body.reason || '').trim().slice(0, 300);
  if ((action === 'ban' || action === 'mute') && reason.length < 3) return res.status(400).json({ err: 'Indique un motif (3 caractères minimum)' });
  const durationMs = Number(req.body && req.body.durationMs);
  if ((action === 'ban' || action === 'mute') && (!Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > 31536000000)) return res.status(400).json({ err: 'Durée invalide' });
  const until = action === 'ban' || action === 'mute' ? (durationMs === 0 ? null : Date.now() + durationMs) : null;
  const moderation = { ...moderationFor(id), userId: id };
  if (action === 'ban') moderation.ban = { reason, until, at: Date.now() };
  if (action === 'unban') moderation.ban = null;
  if (action === 'mute') moderation.mute = { reason, until, at: Date.now() };
  if (action === 'unmute') moderation.mute = null;
  const audit = { id: crypto.randomUUID(), action, target: id, targetName: user.name, reason, until, at: Date.now() };
  try {
    await writeStoredDoc('moderation/' + id, moderation);
    await writeStoredDoc('admin_audit/' + audit.id, audit);
    trimStoredPrefix('admin_audit', 1000);
    applyModerationToConnections(id);
    res.json({ ok: true, banned: ruleActive(moderation.ban), muted: ruleActive(moderation.mute) });
  } catch (e) { console.error('[admin] action moderation', e.message); res.status(500).json({ err: 'Impossible d’enregistrer l’action' }); }
});
/* passe premium payé hors Stripe (ticket Discord) : activé ou retiré à la main */
app.post('/api/admin/players/:id/pass', adminAuth, async (req, res) => {
  const id = String(req.params.id || ''), action = String(req.body && req.body.action || '');
  const user = USER_BY_ID.get(id);
  if (!user) return res.status(404).json({ err: 'Joueur introuvable' });
  if (!['grant', 'revoke'].includes(action)) return res.status(400).json({ err: 'Action invalide' });
  const note = String(req.body && req.body.note || '').trim().slice(0, 300);
  try {
    if (action === 'grant') grantPass(id, PASS_SEASON, { by: 'admin', note });
    else { const p = 'pay/' + id, d = { ...(DOCS.get(p) || {}) }; delete d[PASS_SEASON]; await writeStoredDoc(p, d); }
    const audit = { id: crypto.randomUUID(), action: 'pass_' + action, target: id, targetName: user.name, reason: note, at: Date.now() };
    await writeStoredDoc('admin_audit/' + audit.id, audit);
    trimStoredPrefix('admin_audit', 1000);
    res.json({ ok: true, pass: hasPass(id) });
  } catch (e) { console.error('[admin] passe premium', e.message); res.status(500).json({ err: 'Impossible d’enregistrer le changement' }); }
});
app.post('/api/admin/players/:id/coins', adminAuth, async (req, res) => {
  const id = String(req.params.id || ''), user = USER_BY_ID.get(id), n = Math.floor(Number(req.body && req.body.amount));
  if (!user) return res.status(404).json({ err: 'Joueur introuvable' });
  if (!Number.isSafeInteger(n) || n < 1 || n > 1000000) return res.status(400).json({ err: 'Montant invalide (1 à 1 000 000)' });
  const note = String(req.body && req.body.note || '').trim().slice(0, 200);
  try {
    giftCoins(id, n, note || 'Cadeau de l’équipe');
    const audit = { id: crypto.randomUUID(), action: 'coins', target: id, targetName: user.name, reason: n.toLocaleString('fr-FR') + ' pièces' + (note ? ' · ' + note : ''), at: Date.now() };
    await writeStoredDoc('admin_audit/' + audit.id, audit); trimStoredPrefix('admin_audit', 1000);
    res.json({ ok: true });
  } catch (e) { console.error('[admin] pièces', e.message); res.status(500).json({ err: 'Impossible d’enregistrer le don' }); }
});
app.get('/api/admin/stats', adminAuth, (req, res) => {
  const now = Date.now(), day = t => {
    const date = new Date(Number(t) + 3600000);
    return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : '';
  }, days = {};
  for (let i = 13; i >= 0; i--) days[day(now - i * 864e5)] = 0;
  let total = 0; for (const u of USERS.values()) { total++; const k = u.created ? day(u.created) : ''; if (k in days) days[k]++; }
  const online = new Set([...PEERS.values()].map(p => p.by)), items = {}, src = {}; let pass = 0, revenue = 0, coinsGiven = 0, refs = 0;
  for (const [p, d] of DOCS) { if (!p.startsWith('pay/')) continue;
    if (d[PASS_SEASON]) { pass++; revenue += +d[PASS_SEASON].amount || 0; }
    for (const [k, v] of Object.entries(d.items || {})) { items[k] = (items[k] || 0) + 1; const b = v.by || '?'; src[b] = (src[b] || 0) + 1; revenue += +v.amount || 0; }
    for (const g of arr(d.gifts)) coinsGiven += +g.n || 0; if (d.ref) refs++; }
  let active = 0; for (const [p, d] of DOCS) if (p.startsWith('scores/') && d && now - (+d.ts || +d.t || 0) < 864e5) active++;
  res.json({ online: online.size, onlineNames: [...online].map(i => (USER_BY_ID.get(i) || {}).name || i).sort(), total, signups: days, pass, items: PAID.map(x => ({ id: x.id, n: x.n, kind: x.kind, count: items[x.id] || 0 })).filter(x => x.count), sources: src, stripeCents: revenue, coinsGiven, referrals: refs, suspects: [...SUSPECT].map(([i, c]) => ({ name: (USER_BY_ID.get(i) || {}).name || i, count: c })).sort((a, b) => b.count - a.count).slice(0, 20), bases: [...DOCS.keys()].filter(p => p.startsWith('bases/')).length });
});
app.get('/api/admin/catalog', adminAuth, (req, res) => res.json({ catalog: PAID }));
/* liste complète voulue pour ce joueur : ce qui est coché est donné, ce qui est décoché est retiré */
app.post('/api/admin/players/:id/items', adminAuth, async (req, res) => {
  const id = String(req.params.id || ''), user = USER_BY_ID.get(id);
  if (!user) return res.status(404).json({ err: 'Joueur introuvable' });
  const ids = req.body && req.body.ids;
  if (!Array.isArray(ids) || ids.length > 500 || ids.some(k => typeof k !== 'string' || !PAID_IDS.has(k))) return res.status(400).json({ err: 'Liste d’objets invalide' });
  const note = String(req.body && req.body.note || '').trim().slice(0, 300), want = new Set(ids);
  try {
    const p = 'pay/' + id, d = { ...(DOCS.get(p) || {}) }, items = { ...(d.items || {}) }, rev = new Set(Array.isArray(d.rev) ? d.rev : []), saved = ownedInSave(id), added = [], removed = [];
    for (const k of PAID_IDS) {
      if (want.has(k)) { rev.delete(k); if (!items[k] && !saved.has(k)) { items[k] = { at: Date.now(), by: 'admin', note }; added.push(k); } else if (!items[k]) items[k] = { at: Date.now(), by: 'admin', note: 'déjà en jeu' }; }
      else if (items[k] || saved.has(k)) { delete items[k]; rev.add(k); removed.push(k); }
    }
    d.items = items; d.rev = [...rev];
    await writeStoredDoc(p, d);
    if (added.length || removed.length) {
      const audit = { id: crypto.randomUUID(), action: 'items', target: id, targetName: user.name, reason: [added.length ? 'Donné : ' + added.join(', ') : '', removed.length ? 'Retiré : ' + removed.join(', ') : '', note].filter(Boolean).join(' · ').slice(0, 900), at: Date.now() };
      await writeStoredDoc('admin_audit/' + audit.id, audit);
      trimStoredPrefix('admin_audit', 1000);
    }
    res.json({ ok: true, added, removed, items: paidFor(id).items });
  } catch (e) { console.error('[admin] achats', e.message); res.status(500).json({ err: 'Impossible d’enregistrer le changement' }); }
});
app.get('/api/admin/market-audit', adminAuth, (req, res) => {
  const trades = [...DOCS].filter(([p]) => p.startsWith('market_audit/')).map(([p, trade]) => ({
    ...trade, id: p.slice('market_audit/'.length),
    sellerName: USER_BY_ID.get(trade.sellerId)?.name || trade.sellerId,
    buyerName: USER_BY_ID.get(trade.buyerId)?.name || trade.buyerId,
    playerAName: USER_BY_ID.get(trade.playerAId)?.name || trade.playerAId,
    playerBName: USER_BY_ID.get(trade.playerBId)?.name || trade.playerBId
  })).sort((a, b) => b.at - a.at).slice(0, 500);
  res.json({ trades });
});
app.patch('/api/admin/market-audit/:id', adminAuth, async (req, res) => {
  const id = String(req.params.id || ''), p = 'market_audit/' + id, trade = DOCS.get(p);
  if (!trade) return res.status(404).json({ err: 'Échange introuvable' });
  const flagged = typeof (req.body && req.body.flagged) === 'boolean' ? req.body.flagged : trade.flagged;
  const updated = { ...trade, flagged, reviewed: true, reviewNote: String(req.body && req.body.note || '').trim().slice(0, 300), reviewedAt: Date.now() };
  try {
    await writeStoredDoc(p, updated);
    const audit = { id: crypto.randomUUID(), action: 'review_trade', target: id, reason: updated.reviewNote, at: Date.now() };
    await writeStoredDoc('admin_audit/' + audit.id, audit);
    trimStoredPrefix('admin_audit', 1000);
    res.json({ ok: true });
  } catch (e) { console.error('[admin] revue échange', e.message); res.status(500).json({ err: 'Impossible d’enregistrer la revue' }); }
});
app.post('/api/admin/discord-test', adminAuth, async (req, res) => {
  if (!DISCORD_WH) return res.json({ ok: false, msg: 'La variable DISCORD_WEBHOOK_URL n’est pas définie sur le serveur (fly secrets set DISCORD_WEBHOOK_URL=…).' });
  try {
    const r = await fetch(DISCORD_WH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'Lost Horizon · Bugs', allowed_mentions: { parse: [] }, content: '✅ Test depuis le panel admin : les signalements arriveront ici.' }) });
    const body = (await r.text()).slice(0, 300);
    const hint = r.status === 401 || r.status === 404 ? ' Le webhook n’existe plus ou le lien est faux : recrée-le dans Discord et remets le lien avec fly secrets set.' : r.status === 429 ? ' Discord limite les envois : réessaie dans une minute.' : '';
    res.json({ ok: r.ok, msg: r.ok ? 'Message de test envoyé : regarde ton salon Discord.' : 'Discord a répondu ' + r.status + '.' + hint + (body ? ' (' + body + ')' : '') });
  } catch (e) { res.json({ ok: false, msg: 'Le serveur n’arrive pas à joindre Discord : ' + e.message }); }
});
app.get('/api/admin/actions', adminAuth, (req, res) => {
  const actions = [...DOCS].filter(([p]) => p.startsWith('admin_audit/')).map(([, action]) => action)
    .sort((a, b) => b.at - a.at).slice(0, 500);
  res.json({ actions });
});
/* signalements de bugs (alpha) */
const bugT = new Map();
app.post('/api/bug', async (req, res) => {
  const u = authUser(req);
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  const rateKey = u ? 'user:' + u.id : 'ip:' + ip;
  const last = bugT.get(rateKey) || 0; if (Date.now() - last < 30000) return res.status(429).json({ err: 'Attends 30 s entre deux signalements' });
  const b = req.body || {}, text = String(b.text || '').trim().slice(0, 1500); if (text.length < 5) return res.status(400).json({ err: 'Décris le problème' });
  bugT.set(rateKey, Date.now());
  const name = u ? u.name : 'Visiteur';
  const d = { by: u ? u.id : null, name, cat: String(b.cat || 'bug').slice(0, 20), text, ctx: String(b.ctx || '').slice(0, 600), at: Date.now() };
  const p = 'bug/' + Date.now() + '-' + (u ? u.id : crypto.randomUUID()); DOCS.set(p, d); persist(p, d);
  console.log('[bug]', d.cat, name, '·', text.replace(/\s+/g, ' ').slice(0, 200));
  let discord = false;
  if (DISCORD_WH) {
    const C = { bug: ['🐞 Bug', 0xd6492f], equil: ['⚖ Équilibrage', 0xf2c230], idee: ['💡 Idée', 0x5ab0ff] }[d.cat] || ['🐞 Bug', 0xd6492f];
    try {
      const r = await fetch(DISCORD_WH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'Lost Horizon · Bugs', allowed_mentions: { parse: [] },
        embeds: [{ title: C[0] + ' · ' + name, description: text.slice(0, 1500), color: C[1], footer: { text: d.ctx.slice(0, 300) }, timestamp: new Date(d.at).toISOString() }] }) });
      if (!r.ok) console.error('[discord]', r.status, (await r.text()).slice(0, 500));
      else { discord = true; console.log('[discord] signalement transmis', d.cat, name); }
    } catch (e) { console.error('[discord]', e.message); }
  }
  res.json({ ok: true, discord });
});
app.get('/api/bugs', (req, res) => res.redirect('/admin'));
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
    u = { id: 'u' + crypto.randomBytes(8).toString('hex'), name, lname, salt, hash: hashPass(pass, salt), created: Date.now() };
    addUser(u);
    if (pool) pool.query('INSERT INTO users(lname,id,name,salt,hash,created) VALUES($1,$2,$3,$4,$5,$6)', [lname, u.id, name, u.salt, u.hash, u.created]).catch(e => console.error(e.message));
    else saveLocal();
  }
  const ban = moderationFor(u.id).ban;
  if (ruleActive(ban)) return res.status(403).json({ err: 'Compte banni' + (ban.reason ? ' : ' + ban.reason : '') });
  res.json({ token: sign(u.id), id: u.id, name: u.name });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });
wss.on('connection', (ws, req) => {
  const tok = new URL(req.url, 'http://x').searchParams.get('token');
  const user = verifyToken(tok);
  if (!user) { send(ws, { t: 'auth', ok: false }); return ws.close(); }
  const moderation = moderationFor(user.id);
  if (ruleActive(moderation.ban)) {
    send(ws, { t: 'auth', ok: false, err: 'Compte banni' + (moderation.ban.reason ? ' : ' + moderation.ban.reason : '') });
    return ws.close(4003, 'banned');
  }
  // une seule session par compte : l'ancienne connexion (autre onglet, autre appareil, connexion fantôme) est fermée
  for (const [w, o] of PEERS) if (o.by === user.id && w !== ws) { try { send(w, { t: 'kicked' }); w.close(4000, 'replaced'); } catch (e) {} PEERS.delete(w); SUBS.delete(w); }
  const me = { peer: 'p' + crypto.randomBytes(6).toString('hex'), by: user.id, presence: {} };
  PEERS.set(ws, me); SUBS.set(ws, new Map()); peersDirty = true;
  send(ws, { t: 'auth', ok: true, id: user.id, name: user.name, peer: me.peer, banned: false, muted: ruleActive(moderation.mute), mute: moderation.mute });
  let budget = 60, last = Date.now(); // limite de messages : ~60 par seconde
  ws.on('message', raw => {
    const now = Date.now(); budget = Math.min(120, budget + (now - last) * 0.06); last = now;
    if (--budget < 0) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    const reply = (o) => send(ws, { t: 'res', rid: m.rid, ...o });
    const p = typeof m.path === 'string' ? m.path.slice(0, 200) : '';
    switch (m.t) {
      case 'presence': {
        const mute = moderationFor(user.id).mute, muted = ruleActive(mute);
        if (m.v && typeof m.v === 'object' && !Array.isArray(m.v) && JSON.stringify(m.v).length < 24000) {
          me.presence = { ...m.v };
          if (muted) delete me.presence.m;
          recordPeerTrade(me, Date.now());
          peersDirty = true;
        }
        return reply({ ok: true, muted, mute });
      }
      case 'emit': {
        const topic = String(m.topic || '').slice(0, 20);
        if (!['hit', 'kill'].includes(topic)) return reply({ ok: false });
        // anti-triche : dégâts plafonnés côté serveur
        if (topic === 'hit' && m.data) m.data.d = Math.max(0, Math.min(80, +m.data.d || 0));
        for (const [w, o] of PEERS) if (w !== ws) send(w, { t: 'evt', topic, data: m.data, peer: me.peer, by: me.by });
        return reply({ ok: true });
      }
      case 'get': if (PRIV(p)) return reply({ ok: false, err: 'not_granted' }); return reply({ ok: true, exists: DOCS.has(p), data: DOCS.get(p) ?? null });
      case 'set': case 'update': {
        if (!canWrite(user, p)) return reply({ ok: false, err: 'not_granted' });
        let v = m.t === 'update' ? { ...(DOCS.get(p) || {}), ...(m.v || {}) } : m.v;
        if (!v || typeof v !== 'object' || JSON.stringify(v).length > MAXDOC) return reply({ ok: false, err: 'invalid' });
        if (p.startsWith('market/')) {
          const previous = DOCS.get(p);
          if (m.t === 'set') {
            if (previous || v.s !== user.id) return reply({ ok: false, err: 'not_granted' });
          } else {
            if (!previous || previous.st !== 'o' || !m.v || m.v.st !== 's' || previous.s === user.id) return reply({ ok: false, err: 'not_granted' });
            const soldAt = Date.now();
            v = { ...previous, st: 's', by: user.id, bn: String(m.v.bn || user.name).slice(0, 40), bt: soldAt };
            recordMarketTrade(p.slice(7), previous, user, soldAt);
          }
        }
        if (p.startsWith('scores/') && !checkScore(user, DOCS.get(p), v)) return reply({ ok: false, err: 'rejected' });
        DOCS.set(p, v); persist(p, v); markDirty(p);
        return reply({ ok: true });
      }
      case 'delete': {
        if (!canWrite(user, p)) return reply({ ok: false, err: 'not_granted' });
        if (p.startsWith('market/')) {
          const listing = DOCS.get(p);
          if (!listing || listing.s !== user.id) return reply({ ok: false, err: 'not_granted' });
        }
        DOCS.delete(p); persist(p, undefined); markDirty(p);
        return reply({ ok: true });
      }
      case 'acquire': return reply({ ok: true, acquired: canWrite(user, p) && acquire(p, String(m.holder || user.id), +m.ttl) });
      case 'sub': {
        const q = m.doc ? { doc: String(m.doc).slice(0, 200) } : { col: String(m.col || '').slice(0, 40), ob: m.ob ? String(m.ob).slice(0, 40) : '', dir: m.dir === 'desc' ? 'desc' : 'asc', lim: Math.min(500, +m.lim || 500) };
        if (PRIV(q.doc || q.col)) return;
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

// ping toutes les 25 s : une connexion qui ne répond plus est fermée (sinon elle reste affichée comme un joueur fantôme)
setInterval(() => { for (const ws of wss.clients) { if (ws.isAlive === false) { try { ws.terminate(); } catch (e) {} continue; } ws.isAlive = false; try { ws.ping(); } catch (e) {} } }, 25000);
wss.on('connection', ws => { ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; }); });

initStore().then(() => server.listen(PORT, '0.0.0.0', () => console.log('Lost Horizon en ligne sur 0.0.0.0:' + PORT)));
