import { db } from './db.js';
import { distance, bearing, destination, angleDiff } from './geo.js';

const NAMES = [
  ['阿傑', 'BMW iX2', '#2f80ed'],
  ['小美', 'Tesla Model Y', '#eb5757'],
  ['老王', 'Toyota GR86', '#f2994a'],
  ['Ken', 'BMW M3', '#27ae60'],
  ['Amy', 'Hyundai Ioniq 5', '#9b51e0'],
  ['Leo', 'Honda Civic Type R', '#e91e63'],
  ['Mia', 'Mazda MX-5', '#00bcd4'],
  ['Jay', 'Porsche Taycan', '#795548'],
  ['Rex', 'Subaru WRX', '#3f51b5'],
  ['Ivy', 'Volvo EX30', '#8bc34a'],
  ['Sam', 'Ford Mustang', '#ff5722'],
  ['Zoe', 'Kia EV6', '#607d8b'],
];

const DEFAULT_MEET = [25.034, 121.5645]; // 台北 101
const TICK_MS = 2000;
const OSRM_URL = (process.env.OSRM_URL || 'https://router.project-osrm.org').replace(/\/$/, '');
const OSRM_GAP_MS = Number(process.env.OSRM_GAP_MS || 1100); // public demo server: max 1 req/s

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 用 OSRM 規劃沿道路的路線；失敗回傳 null（改用直線模式）
async function fetchRoute(from, to) {
  const url = `${OSRM_URL}/route/v1/driving/${from[1]},${from[0]};${to[1]},${to[0]}?overview=full&geometries=geojson`;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'carmeet-demo/1.0' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const coords = data.routes?.[0]?.geometry?.coordinates;
    if (!coords || coords.length < 2) throw new Error('no route');
    const pts = coords.map(([lng, lat]) => [lat, lng]);
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + distance(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]));
    return { pts, cum, total: cum[cum.length - 1] };
  } catch (e) {
    console.warn('[sim] OSRM route failed, fallback to straight line:', e.message);
    return null;
  }
}

function pointOnRoute(route, s) {
  const { pts, cum } = route;
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    cum[mid] <= s ? (lo = mid) : (hi = mid);
  }
  const a = pts[lo], b = pts[hi];
  const seg = cum[hi] - cum[lo] || 1;
  const k = Math.min(1, Math.max(0, (s - cum[lo]) / seg));
  // 方向：用前方約 15m 的點，避免短線段造成抖動
  let j = hi;
  while (j < cum.length - 1 && cum[j] - s < 15) j++;
  const ahead = pts[j];
  const lat = a[0] + (b[0] - a[0]) * k;
  const lng = a[1] + (b[1] - a[1]) * k;
  return { lat, lng, heading: bearing(lat, lng, ahead[0], ahead[1]) };
}

export function createSim({ ingest, postMessage }) {
  const sims = new Map(); // eventId -> { timer, cars, cancelled }

  const upsertUser = db.prepare(
    `INSERT INTO users (id, nickname, car_model, car_color, is_sim, created_at)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(id) DO UPDATE SET nickname=excluded.nickname, car_model=excluded.car_model, car_color=excluded.car_color`
  );
  const addMember = db.prepare(
    `INSERT OR IGNORE INTO event_members (event_id, user_id, role, sharing, joined_at) VALUES (?, ?, 'member', 1, ?)`
  );

  function stop(eventId) {
    const s = sims.get(eventId);
    if (s) {
      clearInterval(s.timer);
      s.cancelled = true;
    }
    sims.delete(eventId);
  }

  function start(eventId, count = 6) {
    stop(eventId);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId);
    if (!ev) return 0;
    const meet = ev.meet_lat != null ? [ev.meet_lat, ev.meet_lng] : DEFAULT_MEET;
    const n = Math.max(1, Math.min(count, NAMES.length));
    const now = Date.now();
    const cars = [];
    for (let i = 0; i < n; i++) {
      const [name, model, color] = NAMES[i];
      const id = `sim_${eventId}_${i}`;
      upsertUser.run(id, `${name}（模擬）`, model, color, now);
      addMember.run(eventId, id, now);
      const dist = 3000 + Math.random() * 7000;
      const brng = (i * 360) / n + Math.random() * 30; // 平均分散在各方向
      const [lat, lng] = destination(meet[0], meet[1], brng, dist);
      cars.push({
        id,
        lat,
        lng,
        heading: null,
        speed: 0,
        cruise: (40 + Math.random() * 40) / 3.6,
        departAt: now + 3000 + Math.random() * 12000,
        departed: false,
        arrived: false,
        jamUntil: 0,
        wobble: Math.random() * 1000,
        lastSent: 0,
        route: null,
        routeReady: false,
        s: 0,
        battery: i === 1 ? 23 : Math.round(45 + Math.random() * 55), // 第 2 台低電量，示範警示
        drain: 0.04 + Math.random() * 0.05,
        dropAt: i === 2 ? now + 40000 : 0, // 第 3 台中途失聯 75 秒，示範斷訊
        dropUntil: 0,
      });
    }
    const state = { timer: null, cars, cancelled: false };
    sims.set(eventId, state);

    // 逐台向 OSRM 取路線（遵守公共伺服器頻率限制）
    (async () => {
      for (const c of cars) {
        if (state.cancelled) return;
        c.route = await fetchRoute([c.lat, c.lng], meet);
        if (c.route) {
          const p = pointOnRoute(c.route, 0);
          c.lat = p.lat;
          c.lng = p.lng;
          c.heading = p.heading;
        }
        c.routeReady = true;
        await sleep(OSRM_GAP_MS);
      }
    })();

    const tick = () => {
      const t = Date.now();
      const dt = TICK_MS / 1000;
      for (const c of cars) {
        if (!c.departed) {
          if (c.routeReady && t >= c.departAt) {
            c.departed = true;
            postMessage(eventId, c.id, 'quick', '🚗 出發了');
          } else {
            if (c.routeReady && t - c.lastSent > 10000) send(c, t);
            continue;
          }
        }
        if (c.arrived) {
          c.speed = 0;
          if (t - c.lastSent > 10000) send(c, t);
          continue;
        }

        // 塞車事件
        if (!c.jamUntil && Math.random() < 0.004) {
          c.jamUntil = t + 20000 + Math.random() * 20000;
          postMessage(eventId, c.id, 'quick', '🐢 塞車中');
        }
        if (c.jamUntil && t > c.jamUntil) c.jamUntil = 0;

        if (c.route) {
          const remain = c.route.total - c.s;
          const target = c.jamUntil ? 2 + Math.random() * 3 : c.cruise * (remain < 600 ? 0.45 : 1) * (0.85 + Math.random() * 0.3);
          c.speed += (target - c.speed) * 0.35;
          c.s = Math.min(c.route.total, c.s + c.speed * dt);
          const p = pointOnRoute(c.route, c.s);
          c.lat = p.lat;
          c.lng = p.lng;
          c.heading = p.heading;
          if (c.route.total - c.s < 5) arrive(c, t);
          else send(c, t);
        } else {
          // 備援：直線駛向集合點
          const d = distance(c.lat, c.lng, meet[0], meet[1]);
          if (d < 120) {
            arrive(c, t);
            continue;
          }
          const target = c.jamUntil ? 3 : c.cruise * (d < 800 ? 0.5 : 1);
          c.speed += (target - c.speed) * 0.35;
          c.wobble += 0.15;
          const desired = bearing(c.lat, c.lng, meet[0], meet[1]) + Math.sin(c.wobble) * (d > 1500 ? 35 : 10);
          const cur = c.heading ?? desired;
          c.heading = (cur + Math.max(-25, Math.min(25, angleDiff(cur, desired))) + 360) % 360;
          const step = Math.min(c.speed * dt, Math.max(d - 50, 5));
          [c.lat, c.lng] = destination(c.lat, c.lng, c.heading, step);
          send(c, t);
        }
      }
    };

    function arrive(c, t) {
      c.arrived = true;
      c.speed = 0;
      postMessage(eventId, c.id, 'quick', '🏁 到了');
      send(c, t);
    }

    function send(c, t) {
      c.battery = Math.max(1, c.battery - c.drain);
      if (c.dropAt && t >= c.dropAt) {
        c.dropUntil = t + 75000;
        c.dropAt = 0;
      }
      if (c.dropUntil && t < c.dropUntil) return; // 模擬隧道/山區斷訊
      c.lastSent = t;
      const alt = 15 + 60 * (1 + Math.sin(c.lat * 900) * Math.cos(c.lng * 700)); // 假地形高度
      ingest(eventId, c.id, [{ ts: t, lat: c.lat, lng: c.lng, speed: c.speed, heading: c.heading, accuracy: 4 + Math.random() * 6, alt, battery: c.battery }], 'sim');
    }

    state.timer = setInterval(tick, TICK_MS);
    return n;
  }

  return { start, stop, isRunning: (id) => sims.has(id) };
}
