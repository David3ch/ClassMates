#!/usr/bin/env node
'use strict';
// ClassMates — school social network. One file, zero dependencies (Node 16+).
// Run:  node server.js     Then open http://localhost:3000
// Env:  PORT=3000  HOST=0.0.0.0  SCHOOL_CODE=school2026 (empty = no code)
//       ADMIN_CODE=...  (secret code: creates an ADMIN account at registration)
//       TEACHER_CODE=... (secret code: creates a TEACHER account; teachers grade their own subjects)
//       MIN_VOTES=3 (min. number of ratings to appear in "best in subject")  DATA_DIR=./data
//       TLS_KEY=key.pem TLS_CERT=cert.pem  (serve HTTPS directly; or put it behind Cloudflare Tunnel / Caddy)
//       BACKUP_HOURS=6 (0 = off)  BACKUP_KEEP=28  TRUST_PROXY=1  VAPID_SUBJECT=mailto:you@example.com

const http = require('http'), https = require('https'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const SCHOOL_CODE = process.env.SCHOOL_CODE === undefined ? 'school2026' : process.env.SCHOOL_CODE;
const ADMIN_CODE = process.env.ADMIN_CODE || 'T-95RA-34EY-5WRP';
const TEACHER_CODE = process.env.TEACHER_CODE || 'U-ZWDV-VL6A-ZAQG';
const MIN_VOTES = +process.env.MIN_VOTES || 3;
const TLS_KEY = process.env.TLS_KEY || '', TLS_CERT = process.env.TLS_CERT || '';
const BACKUP_HOURS = process.env.BACKUP_HOURS === undefined ? 6 : +process.env.BACKUP_HOURS;
const BACKUP_KEEP = +process.env.BACKUP_KEEP || 28;
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@classmates.app';
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const UP = path.join(DATA, 'uploads'), DBF = path.join(DATA, 'db.json');
fs.mkdirSync(UP, { recursive: true });

let db = { users: {}, sessions: {}, posts: [], friends: {}, rooms: {}, ratings: {}, notifs: {}, clubs: {}, reports: [], push: {}, grades: [], seq: 1 };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DBF, 'utf8'))); } catch (e) {}
if (!Array.isArray(db.grades)) db.grades = [];
db.posts.forEach(p => { p.comments = p.comments || []; });
let saveT = null;
function saveNow() { const tmp = DBF + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, DBF); }
function save() { if (saveT) return; saveT = setTimeout(() => { saveT = null; saveNow(); }, 300); }
process.on('SIGINT', () => { try { saveNow(); } catch (e) {} process.exit(0); });
process.on('SIGTERM', () => { try { saveNow(); } catch (e) {} process.exit(0); });

const SUBJECTS = ['math', 'rus', 'lit', 'eng', 'phys', 'chem', 'bio', 'hist', 'geo', 'cs', 'arm', 'armh', 'soc', 'art', 'music', 'pe'];
const COLORS = ['#ffc8dd', '#bde0fe', '#b8ead6', '#ffd6a5', '#cdb4db', '#fdffb6', '#a2d2ff', '#caffbf'];
const rid = n => crypto.randomBytes(n).toString('hex');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const safeEq = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());

class E extends Error { constructor(code, status) { super(code); this.code = code; this.status = status || 400; } }
const bad = (code, status) => { throw new E(code, status); };
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// ---------- users, roles, bans ----------
const isAdmin = u => !!u && u.role === 'admin';
const isTeacher = u => !!u && u.role === 'teacher';
const isStaff = u => isAdmin(u) || isTeacher(u);
const teachSubs = u => (isAdmin(u) ? SUBJECTS : isTeacher(u) ? (u.subjects || []).filter(x => SUBJECTS.includes(x)) : []);
function banInfo(u) {
  const b = u && u.banned;
  if (!b) return null;
  if (b.until && b.until <= Date.now()) { delete u.banned; save(); return null; }
  return b;
}
const isBanned = u => !!banInfo(u);
const pub = u => ({ id: u.id, username: u.username, first: u.first, last: u.last, cls: u.cls, color: u.color, admin: isAdmin(u), teacher: isTeacher(u), subjects: isTeacher(u) ? (u.subjects || []) : [] });
const full = u => Object.assign(pub(u), { bio: u.bio || '', dream: u.dream || '', goal: u.goal || '', top: u.top || [] });
const pair = (a, b) => [a, b].sort().join('|');
function rel(me, other) {
  if (me === other) return 'self';
  const f = db.friends[pair(me, other)];
  if (!f) return 'none';
  if (f.st === 'a') return 'friend';
  return f.from === me ? 'outgoing' : 'incoming';
}
const canChat = (a, b) => a.id !== b.id && !isBanned(b) && (isStaff(a) || isStaff(b) || a.cls === b.cls || rel(a.id, b.id) === 'friend');
const dmRoom = (a, b) => 'dm:' + [a, b].sort().join(':');
const nameOf = u => (u ? u.first + ' ' + u.last : '?');

// ---------- notifications ----------
function notify(uid, n) {
  if (!db.users[uid]) return;
  const a = (db.notifs[uid] = db.notifs[uid] || []);
  const item = Object.assign({ id: db.seq++, ts: Date.now(), read: false }, n);
  a.unshift(item);
  if (a.length > 80) a.length = 80;
  save();
  pushTo(uid, { t: 'ping' });
  const subs = db.push[uid];
  if (subs && subs.length && !isVisible(uid)) { const pl = pushPayload(item, subs[0].lang); if (pl) sendPush(uid, pl); }
}
function notifView(n) {
  const f = n.from && db.users[n.from];
  return { id: n.id, type: n.type, ts: n.ts, read: n.read, from: f ? { id: f.id, name: nameOf(f) } : null, post: n.post || null, club: n.club || null, clubName: n.clubName || '', task: n.task || '', pts: n.pts || 0, badge: n.badge || '', text: n.text || '', subj: n.subj || '', v: n.v || 0, per: n.per || 0 };
}

// ---------- achievements ----------
const BADGES = [['first_post', 'posts', 1], ['writer', 'posts', 10], ['photographer', 'photos', 5], ['popular', 'likes', 20], ['commentator', 'comments', 10], ['social', 'friends', 5], ['talker', 'msgs', 50], ['joiner', 'clubs', 1], ['clubstar', 'clubpts', 50], ['achiever', 'tasks', 5], ['recognized', 'votes', 10], ['streak7', 'streak', 7]];
function stats(u) {
  let posts = 0, photos = 0, likes = 0, comments = 0;
  for (const p of db.posts) {
    if (p.uid === u.id && !p.hidden) { posts++; if (p.img) photos++; likes += p.likes.filter(x => x !== u.id).length; }
    for (const c of p.comments) if (c.uid === u.id) comments++;
  }
  let friends = 0;
  for (const f of Object.values(db.friends)) if (f.st === 'a' && (f.from === u.id || f.to === u.id)) friends++;
  let clubs = 0, clubpts = 0;
  for (const c of Object.values(db.clubs)) if (c.members[u.id]) { clubs++; clubpts += c.points[u.id] || 0; }
  let votes = 0; const r = db.ratings[u.id] || {};
  for (const s in r) votes += Object.keys(r[s]).length;
  return { posts, photos, likes, comments, friends, msgs: u.msgCount || 0, clubs, clubpts, votes, streak: u.streak || 0, tasks: u.tasksDone || 0 };
}
function checkBadges(u) {
  if (!u) return;
  const st = stats(u); u.badges = u.badges || {};
  for (const [id, k, g] of BADGES) if (st[k] >= g && !u.badges[id]) { u.badges[id] = Date.now(); notify(u.id, { type: 'badge', badge: id }); save(); }
}
function badgeList(u) {
  const st = stats(u);
  return BADGES.map(([id, k, g]) => ({ id, have: !!(u.badges || {})[id], progress: Math.min(st[k], g), goal: g }));
}
function touchDay(u) {
  const d = new Date().toISOString().slice(0, 10);
  if (u.lastDay === d) return;
  const y = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  u.streak = u.lastDay === y ? (u.streak || 0) + 1 : 1; u.lastDay = d;
  checkBadges(u); save();
}
const actScore = u => { const s = stats(u); return s.posts * 3 + s.comments * 2 + s.likes + s.friends * 2 + Object.keys(u.badges || {}).length * 5; };

// ---------- ratings & boards ----------
function ratingRow(uid, s, meId) {
  const o = (db.ratings[uid] || {})[s] || {}, v = Object.values(o);
  return { avg: v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0, count: v.length, mine: o[meId] || 0 };
}
function board(s, cls) {
  return Object.values(db.users).filter(u => !isBanned(u) && !isStaff(u) && (!cls || u.cls === cls))
    .map(u => { const r = ratingRow(u.id, s, ''); return { u, avg: r.avg, count: r.count }; })
    .filter(x => x.count >= MIN_VOTES)
    .sort((a, b) => b.avg - a.avg || b.count - a.count || a.u.first.localeCompare(b.u.first));
}
function awards(u) {
  const out = [];
  for (const s of SUBJECTS) {
    const bc = board(s, u.cls);
    if (bc[0] && bc[0].u.id === u.id) { const bs = board(s, null); out.push({ subject: s, school: !!(bs[0] && bs[0].u.id === u.id) }); }
  }
  return out;
}

// ---------- posts & comments ----------
function canSeePost(p, me) {
  if (isAdmin(me)) return true;
  if (p.hidden) return false;
  const a = db.users[p.uid];
  return !(a && isBanned(a));
}
function postView(p, me) {
  const u = db.users[p.uid] || { first: '?', last: '', username: '?', color: '#ddd', cls: '' };
  return { id: p.id, uid: p.uid, name: nameOf(u), first: u.first, last: u.last, color: u.color, cls: u.cls, admin: isAdmin(u), teacher: isTeacher(u), text: p.text, img: p.img || null, ts: p.ts, likes: p.likes.length, liked: p.likes.includes(me.id), mine: p.uid === me.id, comments: p.comments.filter(c => !c.hidden).length, hidden: !!p.hidden };
}
function cView(c, me) {
  const u = db.users[c.uid] || { first: '?', last: '', color: '#ddd', cls: '' };
  return { id: c.id, uid: c.uid, name: nameOf(u), first: u.first, last: u.last, color: u.color, cls: u.cls, admin: isAdmin(u), teacher: isTeacher(u), text: c.text, ts: c.ts, mine: c.uid === me.id, hidden: !!c.hidden };
}
const commentsOf = (p, me) => p.comments.filter(c => !c.hidden || isAdmin(me)).map(c => cView(c, me));
const mView = x => { const u = db.users[x.uid]; return { id: x.id, uid: x.uid, name: nameOf(u), color: u ? u.color : '#ddd', text: x.hidden ? '' : x.text, img: x.hidden ? null : x.img || null, hidden: !!x.hidden, ts: x.ts }; };
function roomMembers(room) {
  if (room.startsWith('dm:')) return room.slice(3).split(':');
  if (room.startsWith('class:')) { const c = room.slice(6); return Object.values(db.users).filter(u => u.cls === c).map(u => u.id); }
  if (room.startsWith('club:')) { const c = db.clubs[room.slice(5)]; return c ? Object.keys(c.members) : []; }
  return [];
}
function saveImg(data) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+\/=]+)$/.exec(data || '');
  if (!m) bad('bad_image');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > 3e6 || buf.length < 100 || buf[0] !== 0xFF || buf[1] !== 0xD8) bad('bad_image');
  const name = rid(12) + '.jpg';
  fs.writeFileSync(path.join(UP, name), buf);
  return name;
}

// ---------- chats ----------
function roomInfo(me, room) {
  const arr = db.rooms[room] || [], seen = (me.reads || {})[room] || 0;
  let unread = 0;
  for (let i = arr.length - 1; i >= 0 && arr[i].id > seen; i--) if (arr[i].uid !== me.id) unread++;
  const l = arr[arr.length - 1];
  return { lastMsg: l ? { text: l.text, ts: l.ts, mine: l.uid === me.id } : null, unread };
}
function chatSummary(me) {
  const contacts = Object.values(db.users).filter(u => canChat(me, u)).slice(0, 400).map(u => Object.assign(pub(u), { rel: rel(me.id, u.id) }, roomInfo(me, dmRoom(me.id, u.id))));
  contacts.sort((a, b) => ((b.lastMsg && b.lastMsg.ts) || 0) - ((a.lastMsg && a.lastMsg.ts) || 0) || a.first.localeCompare(b.first));
  const clubs = Object.values(db.clubs).filter(c => c.members[me.id]).map(c => Object.assign({ id: c.id, name: c.name, emoji: c.emoji }, roomInfo(me, 'club:' + c.id)));
  return { cls: me.cls, classRoom: roomInfo(me, 'class:' + me.cls), contacts, clubs };
}
function chatRoom(me, spec) {
  if (spec === 'class') return { room: 'class:' + me.cls, cls: me.cls };
  if (spec.startsWith('club/')) {
    const c = db.clubs[spec.slice(5)];
    if (!c) bad('not_found', 404);
    if (!c.members[me.id] && !isAdmin(me)) bad('forbidden', 403);
    return { room: 'club:' + c.id, club: { id: c.id, name: c.name, emoji: c.emoji } };
  }
  const peer = db.users[spec.slice(2)];
  if (!peer) bad('not_found', 404);
  if (!canChat(me, peer)) bad('forbidden', 403);
  return { room: dmRoom(me.id, peer.id), peer: pub(peer) };
}

// ---------- clubs ----------
const getClub = id => { const c = db.clubs[id]; if (!c) bad('not_found', 404); return c; };
const clubRole = (c, u) => c.members[u.id] || (isAdmin(u) ? 'admin' : null);
const isMod = (c, u) => { const r = clubRole(c, u); return r === 'owner' || r === 'mod' || r === 'admin'; };
const needMod = (c, u) => { if (!isMod(c, u)) bad('forbidden', 403); };
const clubBrief = (c, me) => ({ id: c.id, name: c.name, emoji: c.emoji, desc: c.desc, members: Object.keys(c.members).length, total: c.total, role: c.members[me.id] || null });

// ---------- moderation ----------
const adm = me => { if (!isAdmin(me)) bad('forbidden', 403); };
function findTarget(postId, commentId) {
  const p = db.posts.find(x => x.id === postId);
  if (!p) return null;
  if (!commentId) return { p, t: p };
  const c = p.comments.find(x => x.id === commentId);
  return c ? { p, t: c } : null;
}
function setHidden(postId, commentId, hide, notifyAuthor) {
  const f = findTarget(postId, commentId);
  if (!f) bad('not_found', 404);
  const was = !!f.t.hidden;
  f.t.hidden = !!hide;
  if (hide && !was && notifyAuthor) notify(f.t.uid, { type: 'hidden' });
  save();
}
function reportView(r) {
  const by = db.users[r.by];
  if (r.type === 'msg') {
    const mm = (db.rooms[r.room] || []).find(x => x.id === r.msg), au = db.users[r.snap.uid];
    return { id: r.id, type: 'msg', post: null, comment: null, room: r.room, msg: r.msg, reason: r.reason, note: r.note, ts: r.ts, status: r.status, by: nameOf(by), gone: !mm, hidden: !!(mm && mm.hidden), text: r.snap.text, img: r.snap.img, author: au ? { id: au.id, name: nameOf(au), banned: isBanned(au), admin: isAdmin(au) } : null };
  }
  const f = findTarget(r.post, r.comment);
  const au = f && db.users[f.t.uid];
  return { id: r.id, type: r.type, post: r.post, comment: r.comment, reason: r.reason, note: r.note, ts: r.ts, status: r.status, by: nameOf(by), gone: !f, hidden: !!(f && f.t.hidden), text: f ? f.t.text : '', img: f && r.type === 'post' ? f.p.img || null : null, author: au ? { id: au.id, name: nameOf(au), banned: isBanned(au), admin: isAdmin(au) } : null };
}

// ---------- brute-force guard ----------
const fails = {};
const blocked = ip => { const t = fails[ip]; return t && Date.now() - t.t < 6e5 && t.n >= 40; };
const fail = ip => { let t = fails[ip]; if (!t || Date.now() - t.t >= 6e5) t = fails[ip] = { n: 0, t: Date.now() }; t.n++; };

// ---------- rate limits, proxy helpers, content filter ----------
const rl = {};
function limit(key, max, ms) {
  const now = Date.now(); let b = rl[key];
  if (!b || now - b.t >= ms) b = rl[key] = { n: 0, t: now, ms };
  if (++b.n > max) bad('rate_limited', 429);
}
const rate = (me, name, max, ms) => { if (!isAdmin(me)) limit(name + ':' + me.id, max, ms); };
setInterval(() => { const now = Date.now(); for (const k in rl) if (now - rl[k].t >= rl[k].ms) delete rl[k]; }, 6e5).unref();
const userFails = {};
const userBlocked = n => { const t = userFails[n]; return !!t && Date.now() - t.t < 9e5 && t.n >= 10; };
const failU = n => { let t = userFails[n]; if (!t || Date.now() - t.t >= 9e5) t = userFails[n] = { n: 0, t: Date.now() }; t.n++; };
const loopback = a => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
const trusted = req => process.env.TRUST_PROXY === '1' || loopback(req.socket.remoteAddress);
function ipOf(req) {
  if (trusted(req)) { const h = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim(); if (h) return h.slice(0, 60); }
  return req.socket.remoteAddress || '?';
}
const isHttps = req => !!req.socket.encrypted || (trusted(req) && req.headers['x-forwarded-proto'] === 'https');
function hasContacts(s) {
  const x = String(s).toLowerCase();
  if (/[a-z0-9._%+-]+@[a-z0-9-]+\.[a-z]{2,}/.test(x)) return true;
  if (/https?:\/\/|www\.|t\.me\/|wa\.me\/|bit\.ly/.test(x)) return true;
  if (/\b[a-z0-9-]{2,}\.(?:com|ru|am|org|net|io|gg|tv|xyz|me|ly)\b/.test(x)) return true;
  if (/(?:^|[\s(])@[a-z0-9_.]{3,}/.test(x)) return true;
  if (/\d{9,}/.test(x)) return true;
  const c = x.replace(/(\d)[\s\-().]+(?=\d)/g, '$1');
  return /\d{10,}/.test(c) || /\+\d{9,}/.test(c);
}
const noContacts = (me, ...texts) => { if (!isStaff(me) && texts.some(x => typeof x === 'string' && hasContacts(x))) bad('contacts_not_allowed'); };
const tagsOf = t => [...new Set([...String(t).toLowerCase().matchAll(/(?:^|[\s(])(#[\p{L}\p{N}_]{2,30})/gu)].map(m => m[1]))];

// ---------- backups ----------
function backup() {
  try {
    const dir = path.join(DATA, 'backups'); fs.mkdirSync(dir, { recursive: true });
    saveNow();
    const d = new Date(), z = n => String(n).padStart(2, '0');
    fs.copyFileSync(DBF, path.join(dir, 'db-' + d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '-' + z(d.getHours()) + z(d.getMinutes()) + '.json'));
    const all = fs.readdirSync(dir).filter(f => /^db-.*\.json$/.test(f)).sort();
    while (all.length > BACKUP_KEEP) fs.unlinkSync(path.join(dir, all.shift()));
  } catch (e) { console.error('backup failed:', e.message); }
}
if (BACKUP_HOURS > 0) { setTimeout(backup, 5000).unref(); setInterval(backup, BACKUP_HOURS * 36e5).unref(); }

// ---------- WebSocket (RFC 6455, no dependencies) ----------
const byUser = {};
const isVisible = uid => { const s = byUser[uid]; if (!s) return false; for (const c of s) if (c.vis) return true; return false; };
function wsFrame(str) {
  const p = Buffer.from(str), n = p.length; let h;
  if (n < 126) h = Buffer.from([0x81, n]);
  else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([h, p]);
}
function pushTo(uid, obj) {
  const s = byUser[uid]; if (!s) return;
  const f = wsFrame(JSON.stringify(obj));
  for (const c of s) { try { c.sock.write(f); } catch (e) {} }
}
function wsUpgrade(req, sock) {
  try {
    const key = req.headers['sec-websocket-key'], me = getMe(req);
    let oh = ''; try { oh = new URL(req.headers.origin || '').host; } catch (e) {}
    if (new URL(req.url, 'http://x').pathname !== '/ws' || !me || isBanned(me) || !key || oh !== req.headers.host) { sock.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
    sock.setNoDelay(true);
    const c = { sock, uid: me.id, vis: true };
    (byUser[me.id] = byUser[me.id] || new Set()).add(c);
    let buf = Buffer.alloc(0), closed = false;
    const close = () => { if (closed) return; closed = true; const st = byUser[c.uid]; if (st) { st.delete(c); if (!st.size) delete byUser[c.uid]; } sock.destroy(); };
    sock.on('close', close); sock.on('error', close);
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      if (buf.length > 140000) return close();
      while (buf.length >= 2) {
        const op = buf[0] & 15, masked = !!(buf[1] & 128); let len = buf[1] & 127, off = 2;
        if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (!masked || len > 65536) return close();
        if (buf.length < off + 4 + len) break;
        const mask = buf.slice(off, off + 4), pl = Buffer.from(buf.slice(off + 4, off + 4 + len));
        for (let i = 0; i < pl.length; i++) pl[i] ^= mask[i & 3];
        buf = buf.slice(off + 4 + len);
        if (op === 8) { try { sock.write(Buffer.from([0x88, 0])); } catch (e) {} return close(); }
        if (op === 9 && pl.length < 126) { try { sock.write(Buffer.concat([Buffer.from([0x8A, pl.length]), pl])); } catch (e) {} }
        if (op === 1) { try { const m = JSON.parse(pl.toString()); if (m.t === 'vis') c.vis = !!m.v; } catch (e) {} }
      }
    });
  } catch (e) { try { sock.destroy(); } catch (x) {} }
}
setInterval(() => { for (const s of Object.values(byUser)) for (const c of s) { try { c.sock.write(Buffer.from([0x89, 0])); } catch (e) {} } }, 30000).unref();

// ---------- Web Push (VAPID + RFC 8291 aes128gcm, no dependencies) ----------
const b64u = b => Buffer.from(b).toString('base64url');
function ensureVapid() {
  if (db.vapid) return;
  const jw = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' });
  db.vapid = { d: jw.d, x: jw.x, y: jw.y }; saveNow();
}
const vapidPub = () => Buffer.concat([Buffer.from([4]), Buffer.from(db.vapid.x, 'base64url'), Buffer.from(db.vapid.y, 'base64url')]);
function vapidJwt(aud) {
  const h = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' })), c = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT }));
  const key = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x: db.vapid.x, y: db.vapid.y, d: db.vapid.d }, format: 'jwk' });
  return h + '.' + c + '.' + b64u(crypto.sign('sha256', Buffer.from(h + '.' + c), { key, dsaEncoding: 'ieee-p1363' }));
}
// <push-crypto>
function pushEncrypt(plain, uaPub, auth, asPriv, salt) {
  const ecdh = crypto.createECDH('prime256v1');
  if (asPriv) ecdh.setPrivateKey(asPriv); else ecdh.generateKeys();
  const asPub = ecdh.getPublicKey(), secret = ecdh.computeSecret(uaPub);
  salt = salt || crypto.randomBytes(16);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const ci = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([ci.update(Buffer.concat([plain, Buffer.from([2])])), ci.final(), ci.getAuthTag()]);
  const hdr = Buffer.alloc(21); salt.copy(hdr, 0); hdr.writeUInt32BE(4096, 16); hdr[20] = 65;
  return Buffer.concat([hdr, asPub, ct]);
}
// </push-crypto>
const PUSH_HOSTS = ['fcm.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];
function sendPush(uid, payload) {
  const subs = db.push[uid];
  if (!subs || !subs.length) return;
  const body = Buffer.from(JSON.stringify(payload));
  for (const s of subs.slice()) {
    try {
      const u = new URL(s.endpoint);
      const enc = pushEncrypt(body, Buffer.from(s.p256dh, 'base64url'), Buffer.from(s.auth, 'base64url'));
      const req = https.request({ hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: 'POST', timeout: 10000,
        headers: { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', 'Content-Length': enc.length, TTL: '86400', Urgency: 'normal', Authorization: 'vapid t=' + vapidJwt(u.origin) + ', k=' + b64u(vapidPub()) } },
      res => { res.resume(); if (res.statusCode === 404 || res.statusCode === 410) { db.push[uid] = (db.push[uid] || []).filter(x => x.endpoint !== s.endpoint); save(); } });
      req.on('error', () => {}); req.on('timeout', () => req.destroy()); req.end(enc);
    } catch (e) {}
  }
}
function pushPayload(n, lang) {
  const ru = lang === 'ru', w = n.from && db.users[n.from] ? nameOf(db.users[n.from]) : '';
  const T = {
    like: [ru ? w + ' оценил(а) твою запись' : w + ' liked your post', '/#/post/' + n.post],
    comment: [w + ': ' + (n.text || ''), '/#/post/' + n.post],
    friend_req: [ru ? w + ' хочет дружить' : w + ' sent you a friend request', '/#/friends'],
    friend_acc: [ru ? w + ' принял(а) заявку в друзья' : w + ' accepted your friend request', '/#/u/' + n.from],
    badge: [ru ? 'Новый бейдж! 🏅' : 'You earned a new badge! 🏅', '/#/me'],
    hidden: [ru ? 'Модератор скрыл твой контент' : 'A moderator hid your content', '/#/notifs'],
    club_sub: [ru ? w + ' сдал(а) «' + n.task + '»' : w + ' submitted “' + n.task + '”', '/#/club/' + n.club],
    club_ok: [ru ? 'Задание «' + n.task + '» принято: +' + n.pts : 'Task “' + n.task + '” approved: +' + n.pts, '/#/club/' + n.club],
    club_no: [ru ? 'Задание «' + n.task + '» отклонено' : 'Task “' + n.task + '” was declined', '/#/club/' + n.club],
    grade: [ru ? 'Тебе поставили новую оценку 🎓' : 'You got a new grade 🎓', '/#/grades'],
    hw: [ru ? 'Новое домашнее задание 📚' : 'New homework 📚', '/#/grades'],
    final: [ru ? 'Выставлена четвертная оценка 🎓' : 'A term grade was set 🎓', '/#/grades'],
    club_task: [ru ? 'Новое задание в клубе ' + n.clubName + ': «' + n.task + '»' : 'New task in ' + n.clubName + ': “' + n.task + '”', '/#/club/' + n.club]
  }[n.type];
  return T ? { title: 'ClassMates', body: T[0].slice(0, 140), url: T[1], tag: n.type + ':' + (n.post || n.club || '') } : null;
}

// ---------- sessions ----------
function newSession(req, res, uid) {
  const token = rid(24);
  db.sessions[sha(token)] = { uid, ts: Date.now() };
  res.setHeader('Set-Cookie', 'sid=' + token + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000' + (isHttps(req) ? '; Secure' : ''));
  save();
}
setInterval(() => { const now = Date.now(); for (const k in db.sessions) if (now - db.sessions[k].ts > 30 * 864e5) delete db.sessions[k]; save(); }, 36e5).unref();
function getMe(req) {
  const m = /(?:^|;\s*)sid=([a-f0-9]{48})/.exec(req.headers.cookie || '');
  if (!m) return null;
  const s = db.sessions[sha(m[1])];
  if (s && Date.now() - s.ts > 30 * 864e5) { delete db.sessions[sha(m[1])]; return null; }
  return s ? db.users[s.uid] || null : null;
}

// ---------- routes ----------
const routes = [];
const R = (method, re, fn, open) => routes.push([method, new RegExp('^' + re + '$'), fn, !!open]);
const nameOk = v => { const s = str(v, 30); if (!/^\p{L}[\p{L}\-' ]*$/u.test(s)) bad('bad_name'); return s; };
const clsOk = v => { const s = str(v, 6).replace(/\s+/g, '').toUpperCase(); if (!/^[\p{L}\p{N}\-]{1,6}$/u.test(s)) bad('bad_class'); return s; };

R('GET', '/api/config', () => ({ codeRequired: !!SCHOOL_CODE }), true);

R('POST', '/api/register', ({ req, res, body }) => {
  const ip = ipOf(req);
  if (blocked(ip)) bad('too_many', 429);
  limit('reg:' + ip, 12, 36e5);
  const ac = str(body.admin, 80);
  let role = null, subjects = [];
  if (ac) {
    if (safeEq(ac, ADMIN_CODE)) role = 'admin';
    else if (safeEq(ac, TEACHER_CODE)) {
      role = 'teacher';
      subjects = [...new Set((Array.isArray(body.subjects) ? body.subjects : []).filter(x => SUBJECTS.includes(x)))];
      if (!subjects.length) bad('pick_subject');
    } else { fail(ip); bad('bad_admin_code', 403); }
  }
  else if (SCHOOL_CODE && str(body.code, 50).toLowerCase() !== SCHOOL_CODE.toLowerCase()) { fail(ip); bad('bad_code', 403); }
  const username = str(body.username, 20).toLowerCase();
  if (!/^[a-z0-9_]{3,20}$/.test(username)) bad('bad_username');
  const first = nameOk(body.first), last = nameOk(body.last);
  const cls = role && !str(body.cls, 6) ? 'STAFF' : clsOk(body.cls);
  const pw = body.password;
  if (typeof pw !== 'string' || pw.length < 6 || pw.length > 100) bad('weak_password');
  if (Object.values(db.users).some(u => u.username === username)) bad('username_taken', 409);
  const id = rid(4), salt = rid(16);
  db.users[id] = { id, username, first, last, cls, role, subjects, salt, hash: hashPw(pw, salt), bio: '', dream: '', goal: '', top: [], color: COLORS[Math.floor(Math.random() * COLORS.length)], reads: {}, badges: {}, created: Date.now() };
  newSession(req, res, id);
  return { ok: true };
}, true);

R('POST', '/api/login', ({ req, res, body }) => {
  const ip = ipOf(req);
  if (blocked(ip)) bad('too_many', 429);
  const username = str(body.username, 20).toLowerCase();
  if (userBlocked(username)) bad('too_many', 429);
  const u = Object.values(db.users).find(x => x.username === username);
  const salt = u ? u.salt : 'x'.repeat(32);
  const h = Buffer.from(hashPw(String(body.password || '').slice(0, 100), salt));
  const ok = u && crypto.timingSafeEqual(h, Buffer.from(u.hash));
  if (!ok) { fail(ip); failU(username); bad('bad_credentials', 401); }
  delete fails[ip];
  newSession(req, res, u.id);
  return { ok: true };
}, true);

R('POST', '/api/logout', ({ req, res }) => {
  const m = /(?:^|;\s*)sid=([a-f0-9]{48})/.exec(req.headers.cookie || '');
  if (m) { delete db.sessions[sha(m[1])]; save(); }
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  return { ok: true };
}, true);

R('GET', '/api/me', ({ me }) => ({ me: full(me), ban: banInfo(me) }));

R('PUT', '/api/me', ({ me, body }) => {
  noContacts(me, body.bio, body.dream, body.goal);
  me.first = nameOk(body.first); me.last = nameOk(body.last);
  me.cls = clsOk(body.cls);
  me.bio = str(body.bio, 500); me.dream = str(body.dream, 80); me.goal = str(body.goal, 100);
  const top = Array.isArray(body.top) ? body.top : [];
  me.top = [...new Set(top.filter(s => SUBJECTS.includes(s)))].slice(0, 3);
  if (COLORS.includes(body.color)) me.color = body.color;
  save();
  return { me: full(me) };
});

R('GET', '/api/users', ({ me, q }) => {
  const s = (q.get('q') || '').trim().toLowerCase().slice(0, 40);
  const mine = q.get('mine') === '1';
  const list = Object.values(db.users).filter(u => u.id !== me.id && (isAdmin(me) || !isBanned(u)) && (!mine || u.cls === me.cls) &&
    (!s || (u.first + ' ' + u.last + ' ' + u.username + ' ' + u.cls).toLowerCase().includes(s)));
  list.sort((a, b) => a.cls.localeCompare(b.cls) || a.first.localeCompare(b.first));
  return { users: list.slice(0, 100).map(u => Object.assign(pub(u), { rel: rel(me.id, u.id) })) };
});

R('GET', '/api/user/([a-f0-9]{8})', ({ me, m }) => {
  const u = db.users[m[1]];
  if (!u || (isBanned(u) && !isAdmin(me) && u.id !== me.id)) bad('not_found', 404);
  const ratings = {};
  SUBJECTS.forEach(s => { ratings[s] = ratingRow(u.id, s, me.id); });
  const friendsCount = Object.values(db.friends).filter(f => f.st === 'a' && (f.from === u.id || f.to === u.id)).length;
  const clubs = Object.values(db.clubs).filter(c => c.members[u.id]).map(c => ({ id: c.id, name: c.name, emoji: c.emoji }));
  return {
    user: full(u), rel: rel(me.id, u.id), canChat: canChat(me, u), ratings, friendsCount, clubs,
    badges: badgeList(u), awards: isStaff(u) ? [] : awards(u), banned: isAdmin(me) ? banInfo(u) : null,
    posts: db.posts.filter(p => p.uid === u.id && canSeePost(p, me)).slice(0, 50).map(p => postView(p, me))
  };
});

R('POST', '/api/rate', ({ me, body }) => {
  rate(me, 'rate', 150, 6e5);
  const t = db.users[body.target], v = Math.round(+body.value);
  if (!t) bad('not_found', 404);
  if (t.id === me.id) bad('own_profile');
  if (!SUBJECTS.includes(body.subject) || !(v >= 0 && v <= 5)) bad('bad_request');
  const r = (db.ratings[t.id] = db.ratings[t.id] || {});
  const o = (r[body.subject] = r[body.subject] || {});
  if (v === 0) delete o[me.id]; else o[me.id] = v;
  checkBadges(t);
  save();
  return { row: ratingRow(t.id, body.subject, me.id) };
});

// ----- posts, likes, comments -----
R('GET', '/api/feed', ({ me }) => ({ posts: db.posts.filter(p => canSeePost(p, me)).slice(0, 60).map(p => postView(p, me)) }));

R('POST', '/api/posts', ({ me, body }) => {
  const text = str(body.text, 1000);
  if (!text && !body.img) bad('bad_request');
  noContacts(me, text);
  rate(me, 'post', 10, 36e5);
  const img = body.img ? saveImg(body.img) : null;
  db.posts.unshift({ id: rid(6), uid: me.id, text, img, ts: Date.now(), likes: [], comments: [] });
  checkBadges(me);
  save();
  return { ok: true };
});

R('GET', '/api/posts/([a-f0-9]{12})', ({ me, m }) => {
  const p = db.posts.find(x => x.id === m[1]);
  if (!p || !canSeePost(p, me)) bad('not_found', 404);
  return { post: postView(p, me), comments: commentsOf(p, me) };
});

R('DELETE', '/api/posts/([a-f0-9]{12})', ({ me, m }) => {
  const i = db.posts.findIndex(p => p.id === m[1]);
  if (i < 0) bad('not_found', 404);
  if (db.posts[i].uid !== me.id && !isAdmin(me)) bad('forbidden', 403);
  const p = db.posts.splice(i, 1)[0];
  if (p.img) fs.unlink(path.join(UP, p.img), () => {});
  save();
  return { ok: true };
});

R('POST', '/api/posts/([a-f0-9]{12})/like', ({ me, m }) => {
  rate(me, 'like', 300, 6e5);
  const p = db.posts.find(x => x.id === m[1]);
  if (!p || !canSeePost(p, me)) bad('not_found', 404);
  const i = p.likes.indexOf(me.id);
  if (i >= 0) p.likes.splice(i, 1);
  else {
    p.likes.push(me.id);
    p.nl = p.nl || [];
    if (p.uid !== me.id && !p.nl.includes(me.id)) { p.nl.push(me.id); notify(p.uid, { type: 'like', from: me.id, post: p.id }); }
    checkBadges(db.users[p.uid]);
  }
  save();
  return { post: postView(p, me) };
});

R('POST', '/api/posts/([a-f0-9]{12})/comments', ({ me, m, body }) => {
  const p = db.posts.find(x => x.id === m[1]);
  if (!p || !canSeePost(p, me)) bad('not_found', 404);
  const text = str(body.text, 300);
  if (!text) bad('bad_request');
  noContacts(me, text);
  rate(me, 'comment', 30, 6e5);
  if (p.comments.length >= 500) bad('bad_request');
  p.comments.push({ id: rid(5), uid: me.id, text, ts: Date.now() });
  if (p.uid !== me.id) notify(p.uid, { type: 'comment', from: me.id, post: p.id, text: text.slice(0, 60) });
  checkBadges(me);
  save();
  return { post: postView(p, me), comments: commentsOf(p, me) };
});

R('DELETE', '/api/posts/([a-f0-9]{12})/comments/([a-f0-9]{10})', ({ me, m }) => {
  const p = db.posts.find(x => x.id === m[1]);
  if (!p) bad('not_found', 404);
  const i = p.comments.findIndex(c => c.id === m[2]);
  if (i < 0) bad('not_found', 404);
  if (p.comments[i].uid !== me.id && !isAdmin(me)) bad('forbidden', 403);
  p.comments.splice(i, 1);
  save();
  return { ok: true };
});

// ----- friends -----
R('GET', '/api/friends', ({ me }) => {
  const out = { friends: [], incoming: [], outgoing: [] };
  Object.values(db.friends).forEach(f => {
    if (f.from !== me.id && f.to !== me.id) return;
    const u = db.users[f.from === me.id ? f.to : f.from];
    if (!u) return;
    (f.st === 'a' ? out.friends : f.from === me.id ? out.outgoing : out.incoming).push(pub(u));
  });
  return out;
});

R('POST', '/api/friends/([a-f0-9]{8})', ({ me, m }) => {
  rate(me, 'friend', 40, 36e5);
  const o = db.users[m[1]];
  if (!o) bad('not_found', 404);
  if (o.id === me.id) bad('bad_request');
  const k = pair(me.id, o.id), f = db.friends[k];
  if (!f) { db.friends[k] = { from: me.id, to: o.id, st: 'p' }; notify(o.id, { type: 'friend_req', from: me.id }); }
  else if (f.st === 'p' && f.to === me.id) { f.st = 'a'; notify(o.id, { type: 'friend_acc', from: me.id }); checkBadges(me); checkBadges(o); }
  save();
  return { rel: rel(me.id, o.id) };
});

R('DELETE', '/api/friends/([a-f0-9]{8})', ({ me, m }) => {
  delete db.friends[pair(me.id, m[1])];
  save();
  return { ok: true };
});

// ----- chats -----
R('GET', '/api/chats', ({ me }) => chatSummary(me));

R('GET', '/api/badges', ({ me }) => {
  const s = chatSummary(me);
  const unread = s.classRoom.unread + s.contacts.reduce((n, c) => n + c.unread, 0) + s.clubs.reduce((n, c) => n + c.unread, 0);
  const requests = Object.values(db.friends).filter(f => f.st === 'p' && f.to === me.id).length;
  const notifs = (db.notifs[me.id] || []).filter(n => !n.read).length;
  const reports = isAdmin(me) ? db.reports.filter(r => r.status === 'open').length : 0;
  return { unread, requests, notifs, reports };
});

R('GET', '/api/chat/(class|u/[a-f0-9]{8}|club/[a-f0-9]{8})', ({ me, m, q }) => {
  const r = chatRoom(me, m[1]);
  const arr = db.rooms[r.room] || [], after = +q.get('after') || 0;
  const list = after ? arr.filter(x => x.id > after) : arr.slice(-80);
  if (arr.length) {
    me.reads = me.reads || {};
    const lastId = arr[arr.length - 1].id;
    if (me.reads[r.room] !== lastId) { me.reads[r.room] = lastId; save(); }
  }
  return { msgs: list.map(mView), peer: r.peer, cls: r.cls, club: r.club, room: r.room };
});

R('POST', '/api/chat/(class|u/[a-f0-9]{8}|club/[a-f0-9]{8})', ({ me, m, body }) => {
  const r = chatRoom(me, m[1]);
  const text = str(body.text, 1000);
  if (!text && !body.img) bad('bad_request');
  rate(me, 'msg', 40, 6e4);
  if (body.img) rate(me, 'img', 10, 6e5);
  const img = body.img ? saveImg(body.img) : null;
  const arr = (db.rooms[r.room] = db.rooms[r.room] || []);
  const msg = { id: db.seq++, uid: me.id, text, ts: Date.now() };
  if (img) msg.img = img;
  arr.push(msg);
  if (arr.length > 3000) arr.splice(0, arr.length - 3000).forEach(x => { if (x.img) fs.unlink(path.join(UP, x.img), () => {}); });
  me.reads = me.reads || {};
  me.reads[r.room] = msg.id;
  me.msgCount = (me.msgCount || 0) + 1;
  checkBadges(me);
  save();
  const mv = mView(msg);
  for (const uid of roomMembers(r.room)) pushTo(uid, { t: 'chat', room: r.room, msg: mv });
  if (r.peer && !isVisible(r.peer.id)) sendPush(r.peer.id, { title: nameOf(me), body: (text || '📷').slice(0, 120), url: '/#/chat/u/' + me.id, tag: 'dm:' + me.id });
  return { msg: mv };
});

// ----- notifications -----
R('GET', '/api/notifs', ({ me }) => ({ notifs: (db.notifs[me.id] || []).map(notifView) }));
R('POST', '/api/notifs/read', ({ me }) => { (db.notifs[me.id] || []).forEach(n => { n.read = true; }); save(); return { ok: true }; });

// ----- rankings -----
R('GET', '/api/rank', ({ me, q }) => {
  const type = q.get('type');
  if (type === 'clubs') {
    return { rows: Object.values(db.clubs).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)).slice(0, 30).map((c, i) => ({ rank: i + 1, id: c.id, name: c.name, emoji: c.emoji, total: c.total, members: Object.keys(c.members).length })) };
  }
  const cls = q.get('scope') === 'school' ? null : me.cls;
  if (type === 'activity') {
    const rows = Object.values(db.users).filter(u => !isStaff(u) && !isBanned(u) && (!cls || u.cls === cls)).map(u => ({ user: pub(u), score: actScore(u), badges: Object.keys(u.badges || {}).length }))
      .sort((a, b) => b.score - a.score || a.user.first.localeCompare(b.user.first)).slice(0, 20).map((r, i) => Object.assign({ rank: i + 1 }, r));
    return { rows };
  }
  const s = q.get('subject');
  if (!SUBJECTS.includes(s)) bad('bad_request');
  return { min: MIN_VOTES, rows: board(s, cls).slice(0, 20).map((x, i) => ({ rank: i + 1, user: pub(x.u), avg: x.avg, count: x.count })) };
});

// ----- clubs -----
R('GET', '/api/clubs', ({ me, q }) => {
  const s = (q.get('q') || '').toLowerCase().slice(0, 40);
  const list = Object.values(db.clubs).filter(c => !s || c.name.toLowerCase().includes(s))
    .sort((a, b) => (!!b.members[me.id] - !!a.members[me.id]) || b.total - a.total || a.name.localeCompare(b.name)).slice(0, 100).map(c => clubBrief(c, me));
  return { clubs: list };
});

R('POST', '/api/clubs', ({ me, body }) => {
  const name = str(body.name, 30);
  if (name.length < 3) bad('bad_club');
  noContacts(me, name, body.desc);
  rate(me, 'club', 5, 864e5);
  if (Object.values(db.clubs).some(c => c.name.toLowerCase() === name.toLowerCase())) bad('name_taken', 409);
  if (Object.values(db.clubs).filter(c => c.owner === me.id).length >= 3) bad('club_limit');
  const id = rid(4);
  db.clubs[id] = { id, name, emoji: str(body.emoji, 8) || '🎯', desc: str(body.desc, 200), owner: me.id, created: Date.now(), members: { [me.id]: 'owner' }, points: {}, total: 0, tasks: [] };
  checkBadges(me);
  save();
  return { id };
});

R('GET', '/api/club/([a-f0-9]{8})', ({ me, m }) => {
  const c = getClub(m[1]), mod = isMod(c, me);
  const members = Object.keys(c.members).map(id => db.users[id]).filter(Boolean).map(u => Object.assign(pub(u), { role: c.members[u.id], pts: c.points[u.id] || 0 })).sort((a, b) => b.pts - a.pts || a.first.localeCompare(b.first));
  const tasks = c.tasks.map(t => {
    const mine = t.subs[me.id];
    return {
      id: t.id, title: t.title, desc: t.desc, pts: t.pts, ts: t.ts, done: Object.values(t.subs).filter(s => s.st === 'ok').length,
      mine: mine ? { st: mine.st, text: mine.text } : null,
      pending: mod ? Object.entries(t.subs).filter(([, s]) => s.st === 'p').map(([uid, s]) => ({ uid, name: nameOf(db.users[uid]), text: s.text, ts: s.ts })) : []
    };
  });
  return { club: clubBrief(c, me), owner: c.owner, role: clubRole(c, me), mod, members, tasks };
});

R('POST', '/api/club/([a-f0-9]{8})/join', ({ me, m }) => {
  const c = getClub(m[1]);
  if (!c.members[me.id]) c.members[me.id] = 'member';
  checkBadges(me);
  save();
  return { ok: true };
});

R('POST', '/api/club/([a-f0-9]{8})/leave', ({ me, m }) => {
  const c = getClub(m[1]);
  if (c.members[me.id] === 'owner') bad('owner_cannot_leave');
  delete c.members[me.id]; delete c.points[me.id];
  save();
  return { ok: true };
});

R('DELETE', '/api/club/([a-f0-9]{8})', ({ me, m }) => {
  const c = getClub(m[1]);
  if (c.owner !== me.id && !isAdmin(me)) bad('forbidden', 403);
  delete db.clubs[c.id]; delete db.rooms['club:' + c.id];
  save();
  return { ok: true };
});

R('POST', '/api/club/([a-f0-9]{8})/tasks', ({ me, m, body }) => {
  const c = getClub(m[1]); needMod(c, me);
  const title = str(body.title, 60);
  if (title.length < 3) bad('bad_request');
  if (c.tasks.length >= 30) bad('bad_request');
  const pts = Math.max(1, Math.min(100, Math.round(+body.pts || 10)));
  c.tasks.unshift({ id: rid(4), title, desc: str(body.desc, 300), pts, ts: Date.now(), subs: {} });
  Object.keys(c.members).forEach(uid => { if (uid !== me.id) notify(uid, { type: 'club_task', from: me.id, club: c.id, clubName: c.name, task: title, pts }); });
  save();
  return { ok: true };
});

R('DELETE', '/api/club/([a-f0-9]{8})/tasks/([a-f0-9]{8})', ({ me, m }) => {
  const c = getClub(m[1]); needMod(c, me);
  c.tasks = c.tasks.filter(t => t.id !== m[2]);
  save();
  return { ok: true };
});

R('POST', '/api/club/([a-f0-9]{8})/tasks/([a-f0-9]{8})/submit', ({ me, m, body }) => {
  const c = getClub(m[1]);
  if (!c.members[me.id]) bad('forbidden', 403);
  const t = c.tasks.find(x => x.id === m[2]);
  if (!t) bad('not_found', 404);
  const ex = t.subs[me.id];
  if (ex && (ex.st === 'p' || ex.st === 'ok')) bad('already_submitted', 409);
  const text = str(body.text, 300);
  if (!text) bad('bad_request');
  t.subs[me.id] = { text, ts: Date.now(), st: 'p' };
  for (const [uid, r] of Object.entries(c.members)) if ((r === 'owner' || r === 'mod') && uid !== me.id) notify(uid, { type: 'club_sub', from: me.id, club: c.id, clubName: c.name, task: t.title });
  save();
  return { ok: true };
});

R('POST', '/api/club/([a-f0-9]{8})/tasks/([a-f0-9]{8})/review', ({ me, m, body }) => {
  const c = getClub(m[1]); needMod(c, me);
  const t = c.tasks.find(x => x.id === m[2]);
  if (!t) bad('not_found', 404);
  const uid = body.uid, s = t.subs[uid], u = db.users[uid];
  if (!s || !u || s.st !== 'p') bad('not_found', 404);
  if (uid === me.id) bad('forbidden', 403);
  if (body.ok) {
    s.st = 'ok';
    c.points[uid] = (c.points[uid] || 0) + t.pts; c.total += t.pts;
    u.tasksDone = (u.tasksDone || 0) + 1;
    notify(uid, { type: 'club_ok', club: c.id, clubName: c.name, task: t.title, pts: t.pts });
    checkBadges(u);
  } else {
    s.st = 'no';
    notify(uid, { type: 'club_no', club: c.id, clubName: c.name, task: t.title });
  }
  save();
  return { ok: true };
});

R('POST', '/api/club/([a-f0-9]{8})/members/([a-f0-9]{8})/role', ({ me, m, body }) => {
  const c = getClub(m[1]);
  if (c.owner !== me.id && !isAdmin(me)) bad('forbidden', 403);
  if (!c.members[m[2]] || c.members[m[2]] === 'owner') bad('bad_request');
  c.members[m[2]] = body.role === 'mod' ? 'mod' : 'member';
  save();
  return { ok: true };
});

R('DELETE', '/api/club/([a-f0-9]{8})/members/([a-f0-9]{8})', ({ me, m }) => {
  const c = getClub(m[1]); needMod(c, me);
  const tr = c.members[m[2]];
  if (!tr || tr === 'owner' || m[2] === me.id) bad('bad_request');
  if (tr === 'mod' && c.owner !== me.id && !isAdmin(me)) bad('forbidden', 403);
  delete c.members[m[2]]; delete c.points[m[2]];
  save();
  return { ok: true };
});

// ----- moderation -----
R('POST', '/api/report', ({ me, body }) => {
  rate(me, 'report', 20, 36e5);
  const reason = ['spam', 'bullying', 'inappropriate', 'other'].includes(body.reason) ? body.reason : 'other';
  const base = { id: rid(5), by: me.id, reason, note: str(body.note, 200), ts: Date.now(), status: 'open' };
  if (body.msg) {
    const r = chatRoom(me, String(body.room || ''));
    const mm = (db.rooms[r.room] || []).find(x => x.id === +body.msg);
    if (!mm) bad('not_found', 404);
    if (mm.uid === me.id) bad('own_content');
    if (db.reports.some(x => x.status === 'open' && x.by === me.id && x.type === 'msg' && x.room === r.room && x.msg === mm.id)) bad('already_reported', 409);
    db.reports.unshift(Object.assign(base, { type: 'msg', post: null, comment: null, room: r.room, msg: mm.id, snap: { uid: mm.uid, text: mm.text, img: mm.img || null } }));
  } else {
    const f = findTarget(String(body.post || ''), body.comment ? String(body.comment) : null);
    if (!f || !canSeePost(f.p, me)) bad('not_found', 404);
    const type = body.comment ? 'comment' : 'post';
    if (f.t.uid === me.id) bad('own_content');
    const cid = body.comment ? f.t.id : null;
    if (db.reports.some(r => r.status === 'open' && r.by === me.id && r.type === type && r.post === f.p.id && r.comment === cid)) bad('already_reported', 409);
    db.reports.unshift(Object.assign(base, { type, post: f.p.id, comment: cid }));
  }
  if (db.reports.length > 1000) db.reports.length = 1000;
  save();
  return { ok: true };
});

R('GET', '/api/admin/reports', ({ me, q }) => {
  adm(me);
  const open = q.get('status') !== 'done';
  return { reports: db.reports.filter(r => (r.status === 'open') === open).slice(0, 60).map(reportView) };
});

R('POST', '/api/admin/reports/([a-f0-9]{10})/resolve', ({ me, m, body }) => {
  adm(me);
  const r = db.reports.find(x => x.id === m[1]);
  if (!r) bad('not_found', 404);
  const hide = body.action === 'hide';
  if (hide) {
    if (r.type === 'msg') { const mm = (db.rooms[r.room] || []).find(x => x.id === r.msg); if (mm && !mm.hidden) { mm.hidden = true; notify(mm.uid, { type: 'hidden' }); } }
    else if (findTarget(r.post, r.comment)) setHidden(r.post, r.comment, true, true);
  }
  db.reports.forEach(x => { if (x.status === 'open' && x.type === r.type && x.post === r.post && x.comment === r.comment && (x.room || null) === (r.room || null) && (x.msg || 0) === (r.msg || 0)) x.status = hide ? 'hidden' : 'dismissed'; });
  save();
  return { ok: true };
});

R('POST', '/api/admin/hide', ({ me, body }) => {
  adm(me);
  if (body.room) {
    const mm = (db.rooms[String(body.room)] || []).find(x => x.id === +body.msg);
    if (!mm) bad('not_found', 404);
    const was = !!mm.hidden; mm.hidden = !!body.hide;
    if (mm.hidden && !was) notify(mm.uid, { type: 'hidden' });
    save();
    return { ok: true };
  }
  setHidden(String(body.post || ''), body.comment ? String(body.comment) : null, !!body.hide, true);
  return { ok: true };
});

R('GET', '/api/admin/users', ({ me, q }) => {
  adm(me);
  const s = (q.get('q') || '').trim().toLowerCase().slice(0, 40);
  const list = Object.values(db.users).filter(u => !s || (u.first + ' ' + u.last + ' ' + u.username + ' ' + u.cls).toLowerCase().includes(s))
    .sort((a, b) => (!!banInfo(b) - !!banInfo(a)) || a.cls.localeCompare(b.cls) || a.first.localeCompare(b.first)).slice(0, 100);
  return { users: list.map(u => Object.assign(pub(u), { banned: banInfo(u) })) };
});

R('POST', '/api/admin/ban', ({ me, body }) => {
  adm(me);
  const u = db.users[body.uid];
  if (!u) bad('not_found', 404);
  if (isAdmin(u)) bad('forbidden', 403);
  const days = Math.max(0, Math.min(365, Math.round(+body.days || 0)));
  u.banned = { until: days ? Date.now() + days * 864e5 : 0, reason: str(body.reason, 200), ts: Date.now() };
  save();
  return { ok: true };
});

R('POST', '/api/admin/unban', ({ me, body }) => {
  adm(me);
  const u = db.users[body.uid];
  if (!u) bad('not_found', 404);
  delete u.banned;
  save();
  return { ok: true };
});

// ----- grades -----
const roundGrade = a => (a >= 4.5 ? 5 : a >= 3.5 ? 4 : a >= 2.5 ? 3 : a >= 1.5 ? 2 : a > 0 ? 1 : 0);
// Goal g (2..5) means "average rounds to g", i.e. avg >= g-0.5. Integer math: 2S >= (2g-1)n.
function gStat(vals, goal) {
  const n = vals.length, S = vals.reduce((a, b) => a + b, 0);
  const dist = [0, 0, 0, 0, 0]; vals.forEach(v => dist[v - 1]++);
  const avg = n ? S / n : 0, rg = roundGrade(avg);
  let g = goal >= 2 && goal <= 5 ? goal : 0; const auto = !g;
  if (!g) g = n ? Math.min(5, rg + 1) : 5;
  const T2 = 2 * g - 1, reached = n > 0 && 2 * S >= T2 * n;
  let need = [], buffer = 0;
  if (n && !reached) {
    const def = T2 * n - 2 * S;
    for (let v = 5; v >= g; v--) need.push({ v, k: Math.ceil(def / (2 * v - T2)) });
    need = need.slice(0, 3);
  } else if (n) buffer = 2 * S - T2 * n;
  return { n, avg, rg, dist, goal: g, auto, reached, need, buffer };
}
function gView(g, view, meId) {
  const by = db.users[g.by];
  return { id: g.id, subj: g.subj, v: g.v, ts: g.ts, note: g.note || '', anon: !!g.anon,
    by: g.anon && view !== 'admin' ? null : nameOf(by), can: view === 'admin' || (view === 'teacher' && g.by === meId) };
}
function subjStat(u, subj, view, meId) {
  const list = db.grades.filter(g => g.uid === u.id && g.subj === subj).sort((a, b) => b.ts - a.ts || b.id - a.id);
  return Object.assign({ subj, grades: list.map(g => gView(g, view, meId)) }, gStat(list.map(g => g.v), (u.gGoals || {})[subj]));
}
function gradesFor(u, view, only, meId) {
  const subs = SUBJECTS.filter(x => (!only || only.includes(x)) && hasData(u, x));
  const rows = subs.map(x => subjFull(u, x, view, meId));
  const avgs = rows.filter(r => r.n).map(r => r.avg);
  const overall = avgs.length ? avgs.reduce((a, b) => a + b, 0) / avgs.length : 0;
  return { subjects: rows, overall, overallRound: roundGrade(overall), total: rows.reduce((a, r) => a + r.n, 0), cfg: perOut() };
}
const gradable = u => !!u && !isStaff(u) && !isBanned(u);
const staffOnly = me => { if (!isStaff(me)) bad('forbidden', 403); };

R('GET', '/api/grades/me', ({ me }) => { if (isStaff(me)) bad('forbidden', 403); return gradesFor(me, 'self', null, me.id); });

R('GET', '/api/grades/user/([a-f0-9]{8})', ({ me, m }) => {
  staffOnly(me);
  const u = db.users[m[1]];
  if (!u || isStaff(u)) bad('not_found', 404);
  return gradesFor(u, isAdmin(me) ? 'admin' : 'teacher', teachSubs(me), me.id);
});

R('GET', '/api/gradebook', ({ me, q }) => {
  staffOnly(me);
  const subs = teachSubs(me);
  const subj = subs.includes(q.get('subj')) ? q.get('subj') : subs[0] || '';
  const all = Object.values(db.users).filter(gradable);
  const classes = [...new Set(all.map(u => u.cls))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const cls = classes.includes(q.get('cls')) ? q.get('cls') : classes[0] || '';
  const view = isAdmin(me) ? 'admin' : 'teacher';
  const students = !subj ? [] : all.filter(u => u.cls === cls).sort((a, b) => a.last.localeCompare(b.last) || a.first.localeCompare(b.first))
    .map(u => Object.assign({ user: pub(u) }, subjStat(u, subj, view, me.id)));
  return { subjects: subs, classes, subj, cls, students, admin: isAdmin(me) };
});

R('POST', '/api/grades', ({ me, body }) => {
  staffOnly(me);
  rate(me, 'grade', 600, 36e5);
  const t = db.users[body.uid], v = Math.round(+body.v), subj = String(body.subj || '');
  if (!gradable(t)) bad('not_found', 404);
  if (!(v >= 1 && v <= 5)) bad('bad_request');
  if (!teachSubs(me).includes(subj)) bad('forbidden', 403);
  const g = { id: db.seq++, uid: t.id, subj, v, by: me.id, anon: isAdmin(me) && !!body.anon, note: str(body.note, 120), ts: Date.now() };
  db.grades.push(g);
  save();
  notify(t.id, { type: 'grade', subj, v });
  return { ok: true, row: Object.assign({ user: pub(t) }, subjStat(t, subj, isAdmin(me) ? 'admin' : 'teacher', me.id)) };
});

R('DELETE', '/api/grades/(\\d+)', ({ me, m }) => {
  staffOnly(me);
  const i = db.grades.findIndex(g => g.id === +m[1]);
  if (i < 0) bad('not_found', 404);
  const g = db.grades[i];
  if (!isAdmin(me) && g.by !== me.id) bad('forbidden', 403);
  db.grades.splice(i, 1);
  save();
  const t = db.users[g.uid];
  return { ok: true, row: t ? Object.assign({ user: pub(t) }, subjStat(t, g.subj, isAdmin(me) ? 'admin' : 'teacher', me.id)) : null };
});

R('PUT', '/api/grades/goal', ({ me, body }) => {
  if (isStaff(me)) bad('forbidden', 403);
  const subj = String(body.subj || ''), goal = Math.round(+body.goal || 0);
  if (!SUBJECTS.includes(subj) || !(goal === 0 || (goal >= 2 && goal <= 5))) bad('bad_request');
  me.gGoals = me.gGoals || {};
  if (goal) me.gGoals[subj] = goal; else delete me.gGoals[subj];
  save();
  return { row: subjFull(me, subj, 'self', me.id), cfg: perOut() };
});

R('POST', '/api/admin/teacher', ({ me, body }) => {
  adm(me);
  const u = db.users[body.uid];
  if (!u || isAdmin(u)) bad('not_found', 404);
  const subs = [...new Set((Array.isArray(body.subjects) ? body.subjects : []).filter(x => SUBJECTS.includes(x)))];
  if (subs.length) { u.role = 'teacher'; u.subjects = subs; } else { u.role = null; u.subjects = []; }
  save();
  return { ok: true };
});

// ----- study: periods, attendance, term grades, timetable, homework -----
db.att = db.att || {}; db.fin = db.fin || {}; db.sched = db.sched || {}; db.hw = db.hw || [];
const pad2 = n => String(n).padStart(2, '0');
const dstr = d => { d = d instanceof Date ? d : new Date(d); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); };
const dateOk = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(v + 'T00:00:00'));
const byName = (a, b) => a.last.localeCompare(b.last) || a.first.localeCompare(b.first);
const numSort = (a, b) => a.localeCompare(b, undefined, { numeric: true });
function defPeriods(mode) {
  const d = new Date(), y = d.getMonth() >= 7 ? d.getFullYear() : d.getFullYear() - 1, z = y + 1;
  const q = mode === 'sem'
    ? [[y + '-09-01', y + '-12-31'], [z + '-01-01', z + '-05-31']]
    : [[y + '-09-01', y + '-10-31'], [y + '-11-01', y + '-12-31'], [z + '-01-01', z + '-03-31'], [z + '-04-01', z + '-05-31']];
  return q.map((x, i) => ({ id: i + 1, from: x[0], to: x[1] }));
}
if (!db.cfg || !Array.isArray(db.cfg.periods) || !db.cfg.periods.length) db.cfg = { mode: 'quarter', periods: defPeriods('quarter') };
const perOf = ds => { const x = db.cfg.periods.find(p => ds >= p.from && ds <= p.to); return x ? x.id : 0; };
function curPer() {
  const t = dstr(Date.now()), x = perOf(t);
  if (x) return x;
  const past = db.cfg.periods.filter(p => p.from <= t);
  return past.length ? past[past.length - 1].id : db.cfg.periods[0].id;
}
const perOut = () => ({ mode: db.cfg.mode, periods: db.cfg.periods, cur: curPer() });
const classesOf = () => [...new Set(Object.values(db.users).filter(gradable).map(u => u.cls))].sort(numSort);
const allClasses = () => [...new Set(classesOf().concat(Object.keys(db.sched)))].sort(numSort);

function attStat(uid, subj, per) {
  const p = db.cfg.periods.find(x => x.id === per), A = db.att[subj] || {};
  let total = 0, missed = 0;
  if (p) for (const d in A) if (d >= p.from && d <= p.to) { const v = A[d][uid]; if (v) { total++; if (v !== 'p') missed++; } }
  const pct = total ? Math.round(missed * 100 / total) : 0;
  const flag = total >= 4 && missed * 2 > total ? 'risk' : total >= 4 && missed * 100 >= 35 * total ? 'warn' : 'ok';
  return { total, missed, pct, flag };
}
function hasData(u, subj) {
  if (db.grades.some(g => g.uid === u.id && g.subj === subj)) return true;
  const pre = u.id + '|' + subj + '|';
  if (Object.keys(db.fin).some(k => k.startsWith(pre))) return true;
  return Object.values(db.att[subj] || {}).some(m => m[u.id]);
}
function perVals(u, subj, p) {
  return db.grades.filter(g => g.uid === u.id && g.subj === subj && dstr(g.ts) >= p.from && dstr(g.ts) <= p.to).map(g => g.v);
}
function termInfo(u, subj) {
  const gs = db.grades.filter(g => g.uid === u.id && g.subj === subj).sort((a, b) => a.ts - b.ts || a.id - b.id);
  let S = 0;
  const series = gs.map((g, i) => { S += g.v; return { ts: g.ts, avg: Math.round(S / (i + 1) * 100) / 100 }; }).slice(-60);
  const periods = db.cfg.periods.map(p => {
    const vals = perVals(u, subj, p), n = vals.length, avg = n ? vals.reduce((a, b) => a + b, 0) / n : 0;
    const f = db.fin[u.id + '|' + subj + '|' + p.id];
    return { id: p.id, n, avg, rg: roundGrade(avg), final: f ? f.v : null, att: attStat(u.id, subj, p.id) };
  });
  const fin = periods.filter(p => p.final > 0).map(p => p.final);
  let year = null;
  if (fin.length) { const avg = fin.reduce((a, b) => a + b, 0) / fin.length; year = { avg, rg: roundGrade(avg), complete: periods.every(p => p.final > 0) }; }
  return { series, periods, year, cur: curPer() };
}
const subjFull = (u, subj, view, meId) => Object.assign(subjStat(u, subj, view, meId), termInfo(u, subj));

function pickSC(me, subjQ, clsQ) {
  const subs = teachSubs(me), classes = classesOf();
  const subj = subs.includes(subjQ) ? subjQ : subs[0] || '';
  const cls = classes.includes(clsQ) ? clsQ : classes[0] || '';
  return { subs, subj, classes, cls, studs: Object.values(db.users).filter(u => gradable(u) && u.cls === cls).sort(byName) };
}

// periods
R('GET', '/api/periods', () => perOut());
R('PUT', '/api/periods', ({ me, body }) => {
  adm(me);
  const mode = body.mode === 'sem' ? 'sem' : 'quarter', want = mode === 'sem' ? 2 : 4;
  let periods;
  if (Array.isArray(body.periods)) {
    if (body.periods.length !== want) bad('bad_request');
    periods = body.periods.map((x, i) => ({ id: i + 1, from: String(x && x.from), to: String(x && x.to) }));
    periods.forEach((x, i) => { if (!dateOk(x.from) || !dateOk(x.to) || x.from > x.to || (i && x.from <= periods[i - 1].to)) bad('bad_dates'); });
  } else periods = defPeriods(mode);
  db.cfg = { mode, periods };
  save();
  return perOut();
});

// attendance
function attBook(me, subjQ, clsQ, dateQ) {
  const f = pickSC(me, subjQ, clsQ), date = dateOk(dateQ) ? dateQ : dstr(Date.now());
  const A = (db.att[f.subj] || {})[date] || {}, per = perOf(date) || curPer();
  return { subjects: f.subs, classes: f.classes, subj: f.subj, cls: f.cls, date, cfg: perOut(),
    students: f.subj ? f.studs.map(u => ({ user: pub(u), st: A[u.id] || null, stat: attStat(u.id, f.subj, per) })) : [] };
}
R('GET', '/api/att', ({ me, q }) => { staffOnly(me); return attBook(me, q.get('subj'), q.get('cls'), q.get('date')); });
R('POST', '/api/att', ({ me, body }) => {
  staffOnly(me);
  rate(me, 'att', 300, 36e5);
  const subj = String(body.subj || '');
  if (!teachSubs(me).includes(subj)) bad('forbidden', 403);
  if (!dateOk(body.date) || body.date > dstr(Date.now())) bad('bad_request');
  const marks = body.marks && typeof body.marks === 'object' ? body.marks : {};
  db.att[subj] = db.att[subj] || {};
  const D = db.att[subj][body.date] || {};
  for (const uid of Object.keys(marks)) {
    if (!gradable(db.users[uid])) continue;
    const st = marks[uid];
    if (st === 'p' || st === 'a' || st === 'e') D[uid] = st; else delete D[uid];
  }
  if (Object.keys(D).length) db.att[subj][body.date] = D; else delete db.att[subj][body.date];
  save();
  return attBook(me, subj, String(body.cls || ''), body.date);
});
R('GET', '/api/att/me', ({ me }) => {
  if (isStaff(me)) bad('forbidden', 403);
  const subjects = [], recent = [];
  for (const sj of SUBJECTS) {
    const A = db.att[sj];
    if (!A) continue;
    let any = false;
    for (const d in A) { const v = A[d][me.id]; if (v) { any = true; if (v !== 'p') recent.push({ subj: sj, date: d, st: v }); } }
    if (!any) continue;
    subjects.push({ subj: sj, periods: db.cfg.periods.map(p => Object.assign({ id: p.id }, attStat(me.id, sj, p.id))).filter(p => p.total) });
  }
  recent.sort((a, b) => b.date.localeCompare(a.date));
  return { subjects, recent: recent.slice(0, 20), cfg: perOut() };
});

// term (quarter / semester) grades
function termRow(u, subj, per) {
  const p = db.cfg.periods.find(x => x.id === per), vals = p ? perVals(u, subj, p) : [];
  const n = vals.length, avg = n ? vals.reduce((a, b) => a + b, 0) / n : 0;
  const f = db.fin[u.id + '|' + subj + '|' + per], att = attStat(u.id, subj, per);
  return { user: pub(u), n, avg, rg: roundGrade(avg), final: f ? f.v : null, att, suggest: att.flag === 'risk' ? 0 : n ? roundGrade(avg) : null };
}
function termBook(me, subjQ, clsQ, perQ) {
  const f = pickSC(me, subjQ, clsQ), per = db.cfg.periods.some(p => p.id === perQ) ? perQ : curPer();
  return { subjects: f.subs, classes: f.classes, subj: f.subj, cls: f.cls, per, cfg: perOut(), admin: isAdmin(me),
    students: f.subj ? f.studs.map(u => termRow(u, f.subj, per)) : [] };
}
R('GET', '/api/term', ({ me, q }) => { staffOnly(me); return termBook(me, q.get('subj'), q.get('cls'), +q.get('per')); });
R('POST', '/api/final', ({ me, body }) => {
  staffOnly(me);
  rate(me, 'final', 400, 36e5);
  const t = db.users[body.uid], subj = String(body.subj || ''), per = Math.round(+body.per);
  if (!gradable(t)) bad('not_found', 404);
  if (!teachSubs(me).includes(subj)) bad('forbidden', 403);
  if (!db.cfg.periods.some(p => p.id === per)) bad('bad_request');
  const v = body.v === null ? null : Math.round(+body.v);
  if (v !== null && !(v >= 0 && v <= 5)) bad('bad_request');
  const key = t.id + '|' + subj + '|' + per;
  if (v === null) delete db.fin[key]; else db.fin[key] = { v, by: me.id, ts: Date.now() };
  save();
  if (v !== null) notify(t.id, { type: 'final', subj, v, per });
  return { row: termRow(t, subj, per) };
});

// timetable
const emptyGrid = () => { const g = {}; for (let d = 1; d <= 5; d++) g[d] = Array(8).fill(''); return g; };
R('GET', '/api/schedule', ({ me, q }) => {
  const all = allClasses();
  const cls = isStaff(me) ? (all.includes(q.get('cls')) ? q.get('cls') : all[0] || '') : me.cls;
  const grid = emptyGrid(), sv = db.sched[cls] || {};
  for (let d = 1; d <= 5; d++) if (Array.isArray(sv[d])) grid[d] = sv[d].concat(Array(8).fill('')).slice(0, 8);
  return { classes: isStaff(me) ? all : [], cls, grid, editable: isAdmin(me) };
});
R('PUT', '/api/schedule', ({ me, body }) => {
  adm(me);
  const cls = String(body.cls || '');
  if (!allClasses().includes(cls)) bad('bad_request');
  const grid = {};
  for (let d = 1; d <= 5; d++) {
    const row = body.grid && Array.isArray(body.grid[d]) ? body.grid[d].slice(0, 8) : [];
    grid[d] = row.map(x => (SUBJECTS.includes(x) ? x : '')).concat(Array(8).fill('')).slice(0, 8);
  }
  db.sched[cls] = grid;
  save();
  return { ok: true };
});

// homework
function nextLessons(cls) {
  const sv = db.sched[cls] || {}, out = {}, now = new Date();
  for (let i = 1; i <= 14; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i), wd = (d.getDay() + 6) % 7 + 1;
    if (wd > 5) continue;
    for (const sj of sv[wd] || []) if (sj && !out[sj]) out[sj] = dstr(d);
  }
  return out;
}
R('GET', '/api/hw', ({ me, q }) => {
  const all = classesOf();
  const cls = isStaff(me) ? (all.includes(q.get('cls')) ? q.get('cls') : all[0] || '') : me.cls;
  const min = dstr(Date.now() - 7 * 864e5), done = me.hwDone || {};
  const items = db.hw.filter(h => h.cls === cls && h.due >= min).sort((a, b) => a.due.localeCompare(b.due) || a.id - b.id).slice(0, 150)
    .map(h => ({ id: h.id, subj: h.subj, text: h.text, due: h.due, by: nameOf(db.users[h.by]), done: !!done[h.id], can: isAdmin(me) || h.by === me.id }));
  return { classes: isStaff(me) ? all : [], cls, items, next: nextLessons(cls), today: dstr(Date.now()), subjects: teachSubs(me) };
});
R('POST', '/api/hw', ({ me, body }) => {
  staffOnly(me);
  rate(me, 'hw', 200, 36e5);
  const subj = String(body.subj || ''), cls = String(body.cls || ''), text = str(body.text, 500);
  if (!teachSubs(me).includes(subj)) bad('forbidden', 403);
  if (!classesOf().includes(cls) || !text || !dateOk(body.due) || body.due < dstr(Date.now())) bad('bad_request');
  db.hw.push({ id: db.seq++, cls, subj, text, due: body.due, by: me.id, ts: Date.now() });
  if (db.hw.length > 3000) db.hw.splice(0, db.hw.length - 3000);
  save();
  for (const u of Object.values(db.users)) if (gradable(u) && u.cls === cls) notify(u.id, { type: 'hw', subj });
  return { ok: true };
});
R('DELETE', '/api/hw/(\\d+)', ({ me, m }) => {
  staffOnly(me);
  const i = db.hw.findIndex(h => h.id === +m[1]);
  if (i < 0) bad('not_found', 404);
  if (!isAdmin(me) && db.hw[i].by !== me.id) bad('forbidden', 403);
  db.hw.splice(i, 1);
  save();
  return { ok: true };
});
R('PUT', '/api/hw/(\\d+)/done', ({ me, m, body }) => {
  if (isStaff(me)) bad('forbidden', 403);
  const id = +m[1];
  if (!db.hw.some(h => h.id === id)) bad('not_found', 404);
  me.hwDone = me.hwDone || {};
  if (body.done) me.hwDone[id] = 1; else delete me.hwDone[id];
  const ids = new Set(db.hw.map(h => h.id));
  for (const k of Object.keys(me.hwDone)) if (!ids.has(+k)) delete me.hwDone[k];
  save();
  return { ok: true };
});

// ----- search & hashtags -----
R('GET', '/api/tags', ({ me }) => {
  const since = Date.now() - 14 * 864e5, cnt = {};
  for (const p of db.posts) { if (p.ts < since || !canSeePost(p, me)) continue; for (const t of tagsOf(p.text)) cnt[t] = (cnt[t] || 0) + 1; }
  return { tags: Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([tag, n]) => ({ tag, n })) };
});

R('GET', '/api/search', ({ me, q }) => {
  rate(me, 'search', 60, 6e4);
  const s = (q.get('q') || '').trim().toLowerCase().slice(0, 60);
  if (!s) return { posts: [], users: [] };
  const tag = s[0] === '#';
  const posts = db.posts.filter(p => canSeePost(p, me) && (tag ? tagsOf(p.text).includes(s) : p.text.toLowerCase().includes(s))).slice(0, 50).map(p => postView(p, me));
  const users = tag ? [] : Object.values(db.users).filter(u => u.id !== me.id && (isAdmin(me) || !isBanned(u)) && (u.first + ' ' + u.last + ' ' + u.username).toLowerCase().includes(s)).slice(0, 8).map(u => Object.assign(pub(u), { rel: rel(me.id, u.id) }));
  return { posts, users };
});

// ----- web push -----
R('GET', '/api/push/key', () => ({ key: b64u(vapidPub()) }));

R('POST', '/api/push/subscribe', ({ me, body }) => {
  const sub = body.sub || {}, k = sub.keys || {};
  let u; try { u = new URL(String(sub.endpoint || '')); } catch (e) { bad('bad_request'); }
  if (u.protocol !== 'https:' || String(sub.endpoint).length > 600 || !PUSH_HOSTS.some(h => u.hostname === h || u.hostname.endsWith('.' + h))) bad('bad_request');
  if (typeof k.p256dh !== 'string' || typeof k.auth !== 'string' || Buffer.from(k.p256dh, 'base64url').length !== 65 || Buffer.from(k.auth, 'base64url').length !== 16) bad('bad_request');
  for (const id of Object.keys(db.push)) db.push[id] = db.push[id].filter(x => x.endpoint !== sub.endpoint);
  const arr = (db.push[me.id] = db.push[me.id] || []);
  arr.unshift({ endpoint: sub.endpoint, p256dh: k.p256dh, auth: k.auth, lang: body.lang === 'ru' ? 'ru' : 'en', ts: Date.now() });
  if (arr.length > 5) arr.length = 5;
  save();
  return { ok: true };
});

R('POST', '/api/push/unsubscribe', ({ me, body }) => {
  db.push[me.id] = (db.push[me.id] || []).filter(x => x.endpoint !== body.endpoint);
  save();
  return { ok: true };
});

// ---------- http ----------
const SRC = fs.readFileSync(__filename, 'utf8');
const MK = '__HT' + 'ML__';
const HTML = SRC.slice(SRC.indexOf('/*' + MK) + 2 + MK.length, SRC.lastIndexOf(MK + '*/'));

function send(res, status, type, data, extra) {
  res.writeHead(status, Object.assign({ 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY' }, extra || {}));
  res.end(data);
}
const json = (res, status, obj) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(obj), { 'Cache-Control': 'no-store' });
function readBody(req) {
  return new Promise((ok, no) => {
    let n = 0; const c = [];
    req.on('data', d => { n += d.length; if (n > 6e6) { no(new E('too_big', 413)); req.destroy(); return; } c.push(d); });
    req.on('end', () => { if (!c.length) return ok({}); try { ok(JSON.parse(Buffer.concat(c).toString())); } catch (e) { no(new E('bad_request')); } });
    req.on('error', no);
  });
}

function makeIcon(size, full) {
  const px = Buffer.alloc(size * size * 4), c = size / 2, rad = size * 0.22;
  const rOut = size * (full ? 0.27 : 0.31), rIn = rOut * 0.64;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const o = (y * size + x) * 4, t = (x + y) / (2 * size);
    let r = 205 + (255 - 205) * t, g = 180 + (200 - 180) * t, b = 219 + (221 - 219) * t, a = 255;
    if (!full) {
      const qx = Math.abs(x + 0.5 - c) - (c - rad), qy = Math.abs(y + 0.5 - c) - (c - rad);
      const d = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rad;
      a = Math.round(255 * Math.min(1, Math.max(0, 0.5 - d)));
    }
    const dx = x + 0.5 - c, dy = y + 0.5 - c, d2 = Math.hypot(dx, dy), ang = Math.abs(Math.atan2(dy, dx));
    let w = Math.min(1, Math.max(0, rOut - d2 + 0.5)) * Math.min(1, Math.max(0, d2 - rIn + 0.5)) * Math.min(1, Math.max(0, (ang - 0.62) * d2 + 0.5));
    w = Math.max(w, Math.min(1, Math.max(0, size * 0.07 - d2 + 0.5)));
    r += (255 - r) * w; g += (255 - g) * w; b += (255 - b) * w;
    px[o] = r; px[o + 1] = g; px[o + 2] = b; px[o + 3] = a;
  }
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  const tbl = []; for (let n = 0; n < 256; n++) { let v = n; for (let k = 0; k < 8; k++) v = v & 1 ? 0xEDB88320 ^ (v >>> 1) : v >>> 1; tbl[n] = v >>> 0; }
  const crc = buf => { let v = 0xFFFFFFFF; for (const b of buf) v = tbl[(v ^ b) & 255] ^ (v >>> 8); return (v ^ 0xFFFFFFFF) >>> 0; };
  const chunk = (type, data) => { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const cc = Buffer.alloc(4); cc.writeUInt32BE(crc(td)); return Buffer.concat([l, td, cc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', require('zlib').deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const SW_JS = [
  "self.addEventListener('install',function(){self.skipWaiting()});",
  "self.addEventListener('activate',function(e){e.waitUntil(self.clients.claim())});",
  "self.addEventListener('fetch',function(e){var r=e.request;if(r.mode!=='navigate')return;e.respondWith(fetch(r).then(function(x){var c=x.clone();caches.open('cm1').then(function(k){k.put('/',c)});return x}).catch(function(){return caches.match('/')}))});",
  "self.addEventListener('push',function(e){var d={};try{d=e.data.json()}catch(x){}e.waitUntil(self.registration.showNotification(d.title||'ClassMates',{body:d.body||'',icon:'/icon-192.png',badge:'/icon-192.png',tag:d.tag||undefined,data:{url:d.url||'/'}}))});",
  "self.addEventListener('notificationclick',function(e){e.notification.close();var u=(e.notification.data&&e.notification.data.url)||'/';var h=u.indexOf('#')>=0?u.slice(u.indexOf('#')):'#/feed';e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(function(l){for(var i=0;i<l.length;i++){if('focus' in l[i]){l[i].postMessage({go:h});return l[i].focus()}}return self.clients.openWindow(u)}))});"
].join('\n');
const STATIC = {
  '/manifest.webmanifest': ['application/manifest+json; charset=utf-8', JSON.stringify({ name: 'ClassMates', short_name: 'ClassMates', description: 'Private social network for our school', start_url: '/', scope: '/', display: 'standalone', background_color: '#fbf8ff', theme_color: '#9b87d4', icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }, { src: '/icon-512m.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }] }), 'public, max-age=3600'],
  '/sw.js': ['application/javascript; charset=utf-8', SW_JS, 'no-cache'],
  '/icon-192.png': ['image/png', makeIcon(192, false), 'public, max-age=86400'],
  '/icon-512.png': ['image/png', makeIcon(512, false), 'public, max-age=86400'],
  '/icon-512m.png': ['image/png', makeIcon(512, true), 'public, max-age=86400'],
  '/icon-180.png': ['image/png', makeIcon(180, true), 'public, max-age=86400']
};

const handler = async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x'), p = u.pathname, me = getMe(req);
    if (isHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    if (req.method === 'GET' && p === '/') {
      return send(res, 200, 'text/html; charset=utf-8', HTML, { 'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'unsafe-inline'; script-src 'self' 'unsafe-inline'; worker-src 'self'; manifest-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'", 'Cache-Control': 'no-cache' });
    }
    if (req.method === 'GET' && STATIC[p]) return send(res, 200, STATIC[p][0], STATIC[p][1], { 'Cache-Control': STATIC[p][2] });
    if (req.method === 'GET' && p.startsWith('/uploads/')) {
      const name = p.slice(9);
      if (!me) return json(res, 401, { error: 'unauth' });
      if (!/^[a-f0-9]{24}\.jpg$/.test(name)) return json(res, 404, { error: 'not_found' });
      return fs.readFile(path.join(UP, name), (err, buf) => err ? json(res, 404, { error: 'not_found' }) : send(res, 200, 'image/jpeg', buf, { 'Cache-Control': 'private, max-age=604800' }));
    }
    if (!p.startsWith('/api/')) return json(res, 404, { error: 'not_found' });
    if (req.method !== 'GET' && req.headers.origin) {
      let oh = ''; try { oh = new URL(req.headers.origin).host; } catch (e) {}
      if (oh !== req.headers.host) return json(res, 403, { error: 'forbidden' });
    }
    for (const [m, re, fn, open] of routes) {
      if (m !== req.method) continue;
      const mt = re.exec(p);
      if (!mt) continue;
      if (!open && !me) return json(res, 401, { error: 'unauth' });
      if (me && !open && isBanned(me) && p !== '/api/me') return json(res, 403, { error: 'banned' });
      if (me && !open) touchDay(me);
      const body = (m === 'GET' || m === 'DELETE') ? {} : await readBody(req);
      const out = await fn({ req, res, me, m: mt, q: u.searchParams, body });
      return json(res, 200, out || { ok: true });
    }
    json(res, 404, { error: 'not_found' });
  } catch (e) {
    if (e instanceof E) json(res, e.status, { error: e.code });
    else { console.error(e); json(res, 500, { error: 'server' }); }
  }
};
ensureVapid();
let tls = null;
if (TLS_KEY && TLS_CERT) tls = { key: fs.readFileSync(TLS_KEY), cert: fs.readFileSync(TLS_CERT) };
const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
server.on('upgrade', wsUpgrade);
server.listen(PORT, HOST, () => {
  console.log('ClassMates is running:  ' + (tls ? 'https' : 'http') + '://localhost:' + PORT);
  console.log(SCHOOL_CODE ? 'School code for students: ' + SCHOOL_CODE + '  (change: SCHOOL_CODE=... node server.js)' : 'School code: disabled — anyone who can open the site can register');
  console.log('Admin code   (keep it secret): ' + ADMIN_CODE + '  (change: ADMIN_CODE=... node server.js)');
  console.log('Teacher code (give to teachers): ' + TEACHER_CODE + '  (change: TEACHER_CODE=... node server.js)');
  console.log('Data folder: ' + DATA + (BACKUP_HOURS > 0 ? '  | DB backups every ' + BACKUP_HOURS + 'h in data/backups (copy data/uploads yourself)' : '  | backups OFF'));
  if (!tls) console.log('HTTPS: not enabled here. For push notifications & installing the app on phones you need HTTPS (e.g. Cloudflare Tunnel) — see README notes.');
});

/*__HTML__
<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ClassMates</title>
<link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="#6d5ef0"><link rel="icon" href="/icon-192.png"><link rel="apple-touch-icon" href="/icon-180.png">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="ClassMates">
<style>
:root{--bg:#f6f6fa;--card:#fff;--ink:#17171f;--mute:#767689;--line:#ebebf2;--fill:#f1f1f7;--acc:#6d5ef0;--acc2:#5a4bdc;--accs:#eeebff;--mb:#dff6ec;--mf:#177a54;--pb:#ffe4ec;--pf:#b02a58;--yb:#fff1d6;--yf:#9a6208;--g5b:#dcf6ea;--g5f:#13825a;--g4b:#e7f5d0;--g4f:#527f10;--g3b:#fff0cc;--g3f:#a86b00;--g2b:#ffe2d1;--g2f:#bf4a14;--g1b:#ffdada;--g1f:#c22b2b;--ov:rgba(20,20,30,.4);--tbg:rgba(246,246,250,.82);--sh:0 1px 2px rgba(20,20,40,.04),0 8px 24px rgba(20,20,40,.04);--r:18px;--lav2:var(--accs);--lav:var(--acc);--sky:var(--accs);--mint:var(--mb)}
@media(prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#0e0e13;--card:#17171f;--ink:#ececf3;--mute:#9393a6;--line:#262631;--fill:#20202a;--acc:#8b7dff;--acc2:#a99eff;--accs:#27244a;--mb:#12372b;--mf:#6fdcb0;--pb:#40202c;--pf:#ff9bb9;--yb:#40310f;--yf:#f2c46a;--g5b:#123a2b;--g5f:#5fdba8;--g4b:#2a3a12;--g4f:#a5d65a;--g3b:#3d2e0a;--g3f:#f0bd55;--g2b:#432212;--g2f:#ff9a63;--g1b:#451a1a;--g1f:#ff8686;--ov:rgba(0,0,0,.6);--tbg:rgba(14,14,19,.82);--sh:none}}
:root[data-theme=dark]{--bg:#0e0e13;--card:#17171f;--ink:#ececf3;--mute:#9393a6;--line:#262631;--fill:#20202a;--acc:#8b7dff;--acc2:#a99eff;--accs:#27244a;--mb:#12372b;--mf:#6fdcb0;--pb:#40202c;--pf:#ff9bb9;--yb:#40310f;--yf:#f2c46a;--g5b:#123a2b;--g5f:#5fdba8;--g4b:#2a3a12;--g4f:#a5d65a;--g3b:#3d2e0a;--g3f:#f0bd55;--g2b:#432212;--g2f:#ff9a63;--g1b:#451a1a;--g1f:#ff8686;--ov:rgba(0,0,0,.6);--tbg:rgba(14,14,19,.82);--sh:none}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html{color-scheme:light dark}
:root[data-theme=light]{color-scheme:light}
:root[data-theme=dark]{color-scheme:dark}
body{margin:0;font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"SF Pro Text","Segoe UI",Roboto,"Helvetica Neue",sans-serif;color:var(--ink);background:var(--bg);min-height:100vh;-webkit-font-smoothing:antialiased;letter-spacing:-.005em}
a{color:inherit;text-decoration:none}
h2{margin:6px 0 16px;font-size:26px;font-weight:750;letter-spacing:-.025em}
h3{margin:0 0 12px;font-size:16px;font-weight:700;letter-spacing:-.01em}
.ic{flex:none;display:block}
header{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:10px;height:60px;padding:0 20px;background:var(--tbg);backdrop-filter:saturate(1.6) blur(16px);-webkit-backdrop-filter:saturate(1.6) blur(16px);border-bottom:1px solid var(--line)}
.logo{display:inline-flex;align-items:center;gap:9px;font-weight:800;font-size:18px;letter-spacing:-.03em;white-space:nowrap}
.lgo{display:inline-block;width:24px;height:24px;border-radius:8px;background:linear-gradient(135deg,#8b7dff,#ff9bc4);position:relative}
.lgo:after{content:"";position:absolute;inset:7px;border-radius:50%;background:#fff;opacity:.92}
.tools{margin-left:auto;display:flex;align-items:center;gap:2px}
.ib{position:relative;display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;border-radius:12px;border:0;background:transparent;color:var(--mute);cursor:pointer;transition:.15s;font:inherit}
.ib:hover{background:var(--fill);color:var(--ink)}
.ib .av{width:30px;height:30px;font-size:12px}
nav{position:fixed;z-index:25;top:10px;left:50%;transform:translateX(-50%);display:flex;gap:2px;padding:4px;border-radius:14px;background:var(--fill)}
nav a{position:relative;display:flex;align-items:center;gap:7px;padding:7px 14px;border-radius:11px;color:var(--mute);font-weight:600;font-size:14px;transition:.15s}
nav a em{font-style:normal}
nav a:hover{color:var(--ink)}
nav a.on{background:var(--card);color:var(--ink);box-shadow:0 1px 3px rgba(20,20,40,.1)}
nav a.on .ic{color:var(--acc)}
.bd{display:none;position:absolute;top:2px;right:2px;min-width:17px;height:17px;border-radius:9px;background:#ff5c7c;color:#fff;font-style:normal;font-size:10.5px;line-height:17px;text-align:center;padding:0 4px;font-weight:700;border:2px solid var(--bg);box-sizing:content-box}
nav a .bd{top:-1px;right:2px}
.bd.show{display:block}
.menu{display:none;position:fixed;top:56px;right:14px;z-index:40;min-width:230px;padding:6px;border-radius:16px;background:var(--card);border:1px solid var(--line);box-shadow:0 12px 40px rgba(20,20,40,.18)}
.menu.show{display:block}
.menu .mh{display:flex;align-items:center;gap:10px;padding:10px;border-bottom:1px solid var(--line);margin-bottom:4px}
.menu .mh b{display:block;line-height:1.2}
.menu a,.menu button{display:flex;align-items:center;gap:11px;width:100%;padding:9px 10px;border-radius:10px;border:0;background:transparent;color:var(--ink);font:inherit;font-weight:550;cursor:pointer;text-align:left}
.menu a:hover,.menu button:hover{background:var(--fill)}
.menu .ic{color:var(--mute)}
main{max-width:700px;margin:0 auto;padding:24px 16px 100px}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:18px;margin-bottom:12px;box-shadow:var(--sh)}
.btn,.ghost{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:0;border-radius:12px;padding:10px 18px;font:inherit;font-weight:650;cursor:pointer;background:var(--acc);color:#fff;transition:.15s}
:root[data-theme=dark] .btn:not(.soft):not(.pink){color:#10101a}
@media(prefers-color-scheme:dark){:root:not([data-theme=light]) .btn:not(.soft):not(.pink){color:#10101a}}
.btn:hover{filter:brightness(1.08)}
.btn:active{transform:scale(.97)}
.btn.soft{background:var(--accs);color:var(--acc2)}
.btn.pink{background:var(--pb);color:var(--pf)}
.btn.sm{padding:6px 12px;font-size:13px;border-radius:10px}
.ghost{background:transparent;color:var(--mute);padding:9px 12px;border:1px solid var(--line)}
.ghost:hover{background:var(--fill)}
input,textarea,select{width:100%;font:inherit;color:var(--ink);background:var(--fill);border:1.5px solid transparent;border-radius:12px;padding:11px 14px;outline:none;transition:.15s}
input::placeholder,textarea::placeholder{color:var(--mute);opacity:.75}
input:focus,textarea:focus,select:focus{border-color:var(--acc);background:var(--card);box-shadow:0 0 0 4px var(--accs)}
input[type=checkbox]{width:18px;height:18px;padding:0;flex:none;accent-color:var(--acc)}
textarea{resize:vertical;min-height:76px}
label.f{display:block;font-size:12.5px;font-weight:650;color:var(--mute);margin:14px 0 5px}
.row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.sp{flex:1}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.av{display:inline-flex;align-items:center;justify-content:center;width:42px;height:42px;border-radius:50%;font-weight:700;color:#4a4560;flex:none;font-size:15px}
.av.sm{width:32px;height:32px;font-size:12px}
.av.lg{width:92px;height:92px;font-size:32px}
.av.em{font-size:22px;background:var(--accs)}
.av.lg.em{font-size:44px}
.chip{display:inline-block;padding:3px 10px;border-radius:999px;background:var(--accs);color:var(--acc2);font-size:12px;font-weight:700}
.chip.m{background:var(--mb);color:var(--mf)}
.chip.p{background:var(--pb);color:var(--pf)}
.chip.y{background:var(--yb);color:var(--yf)}
.mute{color:var(--mute);font-size:13px}
.tabs{display:inline-flex;gap:2px;margin-bottom:14px;flex-wrap:wrap;padding:4px;border-radius:14px;background:var(--fill)}
.tab{position:relative;padding:7px 14px;border-radius:11px;font-weight:600;color:var(--mute);font-size:14px;cursor:pointer}
.tab.on{background:var(--card);color:var(--ink);box-shadow:0 1px 3px rgba(20,20,40,.1)}
.post .hd{display:flex;align-items:center;gap:10px;margin-bottom:8px}
.post .nm{font-weight:700}
.post p{margin:6px 0;white-space:pre-wrap;word-wrap:break-word}
.post img{width:100%;max-height:520px;object-fit:cover;border-radius:14px;margin-top:8px;background:var(--fill)}
.post.hid{opacity:.6;border-style:dashed}
.acts{display:flex;align-items:center;gap:2px;margin-top:8px}
.lk{background:transparent;border:0;cursor:pointer;font:inherit;color:var(--mute);padding:5px 10px;border-radius:10px}
.lk:hover{background:var(--fill)}
.lk.on{color:#e0457b;font-weight:700}
.cms{display:none;margin-top:10px;border-top:1px solid var(--line);padding-top:10px}
.cm{display:flex;gap:8px;align-items:flex-start;padding:5px 0}
.cm.hid{opacity:.6}
.cm .cb{flex:1;min-width:0}
.cm .ct{white-space:pre-wrap;word-wrap:break-word}
.cm .ca{display:flex;flex:none}
.cm .ca .lk{padding:2px 5px;font-size:13px}
.prev{position:relative;margin:8px 0}
.prev img{max-height:200px;border-radius:12px}
.prev button{position:absolute;top:6px;left:6px;border:0;border-radius:50%;width:26px;height:26px;cursor:pointer;background:var(--card);color:var(--ink)}
.empty{text-align:center;color:var(--mute);padding:40px 10px}
.person{display:flex;align-items:center;gap:12px}
.person .info{flex:1;min-width:0}
.person .info b{display:block}
.hero{text-align:center;padding:26px 18px}
.hero h2{margin:12px 0 2px}
.facts{display:grid;gap:10px;text-align:left;margin-top:18px}
.fact{background:var(--fill);border-radius:14px;padding:11px 14px}
.fact small{display:block;color:var(--mute);font-weight:700;font-size:11px;text-transform:uppercase;letter-spacing:.06em;margin-bottom:2px}
.tops{display:flex;gap:6px;flex-wrap:wrap;margin-top:4px}
.award{display:inline-block;margin:3px;padding:4px 12px;border-radius:999px;background:var(--yb);color:var(--yf);font-weight:700;font-size:13px}
.bgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:10px}
.bc{background:var(--fill);border-radius:14px;padding:12px 10px;text-align:center}
.bc .be{font-size:28px}
.bc b{display:block;font-size:13px}
.bc small{display:block;color:var(--mute);font-size:11px;line-height:1.3}
.bc.lock{opacity:.45;filter:grayscale(.8)}
.rr{display:grid;grid-template-columns:140px 1fr auto;gap:10px;align-items:center;padding:8px 0;border-bottom:1px solid var(--line)}
.rr:last-child{border:0}
.bar{height:8px;border-radius:5px;background:var(--fill);overflow:hidden}
.bar i{display:block;height:100%;background:linear-gradient(90deg,#8b7dff,#ff9bc4);border-radius:5px}
.st{cursor:pointer;color:var(--line);font-size:20px;user-select:none;line-height:1}
.st.on{color:#ffb938}
.avg{font-size:12px;color:var(--mute);margin-top:2px}
.sw{display:inline-block;width:30px;height:30px;border-radius:50%;margin:3px;cursor:pointer;border:3px solid transparent}
.sw.on{border-color:var(--acc)}
.ems span{display:inline-flex;align-items:center;justify-content:center;width:38px;height:38px;font-size:20px;border-radius:12px;cursor:pointer;margin:2px;background:var(--fill);border:2px solid transparent}
.ems span.on{border-color:var(--acc);background:var(--accs)}
.chat{display:flex;flex-direction:column;height:calc(100vh - 150px);min-height:360px}
.chead{display:flex;align-items:center;gap:10px;padding-bottom:12px}
.msgs{flex:1;overflow-y:auto;background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:14px;display:flex;flex-direction:column;gap:6px}
.m{max-width:78%;align-self:flex-start;background:var(--fill);border-radius:18px 18px 18px 5px;padding:8px 13px}
.m.me{align-self:flex-end;background:var(--acc);color:#fff;border-radius:18px 18px 5px 18px}
:root[data-theme=dark] .m.me{color:#10101a}
@media(prefers-color-scheme:dark){:root:not([data-theme=light]) .m.me{color:#10101a}}
.m p{margin:0;white-space:pre-wrap;word-wrap:break-word}
.m small{display:block;font-weight:700;color:var(--acc2);font-size:12px}
.m time{display:block;text-align:right;font-size:10px;opacity:.65}
.cform{display:flex;gap:8px;margin-top:10px}
.cform input{flex:1;border-radius:14px}
.auth{max-width:400px;margin:7vh auto;padding:0 16px}
.auth .logo{display:flex;justify-content:center;font-size:28px;margin-bottom:6px}
.auth .lgo{width:32px;height:32px;border-radius:10px}
.auth .lgo:after{inset:9px}
.auth .tag{text-align:center;color:var(--mute);margin-bottom:22px}
.err{color:var(--pf);background:var(--pb);border-radius:10px;padding:9px 12px;margin-top:12px;display:none}
.dot{background:#ff5c7c;color:#fff;border-radius:999px;font-size:12px;font-weight:700;padding:1px 8px}
.nt{display:flex;gap:12px;align-items:center}
.nt.un{border-color:var(--acc);background:var(--accs)}
.nt .ic{font-size:22px;flex:none;width:36px;text-align:center}
.task{border-top:1px solid var(--line);padding:12px 0}
.task:first-of-type{border:0}
.sub{background:var(--fill);border-radius:12px;padding:8px 12px;margin-top:8px}
.rk{display:flex;align-items:center;gap:12px;padding:9px 0;border-bottom:1px solid var(--line)}
.rk:last-child{border:0}
.rk .n{width:30px;text-align:center;font-weight:800;font-size:18px;color:var(--acc2)}
.rk .v{font-weight:700;color:var(--acc2);text-align:right}
.ov{position:fixed;inset:0;background:var(--ov);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);z-index:60;display:flex;align-items:center;justify-content:center;padding:14px}
.ov .box{background:var(--card);border-radius:22px;padding:22px;width:100%;max-width:440px;max-height:90vh;overflow:auto;box-shadow:0 20px 60px rgba(0,0,0,.3)}
.mi{display:block;max-width:100%;max-height:260px;border-radius:12px;margin:2px 0;cursor:zoom-in}
.rf{cursor:pointer;opacity:.5;margin-left:6px;font-size:11px}
.rf:hover{opacity:1}
.tag{color:var(--acc2);font-weight:600}
#toast{position:fixed;left:50%;bottom:96px;transform:translate(-50%,10px);display:flex;align-items:center;gap:14px;background:#1c1c26;color:#fff;padding:11px 18px;border-radius:14px;opacity:0;pointer-events:none;transition:.25s;z-index:80;max-width:92vw;box-shadow:0 10px 30px rgba(0,0,0,.25);font-weight:550}
#toast button{border:0;background:transparent;color:#b6acff;font:inherit;font-weight:700;cursor:pointer;padding:0}
#toast.show{opacity:1;pointer-events:auto;transform:translate(-50%,0)}
.gp{display:inline-flex;align-items:center;justify-content:center;min-width:30px;height:30px;padding:0 4px;border-radius:10px;font-weight:750;font-size:14px;border:0;font-family:inherit;flex:none}
.gp.g5,.qb.g5{background:var(--g5b);color:var(--g5f)}
.gp.g4,.qb.g4{background:var(--g4b);color:var(--g4f)}
.gp.g3,.qb.g3{background:var(--g3b);color:var(--g3f)}
.gp.g2,.qb.g2{background:var(--g2b);color:var(--g2f)}
.gp.g1,.qb.g1{background:var(--g1b);color:var(--g1f)}
.gp.xs{min-width:22px;height:22px;font-size:12px;border-radius:7px;vertical-align:1px}
.gp.lgp{min-width:38px;height:38px;font-size:18px;border-radius:12px}
.gp.anon{outline:1.5px dashed currentColor;outline-offset:-3px}
button.gp.can{cursor:pointer}
button.gp.can:hover{filter:brightness(.92);transform:scale(.95)}
.gov{display:flex;align-items:center;gap:20px}
.gov h2{margin:2px 0 4px;font-size:30px}
.ring{position:relative;flex:none}
.ring svg{width:100%;height:100%;display:block}
.ring circle{fill:none;stroke-width:9;stroke-linecap:round}
.ring .rt{stroke:var(--fill)}
.ring.g5 .rp{stroke:var(--g5f)}
.ring.g4 .rp{stroke:var(--g4f)}
.ring.g3 .rp{stroke:var(--g3f)}
.ring.g2 .rp{stroke:var(--g2f)}
.ring.g1 .rp{stroke:var(--g1f)}
.ring b{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:21px;font-weight:800;letter-spacing:-.03em}
.sch{display:flex;align-items:center;gap:10px}
.sct{display:flex;align-items:center;gap:10px;font-weight:700;font-size:16px;flex:1;min-width:0}
.sic{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;border-radius:11px;background:var(--fill);font-size:19px}
.sca{display:flex;align-items:center;gap:8px}
.sca .big{font-size:24px;font-weight:800;letter-spacing:-.03em}
.pills{display:flex;gap:5px;flex-wrap:wrap;margin:14px 0 4px}
.goalrow{display:flex;align-items:center;gap:10px;margin-top:12px;flex-wrap:wrap}
.seg{display:inline-flex;gap:2px;padding:3px;border-radius:11px;background:var(--fill)}
.seg button{border:0;background:transparent;color:var(--mute);font:inherit;font-weight:650;font-size:13px;padding:4px 12px;border-radius:8px;cursor:pointer}
.seg button.on{background:var(--card);color:var(--ink);box-shadow:0 1px 3px rgba(20,20,40,.1)}
.seg.scroll{max-width:100%;overflow-x:auto}
.gmsg{margin-top:12px;padding:12px 14px;border-radius:14px;background:var(--fill);font-size:14px;line-height:1.55}
.gmsg.ok{background:var(--g5b);color:var(--g5f)}
.gmsg b{font-weight:750}
.dist{display:flex;gap:8px;align-items:flex-end;margin-top:14px;height:56px}
.dc{display:flex;flex-direction:column;align-items:center;gap:3px;flex:1;max-width:44px;justify-content:flex-end;height:100%}
.dc span{font-size:11px;color:var(--mute);height:13px;line-height:13px}
.dc i{display:block;width:100%;border-radius:5px}
.dc i.g5{background:var(--g5f)}
.dc i.g4{background:var(--g4f)}
.dc i.g3{background:var(--g3f)}
.dc i.g2{background:var(--g2f)}
.dc i.g1{background:var(--g1f)}
.dc small{font-size:11px;font-weight:700;color:var(--mute)}
details.hist{margin-top:12px}
details.hist summary{cursor:pointer;color:var(--mute);font-size:13px;font-weight:650;list-style:none}
details.hist summary::-webkit-details-marker{display:none}
.hrow{display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--line);font-size:13.5px}
.hrow:last-child{border:0}
.hrow .sp{min-width:0}
.gbbar{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:12px}
.gbr{display:flex;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid var(--line)}
.gbr:last-child{border:0}
.gbr .who{display:flex;align-items:center;gap:10px;width:190px;min-width:0;flex:none}
.gbr .who b{display:block;line-height:1.2;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gbr .pl{flex:1;display:flex;gap:4px;flex-wrap:wrap;min-width:0}
.gbr .pl .gp{min-width:26px;height:26px;font-size:13px;border-radius:8px}
.gbr .av{width:34px;height:34px;font-size:13px}
.qbs{display:flex;gap:4px;flex:none}
.qb{width:32px;height:32px;border-radius:10px;border:0;font:inherit;font-weight:750;cursor:pointer;transition:.12s}
.qb:hover{transform:translateY(-2px)}
.qb:active{transform:scale(.9)}
.avgc{width:56px;text-align:right;font-weight:750;flex:none}
.avgc small{display:block;font-weight:500;color:var(--mute);font-size:11px}
.chks{display:grid;grid-template-columns:1fr 1fr;gap:4px}
.chks label{display:flex;align-items:center;gap:8px;padding:7px 10px;border-radius:10px;background:var(--fill);cursor:pointer;font-size:14px}
.pgs{display:flex;align-items:center;gap:8px;padding:6px 0;flex-wrap:wrap}
.tabs.scrollx{display:flex;flex-wrap:nowrap;max-width:100%;overflow-x:auto;scrollbar-width:none}
.tabs.scrollx::-webkit-scrollbar{display:none}
.tab{white-space:nowrap}
.spark{margin-top:10px}
.spark svg{width:100%;height:64px;display:block;overflow:visible}
.spark line{stroke:var(--line);stroke-width:1;vector-effect:non-scaling-stroke}
.spark polyline{fill:none;stroke-width:2.5;stroke-linejoin:round;stroke-linecap:round;vector-effect:non-scaling-stroke}
.spark.g5 polyline{stroke:var(--g5f)}
.spark.g4 polyline{stroke:var(--g4f)}
.spark.g3 polyline{stroke:var(--g3f)}
.spark.g2 polyline{stroke:var(--g2f)}
.spark.g1 polyline{stroke:var(--g1f)}
.pcs{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
.pc{position:relative;display:flex;flex-direction:column;align-items:center;gap:3px;padding:8px 12px;border-radius:12px;background:var(--fill);min-width:56px}
.pc small{font-size:11px;color:var(--mute);font-weight:650}
.pc.yr{background:var(--accs)}
.gp.proj{background:transparent;outline:1.5px dashed currentColor;outline-offset:-3px}
.gp.na{background:var(--g1b);color:var(--g1f);font-size:12px;padding:0 8px}
.aw{position:absolute;top:-5px;right:-5px;width:16px;height:16px;border-radius:50%;background:var(--g3f);color:#fff;font-style:normal;font-size:11px;font-weight:800;text-align:center;line-height:16px}
.aw.r{background:var(--g1f)}
.gmsg.warn{background:var(--g3b);color:var(--g3f)}
.gmsg.risk{background:var(--g1b);color:var(--g1f)}
.attbar{position:relative;height:10px;border-radius:6px;background:var(--fill);margin:14px 0 8px}
.attbar i{display:block;height:100%;border-radius:6px;background:var(--g5f)}
.attbar.warn i{background:var(--g3f)}
.attbar.risk i{background:var(--g1f)}
.attbar u{position:absolute;left:50%;top:-4px;bottom:-4px;width:2px;background:var(--mute);opacity:.5}
.hwg{margin:18px 2px 8px;font-weight:700;font-size:12.5px;color:var(--mute);text-transform:uppercase;letter-spacing:.05em}
.hwi{display:flex;gap:12px;align-items:flex-start}
.hwi input{margin-top:3px}
.hwi .hwt{flex:1;min-width:0;white-space:pre-wrap;word-wrap:break-word}
.hwi.dn .hwt{text-decoration:line-through;opacity:.5}
.tt{width:100%;border-collapse:separate;border-spacing:4px;table-layout:fixed}
.tt th{font-size:12px;color:var(--mute);font-weight:700;padding:4px}
.tt td{background:var(--fill);border-radius:10px;height:54px;text-align:center;vertical-align:middle;padding:2px;font-size:11px;overflow:hidden}
.tt td.no{width:24px;background:transparent;color:var(--mute);font-weight:700}
.tt td.today{background:var(--accs)}
.tt td.mine{outline:2px solid var(--acc);outline-offset:-2px}
.tt td .c{display:flex;flex-direction:column;align-items:center;gap:1px;line-height:1.15}
.tt td .c b{font-size:18px}
.tt td .c span{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.tt select{padding:4px 0;font-size:11px;border-radius:8px;text-align:center;text-align-last:center}
.atr{display:flex;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid var(--line)}
.atr:last-child{border:0}
.atr .who{flex:1;min-width:0}
.atr .info .chip{margin-top:2px;font-size:11px}
.atr .seg button{min-width:40px;padding:6px 8px}
.seg button.p.on{background:var(--g5b);color:var(--g5f)}
.seg button.a.on{background:var(--g1b);color:var(--g1f)}
.seg button.e.on{background:var(--g3b);color:var(--g3f)}
.qb.sel{outline:2px solid currentColor;outline-offset:1px}
.qb.sug{box-shadow:0 0 0 2px var(--line);animation:none}
.qb.na{width:auto;padding:0 9px;font-size:12px;background:var(--g1b);color:var(--g1f)}
.qb.clr{background:var(--fill);color:var(--mute)}
@media(max-width:860px){
 .atr{flex-wrap:wrap}
 .tt td{height:50px;font-size:10px}
 .tt td .c b{font-size:16px}
 header{padding:0 12px;height:56px}
 nav{top:auto;bottom:max(10px,env(safe-area-inset-bottom));left:12px;right:12px;transform:none;justify-content:space-around;padding:6px;border-radius:22px;background:var(--card);border:1px solid var(--line);box-shadow:0 10px 36px rgba(20,20,40,.16)}
 nav a{flex-direction:column;gap:1px;padding:6px 6px;font-size:10.5px;flex:1;justify-content:center;border-radius:16px}
 nav a.on{box-shadow:none;background:var(--accs);color:var(--acc2)}
 nav a .bd{top:1px;right:calc(50% - 22px)}
 main{padding:16px 14px 110px}
 h2{font-size:23px}
 .grid2{grid-template-columns:1fr}
 .rr{grid-template-columns:1fr auto}
 .rr .bw{grid-column:1/3;order:3}
 .chat{height:calc(100vh - 215px)}
 #toast{bottom:100px}
 .gbr{flex-wrap:wrap}
 .gbr .who{width:auto;flex:1}
 .gbr .pl{order:3;flex-basis:100%}
 .gbr .qbs{order:4;flex-basis:100%;justify-content:space-between}
 .qb{flex:1;width:auto;height:38px}
 .gov{gap:14px}
 .gov h2{font-size:26px}
}
</style></head>
<body><div id="app"></div>
<script>
(function(){try{var th=localStorage.getItem("theme");if(th)document.documentElement.setAttribute("data-theme",th)}catch(e){}})();
var $=function(s){return document.querySelector(s)};
var esc=function(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})};
var S=['math','rus','lit','eng','phys','chem','bio','hist','geo','cs','arm','armh','soc','art','music','pe'];
var SI={math:'📐',rus:'📝',lit:'📚',eng:'🔤',phys:'⚛️',chem:'🧪',bio:'🧬',hist:'🏛️',geo:'🌍',cs:'💻',arm:'🇦🇲',armh:'📜',soc:'⚖️',art:'🎨',music:'🎵',pe:'⚽'};
var BE={first_post:'📝',writer:'✍️',photographer:'📸',popular:'❤️',commentator:'💬',social:'🤝',talker:'🗣️',joiner:'🎯',clubstar:'🏅',achiever:'✅',recognized:'⭐',streak7:'🔥'};
var EMS=['♟️','🏆','⚽','🔬','🎨','🎵','💻','📚','🧪','🎭','🏀','🌍'];
var COLORS=['#ffc8dd','#bde0fe','#b8ead6','#ffd6a5','#cdb4db','#fdffb6','#a2d2ff','#caffbf'];
var L={en:{
tagline:'The private network for our school',login:'Log in',register:'Sign up',logout:'Log out',username:'Username',first:'First name',last:'Last name',cls:'Class',cls_ph:'e.g. 9A',password:'Password',code:'School code',code_hint:'Ask your teacher or a classmate for the school code.',no_acc:'No account yet? Sign up',has_acc:'Already registered? Log in',
i_admin:'I am a teacher / admin',i_student:'I am a student',admin_code:'Admin code',cls_opt:'Class (optional for staff)',
n_feed:'Feed',n_people:'People',n_friends:'Friends',n_chats:'Chats',n_me:'Profile',n_clubs:'Clubs',n_notifs:'Notifications',n_rank:'Rankings',n_admin:'Moderation',
ok:'OK',send:'Send',back:'Back',admin:'Admin',
feed_title:'What\'s new at school',post_ph:'Share something with your school…',photo:'Photo',publish:'Post',empty_feed:'No posts yet — be the first! ✨',del:'Delete',confirm_del:'Delete this post?',
about:'About me',dream:'Who I want to become',goal:'Where I want to study',top3:'Top 3 favorite subjects',edit:'Edit profile',save:'Save',cancel:'Cancel',bio_ph:'Tell us about yourself…',color:'Avatar color',none:'— none —',
ratings:'Subject knowledge',rate_hint:'Rate how well this student knows each subject — your honest opinion, 1 to 5 stars. Tap the same star again to remove your rating.',rate_self:'Other students rate your knowledge here. Averages of their ratings:',votes:'votes',no_rate:'no ratings yet',
posts:'Posts',friends_n:'friends',no_posts:'No posts yet.',
add_friend:'Add friend',sent:'Request sent',cancel_req:'Cancel',accept:'Accept',decline:'Decline',remove:'Remove friend',write:'Message',
p_search:'Search by name or username…',p_mine:'My class only',p_none:'Nobody found.',
f_in:'Friend requests',f_my:'My friends',f_out:'Sent requests',f_none:'No friends yet — find classmates in People.',tab_all:'Everyone',
class_chat:'Class chat',c_class:'Class chat',c_people:'Classmates & friends',c_clubs:'Club chats',c_none:'No one to chat with yet. Add friends or ask classmates to join!',msg_ph:'Message…',no_msgs:'No messages yet. Say hi! 👋',you:'You',
report:'Report',reason:'Reason',note:'Details (optional)',reported:'Thanks! A moderator will take a look.',reason_spam:'Spam',reason_bullying:'Bullying or insults',reason_inap:'Inappropriate content',reason_other:'Something else',
hide:'Hide',unhide:'Show again',hidden_chip:'🙈 hidden',banned_chip:'banned',
no_comments:'No comments yet.',comment_ph:'Write a comment…',
no_notifs:'No notifications yet.',nt_like:'{n} liked your post',nt_comment:'{n} commented: “{t}”',nt_friend_req:'{n} sent you a friend request',nt_friend_acc:'{n} accepted your friend request',nt_badge:'You earned a new badge: {b}',nt_hidden:'A moderator hid one of your posts or comments',nt_club_sub:'{n} submitted “{k}” in {c}',nt_club_ok:'Your task “{k}” in {c} was approved: +{p} points',nt_club_no:'Your task “{k}” in {c} was declined — you can try again',nt_club_task:'New task in {c}: “{k}” (+{p})',
badges:'Badges',earned:'Earned!',best_class:'Best in {s} — class {c}',best_school:'Best in {s} — whole school',
b_first_post:'First post',b_writer:'Writer',b_photographer:'Photographer',b_popular:'Popular',b_commentator:'Commentator',b_social:'Sociable',b_talker:'Chatterbox',b_joiner:'Team player',b_clubstar:'Club star',b_achiever:'Achiever',b_recognized:'Recognized',b_streak7:'On fire',
bd_first_post:'Publish your first post',bd_writer:'Publish 10 posts',bd_photographer:'Publish 5 photo posts',bd_popular:'Get 20 likes',bd_commentator:'Write 10 comments',bd_social:'Make 5 friends',bd_talker:'Send 50 messages',bd_joiner:'Join or create a club',bd_clubstar:'Earn 50 club points',bd_achiever:'Complete 5 club tasks',bd_recognized:'Get 10 subject ratings',bd_streak7:'Visit 7 days in a row',
clubs_title:'Clubs & groups',new_club:'New club',club_name:'Club name',club_desc:'What is it about?',create:'Create',join:'Join',leave:'Leave',open:'Open',members:'Members',pts:'pts',points:'points',search_clubs:'Search clubs…',no_clubs:'No clubs yet — create the first one!',
tasks:'Tasks',new_task:'New task',task_title:'Task title',task_desc:'Description',task_pts:'Points (1–100)',no_tasks:'No tasks yet.',submit:'Submit',submit_title:'Submit your answer',submit_ph:'Describe what you did or paste your answer…',st_p:'⏳ Waiting for review',st_ok:'✅ Approved',st_no:'❌ Declined — try again',pending:'To review',approve:'Approve',kick:'Remove',make_mod:'Make moderator',remove_mod:'Remove moderator',delete_club:'Delete club',confirm_delete_club:'Delete this club for everyone?',confirm_kick:'Remove this member?',leaderboard:'Club leaderboard',role_owner:'owner',role_mod:'moderator',club_chat:'Club chat',done_by:'done by',
rankings:'Rankings',r_subject:'By subject',r_clubs:'Clubs',r_activity:'Activity',sc_class:'My class',sc_school:'Whole school',r_min:'Only students with at least {n} ratings are shown.',no_rank:'Nobody here yet.',
adm_reports:'Reports',adm_handled:'Handled',adm_users:'Users',no_reports:'No reports 🎉',dismiss:'Dismiss',hide_content:'Hide content',ban:'Ban',unban:'Unban',ban_title:'Ban user',ban_days:'Duration',days_1:'1 day',days_3:'3 days',days_7:'7 days',days_30:'30 days',perm:'Permanent',ban_reason:'Reason (the user will see it)',restore:'Restore',gone:'content deleted',from_by:'Reported by',st_hidden:'hidden',st_dismissed:'dismissed',
banned_title:'Your account is suspended',banned_text:'A moderator has restricted your access.',banned_until:'Until',banned_perm:'Permanently',banned_reason:'Reason',
e_bad_code:'Wrong school code.',e_bad_admin_code:'Wrong admin code.',e_bad_username:'Username: 3–20 chars, latin letters, digits or _',e_bad_name:'Please enter a valid first and last name.',e_bad_class:'Class: 1–6 letters/digits, e.g. 9A',e_bad_dates:'Check the dates: periods must not overlap.',e_weak_password:'Password must be at least 6 characters.',e_username_taken:'This username is taken.',e_bad_credentials:'Wrong username or password.',e_too_many:'Too many attempts. Try again in a few minutes.',e_forbidden:'Not allowed.',e_not_found:'Not found.',e_bad_request:'Something is missing.',e_bad_image:'This image can\'t be used.',e_own_profile:'You can\'t rate yourself.',e_too_big:'File is too large.',e_server:'Server error.',e_already_reported:'You already reported this.',e_own_content:'This is your own content.',e_already_submitted:'Already submitted.',e_owner_cannot_leave:'The owner can\'t leave — delete the club instead.',e_club_limit:'You can own up to 3 clubs.',e_name_taken:'A club with this name exists.',e_bad_club:'Club name must be at least 3 characters.',e_banned:'Your account is suspended.'},
ru:{
tagline:'Закрытая соцсеть нашей школы',login:'Войти',register:'Регистрация',logout:'Выйти',username:'Юзернейм',first:'Имя',last:'Фамилия',cls:'Класс',cls_ph:'напр. 9А',password:'Пароль',code:'Школьный код',code_hint:'Спроси код у учителя или одноклассника.',no_acc:'Нет аккаунта? Зарегистрироваться',has_acc:'Уже есть аккаунт? Войти',
i_admin:'Я учитель / администратор',i_student:'Я ученик',admin_code:'Админ-код',cls_opt:'Класс (для сотрудников необязательно)',
n_feed:'Лента',n_people:'Люди',n_friends:'Друзья',n_chats:'Чаты',n_me:'Профиль',n_clubs:'Клубы',n_notifs:'Уведомления',n_rank:'Рейтинги',n_admin:'Модерация',
ok:'ОК',send:'Отправить',back:'Назад',admin:'Админ',
feed_title:'Что нового в школе',post_ph:'Поделись чем-нибудь со школой…',photo:'Фото',publish:'Опубликовать',empty_feed:'Пока нет записей — будь первым! ✨',del:'Удалить',confirm_del:'Удалить эту запись?',
about:'Обо мне',dream:'Кем хочу стать',goal:'Куда хочу поступить',top3:'Топ-3 любимых предмета',edit:'Редактировать',save:'Сохранить',cancel:'Отмена',bio_ph:'Расскажи о себе…',color:'Цвет аватара',none:'— не выбрано —',
ratings:'Знание предметов',rate_hint:'Оцени, насколько хорошо этот ученик знает каждый предмет — по твоему мнению, от 1 до 5 звёзд. Нажми на ту же звезду ещё раз, чтобы убрать оценку.',rate_self:'Другие ученики оценивают твои знания. Средние оценки:',votes:'голосов',no_rate:'пока нет оценок',
posts:'Записи',friends_n:'друзей',no_posts:'Пока нет записей.',
add_friend:'Добавить в друзья',sent:'Заявка отправлена',cancel_req:'Отменить',accept:'Принять',decline:'Отклонить',remove:'Убрать из друзей',write:'Написать',
p_search:'Поиск по имени или юзернейму…',p_mine:'Только мой класс',p_none:'Никого не найдено.',
f_in:'Заявки в друзья',f_my:'Мои друзья',f_out:'Отправленные заявки',f_none:'Друзей пока нет — найди одноклассников во вкладке «Люди».',tab_all:'Все',
class_chat:'Чат класса',c_class:'Чат класса',c_people:'Одноклассники и друзья',c_clubs:'Чаты клубов',c_none:'Пока не с кем общаться. Добавь друзей!',msg_ph:'Сообщение…',no_msgs:'Сообщений пока нет. Поздоровайся! 👋',you:'Вы',
report:'Пожаловаться',reason:'Причина',note:'Подробности (необязательно)',reported:'Спасибо! Модератор посмотрит.',reason_spam:'Спам',reason_bullying:'Травля или оскорбления',reason_inap:'Неприемлемый контент',reason_other:'Другое',
hide:'Скрыть',unhide:'Показать снова',hidden_chip:'🙈 скрыто',banned_chip:'в бане',
no_comments:'Комментариев пока нет.',comment_ph:'Написать комментарий…',
no_notifs:'Уведомлений пока нет.',nt_like:'{n} оценил(а) твою запись',nt_comment:'{n} прокомментировал(а): «{t}»',nt_friend_req:'{n} отправил(а) тебе заявку в друзья',nt_friend_acc:'{n} принял(а) твою заявку в друзья',nt_badge:'Новый бейдж: {b}',nt_hidden:'Модератор скрыл твою запись или комментарий',nt_club_sub:'{n} сдал(а) «{k}» в клубе {c}',nt_club_ok:'Задание «{k}» в клубе {c} принято: +{p} очков',nt_club_no:'Задание «{k}» в клубе {c} отклонено — можно попробовать ещё раз',nt_club_task:'Новое задание в клубе {c}: «{k}» (+{p})',
badges:'Бейджи',earned:'Получен!',best_class:'Лучший по предмету «{s}» — класс {c}',best_school:'Лучший по предмету «{s}» — во всей школе',
b_first_post:'Первая запись',b_writer:'Писатель',b_photographer:'Фотограф',b_popular:'Популярный',b_commentator:'Комментатор',b_social:'Душа компании',b_talker:'Болтун',b_joiner:'Командный игрок',b_clubstar:'Звезда клуба',b_achiever:'Выполнитель',b_recognized:'Признание',b_streak7:'В ударе',
bd_first_post:'Опубликуй первую запись',bd_writer:'Опубликуй 10 записей',bd_photographer:'Опубликуй 5 записей с фото',bd_popular:'Набери 20 лайков',bd_commentator:'Напиши 10 комментариев',bd_social:'Заведи 5 друзей',bd_talker:'Отправь 50 сообщений',bd_joiner:'Вступи в клуб или создай свой',bd_clubstar:'Заработай 50 очков клуба',bd_achiever:'Выполни 5 заданий клубов',bd_recognized:'Получи 10 оценок знаний',bd_streak7:'Заходи 7 дней подряд',
clubs_title:'Клубы и группы',new_club:'Новый клуб',club_name:'Название клуба',club_desc:'О чём этот клуб?',create:'Создать',join:'Вступить',leave:'Выйти',open:'Открыть',members:'Участники',pts:'очк.',points:'очков',search_clubs:'Поиск клубов…',no_clubs:'Клубов пока нет — создай первый!',
tasks:'Задания',new_task:'Новое задание',task_title:'Название задания',task_desc:'Описание',task_pts:'Очки (1–100)',no_tasks:'Заданий пока нет.',submit:'Сдать',submit_title:'Сдать задание',submit_ph:'Опиши, что ты сделал, или вставь ответ…',st_p:'⏳ Ждёт проверки',st_ok:'✅ Принято',st_no:'❌ Отклонено — попробуй ещё раз',pending:'На проверке',approve:'Принять',kick:'Исключить',make_mod:'Сделать модератором',remove_mod:'Снять модератора',delete_club:'Удалить клуб',confirm_delete_club:'Удалить этот клуб для всех?',confirm_kick:'Исключить участника?',leaderboard:'Рейтинг клуба',role_owner:'владелец',role_mod:'модератор',club_chat:'Чат клуба',done_by:'выполнили',
rankings:'Рейтинги',r_subject:'По предметам',r_clubs:'Клубы',r_activity:'Активность',sc_class:'Мой класс',sc_school:'Вся школа',r_min:'Показаны только ученики минимум с {n} оценками.',no_rank:'Пока никого нет.',
adm_reports:'Жалобы',adm_handled:'Обработаны',adm_users:'Пользователи',no_reports:'Жалоб нет 🎉',dismiss:'Отклонить',hide_content:'Скрыть',ban:'Забанить',unban:'Разбанить',ban_title:'Бан пользователя',ban_days:'Срок',days_1:'1 день',days_3:'3 дня',days_7:'7 дней',days_30:'30 дней',perm:'Навсегда',ban_reason:'Причина (пользователь её увидит)',restore:'Вернуть',gone:'контент удалён',from_by:'Пожаловался',st_hidden:'скрыто',st_dismissed:'отклонено',
banned_title:'Твой аккаунт заблокирован',banned_text:'Модератор ограничил твой доступ.',banned_until:'До',banned_perm:'Навсегда',banned_reason:'Причина',
e_bad_code:'Неверный школьный код.',e_bad_admin_code:'Неверный админ-код.',e_bad_username:'Юзернейм: 3–20 символов, латиница, цифры или _',e_bad_name:'Введи корректные имя и фамилию.',e_bad_class:'Класс: 1–6 букв/цифр, например 9А',e_bad_dates:'Проверь даты: периоды не должны пересекаться.',e_weak_password:'Пароль — минимум 6 символов.',e_username_taken:'Этот юзернейм занят.',e_bad_credentials:'Неверный юзернейм или пароль.',e_too_many:'Слишком много попыток. Попробуй через несколько минут.',e_forbidden:'Нет доступа.',e_not_found:'Не найдено.',e_bad_request:'Что-то не заполнено.',e_bad_image:'Это изображение не подходит.',e_own_profile:'Нельзя оценивать себя.',e_too_big:'Файл слишком большой.',e_server:'Ошибка сервера.',e_already_reported:'Ты уже пожаловался на это.',e_own_content:'Это твой собственный контент.',e_already_submitted:'Уже сдано.',e_owner_cannot_leave:'Владелец не может выйти — удали клуб.',e_club_limit:'Можно владеть не более чем 3 клубами.',e_name_taken:'Клуб с таким названием уже есть.',e_bad_club:'Название клуба — минимум 3 символа.',e_banned:'Твой аккаунт заблокирован.'}};
L.ru.remove_mod='Снять модератора';
L.en.s_math='Math';L.en.s_rus='Russian';L.en.s_lit='Literature';L.en.s_eng='English';L.en.s_phys='Physics';L.en.s_chem='Chemistry';L.en.s_bio='Biology';L.en.s_hist='History';L.en.s_geo='Geography';L.en.s_cs='Computer Science';L.en.s_arm='Armenian';L.en.s_armh='Armenian History';L.en.s_soc='Social Studies';L.en.s_art='Art';L.en.s_music='Music';L.en.s_pe='PE';
Object.assign(L.ru,{search_title:'Поиск',search_ph:'Поиск записей, #тегов, людей…',trending:'В тренде',no_results:'Ничего не найдено.',posts_res:'Записи',people_res:'Люди',
attach:'Фото',msg_removed:'🙈 сообщение удалено модератором',
app:'Приложение и уведомления',install:'Установить приложение',installed:'✓ Приложение установлено',ios_hint:'На iPhone/iPad: «Поделиться» → «На экран Домой». Push работает после установки.',push_enable:'Включить push-уведомления',push_on:'✓ Push-уведомления включены',push_off:'Выключить',push_denied:'Уведомления заблокированы в настройках браузера.',push_unsup:'Для push нужно защищённое соединение (HTTPS) и поддерживаемый браузер.',
offline:'Нет связи с сервером',retry:'Повторить',
e_rate_limited:'Слишком быстро! Подожди немного и попробуй снова.',e_contacts_not_allowed:'В целях безопасности в публичных текстах нельзя указывать телефоны, почту, ссылки и @ники.'});
L.ru.s_math='Математика';L.ru.s_rus='Русский язык';L.ru.s_lit='Литература';L.ru.s_eng='Английский';L.ru.s_phys='Физика';L.ru.s_chem='Химия';L.ru.s_bio='Биология';L.ru.s_hist='История';L.ru.s_geo='География';L.ru.s_cs='Информатика';L.ru.s_arm='Армянский язык';L.ru.s_armh='История Армении';L.ru.s_soc='Обществознание';L.ru.s_art='ИЗО';L.ru.s_music='Музыка';L.ru.s_pe='Физкультура';
L.en.remove_mod='Remove moderator';
Object.assign(L.en,{search_title:'Search',search_ph:'Search posts, #tags, people…',trending:'Trending',no_results:'Nothing found.',posts_res:'Posts',people_res:'People',
attach:'Photo',msg_removed:'🙈 message removed by a moderator',
app:'App & notifications',install:'Install app',installed:'✓ The app is installed',ios_hint:'On iPhone/iPad: tap Share → “Add to Home Screen”. Push works after installing.',push_enable:'Enable push notifications',push_on:'✓ Push notifications are on',push_off:'Turn off',push_denied:'Notifications are blocked in your browser settings.',push_unsup:'Push needs a secure (HTTPS) connection and a supported browser.',
offline:'No connection to the server',retry:'Retry',
e_rate_limited:'Too fast! Please wait a bit and try again.',e_contacts_not_allowed:'For safety, phone numbers, e-mails, links and @handles are not allowed in public texts.'});

var ME=null,poll=null,bt=null,pend=null,editing=false,chatLast=0,pt=null,cEmoji=EMS[0];
var ws=null,wsOpen=false,wsTry=0,wsOff=false,chatImg=null,curRoom=null,curSpec=null,lastPoll=0,deferredInstall=null;
var rk={type:'subject',subject:'math',scope:null},adm={tab:'open'};
var lang='en';try{lang=localStorage.getItem('lang')||((navigator.language||'').indexOf('ru')===0?'ru':'en')}catch(e){}
var t=function(k){var v=L[lang][k];return v!=null?v:(L.en[k]!=null?L.en[k]:k)};
var fmt=function(k,o){var s=t(k);for(var x in o)s=s.split('{'+x+'}').join(o[x]);return s};
var sn=function(s){return SI[s]+' '+t('s_'+s)};
var nm=function(u){return u.first+' '+u.last};
var tr=function(e){var k='e_'+(e.code||e.message);return L[lang][k]||L.en[k]||e.message||'Error'};
function C(fn){var a=[].slice.call(arguments,1).map(function(x){return typeof x==='string'?"'"+x+"'":x});return 'run(function(){return '+fn+'('+a.join(',')+')})'}

async function api(m,u,b){
 var r=await fetch(u,{method:m,headers:b?{'Content-Type':'application/json'}:{},body:b?JSON.stringify(b):undefined,credentials:'same-origin'});
 var j={};try{j=await r.json()}catch(e){}
 if(!r.ok){var e=new Error(j.error||'error');e.code=j.error||'error';e.status=r.status;throw e}
 return j;
}
async function run(fn){try{await fn()}catch(e){if(e.status===401&&ME){ME=null;return boot()}if(e.code==='banned'){return boot()}toast(tr(e))}}
var tt=null;
function toast(s){var el=$('#toast');if(!el){el=document.createElement('div');el.id='toast';document.body.appendChild(el)}el.textContent=s;el.className='show';clearTimeout(tt);tt=setTimeout(function(){el.className=''},3200)}
function av(u,sz){var i=((u.first||'?')[0]+(u.last||'')[0]).toUpperCase();return '<span class="av '+(sz||'')+'" style="background:'+esc(u.color)+'">'+esc(i)+'</span>'}
function ft(ts){return new Date(ts).toLocaleString(lang==='ru'?'ru-RU':'en-GB',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})}
function hm(ts){return new Date(ts).toLocaleTimeString(lang==='ru'?'ru-RU':'en-GB',{hour:'2-digit',minute:'2-digit'})}
function main(h){$('#main').innerHTML=h;window.scrollTo(0,0)}
function adminChip(u){return u.admin?' <span class="chip y">🛡 '+t('admin')+'</span>':(u.teacher?' <span class="chip y">'+t('teacher')+'</span>':'')}
function closeModal(){var m=$('#modal');if(m)m.remove()}
function modal(title,body,ok,okTxt){
 closeModal();
 var d=document.createElement('div');d.id='modal';d.className='ov';
 d.innerHTML='<div class="box"><h3>'+title+'</h3>'+body+'<div class="row" style="margin-top:14px;justify-content:flex-end"><button class="btn soft" data-x="1">'+t('cancel')+'</button><button class="btn" data-ok="1">'+(okTxt||t('ok'))+'</button></div></div>';
 document.body.appendChild(d);
 d.onclick=function(e){if(e.target===d||e.target.getAttribute('data-x'))closeModal()};
 d.querySelector('[data-ok]').onclick=function(){run(async function(){await ok();closeModal()})};
 var f=d.querySelector('input,textarea,select');if(f)f.focus();
}

// ---------- auth ----------
var adminMode=false;
async function vAuth(mode){
 var cfg={codeRequired:true};try{cfg=await api('GET','/api/config')}catch(e){}
 var reg=mode==='register';adminMode=false;
 $('#app').innerHTML='<div class="auth"><span class="logo"><i class="lgo"></i>ClassMates</span><div class="tag">'+t('tagline')+'</div><form class="card" onsubmit="return authGo(event,\''+mode+'\')">'
 +(reg?'<div id="w_code" style="'+(cfg.codeRequired?'':'display:none')+'"><label class="f">'+t('code')+'</label><input id="a_code" autocomplete="off"><div class="mute" style="margin-top:4px">'+t('code_hint')+'</div></div><div id="w_admin" style="display:none"><label class="f">'+t('admin_code')+'</label><input id="a_admin" type="password" autocomplete="off"><label class="f">'+t('reg_subjects')+'</label><div class="chks">'+S.map(function(x){return '<label><input type="checkbox" class="rsb" value="'+x+'"> '+sn(x)+'</label>'}).join('')+'</div></div>':'')
 +'<label class="f">'+t('username')+'</label><input id="a_user" autocomplete="username" autocapitalize="none" maxlength="20">'
 +(reg?'<div class="grid2"><div><label class="f">'+t('first')+'</label><input id="a_first" maxlength="30"></div><div><label class="f">'+t('last')+'</label><input id="a_last" maxlength="30"></div></div><label class="f" id="l_cls">'+t('cls')+'</label><input id="a_cls" maxlength="6" placeholder="'+t('cls_ph')+'">':'')
 +'<label class="f">'+t('password')+'</label><input id="a_pw" type="password" autocomplete="'+(reg?'new-password':'current-password')+'" maxlength="100">'
 +'<div class="err" id="a_err"></div><div style="margin-top:16px"><button class="btn" style="width:100%;justify-content:center">'+(reg?t('register'):t('login'))+'</button></div>'
 +'<div style="text-align:center;margin-top:14px"><a href="#" class="mute" onclick="vAuth(\''+(reg?'login':'register')+'\');return false">'+(reg?t('has_acc'):t('no_acc'))+'</a> · <a href="#" class="mute" onclick="setLang(1);return false">'+(lang==='ru'?'EN':'RU')+'</a>'
 +(reg?'<div style="margin-top:8px"><a href="#" class="mute" id="a_tog" onclick="toggleAdmin(\''+(cfg.codeRequired?'1':'')+'\');return false">'+t('i_admin')+'</a></div>':'')+'</div></form></div><div id="toast"></div>';
}
function toggleAdmin(codeReq){
 adminMode=!adminMode;
 $('#w_admin').style.display=adminMode?'block':'none';
 $('#w_code').style.display=(!adminMode&&codeReq)?'block':'none';
 $('#l_cls').textContent=adminMode?t('cls_opt'):t('cls');
 $('#a_tog').innerHTML=(adminMode?t('i_student'):t('i_admin'));
}
async function authGo(e,mode){
 e.preventDefault();
 var g=function(i){var el=$('#'+i);return el?el.value:''};
 var b=mode==='register'?{code:adminMode?'':g('a_code'),admin:adminMode?g('a_admin'):'',subjects:adminMode?Array.prototype.map.call(document.querySelectorAll('.rsb:checked'),function(x){return x.value}):[],username:g('a_user'),first:g('a_first'),last:g('a_last'),cls:g('a_cls'),password:g('a_pw')}:{username:g('a_user'),password:g('a_pw')};
 try{await api('POST','/api/'+mode,b);await boot()}catch(er){var el=$('#a_err');el.textContent=tr(er);el.style.display='block'}
 return false;
}
async function logout(){await api('POST','/api/logout',{});wsStop();ME=null;clearInterval(bt);clearInterval(poll);location.hash='';vAuth('login')}
function setLang(auth){lang=lang==='ru'?'en':'ru';try{localStorage.setItem('lang',lang)}catch(e){}if(auth||!ME){vAuth('login')}else{shell();route();run(badges)}}
function vBanned(ban){
 wsStop();clearInterval(bt);clearInterval(poll);
 $('#app').innerHTML='<div class="auth"><span class="logo"><i class="lgo"></i>ClassMates</span><div class="card" style="text-align:center"><div style="font-size:44px">🚫</div><h2>'+t('banned_title')+'</h2><p>'+t('banned_text')+'</p>'
 +'<p class="mute">'+t('banned_until')+': <b>'+(ban.until?ft(ban.until):t('banned_perm'))+'</b></p>'+(ban.reason?'<div class="fact" style="text-align:left"><small>'+t('banned_reason')+'</small>'+esc(ban.reason)+'</div>':'')
 +'<div style="margin-top:16px"><button class="btn soft" onclick="run(logout)">'+t('logout')+'</button> <button class="ghost" onclick="setLang(1)">'+(lang==='ru'?'EN':'RU')+'</button></div></div></div><div id="toast"></div>';
}

// ---------- shell ----------
function shell(){
 var staff=ME.admin||ME.teacher;
 var nav=[['feed','home','n_feed'],['clubs','target','n_clubs'],['grades','book','n_study'],['chats','chat','n_chats'],['me','user','n_me']].map(function(x){return '<a href="#/'+x[0]+'" data-k="'+x[0]+'">'+ic(x[1],22)+'<em>'+t(x[2])+'</em><i class="bd" id="bd-'+x[0]+'"></i></a>'}).join('');
 var tools='<a class="ib" href="#/search" title="'+t('search_title')+'">'+ic('search')+'</a>'
 +'<a class="ib" href="#/people" title="'+t('n_people')+'">'+ic('users')+'<i class="bd" id="bd-people"></i></a>'
 +'<a class="ib" href="#/notifs" title="'+t('n_notifs')+'">'+ic('bell')+'<i class="bd" id="bd-notifs"></i></a>'
 +'<button class="ib" onclick="toggleMenu(event)">'+av(ME,'sm')+(ME.admin?'<i class="bd" id="bd-admin"></i>':'')+'</button>';
 var menu='<div class="menu" id="menu"><div class="mh">'+av(ME,'sm')+'<div><b>'+esc(nm(ME))+'</b><span class="mute">@'+esc(ME.username)+'</span></div></div>'
 +'<a href="#/me">'+ic('user',18)+t('n_me')+'</a><a href="#/rank">'+ic('trophy',18)+t('n_rank')+'</a>'
 +(ME.admin?'<a href="#/admin">'+ic('shield',18)+t('n_admin')+'</a>':'')
 +'<button onclick="setLang()">'+ic('globe',18)+(lang==='ru'?'English':'Русский')+'</button>'
 +'<button onclick="setTheme()">'+ic('moon',18)+t('theme')+'</button>'
 +'<button onclick="run(logout)">'+ic('logout',18)+t('logout')+'</button></div>';
 $('#app').innerHTML='<header><a class="logo" href="#/feed"><i class="lgo"></i><span class="lt">ClassMates</span></a><div class="tools">'+tools+'</div></header><nav>'+nav+'</nav>'+menu+'<main id="main"></main><div id="toast"></div>';
}
async function badges(){
 var b=await api('GET','/api/badges');
 var set=function(k,n){var el=$('#bd-'+k);if(!el)return;el.textContent=n>99?'99+':n;el.className='bd'+(n>0?' show':'')};
 set('chats',b.unread);set('people',b.requests);set('notifs',b.notifs);set('admin',b.reports);
}

// ---------- router ----------
function route(){
 clearInterval(poll);closeModal();closeMenu();curRoom=null;curSpec=null;
 var p=(location.hash.slice(1)||'/feed').split('/');
 var k=p[1];
 var map={friends:'people',club:'clubs',chat:'chats',post:'feed',rank:'',search:'',notifs:'',admin:'',people:''};
 var act=map[k]||k;
 if(k==='u')act=(ME&&p[2]===ME.id)?'me':'people';
 document.querySelectorAll('nav a').forEach(function(a){a.className=a.getAttribute('data-k')===act?'on':''});
 if(k!=='me'&&!(k==='u'&&p[2]===ME.id))editing=false;
 run(function(){
  if(k==='people')return vPeople();
  if(k==='friends')return vFriends();
  if(k==='clubs')return vClubs();
  if(k==='club')return vClub(p[2]);
  if(k==='chats')return vChats();
  if(k==='chat')return vChat(p[2]==='class'?'class':p[2]+'/'+p[3]);
  if(k==='me')return vProfile(ME.id);
  if(k==='u')return vProfile(p[2]);
  if(k==='post')return vPost(p[2]);
  if(k==='search')return vSearch(p[2]);
  if(k==='notifs')return vNotifs();
  if(k==='rank')return vRank();
  if(k==='grades')return vStudy();
  if(k==='admin'&&ME.admin)return vAdmin();
  return vFeed();
 });
}
window.addEventListener('hashchange',function(){if(ME)route()});

// ---------- feed, posts, comments ----------
function composer(){pend=null;return '<div class="card"><textarea id="ptext" maxlength="1000" placeholder="'+t('post_ph')+'"></textarea><div id="pprev"></div><div class="row" style="margin-top:8px"><label class="btn soft">📷 '+t('photo')+'<input type="file" accept="image/*" hidden onchange="run(function(){return pickImg(this)}.bind(this))"></label><span class="sp"></span><button class="btn" onclick="run(doPost)">'+t('publish')+'</button></div></div>'}
function fileToJpeg(f){
 return new Promise(function(ok,no){
  var img=new Image(),url=URL.createObjectURL(f);
  img.onload=function(){
   var k=Math.min(1,1100/Math.max(img.width,img.height));
   var c=document.createElement('canvas');c.width=Math.max(1,Math.round(img.width*k));c.height=Math.max(1,Math.round(img.height*k));
   var x=c.getContext('2d');x.fillStyle='#fff';x.fillRect(0,0,c.width,c.height);x.drawImage(img,0,0,c.width,c.height);
   URL.revokeObjectURL(url);ok(c.toDataURL('image/jpeg',0.82));
  };
  img.onerror=function(){var e=new Error('bad_image');e.code='bad_image';no(e)};
  img.src=url;
 });
}
function pickImg(inp){
 var f=inp.files[0];if(!f)return Promise.resolve();
 return fileToJpeg(f).then(function(d){pend=d;inp.value='';$('#pprev').innerHTML='<div class="prev"><img src="'+pend+'"><button onclick="pend=null;$(\'#pprev\').innerHTML=\'\'">✕</button></div>'});
}
function openImg(src){closeModal();var d=document.createElement('div');d.id='modal';d.className='ov';d.innerHTML='<img src="'+esc(src)+'" style="max-width:100%;max-height:92vh;border-radius:12px">';d.onclick=closeModal;document.body.appendChild(d)}
function fmtText(s){return esc(s).replace(/(^|[\s(])#([\p{L}\p{N}_]{2,30})/gu,function(m,a,b){return a+'<a class="tag" href="#/search/'+encodeURIComponent('#'+b.toLowerCase())+'">#'+b+'</a>'})}
async function doPost(){
 var text=$('#ptext').value.trim();if(!text&&!pend)return;
 await api('POST','/api/posts',{text:text,img:pend});route();
}
function postHtml(p){
 var a='<button class="lk'+(p.liked?' on':'')+'" id="lk-'+p.id+'" onclick="'+C('like',p.id)+'">'+(p.liked?'❤️':'🤍')+' '+p.likes+'</button>'
 +'<button class="lk" onclick="'+C('toggleCm',p.id)+'">💬 <span id="cc-'+p.id+'">'+p.comments+'</span></button><span class="sp"></span>';
 if(p.mine)a+='<button class="lk" title="'+t('del')+'" onclick="'+C('delPost',p.id)+'">🗑</button>';
 else a+='<button class="lk" title="'+t('report')+'" onclick="reportDlg(\''+p.id+'\',\'\')">🚩</button>';
 if(ME.admin)a+='<button class="lk" title="'+(p.hidden?t('unhide'):t('hide'))+'" onclick="'+C('adminHide',p.id,'',!p.hidden)+'">'+(p.hidden?'👁':'🙈')+'</button>';
 return '<div class="card post'+(p.hidden?' hid':'')+'" id="post-'+p.id+'"><div class="hd"><a href="#/u/'+p.uid+'">'+av(p,'')+'</a><div style="flex:1"><a class="nm" href="#/u/'+p.uid+'">'+esc(p.name)+'</a> <span class="chip">'+esc(p.cls)+'</span>'+adminChip(p)+(p.hidden?' <span class="chip p">'+t('hidden_chip')+'</span>':'')+'<div class="mute">'+ft(p.ts)+'</div></div></div>'
 +(p.text?'<p>'+fmtText(p.text)+'</p>':'')+(p.img?'<img loading="lazy" src="/uploads/'+esc(p.img)+'">':'')
 +'<div class="acts">'+a+'</div><div class="cms" id="cm-'+p.id+'"></div></div>';
}
async function like(id){
 var r=await api('POST','/api/posts/'+id+'/like',{});var b=$('#lk-'+id);
 if(b){b.className='lk'+(r.post.liked?' on':'');b.innerHTML=(r.post.liked?'❤️':'🤍')+' '+r.post.likes}
}
async function delPost(id){if(!confirm(t('confirm_del')))return;await api('DELETE','/api/posts/'+id);route()}
function cmHtml(pid,c){
 var a='';
 if(c.mine||ME.admin)a+='<button class="lk" title="'+t('del')+'" onclick="'+C('delCm',pid,c.id)+'">🗑</button>';
 if(!c.mine)a+='<button class="lk" title="'+t('report')+'" onclick="reportDlg(\''+pid+'\',\''+c.id+'\')">🚩</button>';
 if(ME.admin)a+='<button class="lk" onclick="'+C('adminHide',pid,c.id,!c.hidden)+'">'+(c.hidden?'👁':'🙈')+'</button>';
 return '<div class="cm'+(c.hidden?' hid':'')+'"><a href="#/u/'+c.uid+'">'+av(c,'sm')+'</a><div class="cb"><a href="#/u/'+c.uid+'"><b>'+esc(nm(c))+'</b></a>'+adminChip(c)+' <span class="mute">'+ft(c.ts)+'</span>'+(c.hidden?' <span class="chip p">'+t('hidden_chip')+'</span>':'')+'<div class="ct">'+esc(c.text)+'</div></div><div class="ca">'+a+'</div></div>';
}
function renderCm(id,r){
 var box=$('#cm-'+id);if(!box)return;
 box.innerHTML=(r.comments.length?r.comments.map(function(c){return cmHtml(id,c)}).join(''):'<div class="mute" style="padding:4px 0">'+t('no_comments')+'</div>')
 +'<form class="cform" onsubmit="return addCm(event,\''+id+'\')"><input maxlength="300" id="ci-'+id+'" autocomplete="off" placeholder="'+t('comment_ph')+'"><button class="btn sm">➤</button></form>';
 var n=$('#cc-'+id);if(n)n.textContent=r.post.comments;
}
async function toggleCm(id,force){
 var box=$('#cm-'+id);if(!box)return;
 if(!force&&box.style.display==='block'){box.style.display='none';return}
 var r=await api('GET','/api/posts/'+id);renderCm(id,r);box.style.display='block';
}
function addCm(e,pid){
 e.preventDefault();var i=$('#ci-'+pid),tx=i.value.trim();if(!tx)return false;i.value='';
 run(async function(){var r=await api('POST','/api/posts/'+pid+'/comments',{text:tx});renderCm(pid,r);var n=$('#ci-'+pid);if(n)n.focus()});
 return false;
}
async function delCm(pid,cid){await api('DELETE','/api/posts/'+pid+'/comments/'+cid);return toggleCm(pid,true)}
async function adminHide(post,comment,hide){
 await api('POST','/api/admin/hide',{post:post,comment:comment||null,hide:hide});
 if(comment)return toggleCm(post,true);
 route();
}
function reportDlg(post,comment){
 var opts=[['spam','spam'],['bullying','bullying'],['inap','inappropriate'],['other','other']].map(function(r){return '<option value="'+r[1]+'">'+t('reason_'+r[0])+'</option>'}).join('');
 modal('🚩 '+t('report'),'<label class="f">'+t('reason')+'</label><select id="m_reason">'+opts+'</select><label class="f">'+t('note')+'</label><textarea id="m_note" maxlength="200"></textarea>',async function(){
  await api('POST','/api/report',{post:post,comment:comment||null,reason:$('#m_reason').value,note:$('#m_note').value});toast(t('reported'));
 },t('send'));
}
async function vFeed(){
 main('<h2>'+t('feed_title')+'</h2><form class="row" style="margin-bottom:12px" onsubmit="return goSearch(event)"><input id="sq" style="flex:1" placeholder="'+t('search_ph')+'"><button class="btn">🔍</button></form><div id="trend"></div>'+composer()+'<div id="plist"></div>');
 var r=await api('GET','/api/feed');
 $('#plist').innerHTML=r.posts.length?r.posts.map(postHtml).join(''):'<div class="empty">'+t('empty_feed')+'</div>';
 run(loadTrend);
}
function tagChip(x){return '<a class="chip" href="#/search/'+encodeURIComponent(x.tag)+'">'+esc(x.tag)+' · '+x.n+'</a> '}
async function loadTrend(){var r=await api('GET','/api/tags');var el=$('#trend');if(el&&r.tags.length)el.innerHTML='<div class="tops" style="margin-bottom:12px"><span class="mute">'+t('trending')+':</span> '+r.tags.map(tagChip).join('')+'</div>'}
function goSearch(e){e.preventDefault();var v=$('#sq').value.trim();if(!v)return false;var h='#/search/'+encodeURIComponent(v);if(location.hash===h)route();else location.hash=h;return false}
async function vSearch(q){
 try{q=decodeURIComponent(q||'')}catch(e){q=''}
 main('<h2>🔍 '+t('search_title')+'</h2><form class="row" style="margin-bottom:12px" onsubmit="return goSearch(event)"><input id="sq" style="flex:1" value="'+esc(q)+'" placeholder="'+t('search_ph')+'"><button class="btn">🔍</button></form><div id="sr"></div>');
 if(!q){var tg=await api('GET','/api/tags');$('#sr').innerHTML=tg.tags.length?'<div class="tops"><span class="mute">'+t('trending')+':</span> '+tg.tags.map(tagChip).join('')+'</div>':'';return}
 var r=await api('GET','/api/search?q='+encodeURIComponent(q));
 $('#sr').innerHTML=(r.users.length?'<h3>'+t('people_res')+'</h3>'+r.users.map(function(u){return pRow(u,'')}).join(''):'')+(r.posts.length?'<h3>'+t('posts_res')+'</h3>'+r.posts.map(postHtml).join(''):'')+(!r.users.length&&!r.posts.length?'<div class="empty">'+t('no_results')+'</div>':'');
}
async function vPost(id){
 var r=await api('GET','/api/posts/'+id);
 main('<a href="#/feed" class="btn soft sm">←</a><div style="height:10px"></div>'+postHtml(r.post));
 await toggleCm(id,true);
}

// ---------- profile ----------
function starsRow(uid,s,r,self){
 var h='<div class="rr" id="rr-'+s+'"><div><b>'+sn(s)+'</b></div><div class="bw"><div class="bar"><i style="width:'+(r.avg/5*100)+'%"></i></div><div class="avg">'+(r.count?'★ '+r.avg.toFixed(1)+' · '+r.count+' '+t('votes'):t('no_rate'))+'</div></div>';
 if(self)return h+'<div></div></div>';
 h+='<div>';for(var i=1;i<=5;i++)h+='<span class="st'+(i<=r.mine?' on':'')+'" onclick="run(function(){return rate(\''+uid+'\',\''+s+'\','+i+','+r.mine+')})">★</span>';
 return h+'</div></div>';
}
async function rate(uid,s,v,cur){
 var r=await api('POST','/api/rate',{target:uid,subject:s,value:v===cur?0:v});
 var el=$('#rr-'+s);if(el)el.outerHTML=starsRow(uid,s,r.row,false);
}
function relBtns(d){
 var u=d.user,h='';
 if(d.rel==='self')return '<button class="btn soft" onclick="editing=true;route()">✏️ '+t('edit')+'</button>';
 if(d.canChat)h+='<a class="btn" href="#/chat/u/'+u.id+'">💬 '+t('write')+'</a> ';
 var f=function(m,txt,cls){return '<button class="btn '+cls+'" onclick="'+C('fr',m,u.id)+'">'+txt+'</button> '};
 if(d.rel==='none')h+=f('POST','➕ '+t('add_friend'),'soft');
 if(d.rel==='outgoing')h+='<span class="chip y">'+t('sent')+'</span> '+f('DELETE',t('cancel_req'),'soft sm');
 if(d.rel==='incoming')h+=f('POST','✔ '+t('accept'),'')+f('DELETE',t('decline'),'soft');
 if(d.rel==='friend')h+=f('DELETE',t('remove'),'soft sm');
 if(ME.admin&&!u.admin)h+=d.banned?'<button class="btn pink sm" onclick="'+C('unban',u.id)+'">'+t('unban')+'</button>':'<button class="btn pink sm" onclick="banDlg(\''+u.id+'\')">🚫 '+t('ban')+'</button>';
 return h;
}
async function fr(m,id){await api(m,'/api/friends/'+id);route();run(badges)}
function banDlg(uid){
 modal('🚫 '+t('ban_title'),'<label class="f">'+t('ban_days')+'</label><select id="m_days"><option value="1">'+t('days_1')+'</option><option value="3">'+t('days_3')+'</option><option value="7" selected>'+t('days_7')+'</option><option value="30">'+t('days_30')+'</option><option value="0">'+t('perm')+'</option></select><label class="f">'+t('ban_reason')+'</label><textarea id="m_reason" maxlength="200"></textarea>',async function(){
  await api('POST','/api/admin/ban',{uid:uid,days:+$('#m_days').value,reason:$('#m_reason').value});route();
 },t('ban'));
}
async function unban(uid){await api('POST','/api/admin/unban',{uid:uid});route()}
function editForm(){
 var u=ME,sel=function(i){return '<select id="e_top'+i+'"><option value="">'+t('none')+'</option>'+S.map(function(s){return '<option value="'+s+'"'+(u.top[i]===s?' selected':'')+'>'+sn(s)+'</option>'}).join('')+'</select>'};
 return '<div class="card"><h3>✏️ '+t('edit')+'</h3><div class="grid2"><div><label class="f">'+t('first')+'</label><input id="e_first" maxlength="30" value="'+esc(u.first)+'"></div><div><label class="f">'+t('last')+'</label><input id="e_last" maxlength="30" value="'+esc(u.last)+'"></div></div>'
 +'<label class="f">'+t('cls')+'</label><input id="e_cls" maxlength="6" value="'+esc(u.cls)+'">'
 +'<label class="f">'+t('about')+'</label><textarea id="e_bio" maxlength="500" placeholder="'+t('bio_ph')+'">'+esc(u.bio)+'</textarea>'
 +'<label class="f">'+t('dream')+'</label><input id="e_dream" maxlength="80" value="'+esc(u.dream)+'">'
 +'<label class="f">'+t('goal')+'</label><input id="e_goal" maxlength="100" value="'+esc(u.goal)+'">'
 +'<label class="f">'+t('top3')+'</label><div class="grid2">'+sel(0)+sel(1)+'</div><div style="margin-top:10px">'+sel(2)+'</div>'
 +'<label class="f">'+t('color')+'</label><div id="e_cols">'+COLORS.map(function(c){return '<span class="sw'+(c===u.color?' on':'')+'" data-c="'+c+'" style="background:'+c+'" onclick="pickColor(this)"></span>'}).join('')+'</div>'
 +'<div class="row" style="margin-top:16px"><button class="btn" onclick="run(saveProfile)">'+t('save')+'</button><button class="btn soft" onclick="editing=false;route()">'+t('cancel')+'</button></div></div>';
}
function pickColor(el){document.querySelectorAll('#e_cols .sw').forEach(function(x){x.className='sw'});el.className='sw on'}
async function saveProfile(){
 var top=[0,1,2].map(function(i){return $('#e_top'+i).value}).filter(Boolean);
 var c=document.querySelector('#e_cols .on');
 var r=await api('PUT','/api/me',{first:$('#e_first').value,last:$('#e_last').value,cls:$('#e_cls').value,bio:$('#e_bio').value,dream:$('#e_dream').value,goal:$('#e_goal').value,top:top,color:c?c.getAttribute('data-c'):ME.color});
 ME=r.me;editing=false;route();
}
async function vProfile(id){
 var d=await api('GET','/api/user/'+id),u=d.user,self=d.rel==='self';
 if(self)ME=u;
 var medals=['🥇','🥈','🥉'];
 var facts='';
 if(u.bio)facts+='<div class="fact"><small>'+t('about')+'</small>'+esc(u.bio).replace(/\n/g,'<br>')+'</div>';
 if(u.dream)facts+='<div class="fact"><small>'+t('dream')+'</small>'+esc(u.dream)+'</div>';
 if(u.goal)facts+='<div class="fact"><small>'+t('goal')+'</small>'+esc(u.goal)+'</div>';
 if(u.top.length)facts+='<div class="fact"><small>'+t('top3')+'</small><div class="tops">'+u.top.map(function(s,i){return '<span class="chip '+['p','m','y'][i]+'">'+medals[i]+' '+sn(s)+'</span>'}).join('')+'</div></div>';
 if(d.clubs.length)facts+='<div class="fact"><small>'+t('n_clubs')+'</small><div class="tops">'+d.clubs.map(function(c){return '<a class="chip" href="#/club/'+c.id+'">'+esc(c.emoji)+' '+esc(c.name)+'</a>'}).join('')+'</div></div>';
 var aw=d.awards.map(function(a){return '<span class="award">🏆 '+(a.school?fmt('best_school',{s:t('s_'+a.subject)}):fmt('best_class',{s:t('s_'+a.subject),c:esc(u.cls)}))+'</span>'}).join('');
 var gr=null;
 if((ME.admin||ME.teacher)&&!self&&!u.admin&&!u.teacher){try{gr=await api('GET','/api/grades/user/'+u.id)}catch(e){}}
 if(u.teacher&&u.subjects.length)facts+='<div class="fact"><small>'+t('teaches')+'</small><div class="tops">'+u.subjects.map(function(x){return '<span class="chip y">'+sn(x)+'</span>'}).join('')+'</div></div>';
 var rows=S.map(function(s){return starsRow(u.id,s,d.ratings[s],self)}).join('');
 var earned=d.badges.filter(function(b){return b.have}).length;
 var bg=d.badges.map(function(b){return '<div class="bc'+(b.have?'':' lock')+'"><div class="be">'+BE[b.id]+'</div><b>'+t('b_'+b.id)+'</b><small>'+(b.have?t('earned'):t('bd_'+b.id)+' · '+b.progress+'/'+b.goal)+'</small></div>'}).join('');
 main((self&&editing?editForm():'<div class="card hero">'+av(u,'lg')+'<h2>'+esc(nm(u))+'</h2><div class="mute">@'+esc(u.username)+'</div><div style="margin:8px 0"><span class="chip">'+t('cls')+' '+esc(u.cls)+'</span> <span class="chip m">'+d.friendsCount+' '+t('friends_n')+'</span>'+adminChip(u)+(d.banned?' <span class="chip p">🚫 '+t('banned_chip')+'</span>':'')+'</div>'+(aw?'<div style="margin:6px 0">'+aw+'</div>':'')+'<div class="row" style="justify-content:center">'+relBtns(d)+'</div><div class="facts">'+facts+'</div></div>')
 +(gr?profGrades(gr):'')
 +(u.admin||u.teacher?'':'<div class="card"><h3>⭐ '+t('ratings')+'</h3><div class="mute" style="margin-bottom:6px">'+(self?t('rate_self'):t('rate_hint'))+'</div>'+rows+'</div>')
 +'<div class="card"><h3>🏅 '+t('badges')+' ('+earned+'/'+d.badges.length+')</h3><div class="bgrid">'+bg+'</div></div>'
 +'<h2>'+t('posts')+'</h2>'+(self?composer():'')+(d.posts.length?d.posts.map(postHtml).join(''):'<div class="empty">'+t('no_posts')+'</div>'));
}

// ---------- people & friends ----------
function pTabs(a){return '<div class="tabs"><a class="tab'+(a==='people'?' on':'')+'" href="#/people">🔎 '+t('tab_all')+'</a><a class="tab'+(a==='friends'?' on':'')+'" href="#/friends">🤝 '+t('n_friends')+'</a></div>'}
function pRow(u,extra){return '<div class="card person"><a href="#/u/'+u.id+'">'+av(u,'')+'</a><a class="info" href="#/u/'+u.id+'"><b>'+esc(nm(u))+adminChip(u)+'</b><span class="mute">@'+esc(u.username)+'</span></a><span class="chip">'+esc(u.cls)+'</span>'+(extra||'')+'</div>'}
function psearch(){clearTimeout(pt);pt=setTimeout(function(){run(loadPeople)},250)}
async function loadPeople(){
 var r=await api('GET','/api/users?q='+encodeURIComponent($('#pq').value.trim())+($('#pm').checked?'&mine=1':''));
 $('#pl').innerHTML=r.users.length?r.users.map(function(u){return pRow(u,u.rel==='friend'?'<span class="chip m">🤝</span>':'')}).join(''):'<div class="empty">'+t('p_none')+'</div>';
}
async function vPeople(){
 main('<h2>🔎 '+t('n_people')+'</h2>'+pTabs('people')+'<div class="card"><input id="pq" placeholder="'+t('p_search')+'" oninput="psearch()"><label class="row" style="margin-top:10px;cursor:pointer"><input type="checkbox" id="pm" style="width:auto" onchange="psearch()"> '+t('p_mine')+' ('+esc(ME.cls)+')</label></div><div id="pl"></div>');
 await loadPeople();
}
async function vFriends(){
 var r=await api('GET','/api/friends');
 var btn=function(m,id,txt,cls){return '<button class="btn sm '+cls+'" onclick="'+C('fr',m,id)+'">'+txt+'</button>'};
 var h='<h2>🤝 '+t('n_friends')+'</h2>'+pTabs('friends');
 if(r.incoming.length)h+='<h3>'+t('f_in')+'</h3>'+r.incoming.map(function(u){return pRow(u,btn('POST',u.id,'✔ '+t('accept'),'')+' '+btn('DELETE',u.id,t('decline'),'soft'))}).join('');
 h+='<h3>'+t('f_my')+' ('+r.friends.length+')</h3>'+(r.friends.length?r.friends.map(function(u){return pRow(u,'<a class="btn sm" href="#/chat/u/'+u.id+'">💬</a>')}).join(''):'<div class="empty">'+t('f_none')+'</div>');
 if(r.outgoing.length)h+='<h3>'+t('f_out')+'</h3>'+r.outgoing.map(function(u){return pRow(u,btn('DELETE',u.id,t('cancel_req'),'soft'))}).join('');
 main(h);
}

// ---------- chats ----------
async function vChats(){
 var r=await api('GET','/api/chats');
 var row=function(href,avh,title,sub,unread){return '<a class="card person" href="'+href+'">'+avh+'<div class="info"><b>'+title+'</b><span class="mute" style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">'+sub+'</span></div>'+(unread?'<span class="dot">'+unread+'</span>':'')+'</a>'};
 var sub=function(c){return c.lastMsg?(c.lastMsg.mine?t('you')+': ':'')+esc(c.lastMsg.text):'…'};
 var h='<h2>💬 '+t('n_chats')+'</h2>'+row('#/chat/class','<span class="av" style="background:var(--mint)">👥</span>',t('c_class')+' '+esc(r.cls),sub(r.classRoom),r.classRoom.unread);
 if(r.clubs.length)h+='<h3 style="margin-top:18px">'+t('c_clubs')+'</h3>'+r.clubs.map(function(c){return row('#/chat/club/'+c.id,'<span class="av em">'+esc(c.emoji)+'</span>',esc(c.name),sub(c),c.unread)}).join('');
 h+='<h3 style="margin-top:18px">'+t('c_people')+'</h3>';
 h+=r.contacts.length?r.contacts.map(function(c){return row('#/chat/u/'+c.id,av(c,''),esc(nm(c))+' <span class="chip">'+esc(c.cls)+'</span>'+adminChip(c),sub(c),c.unread)}).join(''):'<div class="empty">'+t('c_none')+'</div>';
 main(h);
}
function addMsgs(list,spec,first){
 var box=$('#msgs');if(!box)return;
 var near=first||box.scrollHeight-box.scrollTop-box.clientHeight<90,add='';
 var grp=spec==='class'||spec.indexOf('club/')===0;
 list.forEach(function(m){
  if(m.id<=chatLast)return;chatLast=m.id;var mine=m.uid===ME.id;
  var body=m.hidden?'<p class="mute">'+t('msg_removed')+'</p>':(m.text?'<p>'+esc(m.text)+'</p>':'')+(m.img?'<img class="mi" src="/uploads/'+esc(m.img)+'" onclick="openImg(this.src)">':'');
  add+='<div class="m'+(mine?' me':'')+'">'+(grp&&!mine?'<small>'+esc(m.name)+'</small>':'')+body+'<time>'+hm(m.ts)+(!mine&&!m.hidden?'<a class="rf" title="'+t('report')+'" onclick="reportMsg(\''+spec+'\','+m.id+')">🚩</a>':'')+'</time></div>';
 });
 if(!add)return;
 var em=$('#mempty');if(em)em.remove();
 box.insertAdjacentHTML('beforeend',add);
 if(near)box.scrollTop=box.scrollHeight;
}
function reportMsg(spec,id){
 var opts=[['spam','spam'],['bullying','bullying'],['inap','inappropriate'],['other','other']].map(function(r){return '<option value="'+r[1]+'">'+t('reason_'+r[0])+'</option>'}).join('');
 modal('🚩 '+t('report'),'<label class="f">'+t('reason')+'</label><select id="m_reason">'+opts+'</select><label class="f">'+t('note')+'</label><textarea id="m_note" maxlength="200"></textarea>',async function(){
  await api('POST','/api/report',{room:spec,msg:id,reason:$('#m_reason').value,note:$('#m_note').value});toast(t('reported'));
 },t('send'));
}
async function vChat(spec){
 var r=await api('GET','/api/chat/'+spec);chatLast=0;chatImg=null;curRoom=r.room;curSpec=spec;
 var title=spec==='class'?'👥 '+t('class_chat')+' '+esc(r.cls):r.club?'<a href="#/club/'+r.club.id+'">'+esc(r.club.emoji)+' '+esc(r.club.name)+'</a>':'<a href="#/u/'+r.peer.id+'" style="display:flex;align-items:center;gap:8px">'+av(r.peer,'sm')+esc(nm(r.peer))+'</a>';
 main('<div class="chat"><div class="chead"><a href="#/chats" class="btn soft sm">←</a><b>'+title+'</b></div><div id="msgs" class="msgs"><div class="empty" id="mempty">'+t('no_msgs')+'</div></div><div id="cprev"></div><form class="cform" onsubmit="return sendMsg(event,\''+spec+'\')"><label class="btn soft" title="'+t('attach')+'" style="padding:9px 14px">📷<input type="file" accept="image/*" hidden onchange="run(function(){return pickChatImg(this)}.bind(this))"></label><input id="mtext" maxlength="1000" autocomplete="off" placeholder="'+t('msg_ph')+'"><button class="btn">➤</button></form></div>');
 addMsgs(r.msgs,spec,true);
 run(badges);
 lastPoll=Date.now();
 poll=setInterval(function(){
  if(wsOpen&&Date.now()-lastPoll<20000)return;
  lastPoll=Date.now();
  run(async function(){var x=await api('GET','/api/chat/'+spec+'?after='+chatLast);addMsgs(x.msgs,spec,false);if(x.msgs.length)badges()});
 },2500);
}
async function pickChatImg(inp){
 var f=inp.files[0];if(!f)return;
 chatImg=await fileToJpeg(f);inp.value='';
 $('#cprev').innerHTML='<div class="prev"><img src="'+chatImg+'" style="max-height:90px"><button onclick="chatImg=null;$(\'#cprev\').innerHTML=\'\'">✕</button></div>';
}
function sendMsg(e,spec){
 e.preventDefault();
 var inp=$('#mtext'),text=inp.value.trim(),img=chatImg;if(!text&&!img)return false;
 inp.value='';chatImg=null;$('#cprev').innerHTML='';
 run(async function(){var r=await api('POST','/api/chat/'+spec,{text:text,img:img});addMsgs([r.msg],spec,true)});
 return false;
}

// ---------- realtime (WebSocket) ----------
function wsStop(){wsOff=true;wsOpen=false;if(ws){try{ws.close()}catch(e){}ws=null}}
function wsConnect(){
 if(wsOff||ws||!window.WebSocket)return;
 var me;try{me=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws')}catch(e){return}
 ws=me;
 me.onopen=function(){wsOpen=true;wsTry=0;me.send(JSON.stringify({t:'vis',v:!document.hidden}))};
 me.onmessage=function(e){var m;try{m=JSON.parse(e.data)}catch(x){return}onWs(m)};
 me.onclose=function(){if(ws===me){ws=null;wsOpen=false}if(!wsOff)setTimeout(wsConnect,Math.min(30000,1000*Math.pow(2,wsTry++)))};
}
document.addEventListener('visibilitychange',function(){if(ws&&wsOpen){try{ws.send(JSON.stringify({t:'vis',v:!document.hidden}))}catch(e){}}});
function onWs(m){
 if(m.t==='ping'){run(badges);return}
 if(m.t==='chat'){
  if(m.room===curRoom&&curSpec){addMsgs([m.msg],curSpec,false);run(function(){return api('GET','/api/chat/'+curSpec+'?after='+chatLast).then(badges)})}
  else{run(badges);if(location.hash==='#/chats')route()}
 }
}

// ---------- notifications ----------
function ntInfo(n){
 var nn=n.from?'<b>'+esc(n.from.name)+'</b>':'';
 var o={n:nn,t:esc(n.text),b:'<b>'+esc(t('b_'+n.badge))+'</b>',k:'<b>'+esc(n.task)+'</b>',c:'<b>'+esc(n.clubName)+'</b>',p:n.pts,s:n.subj?esc(t('s_'+n.subj)):'',v:n.v};
 var m={like:['❤️','#/post/'+n.post],comment:['💬','#/post/'+n.post],friend_req:['🤝','#/friends'],friend_acc:['✅','#/u/'+(n.from?n.from.id:'')],badge:['🏅','#/me'],hidden:['🙈','#/me'],club_sub:['📨','#/club/'+n.club],club_ok:['✅','#/club/'+n.club],club_no:['❌','#/club/'+n.club],club_task:['🎯','#/club/'+n.club],grade:['🎓','#/grades'],hw:['📚','#/grades'],final:['🎓','#/grades']}[n.type]||['🔔','#/feed'];
 return {ic:m[0],href:m[1],txt:fmt('nt_'+(n.type==='final'&&!n.v?'final0':n.type),o)};
}
async function vNotifs(){
 var r=await api('GET','/api/notifs');
 main('<h2>🔔 '+t('n_notifs')+'</h2><div class="card" id="appcard"></div>'+(r.notifs.length?r.notifs.map(function(n){var i=ntInfo(n);return '<a class="card nt'+(n.read?'':' un')+'" href="'+i.href+'"><span class="ic">'+i.ic+'</span><div style="flex:1"><div>'+i.txt+'</div><div class="mute">'+ft(n.ts)+'</div></div></a>'}).join(''):'<div class="empty">'+t('no_notifs')+'</div>'));
 run(renderAppCard);
 if(r.notifs.some(function(n){return !n.read})){await api('POST','/api/notifs/read',{});badges()}
}
window.addEventListener('beforeinstallprompt',function(e){e.preventDefault();deferredInstall=e;if($('#appcard'))run(renderAppCard)});
function b64u2buf(s){s=s.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-s.length%4)%4);var b=atob(s),a=new Uint8Array(b.length);for(var i=0;i<b.length;i++)a[i]=b.charCodeAt(i);return a}
function pushOk(){return 'serviceWorker' in navigator&&'PushManager' in window&&'Notification' in window}
async function renderAppCard(){
 var el=$('#appcard');if(!el)return;
 var standalone=(window.matchMedia&&window.matchMedia('(display-mode: standalone)').matches)||navigator.standalone;
 var ios=/iphone|ipad|ipod/i.test(navigator.userAgent);
 var h='<h3>📲 '+t('app')+'</h3>';
 if(standalone)h+='<div class="mute">'+t('installed')+'</div>';
 else if(deferredInstall)h+='<button class="btn sm" onclick="run(doInstall)">⬇️ '+t('install')+'</button>';
 else if(ios)h+='<div class="mute">'+t('ios_hint')+'</div>';
 h+='<div style="height:8px"></div>';
 if(!pushOk())h+='<div class="mute">'+t('push_unsup')+'</div>';
 else if(Notification.permission==='denied')h+='<div class="mute">'+t('push_denied')+'</div>';
 else{
  var reg=await navigator.serviceWorker.ready,sub=await reg.pushManager.getSubscription();
  h+=sub&&Notification.permission==='granted'?'<span class="chip m">'+t('push_on')+'</span> <button class="btn soft sm" onclick="'+C('pushOff')+'">'+t('push_off')+'</button>':'<button class="btn sm" onclick="'+C('pushOn')+'">🔔 '+t('push_enable')+'</button>';
 }
 el.innerHTML=h;
}
async function doInstall(){if(!deferredInstall)return;deferredInstall.prompt();try{await deferredInstall.userChoice}catch(e){}deferredInstall=null;renderAppCard()}
async function pushOn(){
 var reg=await navigator.serviceWorker.ready,perm=await Notification.requestPermission();
 if(perm!=='granted'){renderAppCard();return}
 var k=(await api('GET','/api/push/key')).key;
 var sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:b64u2buf(k)});
 await api('POST','/api/push/subscribe',{sub:sub.toJSON(),lang:lang});
 renderAppCard();
}
async function pushOff(){
 var reg=await navigator.serviceWorker.ready,sub=await reg.pushManager.getSubscription();
 if(sub){await api('POST','/api/push/unsubscribe',{endpoint:sub.endpoint});await sub.unsubscribe()}
 renderAppCard();
}
async function syncPush(){
 try{
  if(!pushOk()||Notification.permission!=='granted')return;
  var reg=await navigator.serviceWorker.ready,sub=await reg.pushManager.getSubscription();
  if(sub)await api('POST','/api/push/subscribe',{sub:sub.toJSON(),lang:lang});
 }catch(e){}
}

// ---------- rankings ----------
async function vRank(){
 if(!rk.scope)rk.scope=ME.admin?'school':'class';
 var tabs=['subject','clubs','activity'].map(function(k){return '<a href="#" class="tab'+(rk.type===k?' on':'')+'" onclick="rk.type=\''+k+'\';route();return false">'+t('r_'+k)+'</a>'}).join('');
 var ctl='';
 if(rk.type==='subject')ctl+='<select style="margin-bottom:10px" onchange="rk.subject=this.value;route()">'+S.map(function(s){return '<option value="'+s+'"'+(rk.subject===s?' selected':'')+'>'+sn(s)+'</option>'}).join('')+'</select>';
 if(rk.type!=='clubs')ctl+='<div class="tabs">'+['class','school'].map(function(k){return '<a href="#" class="tab'+(rk.scope===k?' on':'')+'" onclick="rk.scope=\''+k+'\';route();return false">'+t('sc_'+k)+'</a>'}).join('')+'</div>';
 var r=await api('GET','/api/rank?type='+rk.type+'&subject='+rk.subject+'&scope='+rk.scope);
 var med=function(n){return n<4?['🥇','🥈','🥉'][n-1]:n};
 var rows=r.rows.map(function(x){
  if(rk.type==='clubs')return '<a class="rk" href="#/club/'+x.id+'"><span class="n">'+med(x.rank)+'</span><span class="av sm em">'+esc(x.emoji)+'</span><div style="flex:1"><b>'+esc(x.name)+'</b><div class="mute">'+x.members+' '+t('members').toLowerCase()+'</div></div><span class="v">'+x.total+' '+t('pts')+'</span></a>';
  return '<a class="rk" href="#/u/'+x.user.id+'"><span class="n">'+med(x.rank)+'</span>'+av(x.user,'sm')+'<div style="flex:1"><b>'+esc(nm(x.user))+'</b> <span class="chip">'+esc(x.user.cls)+'</span></div><span class="v">'+(rk.type==='subject'?'★ '+x.avg.toFixed(2)+'<div class="mute">'+x.count+' '+t('votes')+'</div>':x.score+' '+t('pts')+'<div class="mute">🏅 '+x.badges+'</div>')+'</span></a>';
 }).join('');
 main('<h2>🏆 '+t('rankings')+'</h2><div class="tabs">'+tabs+'</div>'+ctl+'<div class="card">'+(rows||'<div class="empty">'+t('no_rank')+'</div>')+'</div>'+(rk.type==='subject'?'<div class="mute" style="text-align:center">'+fmt('r_min',{n:r.min})+'</div>':''));
}

// ---------- clubs ----------
var clq='';
function clubRow(c){
 return '<div class="card person"><a href="#/club/'+c.id+'"><span class="av em">'+esc(c.emoji)+'</span></a><a class="info" href="#/club/'+c.id+'"><b>'+esc(c.name)+'</b><span class="mute" style="display:block">'+esc(c.desc||'')+'</span><span class="chip m">'+c.members+' 👥</span> <span class="chip y">'+c.total+' '+t('pts')+'</span></a>'
 +(c.role?'<a class="btn soft sm" href="#/club/'+c.id+'">'+t('open')+'</a>':'<button class="btn sm" onclick="'+C('joinClub',c.id,true)+'">'+t('join')+'</button>')+'</div>';
}
async function loadClubs(){
 var r=await api('GET','/api/clubs?q='+encodeURIComponent(clq));
 $('#cl').innerHTML=r.clubs.length?r.clubs.map(clubRow).join(''):'<div class="empty">'+t('no_clubs')+'</div>';
}
function csearch(el){clq=el.value.trim();clearTimeout(pt);pt=setTimeout(function(){run(loadClubs)},250)}
async function vClubs(){
 cEmoji=EMS[0];
 main('<h2>🎯 '+t('clubs_title')+'</h2><div class="row" style="margin-bottom:12px"><input style="flex:1" placeholder="'+t('search_clubs')+'" value="'+esc(clq)+'" oninput="csearch(this)"><button class="btn" onclick="var f=$(\'#cnew\');f.style.display=f.style.display===\'block\'?\'none\':\'block\'">➕ '+t('new_club')+'</button></div>'
 +'<div class="card" id="cnew" style="display:none"><div class="ems" id="cems">'+EMS.map(function(e,i){return '<span class="'+(i===0?'on':'')+'" onclick="pickEm(this)">'+e+'</span>'}).join('')+'</div><label class="f">'+t('club_name')+'</label><input id="c_name" maxlength="30"><label class="f">'+t('club_desc')+'</label><textarea id="c_desc" maxlength="200"></textarea><div style="margin-top:12px"><button class="btn" onclick="run(createClub)">'+t('create')+'</button></div></div><div id="cl"></div>');
 await loadClubs();
}
function pickEm(el){document.querySelectorAll('#cems span').forEach(function(x){x.className=''});el.className='on';cEmoji=el.textContent}
async function createClub(){
 var r=await api('POST','/api/clubs',{name:$('#c_name').value,desc:$('#c_desc').value,emoji:cEmoji});
 location.hash='#/club/'+r.id;
}
async function joinClub(id){await api('POST','/api/club/'+id+'/join',{});var h='#/club/'+id;if(location.hash===h)route();else location.hash=h;run(badges)}
async function leaveClub(id){await api('POST','/api/club/'+id+'/leave',{});route()}
async function delClub(id){if(!confirm(t('confirm_delete_club')))return;await api('DELETE','/api/club/'+id);location.hash='#/clubs'}
async function vClub(id){
 var d=await api('GET','/api/club/'+id),c=d.club,medals=['🥇','🥈','🥉'];
 var btns='';
 if(d.role&&d.role!=='admin')btns+='<a class="btn" href="#/chat/club/'+c.id+'">💬 '+t('club_chat')+'</a> ';
 if(!c.role)btns+='<button class="btn" onclick="'+C('joinClub',c.id,true)+'">'+t('join')+'</button> ';
 else if(c.role!=='owner')btns+='<button class="btn soft sm" onclick="'+C('leaveClub',c.id)+'">'+t('leave')+'</button> ';
 if(d.role==='admin'&&!c.role)btns+='<a class="btn soft sm" href="#/chat/club/'+c.id+'">💬</a> ';
 if(c.role==='owner'||ME.admin)btns+='<button class="btn pink sm" onclick="'+C('delClub',c.id)+'">🗑 '+t('delete_club')+'</button>';
 var tasks=d.tasks.map(function(k){
  var st='';
  if(c.role){
   if(!k.mine||k.mine.st==='no')st='<button class="btn sm" onclick="subDlg(\''+c.id+'\',\''+k.id+'\')">📨 '+t('submit')+'</button>'+(k.mine?' <span class="chip p">'+t('st_no')+'</span>':'');
   else st='<span class="chip '+(k.mine.st==='ok'?'m':'y')+'">'+t('st_'+k.mine.st)+'</span>';
  }
  var pend='';
  if(d.mod&&k.pending.length)pend='<div class="sub"><small class="mute"><b>'+t('pending')+'</b></small>'+k.pending.map(function(s){return '<div style="margin-top:6px"><a href="#/u/'+s.uid+'"><b>'+esc(s.name)+'</b></a> <span class="mute">'+ft(s.ts)+'</span><div style="white-space:pre-wrap">'+esc(s.text)+'</div><div class="row" style="margin-top:4px"><button class="btn sm" onclick="'+C('review',c.id,k.id,s.uid,true)+'">✔ '+t('approve')+'</button><button class="btn soft sm" onclick="'+C('review',c.id,k.id,s.uid,false)+'">'+t('decline')+'</button></div></div>'}).join('')+'</div>';
  return '<div class="task"><div class="row"><b style="flex:1">'+esc(k.title)+'</b><span class="chip y">+'+k.pts+' '+t('pts')+'</span>'+(d.mod?'<button class="lk" onclick="'+C('delTask',c.id,k.id)+'">🗑</button>':'')+'</div>'+(k.desc?'<div class="mute" style="white-space:pre-wrap">'+esc(k.desc)+'</div>':'')+'<div class="row" style="margin-top:6px">'+st+'<span class="mute">'+k.done+' '+t('done_by')+'</span></div>'+pend+'</div>';
 }).join('');
 var mem=d.members.map(function(u,i){
  var ctl='';
  if(u.role!=='owner'&&u.id!==ME.id){
   if(d.role==='owner'||ME.admin)ctl+='<button class="lk" title="'+(u.role==='mod'?t('remove_mod'):t('make_mod'))+'" onclick="'+C('setRole',c.id,u.id,u.role==='mod'?'member':'mod')+'">'+(u.role==='mod'?'⬇️':'⭐')+'</button>';
   if(d.mod&&(u.role==='member'||d.role==='owner'||ME.admin))ctl+='<button class="lk" title="'+t('kick')+'" onclick="'+C('kickMember',c.id,u.id)+'">✕</button>';
  }
  return '<div class="rk"><span class="n">'+(i<3&&u.pts>0?medals[i]:i+1)+'</span><a href="#/u/'+u.id+'">'+av(u,'sm')+'</a><a href="#/u/'+u.id+'" style="flex:1"><b>'+esc(nm(u))+'</b> <span class="chip">'+esc(u.cls)+'</span>'+(u.role!=='member'?' <span class="chip p">'+t('role_'+u.role)+'</span>':'')+'</a><span class="v">'+u.pts+' '+t('pts')+'</span>'+ctl+'</div>';
 }).join('');
 var newTask=d.mod?'<details style="margin-bottom:8px"><summary class="btn soft sm" style="display:inline-flex">➕ '+t('new_task')+'</summary><div style="margin-top:8px"><label class="f">'+t('task_title')+'</label><input id="t_title" maxlength="60"><label class="f">'+t('task_desc')+'</label><textarea id="t_desc" maxlength="300"></textarea><label class="f">'+t('task_pts')+'</label><input id="t_pts" type="number" min="1" max="100" value="10"><div style="margin-top:10px"><button class="btn sm" onclick="'+C('addTask',c.id)+'">'+t('create')+'</button></div></div></details>':'';
 main('<a href="#/clubs" class="btn soft sm">←</a><div style="height:10px"></div><div class="card hero"><span class="av lg em">'+esc(c.emoji)+'</span><h2>'+esc(c.name)+'</h2><div class="mute">'+esc(c.desc||'')+'</div><div style="margin:8px 0"><span class="chip m">'+c.members+' 👥</span> <span class="chip y">'+c.total+' '+t('pts')+'</span></div><div class="row" style="justify-content:center">'+btns+'</div></div>'
 +'<div class="card"><h3>📋 '+t('tasks')+'</h3>'+newTask+(tasks||'<div class="empty">'+t('no_tasks')+'</div>')+'</div>'
 +'<div class="card"><h3>🏆 '+t('leaderboard')+'</h3>'+mem+'</div>');
}
function subDlg(cid,tid){
 modal('📨 '+t('submit_title'),'<textarea id="m_text" maxlength="300" placeholder="'+t('submit_ph')+'"></textarea>',async function(){
  await api('POST','/api/club/'+cid+'/tasks/'+tid+'/submit',{text:$('#m_text').value});route();
 },t('submit'));
}
async function addTask(cid){await api('POST','/api/club/'+cid+'/tasks',{title:$('#t_title').value,desc:$('#t_desc').value,pts:+$('#t_pts').value});route()}
async function delTask(cid,tid){await api('DELETE','/api/club/'+cid+'/tasks/'+tid);route()}
async function review(cid,tid,uid,ok){await api('POST','/api/club/'+cid+'/tasks/'+tid+'/review',{uid:uid,ok:ok});route()}
async function setRole(cid,uid,role){await api('POST','/api/club/'+cid+'/members/'+uid+'/role',{role:role});route()}
async function kickMember(cid,uid){if(!confirm(t('confirm_kick')))return;await api('DELETE','/api/club/'+cid+'/members/'+uid);route()}

// ---------- admin ----------
var aq='';
async function vAdmin(){
 var tabs=[['open','adm_reports'],['done','adm_handled'],['users','adm_users']].map(function(k){return '<a href="#" class="tab'+(adm.tab===k[0]?' on':'')+'" onclick="adm.tab=\''+k[0]+'\';route();return false">'+t(k[1])+'</a>'}).join('');
 if(adm.tab==='users'){
  main('<h2>🛡 '+t('n_admin')+'</h2><div class="tabs">'+tabs+'</div><div class="card"><input placeholder="'+t('p_search')+'" value="'+esc(aq)+'" oninput="aq=this.value;clearTimeout(pt);pt=setTimeout(function(){run(loadAdminUsers)},250)"></div><div id="au"></div>');
  return loadAdminUsers();
 }
 var r=await api('GET','/api/admin/reports?status='+adm.tab);
 var rs={spam:t('reason_spam'),bullying:t('reason_bullying'),inappropriate:t('reason_inap'),other:t('reason_other')};
 var h=r.reports.map(function(x){
  var acts='';
  if(!x.gone){
   if(x.status==='open'){acts+='<button class="btn sm" onclick="'+C('resolveR',x.id,'hide')+'">🙈 '+t('hide_content')+'</button> <button class="btn soft sm" onclick="'+C('resolveR',x.id,'dismiss')+'">'+t('dismiss')+'</button> ';}
   else if(x.hidden)acts+='<button class="btn soft sm" onclick="'+(x.type==='msg'?C('adminHideMsg',x.room,x.msg,false):C('adminHide',x.post,x.comment||'',false))+'">👁 '+t('restore')+'</button> ';
   if(x.author&&!x.author.admin&&!x.author.banned)acts+='<button class="btn pink sm" onclick="banDlg(\''+x.author.id+'\')">🚫 '+t('ban')+'</button> ';
   if(x.post)acts+='<a class="btn soft sm" href="#/post/'+x.post+'">'+t('open')+'</a>';
  }
  return '<div class="card"><div class="row"><span class="chip p">'+(x.type==='comment'?'💬':x.type==='msg'?'✉️':'📝')+' '+esc(rs[x.reason]||x.reason)+'</span>'+(x.status!=='open'?'<span class="chip">'+t('st_'+x.status)+'</span>':'')+'<span class="sp"></span><span class="mute">'+ft(x.ts)+'</span></div>'
  +(x.author?'<div style="margin-top:8px"><a href="#/u/'+x.author.id+'"><b>'+esc(x.author.name)+'</b></a>'+(x.author.banned?' <span class="chip p">🚫</span>':'')+'</div>':'')
  +(x.gone?'<div class="mute">'+t('gone')+'</div>':'<div class="fact" style="margin-top:6px;white-space:pre-wrap">'+esc(x.text)+(x.img?'<img style="display:block;max-width:100%;max-height:240px;border-radius:10px;margin-top:6px" src="/uploads/'+esc(x.img)+'">':'')+'</div>')
  +'<div class="mute" style="margin-top:6px">'+t('from_by')+': '+esc(x.by)+(x.note?' — “'+esc(x.note)+'”':'')+'</div><div class="row" style="margin-top:8px">'+acts+'</div></div>';
 }).join('');
 main('<h2>🛡 '+t('n_admin')+'</h2><div class="tabs">'+tabs+'</div>'+(h||'<div class="empty">'+t('no_reports')+'</div>'));
}
async function adminHideMsg(room,msg,hide){await api('POST','/api/admin/hide',{room:room,msg:msg,hide:hide});route()}
async function resolveR(id,action){await api('POST','/api/admin/reports/'+id+'/resolve',{action:action});route();run(badges)}
async function loadAdminUsers(){
 var r=await api('GET','/api/admin/users?q='+encodeURIComponent(aq.trim()));
 $('#au').innerHTML=r.users.map(function(u){
  var b=u.banned?'<span class="chip p">🚫 '+(u.banned.until?ft(u.banned.until):t('banned_perm'))+'</span>':'';
  var a=u.admin?'':(u.banned?'<button class="btn soft sm" onclick="'+C('unban',u.id)+'">'+t('unban')+'</button>':'<button class="btn pink sm" onclick="banDlg(\''+u.id+'\')">'+t('ban')+'</button>');
  var tb=u.admin?'':'<button class="btn soft sm" onclick="'+C('teacherDlg',u.id,(u.subjects||[]).join(','))+'">'+t('teacher')+(u.teacher?' ✓':'')+'</button> ';
  return pRow(u,b+tb+a);
 }).join('');
}

Object.assign(L.en,{n_grades:'Grades',n_gradebook:'Gradebook',teacher:'Teacher',teaches:'Teaches',theme:'Light / dark theme',admin_code:'Staff code (teacher or admin)',reg_subjects:'Subjects you teach (teachers)',e_pick_subject:'Pick at least one subject you teach.',
g_overall:'Overall average',g_overall_sub:'Grades: {n} · Subjects: {s}',g_none:'No grades yet. When a teacher gives you one, it will appear here.',g_none_staff:'No grades in your subjects yet.',g_aim:'Aim for',g_auto:'Auto',
g_rule:'Grade {g} means an average of {a} or more',g_need:'To reach <b>{g}</b> you need: {o}',g_or:'or',g_reached:'Goal {g} reached ✓',g_buffer:'You can get up to {k} × {v} in a row and still stay at {g}.',g_edge:'On the edge: a single {v} would pull the average below {g}.',
g_history:'History',g_anon:'Anonymous',g_visible:'Only you and your teachers can see your grades.',gb_nosubj:'No subjects are assigned to you yet. Ask the admin to assign them.',gb_note_ph:'Comment for the next grade (optional)',gb_anon:'Anonymous (hide my name from the student)',gb_filter:'Find a student…',gb_noclass:'No students in this class yet.',
g_added:'{n}: grade {v} added',undo:'Undo',g_del_confirm:'Delete this grade?',teacher_dlg:'Subjects this teacher gives grades in (leave empty to remove the teacher role).',nt_grade:'New grade in {s}: {v}'});
Object.assign(L.ru,{n_grades:'Оценки',n_gradebook:'Журнал',teacher:'Учитель',teaches:'Преподаёт',theme:'Светлая / тёмная тема',admin_code:'Код сотрудника (учитель или админ)',reg_subjects:'Какие предметы ты ведёшь (для учителей)',e_pick_subject:'Выбери хотя бы один предмет, который ты ведёшь.',
g_overall:'Общий средний балл',g_overall_sub:'Оценок: {n} · Предметов: {s}',g_none:'Пока нет оценок. Когда учитель поставит первую — она появится здесь.',g_none_staff:'В твоих предметах пока нет оценок.',g_aim:'Цель',g_auto:'Авто',
g_rule:'Оценка {g} — это средний балл от {a}',g_need:'Чтобы выйти на <b>{g}</b>, нужно получить: {o}',g_or:'или',g_reached:'Цель {g} достигнута ✓',g_buffer:'Можно получить подряд до {k} × {v} и всё равно остаться на {g}.',g_edge:'На грани: одна оценка {v} опустит средний балл ниже {g}.',
g_history:'История',g_anon:'Аноним',g_visible:'Оценки видишь только ты и твои учителя.',gb_nosubj:'Тебе пока не назначены предметы. Попроси администратора назначить их.',gb_note_ph:'Комментарий к следующей оценке (необязательно)',gb_anon:'Анонимно (скрыть моё имя от ученика)',gb_filter:'Найти ученика…',gb_noclass:'В этом классе пока нет учеников.',
g_added:'{n}: поставлена оценка {v}',undo:'Отменить',g_del_confirm:'Удалить эту оценку?',teacher_dlg:'По каким предметам учитель ставит оценки (пусто — убрать роль учителя).',nt_grade:'Новая оценка по предмету «{s}»: {v}'});
// ---------- icons, theme, menu ----------
var IC={
home:'<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
target:'<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
book:'<path d="M2 4h6a4 4 0 0 1 4 4v13a3 3 0 0 0-3-3H2z"/><path d="M22 4h-6a4 4 0 0 0-4 4v13a3 3 0 0 1 3-3h7z"/>',
chat:'<path d="M21 11.5a8.5 8.5 0 0 1-12.4 7.5L3 20.5l1.6-5A8.5 8.5 0 1 1 21 11.5z"/>',
user:'<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
search:'<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
users:'<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.3a6.5 6.5 0 0 1 3.5 5.7"/>',
bell:'<path d="M6 8a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10 21a2 2 0 0 0 4 0"/>',
trophy:'<path d="M8 4h8v5a4 4 0 0 1-8 0z"/><path d="M8 6H4v1a4 4 0 0 0 4 4M16 6h4v1a4 4 0 0 1-4 4M12 13v4M8 21h8M10 17h4"/>',
shield:'<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/>',
logout:'<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
globe:'<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
moon:'<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>'
};
function ic(n,s){s=s||20;return '<svg class="ic" viewBox="0 0 24 24" width="'+s+'" height="'+s+'" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+IC[n]+'</svg>'}
function toggleMenu(e){if(e)e.stopPropagation();var m=$('#menu');if(m)m.classList.toggle('show')}
function closeMenu(){var m=$('#menu');if(m)m.classList.remove('show')}
document.addEventListener('click',function(e){var m=$('#menu');if(m&&m.classList.contains('show')&&!m.contains(e.target))m.classList.remove('show')});
function setTheme(){
 var cur=document.documentElement.getAttribute('data-theme')||(window.matchMedia&&matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');
 var n=cur==='dark'?'light':'dark';
 document.documentElement.setAttribute('data-theme',n);
 try{localStorage.setItem('theme',n)}catch(e){}
 closeMenu();
}
function toastAct(s,label,fn){
 var el=$('#toast');if(!el){el=document.createElement('div');el.id='toast';document.body.appendChild(el)}
 el.innerHTML='<span></span><button></button>';el.firstChild.textContent=s;
 var b=el.lastChild;b.textContent=label;b.onclick=function(){el.className='';run(fn)};
 el.className='show';clearTimeout(tt);tt=setTimeout(function(){el.className=''},6000);
}

// ---------- grades ----------
function gn(x){var s=(Math.round(x*100)/100).toFixed(2);return lang==='ru'?s.replace('.',','):s}
function gp(v,c){return '<span class="gp g'+v+(c?' '+c:'')+'">'+v+'</span>'}
function gdate(ts){return new Date(ts).toLocaleDateString(lang==='ru'?'ru-RU':'en-GB',{day:'numeric',month:'short'})}
function ring(avg,rg,sz){
 var c=2*Math.PI*42,off=c*(1-Math.min(avg,5)/5);
 return '<div class="ring g'+rg+'" style="width:'+sz+'px;height:'+sz+'px"><svg viewBox="0 0 100 100"><circle class="rt" cx="50" cy="50" r="42"/><circle class="rp" cx="50" cy="50" r="42" stroke-dasharray="'+c.toFixed(1)+'" stroke-dashoffset="'+(avg?off.toFixed(1):c.toFixed(1))+'" transform="rotate(-90 50 50)"/></svg><b>'+(avg?gn(avg):'–')+'</b></div>';
}
function gLine(s){
 if(!s.n)return '';
 if(s.reached){
  var v=s.goal-1,msg='<b>'+fmt('g_reached',{g:s.goal})+'</b> ';
  if(v<1)return '<div class="gmsg ok">'+msg+'</div>';
  msg+=s.buffer>0?fmt('g_buffer',{k:Math.min(s.buffer,99),v:gp(v,'xs'),g:s.goal}):fmt('g_edge',{v:gp(v,'xs'),g:s.goal});
  return '<div class="gmsg ok">'+msg+'</div>';
 }
 var o=s.need.map(function(x){return '<b>'+x.k+' × </b>'+gp(x.v,'xs')}).join(' <span class="mute">'+t('g_or')+'</span> ');
 return '<div class="gmsg">'+fmt('g_need',{g:s.goal,o:o})+'<div class="mute" style="margin-top:4px">'+fmt('g_rule',{g:s.goal,a:gn(s.goal-0.5)})+'</div></div>';
}
function subjCard(s){
 var pills=s.grades.slice().reverse().slice(-16).map(function(g){return gp(g.v)}).join('');
 var mx=Math.max.apply(null,s.dist.concat([1]));
 var dist=s.dist.map(function(n,i){return '<div class="dc"><span>'+(n||'')+'</span><i class="g'+(i+1)+'" style="height:'+(n?Math.max(5,Math.round(n/mx*30)):2)+'px;opacity:'+(n?1:.25)+'"></i><small>'+(i+1)+'</small></div>'}).join('');
 var goals=[3,4,5].map(function(g){return '<button class="'+(!s.auto&&s.goal===g?'on':'')+'" onclick="'+C('setGoal',s.subj,g)+'">'+g+'</button>'}).join('');
 var hist=s.grades.map(function(g){return '<div class="hrow">'+gp(g.v)+'<span class="sp"><span>'+gdate(g.ts)+'</span>'+(g.note?' · '+esc(g.note):'')+'</span><span class="mute">'+(g.by?esc(g.by):t('g_anon'))+'</span></div>'}).join('');
 return '<div class="card sc" id="sc-'+s.subj+'"><div class="sch"><div class="sct"><span class="sic">'+SI[s.subj]+'</span><span>'+t('s_'+s.subj)+'</span></div><div class="sca"><b class="big">'+(s.n?gn(s.avg):'–')+'</b>'+(s.n?gp(s.rg,'lgp'):'')+'</div></div>'
 +'<div class="pills">'+pills+'</div>'+spark(s)+perRow(s)+attMsg(s)
 +'<div class="goalrow"><span class="mute">'+t('g_aim')+'</span><div class="seg"><button class="'+(s.auto?'on':'')+'" onclick="'+C('setGoal',s.subj,0)+'">'+t('g_auto')+'</button>'+goals+'</div></div>'
 +gLine(s)+'<div class="dist">'+dist+'</div>'
 +'<details class="hist"><summary>'+t('g_history')+' ('+s.n+')</summary>'+hist+'</details></div>';
}
async function setGoal(subj,goal){
 var r=await api('PUT','/api/grades/goal',{subj:subj,goal:goal});
 var el=$('#sc-'+subj);if(el)el.outerHTML=subjCard(r.row);
}
async function vGrades(){
 var d=await api('GET','/api/grades/me');
 var head=studyHead();
 if(!d.subjects.length){main(head+'<div class="card empty"><div style="font-size:40px">🎓</div><p>'+t('g_none')+'</p></div>');return}
 main(head+'<div class="card gov">'+ring(d.overall,d.overallRound,96)+'<div><div class="mute">'+t('g_overall')+'</div><div style="margin:6px 0">'+gp(d.overallRound,'lgp')+'</div><div class="mute">'+fmt('g_overall_sub',{n:d.total,s:d.subjects.length})+'</div></div></div>'
 +d.subjects.map(subjCard).join('')+'<div class="mute" style="text-align:center;margin-top:8px">'+t('g_visible')+'</div>');
}

var gb={subj:'',cls:'',anon:false,note:''};
function gbRow(r){
 var u=r.user;
 var pills=r.grades.slice().reverse().slice(-14).map(function(g){
  var tip=esc(gdate(g.ts)+' · '+(g.by||t('g_anon'))+(g.note?' · '+g.note:''));
  var cl='gp g'+g.v+(g.anon?' anon':'')+(g.can?' can':'');
  return g.can?'<button class="'+cl+'" title="'+tip+'" onclick="'+C('delGrade',g.id,u.id)+'">'+g.v+'</button>':'<span class="'+cl+'" title="'+tip+'">'+g.v+'</span>';
 }).join('');
 var q=[5,4,3,2,1].map(function(v){return '<button class="qb g'+v+'" onclick="'+C('addGrade',u.id,v)+'">'+v+'</button>'}).join('');
 return '<div class="gbr" id="gr-'+u.id+'" data-n="'+esc(nm(u).toLowerCase())+'"><div class="who">'+av(u,'sm')+'<div style="min-width:0"><b>'+esc(u.last+' '+u.first)+'</b></div></div>'
 +'<div class="pl">'+pills+'</div><div class="avgc">'+(r.n?gn(r.avg)+'<small>'+r.n+'</small>':'<small>–</small>')+'</div><div class="qbs">'+q+'</div></div>';
}
async function vGradebook(){
 var d=await api('GET','/api/gradebook?subj='+encodeURIComponent(gb.subj)+'&cls='+encodeURIComponent(gb.cls));
 gb.subj=d.subj;gb.cls=d.cls;
 var head=studyHead();
 if(!d.subjects.length){main(head+'<div class="card empty">'+t('gb_nosubj')+'</div>');return}
 var sj=d.subjects.map(function(s){return '<button class="'+(s===d.subj?'on':'')+'" onclick="gb.subj=\''+s+'\';route()">'+SI[s]+' '+t('s_'+s)+'</button>'}).join('');
 var cl=d.classes.map(function(c){return '<button class="'+(c===d.cls?'on':'')+'" onclick="gb.cls=\''+esc(c)+'\';route()">'+esc(c)+'</button>'}).join('');
 var opts='<input id="gbnote" maxlength="120" placeholder="'+t('gb_note_ph')+'" value="'+esc(gb.note)+'" oninput="gb.note=this.value">'
 +(d.admin?'<label class="row" style="margin-top:10px;cursor:pointer"><input type="checkbox" '+(gb.anon?'checked ':'')+'onchange="gb.anon=this.checked"> <span>'+t('gb_anon')+'</span></label>':'');
 main(head+'<div class="pgs"><div class="seg scroll">'+sj+'</div></div><div class="pgs"><div class="seg scroll">'+cl+'</div></div>'
 +'<div class="card">'+opts+'<input style="margin-top:10px" placeholder="'+t('gb_filter')+'" oninput="gbFilter(this.value)"></div>'
 +'<div class="card" id="gbl">'+(d.students.length?d.students.map(gbRow).join(''):'<div class="empty">'+t('gb_noclass')+'</div>')+'</div>');
}
function gbFilter(v){
 v=v.trim().toLowerCase();
 document.querySelectorAll('.gbr').forEach(function(r){r.style.display=(!v||r.getAttribute('data-n').indexOf(v)>=0)?'':'none'});
}
async function addGrade(uid,v){
 var r=await api('POST','/api/grades',{uid:uid,subj:gb.subj,v:v,note:gb.note,anon:gb.anon});
 gb.note='';var ni=$('#gbnote');if(ni)ni.value='';
 var el=$('#gr-'+uid);if(el)el.outerHTML=gbRow(r.row);
 var id=r.row.grades[0].id;
 toastAct(fmt('g_added',{v:v,n:nm(r.row.user)}),t('undo'),function(){return delGrade(id,uid,true)});
}
async function delGrade(id,uid,silent){
 if(!silent&&!confirm(t('g_del_confirm')))return;
 var r=await api('DELETE','/api/grades/'+id);
 var el=$('#gr-'+uid);if(el&&r.row)el.outerHTML=gbRow(r.row);
 var toastEl=$('#toast');if(toastEl)toastEl.className='';
}
function profGrades(gr){
 var rows=gr.subjects.map(function(s){return '<div class="rr" style="grid-template-columns:150px 1fr auto"><span>'+sn(s.subj)+'</span><div class="pl row" style="gap:4px">'+s.grades.slice().reverse().slice(-12).map(function(g){return gp(g.v,'xs')}).join('')+'</div><b>'+gn(s.avg)+'</b></div>'}).join('');
 return '<div class="card"><h3>🎓 '+t('n_grades')+'</h3>'+(rows||'<div class="mute">'+t('g_none_staff')+'</div>')+'</div>';
}
function teacherDlg(uid,csv){
 var cur=csv?csv.split(','):[];
 var b='<div class="mute" style="margin-bottom:10px">'+t('teacher_dlg')+'</div><div class="chks">'+S.map(function(s){return '<label><input type="checkbox" class="tsb" value="'+s+'" '+(cur.indexOf(s)>=0?'checked':'')+'> '+sn(s)+'</label>'}).join('')+'</div>';
 modal(t('teacher'),b,async function(){
  var v=Array.prototype.map.call(document.querySelectorAll('.tsb:checked'),function(x){return x.value});
  await api('POST','/api/admin/teacher',{uid:uid,subjects:v});route();
 });
}

Object.assign(L.en,{n_study:'Study',st_grades:'Grades',st_hw:'Homework',st_sched:'Timetable',st_att:'Attendance',st_term:'Term grades',na:'N/A',year:'Year',g_dyn:'Average over time',g_avg:'Avg',
att_none:'No attendance records yet.',att_line:'Missed {m} of {n} lessons ({p}%)',att_risk:'You have missed {m} of {n} lessons ({p}%) — more than half. You may NOT be certified at the end of the term. Talk to your teacher.',att_warn:'Careful: {m} of {n} lessons missed ({p}%). If you miss more than half, you may not be certified.',att_recent:'Recent absences',att_rule:'If you miss more than half of the lessons in a subject, you may not be certified for the term.',att_ab:'Absent',att_ex:'Excused',
att_es:'Exc.',att_save:'Save',att_all:'All present',att_saved:'Attendance saved',att_legend:'✓ present · ✕ absent · Exc. excused (absent and excused both count as missed)',att_stat:'missed {m}/{n} · {p}%',
hw_none:'No homework. Enjoy! 🎉',hw_new:'New homework',hw_ph:'What should be done?',hw_post:'Assign',hw_by:'from {n}',hw_posted:'Homework assigned',hw_del:'Delete this homework?',today:'Today',tomorrow:'Tomorrow',overdue:'Overdue',nt_hw:'New homework: {s}',
sched_save:'Save timetable',sched_saved:'Timetable saved',sched_empty:'The timetable for this class is not set yet.',
per_set:'Terms (admin)',per_q:'Quarters',per_s:'Semesters',per_save:'Save dates',per_saved:'Dates saved',term_hint:'Set the term grade. A dotted frame is a suggestion from the average and attendance (N/A if more than half of lessons were missed).',nt_final:'Term grade in {s}: {v}',nt_final0:'Not certified in {s}'});
Object.assign(L.ru,{n_study:'Учёба',st_grades:'Оценки',st_hw:'Домашка',st_sched:'Расписание',st_att:'Посещаемость',st_term:'Четверти',na:'Н/А',year:'Год',g_dyn:'Динамика среднего',g_avg:'Ср.',
att_none:'Пока нет записей о посещаемости.',att_line:'Пропущено {m} из {n} уроков ({p}%)',att_risk:'Ты пропустил(а) {m} из {n} уроков ({p}%) — больше половины. Тебя могут НЕ аттестовать в конце периода. Поговори с учителем.',att_warn:'Осторожно: пропущено {m} из {n} уроков ({p}%). Если пропустишь больше половины, могут не аттестовать.',att_recent:'Последние пропуски',att_rule:'Если пропустить больше половины уроков предмета, тебя могут не аттестовать за период.',att_ab:'Пропуск',att_ex:'Уважительная',
att_es:'Ув.',att_save:'Сохранить',att_all:'Все были',att_saved:'Посещаемость сохранена',att_legend:'✓ был · ✕ не был · Ув. уважительная (и пропуск, и уважительная считаются пропущенными)',att_stat:'пропусков {m}/{n} · {p}%',
hw_none:'Домашки нет. Отдыхай! 🎉',hw_new:'Новое домашнее задание',hw_ph:'Что нужно сделать?',hw_post:'Задать',hw_by:'от {n}',hw_posted:'Задание выдано',hw_del:'Удалить это задание?',today:'Сегодня',tomorrow:'Завтра',overdue:'Просрочено',nt_hw:'Новое домашнее задание: {s}',
sched_save:'Сохранить расписание',sched_saved:'Расписание сохранено',sched_empty:'Расписание этого класса пока не задано.',
per_set:'Периоды (админ)',per_q:'Четверти',per_s:'Полугодия',per_save:'Сохранить даты',per_saved:'Даты сохранены',term_hint:'Выставь оценку за период. Пунктирная рамка — подсказка по среднему и посещаемости (Н/А, если пропущено больше половины уроков).',nt_final:'Оценка за период по предмету «{s}»: {v}',nt_final0:'Не аттестован по предмету «{s}»'});
// ---------- study tab: grades, homework, timetable, attendance, term grades ----------
var studyTab='grades',PCFG=null,enc=encodeURIComponent;
function isStaff(){return ME.admin||ME.teacher}
function perName(id){var m=PCFG&&PCFG.mode==='sem';return lang==='ru'?id+(m?' полуг.':' четв.'):(m?'S':'Q')+id}
function tdy(){var d=new Date();return d.getFullYear()+'-'+('0'+(d.getMonth()+1)).slice(-2)+'-'+('0'+d.getDate()).slice(-2)}
function studyHead(){
 var list=isStaff()?['grades','att','term','hw','sched']:['grades','hw','sched','att'];
 return '<h2>'+t('n_study')+'</h2><div class="tabs scrollx">'+list.map(function(k){return '<span class="tab'+(studyTab===k?' on':'')+'" onclick="studyGo(\''+k+'\')">'+(k==='grades'&&isStaff()?t('n_gradebook'):t('st_'+k))+'</span>'}).join('')+'</div>';
}
function studyGo(k){studyTab=k;route()}
function vStudy(){
 var st=isStaff();
 if(studyTab==='hw')return vHw();
 if(studyTab==='sched')return vSched();
 if(studyTab==='att')return st?vAttBook():vAttMe();
 if(studyTab==='term'&&st)return vTerm();
 return st?vGradebook():vGrades();
}
function selBar(d){
 var sj=d.subjects.length>1?'<div class="pgs"><div class="seg scroll">'+d.subjects.map(function(s){return '<button class="'+(s===d.subj?'on':'')+'" onclick="gb.subj=\''+s+'\';route()">'+SI[s]+' '+t('s_'+s)+'</button>'}).join('')+'</div></div>':'';
 var cl='<div class="pgs"><div class="seg scroll">'+d.classes.map(function(c){return '<button class="'+(c===d.cls?'on':'')+'" onclick="gb.cls=\''+esc(c)+'\';route()">'+esc(c)+'</button>'}).join('')+'</div></div>';
 return sj+cl;
}
function spark(s){
 var a=s.series||[];if(a.length<2)return '';
 var W=300,H=64,P=6;
 var lo=Math.max(1,Math.min(3,Math.floor(Math.min.apply(null,a.map(function(p){return p.avg})))));
 var x=function(i){return P+i*(W-2*P)/(a.length-1)},y=function(v){return H-P-(Math.min(5,Math.max(lo,v))-lo)/(5-lo)*(H-2*P)};
 var pts=a.map(function(p,i){return x(i).toFixed(1)+','+y(p.avg).toFixed(1)}).join(' ');
 var grid=[3,4,5].filter(function(v){return v>=lo}).map(function(v){return '<line x1="0" x2="'+W+'" y1="'+y(v).toFixed(1)+'" y2="'+y(v).toFixed(1)+'"/>'}).join('');
 var d=a[a.length-1].avg-a[Math.max(0,a.length-4)].avg;
 return '<div class="spark g'+s.rg+'"><svg viewBox="0 0 '+W+' '+H+'" preserveAspectRatio="none">'+grid+'<polyline points="'+pts+'"/></svg><div class="mute">'+t('g_dyn')+' '+(d>0.01?'↗':d<-0.01?'↘':'→')+'</div></div>';
}
function attMsg(s){
 var cur=(s.periods||[]).filter(function(p){return p.id===s.cur})[0];
 if(!cur||cur.att.flag==='ok')return '';
 var a=cur.att;
 return '<div class="gmsg '+(a.flag==='risk'?'risk':'warn')+'">'+fmt(a.flag==='risk'?'att_risk':'att_warn',{m:a.missed,n:a.total,p:a.pct,per:perName(cur.id)})+'</div>';
}
function perRow(s){
 var ps=(s.periods||[]).filter(function(p){return p.n||p.final!==null||p.att.total});
 if(!ps.length)return '';
 var cells=ps.map(function(p){
  var big=p.final!==null?(p.final===0?'<span class="gp na">'+t('na')+'</span>':gp(p.final)):(p.n?'<span class="gp g'+p.rg+' proj">'+p.rg+'</span>':'<span class="gp proj">–</span>');
  var aw=p.att.flag==='risk'?'<i class="aw r">!</i>':p.att.flag==='warn'?'<i class="aw">!</i>':'';
  return '<div class="pc"><small>'+perName(p.id)+'</small>'+big+aw+'</div>';
 }).join('');
 var yr=s.year?'<div class="pc yr"><small>'+t('year')+'</small>'+gp(s.year.rg)+'</div>':'';
 return '<div class="pcs">'+cells+yr+'</div>';
}

// ----- homework -----
var hw={cls:'',next:{}};
function dueLabel(due,today){
 if(due<today)return t('overdue')+' · '+due.slice(5);
 var d=new Date(due+'T00:00:00');
 if(due===today)return t('today');
 if(due===tdyPlus(1))return t('tomorrow');
 return d.toLocaleDateString(lang==='ru'?'ru-RU':'en-GB',{weekday:'long',day:'numeric',month:'short'});
}
function tdyPlus(n){var d=new Date();d.setDate(d.getDate()+n);return d.getFullYear()+'-'+('0'+(d.getMonth()+1)).slice(-2)+'-'+('0'+d.getDate()).slice(-2)}
async function vHw(){
 var d=await api('GET','/api/hw?cls='+enc(hw.cls));hw.cls=d.cls;hw.next=d.next;
 var st=isStaff(),form='',cl='';
 if(st&&d.classes.length)cl='<div class="pgs"><div class="seg scroll">'+d.classes.map(function(c){return '<button class="'+(c===d.cls?'on':'')+'" onclick="hw.cls=\''+esc(c)+'\';route()">'+esc(c)+'</button>'}).join('')+'</div></div>';
 if(st&&d.subjects.length){
  var first=d.subjects[0],due=d.next[first]||tdyPlus(1);
  form='<div class="card"><h3>'+t('hw_new')+' · '+esc(d.cls)+'</h3><div class="row"><select id="hws" style="flex:1" onchange="var n=hw.next[this.value];if(n)$(\'#hwd\').value=n">'+d.subjects.map(function(s){return '<option value="'+s+'">'+SI[s]+' '+t('s_'+s)+'</option>'}).join('')+'</select><input type="date" id="hwd" value="'+due+'" min="'+d.today+'" style="flex:1;min-width:140px"></div><textarea id="hwt" maxlength="500" placeholder="'+t('hw_ph')+'" style="margin-top:10px"></textarea><div style="margin-top:10px"><button class="btn" onclick="run(postHw)">'+t('hw_post')+'</button></div></div>';
 }
 var groups={},order=[];
 d.items.forEach(function(i){if(!groups[i.due]){groups[i.due]=[];order.push(i.due)}groups[i.due].push(i)});
 var list=order.map(function(k){
  return '<div class="hwg">'+dueLabel(k,d.today)+'</div>'+groups[k].map(function(i){
   return '<div class="card hwi'+(i.done?' dn':'')+'" id="hw-'+i.id+'">'+(st?'':'<input type="checkbox" '+(i.done?'checked ':'')+'onchange="hwDone('+i.id+',this)">')+'<div class="hwt"><b>'+SI[i.subj]+' '+t('s_'+i.subj)+'</b><div>'+esc(i.text)+'</div><div class="mute">'+fmt('hw_by',{n:esc(i.by)})+'</div></div>'+(i.can?'<button class="lk" onclick="'+C('delHw',i.id)+'">🗑</button>':'')+'</div>';
  }).join('');
 }).join('');
 main(studyHead()+cl+form+(list||'<div class="card empty">'+t('hw_none')+'</div>'));
}
async function postHw(){
 var text=$('#hwt').value.trim();if(!text)return;
 await api('POST','/api/hw',{cls:hw.cls,subj:$('#hws').value,text:text,due:$('#hwd').value});
 toast(t('hw_posted'));route();
}
async function hwDone(id,el){
 var row=$('#hw-'+id);if(row)row.classList.toggle('dn',el.checked);
 await api('PUT','/api/hw/'+id+'/done',{done:el.checked});
}
async function delHw(id){if(!confirm(t('hw_del')))return;await api('DELETE','/api/hw/'+id);route()}

// ----- timetable -----
var sc={cls:''};
async function vSched(){
 var d=await api('GET','/api/schedule?cls='+enc(sc.cls));sc.cls=d.cls;
 var days=lang==='ru'?['Пн','Вт','Ср','Чт','Пт']:['Mon','Tue','Wed','Thu','Fri'];
 var tod=(new Date().getDay()+6)%7+1,mine=(ME.subjects||[]);
 var last=0;for(var k=1;k<=5;k++)d.grid[k].forEach(function(s,i){if(s&&i+1>last)last=i+1});
 var rows=d.editable?8:last;
 var cl=d.classes.length?'<div class="pgs"><div class="seg scroll">'+d.classes.map(function(c){return '<button class="'+(c===d.cls?'on':'')+'" onclick="sc.cls=\''+esc(c)+'\';route()">'+esc(c)+'</button>'}).join('')+'</div></div>':'';
 if(!rows&&!d.editable){main(studyHead()+cl+'<div class="card empty">'+t('sched_empty')+'</div>');return}
 var h='<table class="tt"><tr><th></th>'+days.map(function(x,i){return '<th>'+x+'</th>'}).join('')+'</tr>';
 for(var n=0;n<rows;n++){
  h+='<tr><td class="no">'+(n+1)+'</td>';
  for(var dd=1;dd<=5;dd++){
   var v=d.grid[dd][n];
   var cls=(dd===tod?'today ':'')+(v&&mine.indexOf(v)>=0?'mine':'');
   if(d.editable)h+='<td class="'+cls+'"><select class="scs" data-d="'+dd+'" data-n="'+n+'"><option value=""></option>'+S.map(function(s){return '<option value="'+s+'"'+(s===v?' selected':'')+'>'+SI[s]+' '+t('s_'+s)+'</option>'}).join('')+'</select></td>';
   else h+='<td class="'+cls+'">'+(v?'<div class="c"><b>'+SI[v]+'</b><span>'+t('s_'+v)+'</span></div>':'')+'</td>';
  }
  h+='</tr>';
 }
 h+='</table>';
 main(studyHead()+cl+'<div class="card">'+h+(d.editable?'<div style="margin-top:10px"><button class="btn" onclick="run(saveSched)">'+t('sched_save')+'</button></div>':'')+'</div>');
}
async function saveSched(){
 var grid={1:[],2:[],3:[],4:[],5:[]};
 document.querySelectorAll('.scs').forEach(function(s){grid[s.getAttribute('data-d')][+s.getAttribute('data-n')]=s.value});
 await api('PUT','/api/schedule',{cls:sc.cls,grid:grid});toast(t('sched_saved'));
}

// ----- attendance: student -----
async function vAttMe(){
 var d=await api('GET','/api/att/me');PCFG=d.cfg;
 var head=studyHead();
 if(!d.subjects.length){main(head+'<div class="card empty">'+t('att_none')+'</div>');return}
 var cards=d.subjects.map(function(s){
  var p=s.periods.filter(function(x){return x.id===d.cfg.cur})[0]||s.periods[s.periods.length-1];
  if(!p)return '';
  var msg=p.flag==='ok'?'':'<div class="gmsg '+(p.flag==='risk'?'risk':'warn')+'">'+fmt(p.flag==='risk'?'att_risk':'att_warn',{m:p.missed,n:p.total,p:p.pct,per:perName(p.id)})+'</div>';
  return '<div class="card"><div class="sch"><div class="sct"><span class="sic">'+SI[s.subj]+'</span><span>'+t('s_'+s.subj)+'</span></div><span class="chip">'+perName(p.id)+'</span></div><div class="attbar '+p.flag+'"><i style="width:'+Math.min(100,p.pct)+'%"></i><u></u></div><div class="mute">'+fmt('att_line',{m:p.missed,n:p.total,p:p.pct})+'</div>'+msg+'</div>';
 }).join('');
 var rec=d.recent.length?'<div class="card"><h3>'+t('att_recent')+'</h3>'+d.recent.map(function(r){return '<div class="hrow"><span>'+SI[r.subj]+' '+t('s_'+r.subj)+'</span><span class="sp mute">'+r.date.slice(5)+'</span><span class="chip '+(r.st==='e'?'y':'p')+'">'+(r.st==='e'?t('att_ex'):t('att_ab'))+'</span></div>'}).join('')+'</div>':'';
 main(head+'<div class="mute" style="margin-bottom:10px">'+t('att_rule')+'</div>'+cards+rec);
}

// ----- attendance: staff -----
var at={date:'',marks:{},rows:[]};
function attRows(){
 return at.rows.map(function(r){
  var u=r.user,m=at.marks[u.id],st=r.stat;
  var chip=st.total?'<span class="chip '+(st.flag==='risk'?'p':st.flag==='warn'?'y':'m')+'">'+fmt('att_stat',{m:st.missed,n:st.total,p:st.pct})+'</span>':'';
  var b=function(k,l){return '<button class="'+k+(m===k?' on':'')+'" onclick="setAt(\''+u.id+'\',\''+k+'\')">'+l+'</button>'};
  return '<div class="atr"><div class="who person">'+av(u,'sm')+'<div class="info"><b>'+esc(u.last+' '+u.first)+'</b>'+chip+'</div></div><div class="seg">'+b('p','✓')+b('a','✕')+b('e',t('att_es'))+'</div></div>';
 }).join('');
}
async function vAttBook(){
 var d=await api('GET','/api/att?subj='+enc(gb.subj)+'&cls='+enc(gb.cls)+'&date='+enc(at.date));PCFG=d.cfg;
 gb.subj=d.subj;gb.cls=d.cls;at.date=d.date;at.rows=d.students;at.marks={};
 d.students.forEach(function(s){if(s.st)at.marks[s.user.id]=s.st});
 if(!d.subjects.length){main(studyHead()+'<div class="card empty">'+t('gb_nosubj')+'</div>');return}
 main(studyHead()+selBar(d)+'<div class="card"><div class="row"><input type="date" value="'+d.date+'" max="'+tdy()+'" onchange="at.date=this.value;route()" style="flex:1;min-width:150px"><button class="btn soft" onclick="allPresent()">'+t('att_all')+'</button><button class="btn" onclick="run(saveAt)">'+t('att_save')+'</button></div><div class="mute" style="margin-top:8px">'+t('att_legend')+'</div></div><div class="card" id="atl">'+(d.students.length?attRows():'<div class="empty">'+t('gb_noclass')+'</div>')+'</div>');
}
function setAt(uid,k){if(at.marks[uid]===k)delete at.marks[uid];else at.marks[uid]=k;var l=$('#atl');if(l)l.innerHTML=attRows()}
function allPresent(){at.rows.forEach(function(r){if(!at.marks[r.user.id])at.marks[r.user.id]='p'});$('#atl').innerHTML=attRows()}
async function saveAt(){
 var marks={};at.rows.forEach(function(r){marks[r.user.id]=at.marks[r.user.id]||null});
 await api('POST','/api/att',{subj:gb.subj,cls:gb.cls,date:at.date,marks:marks});
 toast(t('att_saved'));route();
}

// ----- term grades: staff -----
var tm={per:0};
function termRowHtml(r){
 var u=r.user,a=r.att;
 var chips=(r.n?'<span class="chip">'+t('g_avg')+' '+gn(r.avg)+' · '+r.n+'</span> ':'<span class="chip">–</span> ')+(a.total?'<span class="chip '+(a.flag==='risk'?'p':a.flag==='warn'?'y':'m')+'">'+fmt('att_stat',{m:a.missed,n:a.total,p:a.pct})+'</span>':'');
 var b=[5,4,3,2].map(function(v){return '<button class="qb g'+v+(r.final===v?' sel':'')+(r.final===null&&r.suggest===v?' sug':'')+'" onclick="'+C('setFinal',u.id,v)+'">'+v+'</button>'}).join('');
 b+='<button class="qb na'+(r.final===0?' sel':'')+(r.final===null&&r.suggest===0?' sug':'')+'" onclick="'+C('setFinal',u.id,0)+'">'+t('na')+'</button>';
 if(r.final!==null)b+='<button class="qb clr" onclick="'+C('setFinal',u.id,-1)+'">×</button>';
 return '<div class="gbr" id="tr-'+u.id+'"><div class="who">'+av(u,'sm')+'<div style="min-width:0"><b>'+esc(u.last+' '+u.first)+'</b></div></div><div class="pl">'+chips+'</div><div class="qbs">'+b+'</div></div>';
}
async function vTerm(){
 var d=await api('GET','/api/term?subj='+enc(gb.subj)+'&cls='+enc(gb.cls)+'&per='+tm.per);PCFG=d.cfg;
 gb.subj=d.subj;gb.cls=d.cls;tm.per=d.per;
 if(!d.subjects.length){main(studyHead()+'<div class="card empty">'+t('gb_nosubj')+'</div>');return}
 var ps='<div class="pgs"><div class="seg scroll">'+d.cfg.periods.map(function(p){return '<button class="'+(p.id===d.per?'on':'')+'" onclick="tm.per='+p.id+';route()">'+perName(p.id)+'</button>'}).join('')+'</div></div>';
 var ed=d.admin?perEditor(d.cfg):'';
 main(studyHead()+selBar(d)+ps+'<div class="mute" style="margin:0 2px 10px">'+t('term_hint')+'</div><div class="card">'+(d.students.length?d.students.map(termRowHtml).join(''):'<div class="empty">'+t('gb_noclass')+'</div>')+'</div>'+ed);
}
async function setFinal(uid,v){
 var r=await api('POST','/api/final',{uid:uid,subj:gb.subj,per:tm.per,v:v<0?null:v});
 var el=$('#tr-'+uid);if(el)el.outerHTML=termRowHtml(r.row);
}
function perEditor(c){
 return '<details class="card"><summary style="cursor:pointer;font-weight:700">⚙ '+t('per_set')+'</summary><div class="seg" style="margin:12px 0"><button class="'+(c.mode==='quarter'?'on':'')+'" onclick="'+C('perMode','quarter')+'">'+t('per_q')+'</button><button class="'+(c.mode==='sem'?'on':'')+'" onclick="'+C('perMode','sem')+'">'+t('per_s')+'</button></div>'
 +c.periods.map(function(p){return '<div class="row" style="margin:6px 0"><b style="width:72px">'+perName(p.id)+'</b><input type="date" class="pdf" value="'+p.from+'" style="flex:1;min-width:130px"><input type="date" class="pdt" value="'+p.to+'" style="flex:1;min-width:130px"></div>'}).join('')
 +'<div style="margin-top:10px"><button class="btn sm" onclick="run(savePer)">'+t('per_save')+'</button></div></details>';
}
async function perMode(m){await api('PUT','/api/periods',{mode:m});tm.per=0;route()}
async function savePer(){
 var f=document.querySelectorAll('.pdf'),e=document.querySelectorAll('.pdt'),ps=[];
 for(var i=0;i<f.length;i++)ps.push({from:f[i].value,to:e[i].value});
 await api('PUT','/api/periods',{mode:PCFG.mode,periods:ps});toast(t('per_saved'));route();
}

// ---------- boot ----------
function vOffline(){$('#app').innerHTML='<div class="auth"><span class="logo"><i class="lgo"></i>ClassMates</span><div class="card" style="text-align:center"><div style="font-size:44px">📡</div><h3>'+t('offline')+'</h3><button class="btn" onclick="boot()">'+t('retry')+'</button></div></div><div id="toast"></div>'}
async function boot(){
 clearInterval(bt);clearInterval(poll);
 var r=null;
 try{r=await api('GET','/api/me');ME=r.me}catch(e){if(!e.status)return vOffline();ME=null}
 if(!ME){wsStop();return vAuth('login')}
 if(r.ban){return vBanned(r.ban)}
 wsOff=false;shell();route();
 run(badges);bt=setInterval(function(){run(badges)},8000);
 wsConnect();syncPush();
}
if('serviceWorker' in navigator){
 navigator.serviceWorker.register('/sw.js').catch(function(){});
 navigator.serviceWorker.addEventListener('message',function(e){if(e.data&&e.data.go)location.hash=e.data.go});
}
boot();
</script></body></html>
__HTML__*/
