import { createApp, reactive, ref, computed, nextTick, watch } from '/vendor/vue.esm-browser.prod.js';

const MAP_STYLE = 'https://tiles.openfreemap.org/styles/liberty';
const DEFAULT_CENTER = [121.5645, 25.034]; // 台北 101
const QUICK = ['🚗 出發了', '⛽ 加油中', '🐢 塞車中', '⚠️ 我落後了', '🏁 到了'];
const ANIM_MS = 1000;
const STALE_MS = 60000;
const TRAIL_LEN = 40;

// ---------- api ----------
let token = localStorage.getItem('cm_token') || '';
let onUnauthorized = () => {};
async function api(method, path, body) {
  const res = await fetch('/api/v1' + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    onUnauthorized();
    throw new Error('請重新登入');
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || res.statusText);
  return data;
}

// ---------- geo ----------
const toRad = (d) => (d * Math.PI) / 180;
function haversine(aLat, aLng, bLat, bLng) {
  const dLat = toRad(bLat - aLat), dLng = toRad(bLng - aLng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(s));
}
const lerp = (a, b, k) => a + (b - a) * k;
const lerpAngle = (a, b, k) => a + ((((b - a) % 360) + 540) % 360 - 180) * k;

// ---------- non-reactive map state ----------
let map = null;
let socket = null;
let rafId = null;
const anim = new Map(); // userId -> { from, to, t0 }
const trails = new Map(); // userId -> [[lng,lat]...]
let watchId = null;
let flushTimer = null;
let buffer = [];
let wakeLock = null;
let compassHeading = null;
let lastGeo = null;
let replayRaf = null;

const fc = (features) => ({ type: 'FeatureCollection', features });

createApp({
  setup() {
    const view = ref('login');
    const config = reactive({ google_client_id: null, demo_login: true });
    const me = ref({});
    const loginForm = reactive({ nickname: '', car_model: '', car_color: '#2f80ed' });
    const profile = reactive({ nickname: '', car_model: '', car_color: '#2f80ed' });
    const events = ref([]);
    const createForm = reactive({ title: '', meet_name: '' });
    const joinCode = ref('');
    const tokens = ref([]);
    const newToken = ref('');

    const event = ref(null);
    const members = ref([]);
    const lastPos = reactive({});
    const online = ref(new Set());
    const messages = ref([]);
    const unread = ref(0);
    const chatInput = ref('');
    const msgBox = ref(null);
    const tab = ref('members');
    const sheetOpen = ref(true);
    const showMenu = ref(false);
    const showInvite = ref(false);
    const pickMeet = ref(false);
    const sharing = ref(false);
    const gpsInfo = ref('');
    const socketOk = ref(false);
    const toast = ref('');
    const nowTick = ref(Date.now());
    const selected = ref(null);
    const follow = ref(false);
    const soundOn = ref(true);
    const eventLog = ref([]);
    const replay = reactive({ loading: false, users: [], start: 0, end: 0, t: 0, playing: false, speed: 30, follow: '' });

    setInterval(() => (nowTick.value = Date.now()), 1000);

    // ---------- utils ----------
    let toastTimer;
    function say(msg) {
      toast.value = msg;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => (toast.value = ''), 2500);
    }
    const ago = (ts) => {
      const s = Math.max(0, Math.round((nowTick.value - ts) / 1000));
      if (s < 60) return s + ' 秒前';
      if (s < 3600) return Math.round(s / 60) + ' 分前';
      return Math.round(s / 3600) + ' 小時前';
    };
    const clock = (ts, sec) =>
      new Date(ts).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', ...(sec ? { second: '2-digit' } : {}), hour12: false });
    const kmh = (v) => (v == null ? '—' : Math.round(v * 3.6));
    const srcLabel = (s) => ({ web: '網頁', traccar: '背景', sim: '模擬', app: 'App' }[s] || s);
    const distLabel = (p) => {
      const e = event.value;
      if (!e || e.meet_lat == null) return '';
      const d = haversine(p.lat, p.lng, e.meet_lat, e.meet_lng);
      return d < 1000 ? `距集合 ${Math.round(d)} m` : `距集合 ${(d / 1000).toFixed(1)} km`;
    };
    const qrSvg = (text) => {
      if (!text || !window.qrcode) return '';
      const q = window.qrcode(0, 'M');
      q.addData(text);
      q.make();
      return q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    };
    async function copy(text) {
      try {
        await navigator.clipboard.writeText(text);
        say('已複製');
      } catch {
        prompt('複製：', text);
      }
    }
    const ingestUrl = computed(() => `${location.origin}/ingest/osmand`);
    const inviteUrl = computed(() => (event.value ? `${location.origin}/?join=${event.value.invite_code}` : ''));
    const isOwner = computed(() => event.value?.owner_id === me.value.id);
    const onlineCount = computed(() => online.value.size);
    const memberMap = computed(() => Object.fromEntries(members.value.map((m) => [m.user_id, m])));
    const memberRows = computed(() =>
      members.value
        .map((m) => ({ ...m, last: lastPos[m.user_id] || m.last }))
        .sort((a, b) => (b.user_id === me.value.id) - (a.user_id === me.value.id) || online.value.has(b.user_id) - online.value.has(a.user_id) || (b.last?.ts || 0) - (a.last?.ts || 0))
    );
    const replayElapsed = computed(() => {
      const s = Math.round((replay.t - replay.start) / 1000);
      return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    });

    // ---------- mini GCS：遙測、狀態、警示 ----------
    const CARD = ['北', '東北', '東', '東南', '南', '西南', '西', '西北'];
    const isDesktop = () => innerWidth >= 900;
    function statusOf(last) {
      if (!last) return { key: 'none', label: '無資料' };
      const age = nowTick.value - last.ts;
      if (age > 60000) return { key: 'lost', label: '失聯' };
      if (age > 15000) return { key: 'weak', label: '訊號弱' };
      const e = event.value;
      if (e?.meet_lat != null && haversine(last.lat, last.lng, e.meet_lat, e.meet_lng) < 150) return { key: 'arrived', label: '已抵達' };
      if ((last.speed ?? 0) > 1.5) return { key: 'moving', label: '行駛中' };
      return { key: 'stopped', label: '停車' };
    }
    function teleOf(m) {
      const last = lastPos[m.user_id] || m.last;
      const age = last ? nowTick.value - last.ts : Infinity;
      const e = event.value;
      const d = last && e?.meet_lat != null ? haversine(last.lat, last.lng, e.meet_lat, e.meet_lng) : null;
      const h = last?.heading;
      const spdMs = last?.speed ?? null;
      let eta = '—';
      if (d != null && d < 150) eta = '已抵達';
      else if (d != null && spdMs > 3) {
        const min = Math.round(d / (spdMs * 0.8) / 60); // 0.8：路線比直線長的粗略係數
        eta = min < 1 ? '< 1 分' : min + ' 分';
      }
      return {
        uid: m.user_id,
        name: m.nickname,
        color: m.car_color,
        isMe: m.user_id === me.value.id,
        online: online.value.has(m.user_id),
        st: statusOf(last),
        spd: spdMs == null ? '—' : Math.round(spdMs * 3.6),
        hdgRaw: h ?? null,
        hdg: h == null ? '—' : Math.round(h) + '°',
        card: h == null ? '方向' : CARD[Math.round(h / 45) % 8],
        alt: last?.alt == null ? '—' : Math.round(last.alt),
        src: last ? srcLabel(last.source) : '—',
        acc: last?.accuracy == null ? '—' : Math.round(last.accuracy),
        link: age < 5000 ? 4 : age < 10000 ? 3 : age < 15000 ? 2 : age < 60000 ? 1 : 0,
        ageLabel: !last ? '—' : age < 60000 ? Math.round(age / 1000) + 's' : ago(last.ts),
        dist: d == null ? '—' : d < 1000 ? Math.round(d) : (d / 1000).toFixed(1),
        distUnit: d == null ? '距集合' : d < 1000 ? 'm 距集合' : 'km 距集合',
        distM: d,
        eta,
      };
    }
    const teleRows = computed(() => memberRows.value.map(teleOf));
    const statusCount = computed(() => {
      const c = { moving: 0, stopped: 0, arrived: 0, weak: 0, lost: 0, none: 0 };
      for (const t of teleRows.value) c[t.st.key]++;
      return c;
    });
    const alertCount = computed(() => statusCount.value.lost);
    const selTele = computed(() => {
      const m = members.value.find((x) => x.user_id === selected.value);
      return m ? teleOf(m) : null;
    });

    function selectCar(uid, fly) {
      selected.value = uid || null;
      if (!uid) follow.value = false;
      if (uid && fly) {
        const p = lastPos[uid];
        if (p) flyTo(p.lat, p.lng, 15);
        if (!isDesktop() && innerHeight < 800) sheetOpen.value = false;
      }
      scheduleRender();
    }
    function toggleFollow() {
      follow.value = !follow.value;
      if (follow.value) {
        const p = lastPos[selected.value];
        if (p) flyTo(p.lat, p.lng, 15);
      }
    }
    const DIRECT = ['等你！', '到哪啦？', '慢慢來，注意安全', '我們先出發囉', '在集合點等你', '請回報狀況'];
    const incoming = ref(null);
    let incomingTimer;
    async function sendDirect(text) {
      const t = selTele.value;
      if (!t || t.isMe) return;
      await postMsg({ type: 'direct', body: text, to_user_id: t.uid });
      say(`已傳給 ${t.name}：${text}`);
    }
    function sendDirectCustom() {
      const text = prompt(`傳訊息給 ${selTele.value?.name}`, '');
      if (text?.trim()) sendDirect(text.trim().slice(0, 200));
    }
    function showIncoming(m) {
      incoming.value = m;
      clearTimeout(incomingTimer);
      incomingTimer = setTimeout(() => (incoming.value = null), 8000);
      if (soundOn.value) beep(2);
      navigator.vibrate?.([200, 100, 200]);
    }

    let logSeq = 0;
    const prevState = new Map(); // uid -> { st, low, lag }
    function logEvent(uid, name, text, level) {
      eventLog.value.unshift({ id: ++logSeq, ts: Date.now(), uid, name, text, level });
      if (eventLog.value.length > 100) eventLog.value.length = 100;
      if (level === 'danger' || level === 'warn') {
        if (uid !== me.value.id) say(`${name}：${text}`);
        if (soundOn.value && level === 'danger') beep(2);
        else if (soundOn.value) beep(1);
      }
    }
    function checkAlerts() {
      if (view.value !== 'event' || !event.value) return;
      const rows = teleRows.value;
      const active = rows.filter((t) => t.distM != null && ['moving', 'stopped'].includes(t.st.key));
      const lead = active.length ? Math.min(...active.map((t) => t.distM)) : null;
      for (const t of rows) {
        if (t.st.key === 'none') continue;
        const p = prevState.get(t.uid);
        const lag = lead != null && t.distM != null && ['moving', 'stopped'].includes(t.st.key) && t.distM - lead > (p?.lag ? 2000 : 3000);
        if (p) {
          if (p.st !== t.st.key) {
            if (t.st.key === 'lost') logEvent(t.uid, t.name, '失聯超過 60 秒', 'danger');
            else if (t.st.key === 'weak') logEvent(t.uid, t.name, '訊號弱（15 秒未更新）', 'warn');
            else if (t.st.key === 'arrived') logEvent(t.uid, t.name, '抵達集合點', 'ok');
            else if (p.st === 'lost' || p.st === 'weak') logEvent(t.uid, t.name, '恢復連線', 'ok');
            else if (t.st.key === 'moving' && p.st === 'stopped' && !p.departed) logEvent(t.uid, t.name, '出發', 'info');
          }
          if (lag && !p.lag) logEvent(t.uid, t.name, `落後領先車 ${((t.distM - lead) / 1000).toFixed(1)} km`, 'warn');
        }
        prevState.set(t.uid, { st: t.st.key, lag, departed: p?.departed || t.st.key === 'moving' });
      }
    }
    setInterval(checkAlerts, 2000);

    let audioCtx = null;
    function beep(times = 1) {
      try {
        audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
        for (let i = 0; i < times; i++) {
          const o = audioCtx.createOscillator(), g = audioCtx.createGain();
          o.frequency.value = times > 1 ? 880 : 660;
          o.connect(g);
          g.connect(audioCtx.destination);
          const t0 = audioCtx.currentTime + i * 0.25;
          g.gain.setValueAtTime(0.0001, t0);
          g.gain.exponentialRampToValueAtTime(0.25, t0 + 0.02);
          g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.18);
          o.start(t0);
          o.stop(t0 + 0.2);
        }
      } catch {}
    }


    // ---------- session ----------
    function setSession(d) {
      token = d.access_token;
      localStorage.setItem('cm_token', token);
      me.value = d.user;
      afterLogin();
    }
    function logout() {
      token = '';
      localStorage.removeItem('cm_token');
      cleanupEvent();
      me.value = {};
      view.value = 'login';
      location.hash = '';
      nextTick(renderGoogle);
    }
    onUnauthorized = logout;

    async function demoLogin() {
      try {
        setSession(await api('POST', '/auth/demo', loginForm));
      } catch (e) {
        say(e.message);
      }
    }
    function renderGoogle() {
      if (!config.google_client_id || view.value !== 'login') return;
      if (!window.google?.accounts?.id) return setTimeout(renderGoogle, 300);
      window.google.accounts.id.initialize({
        client_id: config.google_client_id,
        callback: async (r) => {
          try {
            setSession(await api('POST', '/auth/google', { id_token: r.credential }));
          } catch (e) {
            say(e.message);
          }
        },
      });
      const el = document.getElementById('gbtn');
      if (el) window.google.accounts.id.renderButton(el, { theme: 'filled_black', size: 'large', shape: 'pill', text: 'signin_with' });
    }

    async function afterLogin() {
      Object.assign(profile, { nickname: me.value.nickname, car_model: me.value.car_model, car_color: me.value.car_color });
      const join = new URLSearchParams(location.search).get('join');
      if (join) {
        history.replaceState(null, '', '/');
        return joinEvent(join);
      }
      const m = location.hash.match(/^#\/event\/(.+)$/);
      if (m) return openEvent(m[1]);
      go('home');
    }

    async function go(v) {
      view.value = v;
      if (v === 'home') {
        location.hash = '';
        events.value = await api('GET', '/events').catch(() => []);
      }
      if (v === 'settings') tokens.value = await api('GET', '/me/ingest-tokens').catch(() => []);
    }

    // ---------- home ----------
    async function createEvent() {
      try {
        const center = await currentCenter();
        const ev = await api('POST', '/events', { ...createForm, meet_lat: center[1], meet_lng: center[0] });
        createForm.title = createForm.meet_name = '';
        openEvent(ev.id);
        say('已建立，可從選單調整集合點');
      } catch (e) {
        say(e.message);
      }
    }
    function currentCenter() {
      return new Promise((resolve) => {
        if (!navigator.geolocation) return resolve(DEFAULT_CENTER);
        navigator.geolocation.getCurrentPosition(
          (p) => resolve([p.coords.longitude, p.coords.latitude]),
          () => resolve(DEFAULT_CENTER),
          { timeout: 5000, maximumAge: 60000 }
        );
      });
    }
    async function joinEvent(code) {
      try {
        const ev = await api('POST', '/events/join', { invite_code: code });
        joinCode.value = '';
        openEvent(ev.id);
      } catch (e) {
        say(e.message);
        go('home');
      }
    }

    // ---------- settings ----------
    async function saveProfile() {
      me.value = await api('PATCH', '/me', profile);
      say('已儲存');
    }
    async function createToken() {
      const t = await api('POST', '/me/ingest-tokens');
      newToken.value = t.token;
      tokens.value = await api('GET', '/me/ingest-tokens');
    }
    async function deleteToken(id) {
      if (!confirm('撤銷這個 Token？')) return;
      await api('DELETE', '/me/ingest-tokens/' + id);
      tokens.value = await api('GET', '/me/ingest-tokens');
    }

    // ---------- event ----------
    async function openEvent(id) {
      cleanupEvent();
      try {
        event.value = await api('GET', '/events/' + id);
      } catch (e) {
        say(e.message);
        return go('home');
      }
      location.hash = '#/event/' + id;
      view.value = 'event';
      tab.value = 'members';
      sheetOpen.value = true;
      unread.value = 0;
      for (const k of Object.keys(lastPos)) delete lastPos[k];
      await Promise.all([loadMembers(), loadMessages()]);
      await nextTick();
      initMap();
      connectSocket();
    }

    function cleanupEvent() {
      stopShare(false);
      stopPlay();
      socket?.disconnect();
      socket = null;
      cancelAnimationFrame(rafId);
      rafId = null;
      clearMarkers();
      map?.remove();
      map = null;
      anim.clear();
      trails.clear();
      online.value = new Set();
      event.value = null;
      members.value = [];
      messages.value = [];
      replay.users = [];
      selected.value = null;
      follow.value = false;
      eventLog.value = [];
      prevState.clear();
      arrivedOrder.clear();
    }
    function leaveEvent() {
      cleanupEvent();
      go('home');
    }

    let membersLoading = null;
    async function loadMembers() {
      if (!event.value) return;
      membersLoading ||= api('GET', `/events/${event.value.id}/members`).then((r) => {
        members.value = r;
        for (const m of r) if (m.last && !lastPos[m.user_id]) onPositions([m.last]);
      }).finally(() => (membersLoading = null));
      return membersLoading;
    }
    async function loadMessages() {
      messages.value = await api('GET', `/events/${event.value.id}/messages?limit=100`);
      scrollChat();
    }

    // ---------- map ----------
    const CAR_SVG = `<svg viewBox="0 0 28 48" width="26" height="44" aria-hidden="true">
      <rect x="2" y="2" width="24" height="44" rx="9" fill="var(--c)" stroke="#fff" stroke-width="2.5"/>
      <path d="M6.5 14.5 Q14 9.5 21.5 14.5 L20.5 20.5 Q14 18.5 7.5 20.5 Z" fill="#141a24" opacity=".85"/>
      <rect x="7.5" y="22" width="13" height="12" rx="3" fill="#fff" opacity=".22"/>
      <path d="M7.5 36 Q14 38 20.5 36 L21.5 41 Q14 43.5 6.5 41 Z" fill="#141a24" opacity=".7"/>
      <circle cx="7.5" cy="5" r="1.8" fill="#fffbe0"/><circle cx="20.5" cy="5" r="1.8" fill="#fffbe0"/>
    </svg>`;
    const liveMarkers = new Map();
    const replayMarkers = new Map();
    let meetMarker = null;
    let roadLayers = [];
    const ROAD_EXCLUDE = new Set(['path', 'track', 'rail', 'transit', 'ferry', 'aerialway', 'bridleway', 'cycleway', 'footway', 'steps', 'pedestrian']);
    const SNAP_MAX_M = 35;
    const SNAP_MIN_ZOOM = 13;

    function initMap() {
      const e = event.value;
      const center = e.meet_lat != null ? [e.meet_lng, e.meet_lat] : DEFAULT_CENTER;
      map = new maplibregl.Map({ container: 'map', style: MAP_STYLE, center, zoom: 13, attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false });
      map.touchZoomRotate.disableRotation();
      applyPadding();
      map.on('load', () => {
        roadLayers = map
          .getStyle()
          .layers.filter((l) => l.type === 'line' && (l['source-layer'] === 'transportation' || l.metadata?.['carmeet:road']))
          .map((l) => l.id);
        map.addSource('trails', { type: 'geojson', data: fc([]) });
        map.addSource('replay-tracks', { type: 'geojson', data: fc([]) });
        map.addLayer({ id: 'trails', type: 'line', source: 'trails', paint: { 'line-color': ['get', 'color'], 'line-width': 4, 'line-opacity': 0.5 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
        map.addLayer({ id: 'replay-tracks', type: 'line', source: 'replay-tracks', paint: { 'line-color': ['get', 'color'], 'line-width': 4, 'line-opacity': 0.55 }, layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' } });
        renderMeet();
        resnapAll();
        if (Object.keys(lastPos).length) fitAll();
      });
      map.on('idle', onMapIdle);
      map.on('dragstart', () => {
        if (follow.value) {
          follow.value = false;
          say('已停止跟隨');
        }
      });
      map.on('click', (ev) => {
        if (pickMeet.value) setMeet(ev.lngLat);
        showMenu.value = false;
      });
    }

    function onMapIdle() {
      // 視野改變、圖磚載入完成後重新貼路
      resnapAll();
      snapCache.clear();
      if (tab.value === 'replay') renderReplay();
    }

    const mapPadding = () =>
      isDesktop()
        ? { top: 70, bottom: 20, left: 0, right: sheetOpen.value ? 420 : 0 }
        : { top: 70, bottom: (sheetOpen.value ? Math.round(innerHeight * 0.46) : 100) + 70, left: 0, right: 0 };
    function applyPadding() {
      map?.setPadding(mapPadding());
    }
    watch(sheetOpen, () => map?.easeTo({ padding: mapPadding(), duration: 250 }));
    addEventListener('resize', () => applyPadding());

    function renderMeet() {
      const e = event.value;
      if (!map || !e) return;
      if (e.meet_lat == null) {
        meetMarker?.remove();
        meetMarker = null;
        return;
      }
      if (!meetMarker) {
        const el = document.createElement('div');
        el.className = 'meet-marker';
        el.innerHTML = '<div class="meet-pin"><span>🏁</span></div><div class="meet-label"></div>';
        meetMarker = new maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat([e.meet_lng, e.meet_lat]).addTo(map);
      }
      meetMarker.setLngLat([e.meet_lng, e.meet_lat]);
      meetMarker.getElement().querySelector('.meet-label').textContent = '集合點' + (e.meet_name ? '・' + e.meet_name : '');
    }

    async function setMeet(lngLat) {
      pickMeet.value = false;
      const name = prompt('集合點名稱', event.value.meet_name || '') ?? event.value.meet_name;
      try {
        event.value = { ...event.value, ...(await api('PATCH', `/events/${event.value.id}`, { meet_lat: lngLat.lat, meet_lng: lngLat.lng, meet_name: name })) };
        renderMeet();
        say('集合點已更新');
      } catch (e) {
        say(e.message);
      }
    }

    // ----- 貼路：把位置投影到地圖上實際畫出的道路線段 -----
    const norm = (a) => ((a % 360) + 360) % 360;
    const angDiff = (a, b) => Math.abs((((b - a) % 360) + 540) % 360 - 180);
    function snapToRoad(lng, lat, heading) {
      if (!map || !roadLayers.length || map.getZoom() < SNAP_MIN_ZOOM) return null;
      const pt = map.project([lng, lat]);
      const cv = map.getCanvas();
      const r = 30;
      if (pt.x < -r || pt.y < -r || pt.x > cv.clientWidth + r || pt.y > cv.clientHeight + r) return null;
      let feats;
      try {
        feats = map.queryRenderedFeatures([[pt.x - r, pt.y - r], [pt.x + r, pt.y + r]], { layers: roadLayers });
      } catch {
        return null;
      }
      const kx = Math.cos(toRad(lat)) * 111320, ky = 110540;
      let best = null;
      for (const f of feats) {
        if (ROAD_EXCLUDE.has(f.properties?.class)) continue;
        const g = f.geometry;
        const lines = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
        for (const line of lines) {
          for (let i = 0; i < line.length - 1; i++) {
            const ax = (line[i][0] - lng) * kx, ay = (line[i][1] - lat) * ky;
            const bx = (line[i + 1][0] - lng) * kx, by = (line[i + 1][1] - lat) * ky;
            const dx = bx - ax, dy = by - ay;
            const len2 = dx * dx + dy * dy;
            if (!len2) continue;
            const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
            const px = ax + t * dx, py = ay + t * dy;
            const d = Math.hypot(px, py);
            if (d > SNAP_MAX_M) continue;
            const segB = norm((Math.atan2(dx, dy) * 180) / Math.PI);
            let dir = segB, pen = 0;
            if (heading != null) {
              const d1 = angDiff(segB, heading), d2 = angDiff(segB + 180, heading);
              dir = d1 <= d2 ? segB : norm(segB + 180);
              pen = Math.min(d1, d2) * 0.4; // 每差 1° 視同多 0.4 m
            }
            const score = d + pen;
            if (!best || score < best.score) best = { score, px, py, dir };
          }
        }
      }
      if (!best) return null;
      return { lng: lng + best.px / kx, lat: lat + best.py / ky, heading: heading != null ? best.dir : null };
    }
    function snapped(p) {
      const s = snapToRoad(p.lng, p.lat, p.heading);
      return s ? { lat: s.lat, lng: s.lng, h: s.heading ?? p.heading ?? 0 } : { lat: p.lat, lng: p.lng, h: p.heading ?? 0 };
    }
    function resnapAll() {
      for (const [uid, a] of anim) {
        const p = lastPos[uid];
        if (p) a.to = snapped(p);
      }
      scheduleRender();
    }

    // ----- 車輛圖示 -----
    function upsertMarker(store, uid, props) {
      let m = store.get(uid);
      if (!m) {
        const el = document.createElement('div');
        el.className = 'car-marker';
        el.innerHTML = `<div class="car-pulse"></div><div class="car-rot">${CAR_SVG}</div><div class="car-badge"></div><div class="car-label"><span class="nm"></span><span class="sp"></span></div>`;
        el.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (store === liveMarkers) selectCar(uid, false);
        });
        const marker = new maplibregl.Marker({ element: el, anchor: 'center' }).setLngLat([props.lng, props.lat]).addTo(map);
        m = { marker, el, rot: el.querySelector('.car-rot'), badge: el.querySelector('.car-badge'), nm: el.querySelector('.nm'), sp: el.querySelector('.sp'), last: {} };
        store.set(uid, m);
      }
      const L = m.last;
      m.marker.setLngLat([props.lng, props.lat]);
      const off = props.offset || [0, 0];
      const offKey = off.join(',');
      if (L.off !== offKey) m.marker.setOffset(off);
      const rot = Math.round(props.heading * 2) / 2;
      if (L.rot !== rot) m.rot.style.transform = `rotate(${rot}deg)`;
      if (L.color !== props.color) m.el.style.setProperty('--c', props.color);
      if (L.name !== props.name) {
        m.nm.textContent = props.name;
        m.badge.textContent = (props.name || '?').trim().charAt(0);
      }
      const sp = props.speed == null || props.stale || props.parked ? '' : `${Math.round(props.speed * 3.6)}`;
      if (L.sp !== sp) m.sp.textContent = sp ? sp + ' km/h' : '';
      const cls = `car-marker${props.me ? ' me' : ''}${props.stale ? ' stale' : ''}${props.hasHeading ? '' : ' nohead'}${props.sel ? ' sel' : ''}${props.parked ? ' parked' : ''}`;
      if (L.cls !== cls) m.el.className = cls;
      if (L.z !== (props.me ? 3 : 2)) m.el.style.zIndex = props.me ? 3 : 2;
      m.last = { rot, color: props.color, name: props.name, sp, cls, z: props.me ? 3 : 2, off: offKey };
    }
    function pruneMarkers(store, keep) {
      for (const [uid, m] of store) {
        if (!keep.has(uid)) {
          m.marker.remove();
          store.delete(uid);
        }
      }
    }
    function clearMarkers() {
      pruneMarkers(liveMarkers, new Set());
      pruneMarkers(replayMarkers, new Set());
      meetMarker?.remove();
      meetMarker = null;
    }

    function onPositions(arr) {
      const t = performance.now();
      let unknown = false;
      for (const p of arr) {
        if (!p) continue;
        const prev = lastPos[p.user_id];
        if (prev && prev.ts > p.ts) continue;
        lastPos[p.user_id] = p;
        if (!memberMap.value[p.user_id]) unknown = true;
        const cur = anim.get(p.user_id);
        const to = snapped(p);
        const from = cur ? currentAnimPos(cur, t) : to;
        anim.set(p.user_id, { from, to, t0: t, hasHeading: p.heading != null });
        if (follow.value && p.user_id === selected.value && map) map.easeTo({ center: [to.lng, to.lat], duration: ANIM_MS, easing: (k) => k });
        const tr = trails.get(p.user_id) || [];
        tr.push([to.lng, to.lat]);
        if (tr.length > TRAIL_LEN) tr.shift();
        trails.set(p.user_id, tr);
      }
      if (unknown) loadMembers();
      scheduleRender();
    }
    function currentAnimPos(a, t) {
      const k = Math.min(1, (t - a.t0) / ANIM_MS);
      return { lat: lerp(a.from.lat, a.to.lat, k), lng: lerp(a.from.lng, a.to.lng, k), h: lerpAngle(a.from.h, a.to.h, k) };
    }
    function scheduleRender() {
      if (!rafId) rafId = requestAnimationFrame(renderCars);
    }
    // 抵達集合點（150 m 內且幾乎靜止）的車：一律停在集合點，依抵達順序排成停車格
    const ARRIVE_M = 150;
    const arrivedOrder = new Map(); // uid -> 首次抵達時間
    function isParked(p) {
      const e = event.value;
      return !!(p && e?.meet_lat != null && (p.speed ?? 0) < 3 && haversine(p.lat, p.lng, e.meet_lat, e.meet_lng) < ARRIVE_M);
    }
    function parkingSlots(uids) {
      const PER_ROW = 4, DX = 70, DY = 62, TOP = 30;
      const slots = new Map();
      uids.forEach((uid, i) => {
        const row = Math.floor(i / PER_ROW);
        const inRow = Math.min(PER_ROW, uids.length - row * PER_ROW);
        const col = i % PER_ROW;
        slots.set(uid, [Math.round((col - (inRow - 1) / 2) * DX), TOP + row * DY]);
      });
      return slots;
    }

    function renderCars() {
      rafId = null;
      if (!map) return;
      const t = performance.now();
      let moving = false;
      const keep = new Set();
      if (tab.value !== 'replay') {
        const e = event.value;
        for (const uid of anim.keys()) {
          if (isParked(lastPos[uid])) arrivedOrder.has(uid) || arrivedOrder.set(uid, Date.now());
          else arrivedOrder.delete(uid);
        }
        const slots = parkingSlots([...arrivedOrder].sort((x, y) => x[1] - y[1]).map(([u]) => u));
        for (const [uid, a] of anim) {
          const m = memberMap.value[uid];
          const last = lastPos[uid];
          const slot = slots.get(uid);
          const pos = slot ? { lat: e.meet_lat, lng: e.meet_lng, h: 0 } : currentAnimPos(a, t);
          if (!slot && t - a.t0 < ANIM_MS) moving = true;
          keep.add(uid);
          upsertMarker(liveMarkers, uid, {
            offset: slot || [0, 0],
            parked: !!slot,
            lat: pos.lat,
            lng: pos.lng,
            heading: norm(pos.h),
            name: m?.nickname || '…',
            color: m?.car_color || '#888',
            speed: last?.speed,
            me: uid === me.value.id,
            stale: last ? Date.now() - last.ts > STALE_MS : true,
            hasHeading: slot ? true : a.hasHeading,
            sel: uid === selected.value,
          });
        }
      }
      pruneMarkers(liveMarkers, keep);
      if (map.getSource('trails')) {
        map.getSource('trails').setData(
          fc([...trails].filter(([, c]) => c.length > 1).map(([uid, c]) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: c }, properties: { color: memberMap.value[uid]?.car_color || '#888' } })))
        );
      }
      if (moving) scheduleRender();
    }
    setInterval(() => map && scheduleRender(), 5000); // 更新「過時」狀態

    function flyTo(lat, lng, zoom = 15) {
      if (map && lat != null) map.flyTo({ center: [lng, lat], zoom: Math.max(map.getZoom(), zoom) });
    }
    function flyToUser(uid) {
      const p = lastPos[uid];
      if (p) {
        flyTo(p.lat, p.lng, 16);
      } else say('此人尚無位置');
    }
    function centerMe() {
      const p = lastPos[me.value.id];
      if (p) return flyTo(p.lat, p.lng, 16);
      currentCenter().then(([lng, lat]) => flyTo(lat, lng, 16));
    }
    function fitAll() {
      if (!map) return;
      const pts = Object.values(lastPos).map((p) => [p.lng, p.lat]);
      const e = event.value;
      if (e?.meet_lat != null) pts.push([e.meet_lng, e.meet_lat]);
      if (!pts.length) return;
      const b = pts.reduce((bb, p) => bb.extend(p), new maplibregl.LngLatBounds(pts[0], pts[0]));
      map.fitBounds(b, { padding: 50, maxZoom: 15, duration: 600 });
    }

    // ---------- socket ----------
    function connectSocket() {
      const eid = event.value.id;
      socket = window.io({ auth: { token } });
      socket.on('connect', () => {
        socketOk.value = true;
        socket.emit('join', eid, (ack) => {
          if (!ack?.ok) return say('無法加入即時頻道');
          online.value = new Set(ack.online);
          onPositions(ack.live);
        });
      });
      socket.on('disconnect', () => (socketOk.value = false));
      socket.on('connect_error', () => (socketOk.value = false));
      socket.on('positions', onPositions);
      socket.on('message', (m) => {
        messages.value.push(m);
        if (tab.value !== 'chat' || !sheetOpen.value) unread.value++;
        if (m.to_user_id === me.value.id) showIncoming(m);
        else if ((m.type === 'quick' || m.type === 'direct') && m.user_id !== me.value.id) say(`${m.nickname}${m.to_nickname ? ' → ' + m.to_nickname : ''}：${m.body}`);
        scrollChat();
      });
      socket.on('member', () => loadMembers());
      socket.on('presence', (p) => {
        const s = new Set(online.value);
        p.online ? s.add(p.user_id) : s.delete(p.user_id);
        online.value = s;
      });
      socket.on('event', (ev) => {
        const was = event.value?.status;
        event.value = { ...event.value, ...ev };
        renderMeet();
        if (ev.status === 'ended' && was !== 'ended') {
          stopShare(false);
          say('活動已結束，可到「回放」觀看軌跡');
        }
      });
    }

    // ---------- sharing ----------
    async function toggleShare() {
      sharing.value ? stopShare(true) : startShare();
    }
    async function startShare() {
      if (!navigator.geolocation) return say('此瀏覽器不支援定位');
      if (!isSecureContext) return say('定位需要 HTTPS');
      try {
        await api('PATCH', `/events/${event.value.id}/members/me`, { sharing: true });
      } catch (e) {
        return say(e.message);
      }
      sharing.value = true;
      gpsInfo.value = '定位中…';
      watchId = navigator.geolocation.watchPosition(onGeo, onGeoErr, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
      flushTimer = setInterval(flush, 2000);
      requestWake();
    }
    async function stopShare(explicit) {
      if (watchId != null) navigator.geolocation.clearWatch(watchId);
      watchId = null;
      clearInterval(flushTimer);
      flushTimer = null;
      if (sharing.value) await flush();
      sharing.value = false;
      gpsInfo.value = '';
      wakeLock?.release?.().catch(() => {});
      wakeLock = null;
      if (explicit && event.value) api('PATCH', `/events/${event.value.id}/members/me`, { sharing: false }).catch(() => {});
    }
    function onGeo(pos) {
      const c = pos.coords;
      const moving = (c.speed ?? 0) > 0.8;
      const heading = moving && c.heading != null && !Number.isNaN(c.heading) ? c.heading : compassHeading;
      if (lastGeo && pos.timestamp - lastGeo.ts < 1000 && haversine(lastGeo.lat, lastGeo.lng, c.latitude, c.longitude) < 5) return;
      const p = { ts: pos.timestamp, lat: c.latitude, lng: c.longitude, speed: c.speed, heading, accuracy: c.accuracy, alt: c.altitude };
      lastGeo = { ...p, sentAt: Date.now() };
      gpsInfo.value = `±${Math.round(c.accuracy)}m`;
      if (c.accuracy > 100) return;
      buffer.push(p);
      if (buffer.length > 5000) buffer.splice(0, buffer.length - 5000);
      onPositions([{ user_id: me.value.id, ...p, source: 'web' }]);
    }
    function onGeoErr(e) {
      gpsInfo.value = e.code === 1 ? '未授權定位' : '定位失敗';
      if (e.code === 1) {
        say('請允許瀏覽器使用定位');
        stopShare(true);
      }
    }
    let flushing = false;
    async function flush() {
      // 靜止時 watchPosition 不會觸發：每 10 秒補送最後位置當心跳，避免被判定失聯
      if (sharing.value && lastGeo && !buffer.length && Date.now() - lastGeo.sentAt > 10000) {
        const hb = { ...lastGeo, ts: Date.now() };
        delete hb.sentAt;
        buffer.push(hb);
        lastGeo.sentAt = Date.now();
        onPositions([{ user_id: me.value.id, ...hb, source: 'web' }]);
      }
      if (flushing || !buffer.length || !event.value) return;
      flushing = true;
      const pts = buffer.splice(0, 500);
      try {
        await api('POST', `/events/${event.value.id}/positions`, { points: pts });
      } catch (e) {
        buffer.unshift(...pts);
        if (/ended|Sharing/.test(e.message)) stopShare(false);
      } finally {
        flushing = false;
      }
    }
    async function requestWake() {
      try {
        if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
      } catch {}
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && sharing.value) {
        requestWake();
        flush();
      }
    });
    async function enableCompass() {
      try {
        if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
          if ((await DeviceOrientationEvent.requestPermission()) !== 'granted') return say('未授權羅盤');
        }
        const h = (e) => {
          if (e.webkitCompassHeading != null) compassHeading = e.webkitCompassHeading;
          else if (e.absolute && e.alpha != null) compassHeading = (360 - e.alpha) % 360;
        };
        addEventListener('deviceorientationabsolute', h);
        addEventListener('deviceorientation', h);
        say('羅盤已啟用');
      } catch {
        say('此裝置不支援羅盤');
      }
    }

    // ---------- chat ----------
    function scrollChat() {
      nextTick(() => msgBox.value && (msgBox.value.scrollTop = msgBox.value.scrollHeight));
    }
    async function postMsg(body) {
      try {
        await api('POST', `/events/${event.value.id}/messages`, body);
      } catch (e) {
        say(e.message);
      }
    }
    const sendQuick = (text) => postMsg({ type: 'quick', body: text });
    async function sendText() {
      const body = chatInput.value.trim();
      if (!body) return;
      chatInput.value = '';
      postMsg({ type: 'text', body });
    }
    async function sendLocation() {
      const p = lastPos[me.value.id];
      if (p) return postMsg({ type: 'location', body: '我在這裡', lat: p.lat, lng: p.lng });
      const [lng, lat] = await currentCenter();
      postMsg({ type: 'location', body: '我在這裡', lat, lng });
    }

    // ---------- tabs / replay ----------
    function setTab(t) {
      tab.value = t;
      sheetOpen.value = true;
      if (t === 'chat') {
        unread.value = 0;
        scrollChat();
      }
      const isReplay = t === 'replay';
      if (map?.getLayer('trails')) {
        map.setLayoutProperty('trails', 'visibility', isReplay ? 'none' : 'visible');
        map.setLayoutProperty('replay-tracks', 'visibility', isReplay ? 'visible' : 'none');
      }
      if (isReplay) {
        pruneMarkers(liveMarkers, new Set());
        loadReplay();
      } else {
        stopPlay();
        pruneMarkers(replayMarkers, new Set());
        scheduleRender();
      }
    }
    async function loadReplay() {
      stopPlay();
      replay.loading = true;
      snapCache.clear();
      try {
        await loadMembers();
        const d = await api('GET', `/events/${event.value.id}/tracks?max=4000`);
        replay.users = Object.entries(d.tracks)
          .filter(([, pts]) => pts.length)
          .map(([id, pts]) => ({ id, pts, name: memberMap.value[id]?.nickname || id.slice(0, 6), color: memberMap.value[id]?.car_color || '#888' }));
        if (!replay.users.length) return;
        replay.start = Math.min(...replay.users.map((u) => u.pts[0][0]));
        replay.end = Math.max(...replay.users.map((u) => u.pts[u.pts.length - 1][0]));
        replay.t = replay.start;
        map?.getSource('replay-tracks')?.setData(
          fc(replay.users.filter((u) => u.pts.length > 1).map((u) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: u.pts.map((p) => [p[2], p[1]]) }, properties: { color: u.color } })))
        );
        const all = replay.users.flatMap((u) => u.pts.map((p) => [p[2], p[1]]));
        if (map && all.length) {
          const b = all.reduce((bb, p) => bb.extend(p), new maplibregl.LngLatBounds(all[0], all[0]));
          map.fitBounds(b, { padding: 50, maxZoom: 15, duration: 0 });
        }
        renderReplay();
      } catch (e) {
        say(e.message);
      } finally {
        replay.loading = false;
      }
    }
    // 軌跡點貼路結果快取（視野改變時清除）
    const snapCache = new Map();
    function snappedPt(uid, idx, p) {
      const key = uid + ':' + idx;
      let s = snapCache.get(key);
      if (!s) {
        s = snapped({ lat: p[1], lng: p[2], heading: p[3] });
        snapCache.set(key, s);
      }
      return s;
    }
    function sampleAt(u, t) {
      const pts = u.pts;
      if (t < pts[0][0]) return null;
      const n = pts.length - 1;
      if (t >= pts[n][0]) { const s = snappedPt(u.id, n, pts[n]); return { ...s, hasHeading: pts[n][3] != null, speed: pts[n][4], done: true }; }
      let lo = 0, hi = n;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; pts[mid][0] <= t ? (lo = mid) : (hi = mid); }
      const a = snappedPt(u.id, lo, pts[lo]), b = snappedPt(u.id, hi, pts[hi]);
      const k = (t - pts[lo][0]) / (pts[hi][0] - pts[lo][0] || 1);
      return {
        lat: lerp(a.lat, b.lat, k),
        lng: lerp(a.lng, b.lng, k),
        h: lerpAngle(a.h, pts[hi][3] != null ? b.h : a.h, k),
        hasHeading: pts[lo][3] != null || pts[hi][3] != null,
        speed: pts[lo][4],
        gap: pts[hi][0] - pts[lo][0] > 60000,
      };
    }
    function renderReplay() {
      if (!map || tab.value !== 'replay') return;
      const keep = new Set();
      const e = event.value;
      const samples = replay.users.map((u) => [u, sampleAt(u, replay.t)]).filter(([, s]) => s);
      const parkedIds = samples.filter(([, s]) => isParked({ lat: s.lat, lng: s.lng, speed: s.done ? 0 : s.speed })).map(([u]) => u.id);
      const slots = parkingSlots(parkedIds);
      for (const [u, s] of samples) {
        keep.add(u.id);
        const slot = slots.get(u.id);
        upsertMarker(replayMarkers, u.id, {
          offset: slot || [0, 0],
          parked: !!slot,
          lat: slot ? e.meet_lat : s.lat,
          lng: slot ? e.meet_lng : s.lng,
          heading: slot ? 0 : norm(s.h),
          name: u.name,
          color: u.color,
          speed: s.speed,
          me: u.id === me.value.id,
          stale: !slot && !!(s.done || s.gap),
          hasHeading: slot ? true : s.hasHeading,
        });
        if (replay.follow === u.id) map.jumpTo({ center: [s.lng, s.lat] });
      }
      pruneMarkers(replayMarkers, keep);
    }
    function togglePlay() {
      replay.playing ? stopPlay() : startPlay();
    }
    function startPlay() {
      if (replay.t >= replay.end) replay.t = replay.start;
      replay.playing = true;
      let last = performance.now();
      const step = (now) => {
        if (!replay.playing) return;
        replay.t = Math.min(replay.end, replay.t + (now - last) * replay.speed);
        last = now;
        renderReplay();
        if (replay.t >= replay.end) return stopPlay();
        replayRaf = requestAnimationFrame(step);
      };
      replayRaf = requestAnimationFrame(step);
    }
    function stopPlay() {
      replay.playing = false;
      cancelAnimationFrame(replayRaf);
    }

    // ---------- owner actions ----------
    async function startSim() {
      const n = Number(prompt('模擬車輛數量（1–12）', '6'));
      if (!n) return;
      try {
        const r = await api('POST', `/events/${event.value.id}/sim`, { count: n });
        event.value = { ...event.value, sim_running: true };
        say(`已加入 ${r.cars} 台模擬車，正駛向集合點`);
        await loadMembers();
        setTimeout(fitAll, 2500);
      } catch (e) {
        say(e.message);
      }
    }
    async function stopSim() {
      await api('DELETE', `/events/${event.value.id}/sim`);
      event.value = { ...event.value, sim_running: false };
      say('模擬已停止');
    }
    async function endEvent() {
      if (!confirm('結束活動？所有人將停止分享位置。')) return;
      try {
        event.value = { ...event.value, ...(await api('POST', `/events/${event.value.id}/end`)) };
        stopShare(false);
      } catch (e) {
        say(e.message);
      }
    }
    async function shareInvite() {
      const data = { title: event.value.title, text: `加入車聚「${event.value.title}」`, url: inviteUrl.value };
      if (navigator.share) navigator.share(data).catch(() => {});
      else copy(inviteUrl.value);
    }

    // ---------- boot ----------
    (async () => {
      try {
        Object.assign(config, await api('GET', '/config'));
      } catch {}
      if (token) {
        try {
          me.value = await api('GET', '/me');
          return afterLogin();
        } catch {}
      }
      view.value = 'login';
      nextTick(renderGoogle);
    })();

    return {
      view, config, me, loginForm, profile, events, createForm, joinCode, tokens, newToken,
      event, members, memberRows, online, onlineCount, messages, unread, chatInput, msgBox, tab, sheetOpen,
      showMenu, showInvite, pickMeet, sharing, gpsInfo, socketOk, toast, replay, replayElapsed,
      quickMsgs: QUICK, ingestUrl, inviteUrl, isOwner,
      ago, clock, kmh, srcLabel, distLabel, qrSvg, copy,
      demoLogin, logout, go, createEvent, joinEvent, openEvent, leaveEvent, saveProfile, createToken, deleteToken,
      toggleShare, enableCompass, sendQuick, sendText, sendLocation, setTab, loadReplay, renderReplay, togglePlay,
      startSim, stopSim, endEvent, shareInvite, flyTo, flyToUser, centerMe, fitAll,
      selected, follow, soundOn, eventLog, teleRows, statusCount, alertCount, selTele, selectCar, toggleFollow,
      directMsgs: DIRECT, incoming, sendDirect, sendDirectCustom,
    };
  },
}).mount('#app');
