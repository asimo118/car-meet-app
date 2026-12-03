import express from 'express';
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { Server } from 'socket.io';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import { db } from './db.js';
import { distance, bearing } from './geo.js';
import { createSim } from './sim.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const DEMO_LOGIN = process.env.DEMO_LOGIN !== 'false';
const PUBLIC_DIR = process.env.PUBLIC_DIR || path.resolve(__dirname, '../../public');
const BROADCAST_MS = 1000;
const MAX_POINTS_PER_REQ = 500;

const app = express();
app.set('trust proxy', true);
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: true } });
const google = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;

// ---------- helpers ----------
const now = () => Date.now();
const uid = () => crypto.randomUUID();
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const inviteCode = () => {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += abc[crypto.randomInt(abc.length)];
  return s;
};
const num = (v) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const err = (res, status, code, message) => res.status(status).json({ error: { code, message } });
const signToken = (user) => jwt.sign({ sub: user.id }, JWT_SECRET, { expiresIn: '30d' });
const publicUser = (u) =>
  u && {
    id: u.id,
    nickname: u.nickname,
    email: u.email || null,
    car_model: u.car_model,
    car_color: u.car_color,
    avatar_url: u.avatar_url,
    is_sim: !!u.is_sim,
  };

const q = {
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  userByGoogle: db.prepare('SELECT * FROM users WHERE google_sub = ?'),
  insertUser: db.prepare(
    `INSERT INTO users (id, google_sub, email, nickname, car_model, car_color, avatar_url, created_at)
     VALUES (@id, @google_sub, @email, @nickname, @car_model, @car_color, @avatar_url, @created_at)`
  ),
  event: db.prepare('SELECT * FROM events WHERE id = ?'),
  eventByCode: db.prepare('SELECT * FROM events WHERE invite_code = ?'),
  member: db.prepare('SELECT * FROM event_members WHERE event_id = ? AND user_id = ?'),
  addMember: db.prepare(
    `INSERT OR IGNORE INTO event_members (event_id, user_id, role, sharing, joined_at) VALUES (?, ?, ?, 1, ?)`
  ),
  members: db.prepare(
    `SELECT m.user_id, m.role, m.sharing, m.joined_at, u.nickname, u.car_model, u.car_color, u.avatar_url, u.is_sim
     FROM event_members m JOIN users u ON u.id = m.user_id WHERE m.event_id = ? ORDER BY m.joined_at`
  ),
  insertPos: db.prepare(
    `INSERT OR IGNORE INTO positions (event_id, user_id, ts, lat, lng, speed, heading, accuracy, source, alt, battery)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ),
  insertMsg: db.prepare(
    `INSERT INTO messages (event_id, user_id, type, body, lat, lng, created_at, to_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ),
  activeEventsForUser: db.prepare(
    `SELECT e.id FROM events e JOIN event_members m ON m.event_id = e.id
     WHERE m.user_id = ? AND m.sharing = 1 AND e.status = 'active'`
  ),
};

// ---------- live state ----------
const live = new Map(); // eventId -> Map(userId -> point)
const dirty = new Map(); // eventId -> Set(userId)

function liveFor(eventId) {
  if (!live.has(eventId)) {
    const m = new Map();
    // warm from DB (latest point per user)
    const rows = db
      .prepare(
        `SELECT p.* FROM positions p
         JOIN (SELECT user_id, MAX(ts) ts FROM positions WHERE event_id = ? GROUP BY user_id) x
           ON x.user_id = p.user_id AND x.ts = p.ts
         WHERE p.event_id = ?`
      )
      .all(eventId, eventId);
    for (const r of rows) m.set(r.user_id, toLive(r));
    live.set(eventId, m);
  }
  return live.get(eventId);
}

const toLive = (r) => ({
  user_id: r.user_id,
  ts: r.ts,
  lat: r.lat,
  lng: r.lng,
  speed: r.speed,
  heading: r.heading,
  accuracy: r.accuracy,
  alt: r.alt,
  battery: r.battery,
  source: r.source,
});

const ingestTx = db.transaction((eventId, userId, pts, source) => {
  for (const p of pts) {
    q.insertPos.run(eventId, userId, p.ts, p.lat, p.lng, p.speed, p.heading, p.accuracy, source, p.alt, p.battery);
  }
});

function normalizePoint(p) {
  const lat = num(p.lat ?? p.latitude);
  const lng = num(p.lng ?? p.lon ?? p.longitude);
  if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  let ts = p.ts ?? p.timestamp ?? p.time;
  if (typeof ts === 'string' && !/^\d+(\.\d+)?$/.test(ts)) ts = Date.parse(ts);
  else ts = num(ts);
  if (!ts) ts = now();
  if (ts < 1e12) ts = Math.round(ts * 1000); // seconds -> ms
  if (ts > now() + 60000) ts = now();
  let heading = num(p.heading ?? p.bearing ?? p.course);
  if (heading !== null && (heading < 0 || heading > 360)) heading = null;
  let speed = num(p.speed);
  if (speed !== null && speed < 0) speed = null;
  const alt = num(p.alt ?? p.altitude);
  let battery = num(p.battery ?? p.batt);
  if (battery !== null && battery <= 1 && !Number.isInteger(battery)) battery *= 100;
  if (battery !== null && (battery < 0 || battery > 100)) battery = null;
  return { ts: Math.round(ts), lat, lng, speed, heading, accuracy: num(p.accuracy), alt, battery: battery === null ? null : Math.round(battery) };
}

function ingest(eventId, userId, rawPoints, source = 'web') {
  const pts = rawPoints
    .map(normalizePoint)
    .filter((p) => p && (p.accuracy === null || p.accuracy <= 100))
    .sort((a, b) => a.ts - b.ts);
  if (!pts.length) return 0;
  const lm = liveFor(eventId);
  let prev = lm.get(userId);
  for (const p of pts) {
    if (p.heading === null && prev) {
      const d = distance(prev.lat, prev.lng, p.lat, p.lng);
      p.heading = d > 8 ? bearing(prev.lat, prev.lng, p.lat, p.lng) : prev.heading ?? null;
    }
    prev = p;
  }
  ingestTx(eventId, userId, pts, source);
  const last = pts[pts.length - 1];
  const cur = lm.get(userId);
  if (!cur || last.ts >= cur.ts) {
    lm.set(userId, { user_id: userId, ...last, source });
    if (!dirty.has(eventId)) dirty.set(eventId, new Set());
    dirty.get(eventId).add(userId);
  }
  return pts.length;
}

setInterval(() => {
  for (const [eventId, users] of dirty) {
    const lm = live.get(eventId);
    if (!lm || !users.size) continue;
    const batch = [...users].map((u) => lm.get(u)).filter(Boolean);
    io.to(`event:${eventId}`).emit('positions', batch);
  }
  dirty.clear();
}, BROADCAST_MS);

function postMessage(eventId, userId, type, body, lat = null, lng = null, toUserId = null) {
  const created_at = now();
  const info = q.insertMsg.run(eventId, userId, type, body, lat, lng, created_at, toUserId);
  const u = q.userById.get(userId);
  const to = toUserId ? q.userById.get(toUserId) : null;
  const msg = {
    id: info.lastInsertRowid,
    event_id: eventId,
    user_id: userId,
    nickname: u?.nickname,
    car_color: u?.car_color,
    type,
    body,
    lat,
    lng,
    created_at,
    to_user_id: toUserId,
    to_nickname: to?.nickname || null,
  };
  io.to(`event:${eventId}`).emit('message', msg);
  return msg;
}

const sim = createSim({ ingest, postMessage });

// ---------- middleware ----------
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));
app.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return err(res, 401, 'unauthorized', 'Missing bearer token');
  try {
    const { sub } = jwt.verify(token, JWT_SECRET);
    const user = q.userById.get(sub);
    if (!user) return err(res, 401, 'unauthorized', 'User not found');
    req.user = user;
    next();
  } catch {
    return err(res, 401, 'unauthorized', 'Invalid token');
  }
}

function eventMember(req, res, next) {
  const ev = q.event.get(req.params.id);
  if (!ev) return err(res, 404, 'not_found', 'Event not found');
  const m = q.member.get(ev.id, req.user.id);
  if (!m) return err(res, 403, 'not_member', 'Not a member of this event');
  req.event = ev;
  req.member = m;
  next();
}

const api = express.Router();

// ---------- config & auth ----------
api.get('/health', (req, res) => res.json({ ok: true, time: now() }));
api.get('/config', (req, res) => res.json({ google_client_id: GOOGLE_CLIENT_ID || null, demo_login: DEMO_LOGIN }));

api.post('/auth/demo', (req, res) => {
  if (!DEMO_LOGIN) return err(res, 403, 'disabled', 'Demo login disabled');
  const nickname = String(req.body.nickname || '').trim().slice(0, 30);
  if (!nickname) return err(res, 400, 'invalid', 'nickname required');
  const user = {
    id: uid(),
    google_sub: null,
    email: null,
    nickname,
    car_model: String(req.body.car_model || '').slice(0, 40),
    car_color: /^#[0-9a-f]{6}$/i.test(req.body.car_color || '') ? req.body.car_color : '#2f80ed',
    avatar_url: '',
    created_at: now(),
  };
  q.insertUser.run(user);
  res.json({ access_token: signToken(user), user: publicUser(user) });
});

api.post('/auth/google', async (req, res) => {
  if (!google) return err(res, 400, 'disabled', 'GOOGLE_CLIENT_ID not configured');
  try {
    const ticket = await google.verifyIdToken({ idToken: req.body.id_token, audience: GOOGLE_CLIENT_ID });
    const p = ticket.getPayload();
    let user = q.userByGoogle.get(p.sub);
    if (!user) {
      user = {
        id: uid(),
        google_sub: p.sub,
        email: p.email || null,
        nickname: (p.name || p.email || 'Driver').slice(0, 30),
        car_model: '',
        car_color: '#2f80ed',
        avatar_url: p.picture || '',
        created_at: now(),
      };
      q.insertUser.run(user);
    }
    res.json({ access_token: signToken(user), user: publicUser(user) });
  } catch (e) {
    err(res, 401, 'invalid_google_token', e.message);
  }
});

// ---------- me ----------
api.get('/me', auth, (req, res) => res.json(publicUser(req.user)));
api.patch('/me', auth, (req, res) => {
  const u = req.user;
  const nickname = req.body.nickname !== undefined ? String(req.body.nickname).trim().slice(0, 30) || u.nickname : u.nickname;
  const car_model = req.body.car_model !== undefined ? String(req.body.car_model).slice(0, 40) : u.car_model;
  const car_color = /^#[0-9a-f]{6}$/i.test(req.body.car_color || '') ? req.body.car_color : u.car_color;
  db.prepare('UPDATE users SET nickname = ?, car_model = ?, car_color = ? WHERE id = ?').run(nickname, car_model, car_color, u.id);
  res.json(publicUser(q.userById.get(u.id)));
});

api.get('/me/ingest-tokens', auth, (req, res) => {
  res.json(
    db.prepare('SELECT id, hint, created_at, last_used_at FROM ingest_tokens WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id)
  );
});
api.post('/me/ingest-tokens', auth, (req, res) => {
  const token = 'cm' + crypto.randomBytes(12).toString('hex');
  const row = { id: uid(), hint: token.slice(0, 6) + '…' + token.slice(-4), created_at: now() };
  db.prepare('INSERT INTO ingest_tokens (id, user_id, token_hash, hint, created_at) VALUES (?, ?, ?, ?, ?)').run(
    row.id, req.user.id, sha256(token), row.hint, row.created_at
  );
  res.status(201).json({ ...row, token });
});
api.delete('/me/ingest-tokens/:tid', auth, (req, res) => {
  db.prepare('DELETE FROM ingest_tokens WHERE id = ? AND user_id = ?').run(req.params.tid, req.user.id);
  res.status(204).end();
});

// ---------- events ----------
api.post('/events', auth, (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 60);
  if (!title) return err(res, 400, 'invalid', 'title required');
  const ev = {
    id: uid(),
    owner_id: req.user.id,
    title,
    meet_name: String(req.body.meet_name || '').slice(0, 60),
    meet_lat: num(req.body.meet_lat),
    meet_lng: num(req.body.meet_lng),
    start_at: num(req.body.start_at),
    invite_code: inviteCode(),
    created_at: now(),
  };
  db.prepare(
    `INSERT INTO events (id, owner_id, title, meet_name, meet_lat, meet_lng, start_at, invite_code, created_at)
     VALUES (@id, @owner_id, @title, @meet_name, @meet_lat, @meet_lng, @start_at, @invite_code, @created_at)`
  ).run(ev);
  q.addMember.run(ev.id, req.user.id, 'owner', now());
  res.status(201).json(q.event.get(ev.id));
});

api.get('/events', auth, (req, res) => {
  const status = req.query.status;
  const rows = db
    .prepare(
      `SELECT e.*, m.role, (SELECT COUNT(*) FROM event_members x WHERE x.event_id = e.id) AS member_count
       FROM events e JOIN event_members m ON m.event_id = e.id AND m.user_id = ?
       ${status ? 'WHERE e.status = ?' : ''}
       ORDER BY e.created_at DESC`
    )
    .all(...(status ? [req.user.id, status] : [req.user.id]));
  res.json(rows);
});

api.post('/events/join', auth, (req, res) => {
  const ev = q.eventByCode.get(String(req.body.invite_code || '').trim().toUpperCase());
  if (!ev) return err(res, 404, 'not_found', 'Invite code not found');
  q.addMember.run(ev.id, req.user.id, 'member', now());
  io.to(`event:${ev.id}`).emit('member', { user_id: req.user.id, joined: true });
  res.json(ev);
});

api.get('/events/:id', auth, eventMember, (req, res) =>
  res.json({ ...req.event, me: req.member, sim_running: sim.isRunning(req.event.id) })
);

api.patch('/events/:id', auth, eventMember, (req, res) => {
  if (req.member.role !== 'owner') return err(res, 403, 'forbidden', 'Owner only');
  const e = req.event;
  const upd = {
    id: e.id,
    title: req.body.title !== undefined ? String(req.body.title).slice(0, 60) || e.title : e.title,
    meet_name: req.body.meet_name !== undefined ? String(req.body.meet_name).slice(0, 60) : e.meet_name,
    meet_lat: req.body.meet_lat !== undefined ? num(req.body.meet_lat) : e.meet_lat,
    meet_lng: req.body.meet_lng !== undefined ? num(req.body.meet_lng) : e.meet_lng,
  };
  db.prepare('UPDATE events SET title=@title, meet_name=@meet_name, meet_lat=@meet_lat, meet_lng=@meet_lng WHERE id=@id').run(upd);
  const ev = q.event.get(e.id);
  io.to(`event:${e.id}`).emit('event', ev);
  res.json(ev);
});

api.post('/events/:id/end', auth, eventMember, (req, res) => {
  if (req.member.role !== 'owner') return err(res, 403, 'forbidden', 'Owner only');
  db.prepare(`UPDATE events SET status = 'ended', ended_at = ? WHERE id = ?`).run(now(), req.event.id);
  sim.stop(req.event.id);
  const ev = q.event.get(req.event.id);
  io.to(`event:${ev.id}`).emit('event', ev);
  res.json(ev);
});

api.get('/events/:id/members', auth, eventMember, (req, res) => {
  const lm = liveFor(req.event.id);
  res.json(q.members.all(req.event.id).map((m) => ({ ...m, is_sim: !!m.is_sim, sharing: !!m.sharing, last: lm.get(m.user_id) || null })));
});

api.patch('/events/:id/members/me', auth, eventMember, (req, res) => {
  const sharing = req.body.sharing ? 1 : 0;
  db.prepare('UPDATE event_members SET sharing = ? WHERE event_id = ? AND user_id = ?').run(sharing, req.event.id, req.user.id);
  io.to(`event:${req.event.id}`).emit('member', { user_id: req.user.id, sharing: !!sharing });
  res.json({ sharing: !!sharing });
});

// ---------- positions ----------
api.post('/events/:id/positions', auth, eventMember, (req, res) => {
  if (req.event.status !== 'active') return err(res, 409, 'event_ended', 'Event has ended');
  if (!req.member.sharing) return err(res, 409, 'not_sharing', 'Sharing is off');
  const points = Array.isArray(req.body.points) ? req.body.points.slice(0, MAX_POINTS_PER_REQ) : [];
  res.json({ accepted: ingest(req.event.id, req.user.id, points, 'web') });
});

api.get('/events/:id/live', auth, eventMember, (req, res) => res.json([...liveFor(req.event.id).values()]));

api.get('/events/:id/tracks', auth, eventMember, (req, res) => {
  const maxPts = Math.min(num(req.query.max) || 3000, 20000);
  const rows = db
    .prepare(
      `SELECT user_id, ts, lat, lng, speed, heading FROM positions WHERE event_id = ? ${req.query.user_id ? 'AND user_id = ?' : ''} ORDER BY user_id, ts`
    )
    .all(...(req.query.user_id ? [req.event.id, req.query.user_id] : [req.event.id]));
  const byUser = {};
  for (const r of rows) (byUser[r.user_id] ||= []).push([r.ts, +r.lat.toFixed(6), +r.lng.toFixed(6), r.heading == null ? null : Math.round(r.heading), r.speed == null ? null : +r.speed.toFixed(1)]);
  for (const k of Object.keys(byUser)) {
    const a = byUser[k];
    if (a.length > maxPts) {
      const step = a.length / maxPts;
      byUser[k] = Array.from({ length: maxPts }, (_, i) => a[Math.floor(i * step)]).concat([a[a.length - 1]]);
    }
  }
  res.json({ format: ['ts', 'lat', 'lng', 'heading', 'speed'], tracks: byUser });
});

// ---------- messages ----------
api.get('/events/:id/messages', auth, eventMember, (req, res) => {
  const limit = Math.min(num(req.query.limit) || 50, 200);
  const before = num(req.query.before);
  const rows = db
    .prepare(
      `SELECT m.*, u.nickname, u.car_color, t.nickname AS to_nickname FROM messages m JOIN users u ON u.id = m.user_id
       LEFT JOIN users t ON t.id = m.to_user_id
       WHERE m.event_id = ? ${before ? 'AND m.id < ?' : ''} ORDER BY m.id DESC LIMIT ?`
    )
    .all(...(before ? [req.event.id, before, limit] : [req.event.id, limit]));
  res.json(rows.reverse());
});

api.post('/events/:id/messages', auth, eventMember, (req, res) => {
  const type = ['text', 'quick', 'location', 'direct'].includes(req.body.type) ? req.body.type : 'text';
  const body = String(req.body.body || '').trim().slice(0, 500);
  if (!body && type !== 'location') return err(res, 400, 'invalid', 'body required');
  let toUserId = null;
  if (req.body.to_user_id) {
    if (!q.member.get(req.event.id, req.body.to_user_id)) return err(res, 400, 'invalid', 'Recipient is not a member');
    toUserId = req.body.to_user_id;
  }
  res.status(201).json(postMessage(req.event.id, req.user.id, toUserId ? 'direct' : type, body, num(req.body.lat), num(req.body.lng), toUserId));
});

// ---------- demo simulator ----------
api.post('/events/:id/sim', auth, eventMember, (req, res) => {
  if (req.event.status !== 'active') return err(res, 409, 'event_ended', 'Event has ended');
  const n = sim.start(req.event.id, num(req.body.count) || 6);
  io.to(`event:${req.event.id}`).emit('member', { sim: true });
  res.json({ running: true, cars: n });
});
api.delete('/events/:id/sim', auth, eventMember, (req, res) => {
  sim.stop(req.event.id);
  res.json({ running: false });
});

app.use('/api/v1', api);

// ---------- Traccar Client / OsmAnd ingest ----------
app.all('/ingest/osmand', (req, res) => {
  const body = req.body || {};
  let token = req.query.id || req.query.deviceid || body.id || body.deviceid || body.device_id;
  let points = [];
  if (body.location) {
    const locs = Array.isArray(body.location) ? body.location : [body.location];
    for (const l of locs) {
      const c = l.coords || l;
      const lvl = l.battery?.level;
      points.push({ ts: l.timestamp, lat: c.latitude, lng: c.longitude, speed: c.speed, heading: c.heading, accuracy: c.accuracy, alt: c.altitude, battery: lvl == null ? null : lvl <= 1 ? lvl * 100 : lvl });
    }
  } else {
    const p = { ...body, ...req.query };
    const knots = num(p.speed);
    points.push({
      ts: p.timestamp,
      lat: p.lat,
      lng: p.lon,
      speed: knots === null ? null : knots * 0.514444,
      heading: p.bearing ?? p.heading,
      accuracy: p.accuracy,
      alt: p.altitude ?? p.alt,
      battery: p.batt ?? p.battery,
    });
  }
  if (!token) return res.status(400).send('missing id');
  const row = db.prepare('SELECT * FROM ingest_tokens WHERE token_hash = ?').get(sha256(String(token)));
  if (!row) return res.status(200).send('unknown device'); // 200 so client does not retry forever
  db.prepare('UPDATE ingest_tokens SET last_used_at = ? WHERE id = ?').run(now(), row.id);
  const events = q.activeEventsForUser.all(row.user_id);
  for (const e of events) ingest(e.id, row.user_id, points, 'traccar');
  res.status(200).send('ok');
});

// ---------- socket.io ----------
const presence = new Map(); // `${eventId}:${userId}` -> count

io.use((socket, next) => {
  try {
    const { sub } = jwt.verify(socket.handshake.auth?.token, JWT_SECRET);
    const user = q.userById.get(sub);
    if (!user) return next(new Error('unauthorized'));
    socket.data.user = user;
    next();
  } catch {
    next(new Error('unauthorized'));
  }
});

io.on('connection', (socket) => {
  const user = socket.data.user;
  socket.data.events = new Set();
  socket.on('join', (eventId, ack) => {
    if (!q.member.get(eventId, user.id)) return ack?.({ ok: false, error: 'not_member' });
    socket.join(`event:${eventId}`);
    socket.data.events.add(eventId);
    const key = `${eventId}:${user.id}`;
    presence.set(key, (presence.get(key) || 0) + 1);
    io.to(`event:${eventId}`).emit('presence', { user_id: user.id, online: true });
    const online = [...presence.entries()].filter(([k, c]) => c > 0 && k.startsWith(eventId + ':')).map(([k]) => k.split(':')[1]);
    ack?.({ ok: true, online, live: [...liveFor(eventId).values()] });
  });
  socket.on('disconnect', () => {
    for (const eventId of socket.data.events) {
      const key = `${eventId}:${user.id}`;
      const c = (presence.get(key) || 1) - 1;
      if (c <= 0) {
        presence.delete(key);
        io.to(`event:${eventId}`).emit('presence', { user_id: user.id, online: false, last_seen: now() });
      } else presence.set(key, c);
    }
  });
});

// ---------- static web ----------
app.use(express.static(PUBLIC_DIR, { maxAge: '1h', index: 'index.html' }));
app.get(/^\/(?!api\/|ingest\/|socket\.io\/).*/, (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

server.listen(PORT, () => console.log(`carmeet demo listening on :${PORT}`));
