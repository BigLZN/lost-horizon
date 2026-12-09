// Lost Horizon : remplace window.claude (room / db / user) par le serveur du jeu.
(function () {
  const KEY = 'lh_auth';
  let auth = null; try { auth = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) {}
  let ws = null, rid = 0, sid = 0, me = null, kicked = false, reconT = 0;
  function showKicked() {
    const d = document.createElement('div');
    d.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;background:#120c08e6;font-family:"Pixelify Sans",monospace;color:#f6e9cc;text-align:center;padding:20px';
    d.innerHTML = '<div style="background:#5b3a22;border:4px solid #25170c;padding:22px 24px;max-width:340px"><h2 style="margin:0 0 8px;color:#ffcf3a">Session ouverte ailleurs</h2><p style="margin:0 0 14px">Ton compte vient de se connecter dans un autre onglet ou sur un autre appareil. Une seule session à la fois.</p><button style="padding:10px 16px;font:inherit;font-size:16px;border:3px solid #25170c;background:#5fae3a;color:#fff;cursor:pointer">Reprendre ici</button></div>';
    d.querySelector('button').onclick = () => location.reload();
    (document.body || document.documentElement).appendChild(d);
  }
  const pending = new Map(), subs = new Map(), peerCbs = [], topicCbs = {};
  let lastPresence = {}, lastPeers = null;
  let readyRes; const ready = new Promise(r => (readyRes = r)); // résout true (en ligne) ou false (hors ligne)
  window.__lhModeration = { banned: false, muted: false };
  function setModeration(m) {
    window.__lhModeration = Object.assign({}, window.__lhModeration, m || {});
    window.dispatchEvent(new CustomEvent('lh-moderation', { detail: window.__lhModeration }));
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    if (ws) { try { ws.onclose = null; ws.onmessage = null; ws.close(); } catch (e) {} }
    const sock = new WebSocket(proto + '://' + location.host + '/ws?token=' + encodeURIComponent(auth.token));
    ws = sock;
    sock.onmessage = ev => {
      if (sock !== ws) return;
      const m = JSON.parse(ev.data);
      if (m.t === 'kicked') { kicked = true; return; }
      if (m.t === 'auth') {
        if (!m.ok) { localStorage.removeItem(KEY); auth = null; showLogin(m.err || 'Session expirée, reconnecte-toi'); return; }
        setModeration(m);
        me = m; readyRes(true);
        for (const [id, s] of subs) ws.send(JSON.stringify({ t: 'sub', sid: id, ...s.q }));
        if (Object.keys(lastPresence).length) ws.send(JSON.stringify({ t: 'presence', v: lastPresence, rid: ++rid }));
      } else if (m.t === 'res') { const p = pending.get(m.rid); if (p) { pending.delete(m.rid); p(m); } }
      else if (m.t === 'snap') { const s = subs.get(m.sid); if (s) s.cb(m); }
      else if (m.t === 'peers') { lastPeers = m.peers; for (const f of peerCbs) try { f({ peers: m.peers }); } catch (e) { console.error(e); } }
      else if (m.t === 'moderation') setModeration(m);
      else if (m.t === 'evt') { for (const f of topicCbs[m.topic] || []) try { f({ data: m.data, peer: m.peer, by: m.by }); } catch (e) { console.error(e); } }
    };
    sock.onclose = ev => { if (sock !== ws) return; for (const [, p] of pending) p({ ok: false, err: 'offline' }); pending.clear();
      if (kicked || (ev && ev.code === 4000)) { showKicked(); return; }
      if (auth && !reconT) reconT = setTimeout(() => { reconT = 0; connect(); }, 2000); };
  }
  const call = o => new Promise(res => {
    if (!ws || ws.readyState !== 1) return res({ ok: false, err: 'offline' });
    o.rid = ++rid; pending.set(o.rid, res); ws.send(JSON.stringify(o));
  });
  const must = r => { if (!r.ok) throw Object.assign(new Error(r.err || 'error'), { code: r.err || 'error' }); return r; };
  const docSnap = (id, data) => ({ id, exists: data !== undefined && data !== null, data: () => (data == null ? undefined : JSON.parse(JSON.stringify(data))) });

  function doc(p) {
    return {
      id: p.split('/')[1],
      get: async () => { const r = must(await call({ t: 'get', path: p })); return docSnap(p.split('/')[1], r.exists ? r.data : null); },
      set: async v => { must(await call({ t: 'set', path: p, v })); },
      update: async v => { must(await call({ t: 'update', path: p, v })); },
      delete: async () => { must(await call({ t: 'delete', path: p })); },
      acquire: async o => { const r = await call({ t: 'acquire', path: p, holder: o && o.holder, ttl: o && o.ttlMs }); return { acquired: !!r.acquired }; },
      onSnapshot: (cb, err) => { const id = ++sid; const q = { doc: p }; subs.set(id, { q, cb: m => cb(docSnap(m.doc.id, m.doc.data)) }); if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'sub', sid: id, ...q })); return () => { subs.delete(id); if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'unsub', sid: id })); }; }
    };
  }
  function query(col, q) {
    return {
      orderBy: (f, d) => query(col, { ...q, ob: f, dir: d || 'asc' }),
      limit: n => query(col, { ...q, lim: n }),
      where: () => query(col, q),
      doc: id => doc(col + '/' + id),
      onSnapshot: (cb, err) => {
        const id = ++sid, qq = { col, ...q };
        subs.set(id, { q: qq, cb: m => { const docs = m.docs.map(d => docSnap(d.id, d.data)); cb({ docs, size: docs.length, empty: !docs.length }); } });
        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'sub', sid: id, ...qq }));
        return () => { subs.delete(id); if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'unsub', sid: id })); };
      }
    };
  }
  const API = {
    db: { doc, collection: c => query(c, {}) },
    user: { id: async () => me && me.id, profiles: async ids => (await call({ t: 'profiles', ids })).profiles || {} },
    room: {
      presence: async v => {
        if (v && typeof v === 'object') lastPresence = Object.assign({}, v);
        const r = await call({ t: 'presence', v });
        if (typeof r.muted === 'boolean') setModeration({ muted: r.muted, mute: r.mute });
      },
      onPeers: f => { peerCbs.push(f); if (lastPeers) f({ peers: lastPeers }); return () => {}; },
      on: (topic, f) => { (topicCbs[topic] = topicCbs[topic] || []).push(f); return () => {}; },
      emit: async (topic, data) => { must(await call({ t: 'emit', topic, data })); }
    }
  };
  window.claude = { use: async n => ((await ready) ? API[n] || null : null) };

  /* ---------- écran de connexion ---------- */
  function showLogin(msg) {
    const d = document.createElement('div');
    d.id = 'lhlogin';
    d.innerHTML = `<style>#lhlogin{position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;background:#120c08e6;font-family:"Pixelify Sans",monospace}
#lhlogin form{background:#5b3a22;border:4px solid #25170c;box-shadow:inset 0 0 0 3px #8a5a30,0 6px 0 #0008;padding:22px 24px;width:min(340px,calc(100vw - 32px));color:#f6e9cc}
#lhlogin h2{margin:0 0 6px;color:#ffcf3a;font-size:24px;text-shadow:2px 2px 0 #25170c}#lhlogin p{margin:0 0 14px;font-size:13px;opacity:.9}
#lhlogin input{display:block;width:100%;box-sizing:border-box;margin:0 0 10px;padding:9px 10px;font:inherit;font-size:16px;background:#f6e9cc;border:3px solid #25170c;color:#25170c}
#lhlogin button{width:100%;padding:10px;font:inherit;font-size:17px;border:3px solid #25170c;cursor:pointer;background:#5fae3a;color:#fff;text-shadow:1px 1px 0 #25170c}
#lhlogin .off{margin-top:8px;background:#8a5a30;font-size:14px}#lhlogin .err{color:#ff8a7a;min-height:18px;font-size:13px;margin:0 0 6px}</style>
<form><h2>Lost Horizon</h2><p>Choisis un pseudo et un mot de passe. Si le pseudo est nouveau, ton compte est créé.</p>
<input name="n" placeholder="Pseudo" maxlength="16" autocomplete="username" required><input name="p" type="password" placeholder="Mot de passe (6 caractères min.)" autocomplete="current-password" required>
<div class="err">${msg || ''}</div><button>Jouer en ligne</button><button type="button" class="off">Jouer hors ligne (solo)</button></form>`;
    const f = d.querySelector('form'), er = d.querySelector('.err');
    f.onsubmit = async e => {
      e.preventDefault(); er.textContent = '…';
      try {
        const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: f.n.value, pass: f.p.value }) });
        const j = await r.json(); if (!r.ok) { er.textContent = j.err || 'Erreur'; return; }
        auth = j; localStorage.setItem(KEY, JSON.stringify(j)); d.remove(); connect();
      } catch (x) { er.textContent = 'Serveur injoignable'; }
    };
    d.querySelector('.off').onclick = () => { d.remove(); readyRes(false); };
    (document.body || document.documentElement).appendChild(d);
  }
  if (auth && auth.token) connect();
  else if (document.body) showLogin(); else document.addEventListener('DOMContentLoaded', () => showLogin());
})();
