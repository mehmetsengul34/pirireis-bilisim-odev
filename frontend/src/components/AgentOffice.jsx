import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Building2, Play, Radio, RefreshCw } from 'lucide-react';
import { examService, getApiRoot } from '../services/api';

/*
 * Ajan Ofisi — soru bankası ajanlarının gerçek çalışmalarını canlı izleme ekranı.
 * Veri kaynağı: /api/exams/agents/office/snapshot (ilk durum) + /stream (canlı olaylar).
 * Figürlerin hareketleri yalnızca sunucudan gelen gerçek olaylara göre değişir;
 * boşta olan ajanlar ara sıra kahveye / kütüphaneye gider.
 */

const W = 960;
const H = 500;
const CY = 224;
const SPEED = 130;
const FIG = 1.3;
const ROW1_X = [100, 290, 480, 670, 860];
const ROW2_X = [195, 385, 575, 765];
const SEAT1_Y = 268;
const SEAT2_Y = 392;
const LIB = [{ x: 60, y: 140 }, { x: 120, y: 146 }, { x: 180, y: 140 }, { x: 240, y: 146 }, { x: 290, y: 140 }];
const MEET = [{ x: 380, y: 150 }, { x: 440, y: 158 }, { x: 500, y: 158 }, { x: 560, y: 150 }, { x: 350, y: 96 }, { x: 610, y: 96 }];
const ARCHIVE = { x: 800, y: 150 };
const COFFEE = [{ x: 52, y: 462 }, { x: 100, y: 470 }];

const LOOKS = [
  { shirt: '#4f46e5', hair: '#1b1715', skin: '#f2cfae', style: 'short' },
  { shirt: '#10b981', hair: '#6b3a1e', skin: '#e0aa82', style: 'long' },
  { shirt: '#f59e0b', hair: '#1b1715', skin: '#b97a55', style: 'short' },
  { shirt: '#dc2626', hair: '#9c9a95', skin: '#f2cfae', style: 'bun' },
  { shirt: '#0ea5e9', hair: '#3b2618', skin: '#7d4f33', style: 'curly' },
  { shirt: '#7c3aed', hair: '#d2ab5e', skin: '#f2cfae', style: 'long' },
  { shirt: '#db2777', hair: '#1b1715', skin: '#e0aa82', style: 'bun' },
  { shirt: '#65a30d', hair: '#a8461f', skin: '#f2cfae', style: 'curly' },
  { shirt: '#0d9488', hair: '#3b2618', skin: '#b97a55', style: 'short' },
];
const BOOKS = ['#c0533a', '#3d6e8a', '#d9a62e', '#5d8a4e', '#7a5aa6', '#8a6a4a', '#e08a6a'];

const deskOf = (i) => (i < 5 ? { x: ROW1_X[i], y: SEAT1_Y } : { x: ROW2_X[i - 5], y: SEAT2_Y });
const timeLabel = (iso) => {
  try {
    return new Date(iso).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
};

function makeAgent(meta, i) {
  const d = deskOf(i);
  return {
    ...meta, ...LOOKS[i % LOOKS.length], i, x: d.x, y: d.y, path: [], mode: 'sit',
    bubble: '', bubbleUntil: 0, bubbleErr: false, seed: i * 1.7, nextIdle: 6 + i * 2,
    lastEvent: 0, busy: 0, vbusy: 0, status: 'Masasında', arrive: null, history: [],
    queue: [], readyAt: 0, waiting: false,
  };
}

export default function AgentOffice() {
  const canvasRef = useRef(null);
  const agentsRef = useRef([]);
  const papersRef = useRef([]);
  const bankRef = useRef({ total: 0, by_type: {}, last_24h: 0 });
  const lastIdRef = useRef(0);
  const shownTotalRef = useRef(0);
  const nowRef = useRef(0);

  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [conn, setConn] = useState('connecting');
  const [feed, setFeed] = useState([]);
  const [reports, setReports] = useState([]);
  const [bank, setBank] = useState({ total: 0, by_type: {}, last_24h: 0 });
  const [selected, setSelected] = useState(null);
  const [roster, setRoster] = useState([]);
  const [running, setRunning] = useState(false);
  const [runMsg, setRunMsg] = useState('');

  const refreshRoster = useCallback(() => {
    setRoster(agentsRef.current.map((a) => ({ key: a.key, name: a.name, role: a.role, shirt: a.shirt, status: a.status, busy: a.busy, history: a.history.slice(0, 6) })));
  }, []);

  /* ---------------- movement helpers ---------------- */
  const route = (a, p) => {
    if (Math.hypot(a.x - p.x, a.y - p.y) < 60) return [p];
    const lane = CY + ((a.i % 5) - 2) * 9;
    return [{ x: a.x, y: lane }, { x: p.x, y: lane }, p];
  };
  const goTo = (a, p, mode) => {
    if (a.arrive) { a.arrive(); a.arrive = null; }
    a.path = route(a, p);
    a.mode = 'walk';
    return new Promise((resolve) => { a.arrive = () => { a.mode = mode; resolve(); }; });
  };
  const say = (a, text, sec = 5, err = false) => {
    a.bubble = text; a.bubbleUntil = nowRef.current + sec; a.bubbleErr = err;
  };

  /* ---------------- animate one event (paced per agent) ---------------- */
  const playEvent = (a, ev) => {
    const now = nowRef.current;
    const fast = a.queue.length > 12;
    a.lastEvent = now;
    if (ev.phase === 'bank') {
      papersRef.current.push({ x: a.x, y: a.y - 30, t: 0 });
      a.readyAt = now + (fast ? 0.25 : 0.9);
    } else if (ev.phase === 'start') {
      a.vbusy += 1;
      say(a, ev.text, 6);
      const p = ev.place === 'library' ? LIB[a.i % LIB.length] : ev.place === 'meeting' ? MEET[a.i % MEET.length] : deskOf(a.i);
      const mode = ev.place === 'library' ? 'read' : ev.place === 'meeting' ? 'stand' : 'type';
      a.waiting = true;
      goTo(a, p, mode).then(() => { a.waiting = false; a.readyAt = nowRef.current + (fast ? 0.3 : 1.2); });
    } else if (ev.phase === 'step') {
      say(a, ev.text, ev.data?.report ? 6 : 4);
      if (ev.data?.writing && !a.path.length) a.mode = 'type';
      a.readyAt = now + (fast ? 0.3 : ev.data?.report ? 2.2 : 1.6);
    } else if (ev.phase === 'done' || ev.phase === 'error') {
      a.vbusy = Math.max(0, a.vbusy - 1);
      say(a, ev.text, 5, ev.phase === 'error');
      if (a.vbusy === 0) goTo(a, deskOf(a.i), 'sit');
      a.readyAt = now + (fast ? 0.3 : 1.4);
    }
  };

  /* ---------------- apply a real event ---------------- */
  const applyEvent = useCallback((ev) => {
    const a = agentsRef.current.find((x) => x.key === ev.agent);
    if (ev.id) lastIdRef.current = Math.max(lastIdRef.current, ev.id);
    setFeed((prev) => [ev, ...prev].slice(0, 80));
    if (ev.phase === 'bank') {
      const b = bankRef.current;
      const t = ev.data?.exam_type || 'Diğer';
      bankRef.current = { ...b, total: b.total + 1, last_24h: b.last_24h + 1, by_type: { ...b.by_type, [t]: (b.by_type[t] || 0) + 1 } };
      setBank(bankRef.current);
      if (!a) shownTotalRef.current += 1;
    }
    if (!a) return;
    a.history = [ev, ...a.history].slice(0, 12);
    if (ev.phase === 'start') a.busy += 1;
    if (ev.phase === 'done' || ev.phase === 'error') a.busy = Math.max(0, a.busy - 1);
    a.status = ev.phase === 'bank' ? 'Soruyu arşive gönderdi' : ev.text;
    a.queue.push(ev);
    if (a.queue.length > 40) a.queue.splice(0, a.queue.length - 40);
    refreshRoster();
  }, [refreshRoster]);

  /* ---------------- snapshot ---------------- */
  const loadSnapshot = useCallback(async () => {
    const snap = await examService.getOfficeSnapshot();
    agentsRef.current = snap.agents.map((m, i) => {
      const a = makeAgent(m, i);
      const st = snap.states?.[m.key];
      if (st) {
        a.busy = st.busy || 0;
        a.status = st.text || a.status;
        if (a.busy > 0) {
          const p = st.place === 'library' ? LIB[i % LIB.length] : st.place === 'meeting' ? MEET[i % MEET.length] : null;
          if (p) { a.x = p.x; a.y = p.y; a.mode = st.place === 'library' ? 'read' : 'stand'; } else a.mode = 'type';
          a.vbusy = a.busy;
        }
      }
      return a;
    });
    (snap.events || []).slice().reverse().forEach((ev) => {
      const a = agentsRef.current.find((x) => x.key === ev.agent);
      if (a) a.history = [ev, ...a.history].slice(0, 12);
    });
    lastIdRef.current = snap.last_event_id || 0;
    bankRef.current = snap.bank || bankRef.current;
    shownTotalRef.current = bankRef.current.total || 0;
    setBank(bankRef.current);
    setFeed((snap.events || []).slice().reverse());
    setReports(snap.activities || []);
    refreshRoster();
    setReady(true);
  }, [refreshRoster]);

  const rootRef = useRef(null);
  useEffect(() => {
    if (ready && rootRef.current) rootRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [ready]);

  /* ---------------- live stream ---------------- */
  useEffect(() => {
    let stopped = false;
    let controller = null;
    let retryTimer = null;

    const connect = async () => {
      if (stopped) return;
      controller = new AbortController();
      setConn('connecting');
      try {
        const token = localStorage.getItem('token');
        const res = await fetch(`${getApiRoot()}/api/exams/agents/office/stream?after=${lastIdRef.current}`, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
          signal: controller.signal,
        });
        if (res.status === 401 || res.status === 403) {
          setConn('denied');
          return;
        }
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        setConn('live');
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        while (!stopped) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
            if (!dataLine) continue;
            try {
              const ev = JSON.parse(dataLine.slice(6));
              if (ev.id > lastIdRef.current) applyEvent(ev);
            } catch {
              /* bozuk satırı atla */
            }
          }
        }
      } catch (e) {
        if (stopped || e?.name === 'AbortError') return;
      }
      if (!stopped) {
        setConn('offline');
        retryTimer = setTimeout(connect, 4000);
      }
    };

    loadSnapshot()
      .then(connect)
      .catch((e) => setError(e?.response?.status === 403 ? 'Bu ekranı yalnızca öğretmenler görebilir.' : 'Ofis bilgileri alınamadı. Sunucu uyanıyor olabilir; biraz sonra yenileyin.'));

    return () => {
      stopped = true;
      if (controller) controller.abort();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [applyEvent, loadSnapshot]);

  /* ---------------- drawing loop ---------------- */
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv || !ready) return undefined;
    const ctx = cv.getContext('2d');
    let scale = 1;
    let raf = 0;
    let last = performance.now();
    const fit = () => {
      const r = cv.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      cv.width = Math.round(r.width * dpr);
      cv.height = Math.round(r.height * dpr);
      scale = cv.width / W;
    };
    const ro = new ResizeObserver(fit);
    ro.observe(cv);

    const isDark = () => document.documentElement.classList.contains('dark');
    const rr = (x, y, w, h, r, fill) => { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); ctx.fillStyle = fill; ctx.fill(); };
    const circ = (x, y, r, fill) => { ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fillStyle = fill; ctx.fill(); };

    const update = (dt) => {
      const now = nowRef.current;
      for (const a of agentsRef.current) {
        if (a.queue.length && !a.waiting && now >= a.readyAt) playEvent(a, a.queue.shift());
        if (a.path.length) {
          const p = a.path[0];
          const dx = p.x - a.x; const dy = p.y - a.y; const d = Math.hypot(dx, dy); const s = SPEED * dt;
          if (d <= s) {
            a.x = p.x; a.y = p.y; a.path.shift();
            if (!a.path.length && a.arrive) { const f = a.arrive; a.arrive = null; f(); }
          } else { a.x += (dx / d) * s; a.y += (dy / d) * s; }
        } else if (a.vbusy === 0 && !a.queue.length && !a.waiting && now > a.nextIdle && now - a.lastEvent > 40) {
          a.nextIdle = now + 10 + Math.random() * 14;
          const r = Math.random();
          if (r < 0.25) goTo(a, COFFEE[a.i % 2], 'coffee').then(() => { a.status = 'Kahve molası'; refreshRoster(); });
          else if (r < 0.4) goTo(a, LIB[a.i % LIB.length], 'read').then(() => { a.status = 'Kitaplara göz atıyor'; refreshRoster(); });
          else goTo(a, deskOf(a.i), 'sit').then(() => { a.status = 'Masasında'; refreshRoster(); });
        }
      }
      papersRef.current = papersRef.current.filter((p) => {
        p.t += dt / 1.4;
        if (p.t >= 1) { shownTotalRef.current += 1; return false; }
        return true;
      });
    };

    const drawRoom = (P) => {
      ctx.fillStyle = P.floor; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = P.plank; for (let y = 0; y < H; y += 24) ctx.fillRect(0, y, W, 2);
      rr(14, 14, 300, 178, 16, P.lib); rr(330, 14, 300, 178, 16, P.meet); rr(646, 14, 300, 178, 16, P.arch);
      ctx.font = '600 13px system-ui,sans-serif'; ctx.fillStyle = P.label; ctx.textAlign = 'left';
      ctx.fillText('Müfredat kütüphanesi', 28, 182); ctx.fillText('Toplantı odası', 344, 182); ctx.fillText('Soru arşivi', 660, 182);
      for (let s = 0; s < 2; s += 1) {
        rr(28, 26 + s * 40, 272, 32, 6, P.desk);
        for (let k = 0; k < 24; k += 1) { ctx.fillStyle = BOOKS[(k * 3 + s) % 7]; ctx.fillRect(34 + k * 11, 30 + s * 40 + (k % 3), 8, 26 - (k % 3)); }
      }
      ctx.beginPath(); ctx.ellipse(480, 96, 100, 34, 0, 0, Math.PI * 2); ctx.fillStyle = P.deskTop; ctx.fill();
      rr(460, 84, 40, 22, 4, P.screen);
      for (let k = 0; k < 4; k += 1) { rr(664 + k * 46, 28, 38, 92, 5, P.cabinet); for (let d = 0; d < 3; d += 1) rr(670 + k * 46, 36 + d * 28, 26, 20, 3, P.drawer); }
      const b = bankRef.current;
      ctx.textAlign = 'center'; ctx.fillStyle = P.ink; ctx.font = '800 30px system-ui,sans-serif';
      ctx.fillText(String(Math.min(shownTotalRef.current, b.total)), 892, 70);
      ctx.font = '600 11px system-ui,sans-serif'; ctx.fillStyle = P.muted; ctx.fillText('soru', 892, 86);
      ctx.fillText(`son 24 saat +${b.last_24h}`, 892, 104);
      rr(22, 420, 96, 30, 6, P.desk); rr(34, 412, 22, 22, 4, '#3a3a3a'); circ(45, 423, 5, '#c0533a');
      ctx.fillStyle = P.label; ctx.textAlign = 'left'; ctx.font = '600 12px system-ui,sans-serif'; ctx.fillText('Kahve köşesi', 22, 492);
      circ(930, 440, 16, '#5d8a4e'); circ(918, 428, 10, '#6fa05e'); rr(922, 448, 16, 14, 3, '#8a6a4a');
    };

    const drawDesk = (a, P) => {
      const d = deskOf(a.i);
      const typing = a.mode === 'type' && !a.path.length && Math.abs(a.x - d.x) < 4 && Math.abs(a.y - d.y) < 4;
      const top = d.y + 18;
      rr(d.x - 58, top, 116, 50, 8, P.desk); rr(d.x - 54, top + 2, 108, 44, 7, P.deskTop);
      rr(d.x - 24, top + 24, 48, 18, 4, typing ? P.glow : P.screen);
      ctx.font = '600 10.5px system-ui,sans-serif'; ctx.fillStyle = P.muted; ctx.textAlign = 'center';
      ctx.fillText(a.name, d.x, top + 62);
    };

    const drawAgent = (a, P) => {
      const now = nowRef.current;
      const walking = a.path.length > 0;
      const ph = walking ? Math.sin(now * 11 + a.seed) : 0;
      const sit = (a.mode === 'sit' || a.mode === 'type') && !walking;
      ctx.save(); ctx.translate(a.x, a.y); ctx.scale(FIG, FIG);
      ctx.beginPath(); ctx.ellipse(0, 0, 13, 4.5, 0, 0, Math.PI * 2); ctx.fillStyle = 'rgba(0,0,0,.18)'; ctx.fill();
      if (sit) circ(0, -20, 13, '#3c3a44');
      if (sit) ctx.translate(0, 4);
      if (!sit) { rr(-6, -13 - Math.max(0, ph) * 3, 5, 13, 2, '#353a4c'); rr(1, -13 - Math.max(0, -ph) * 3, 5, 13, 2, '#353a4c'); }
      rr(-9, -30, 18, 18, 6, a.shirt);
      const sw = walking ? ph * 3 : 0;
      const tp = a.mode === 'type' ? Math.sin(now * 18 + a.seed) * 1.5 : 0;
      if (a.mode === 'type') { circ(-6, -12 + tp, 2.6, a.skin); circ(6, -12 - tp, 2.6, a.skin); } else {
        rr(-12, -28 + sw, 4, 12, 2, a.shirt); rr(8, -28 - sw, 4, 12, 2, a.shirt); circ(-10, -15 + sw, 2.4, a.skin); circ(10, -15 - sw, 2.4, a.skin);
      }
      if (a.mode === 'read') { rr(-8, -25, 16, 10, 2, BOOKS[a.i % 7]); ctx.fillStyle = '#fff'; ctx.fillRect(-0.5, -24, 1, 8); }
      if (a.mode === 'coffee') rr(7, -22, 6, 7, 2, '#fff');
      if (a.style === 'long') rr(-8.5, -42, 17, 18, 6, a.hair);
      circ(0, -37, 7.5, a.skin);
      ctx.fillStyle = a.hair; ctx.beginPath(); ctx.arc(0, -38.5, 8, Math.PI, 0); ctx.fill();
      if (a.style === 'bun') circ(0, -47, 4, a.hair);
      if (a.style === 'curly') for (let k = -2; k <= 2; k += 1) circ(k * 3.6, -44 + Math.abs(k) * 1.2, 3.2, a.hair);
      if (a.style === 'short') rr(-8, -41, 16, 4, 2, a.hair);
      circ(-2.7, -36.5, 1.1, '#1b1715'); circ(2.7, -36.5, 1.1, '#1b1715');
      ctx.restore();
      const d = deskOf(a.i);
      const atDesk = sit && Math.abs(a.x - d.x) < 4 && Math.abs(a.y - d.y) < 4;
      if (!atDesk) { ctx.font = '700 11.5px system-ui,sans-serif'; ctx.textAlign = 'center'; ctx.fillStyle = P.ink; ctx.fillText(a.name, a.x, a.y + 16); }
      if (selected === a.key) { ctx.strokeStyle = '#6366f1'; ctx.lineWidth = 2.5; ctx.beginPath(); ctx.ellipse(a.x, a.y, 22, 7, 0, 0, Math.PI * 2); ctx.stroke(); }
    };

    const wrap = (t, max) => {
      const words = String(t).split(' '); const lines = []; let cur = '';
      for (const w of words) { const n = cur ? `${cur} ${w}` : w; if (ctx.measureText(n).width > max && cur) { lines.push(cur); cur = w; } else cur = n; }
      if (cur) lines.push(cur);
      if (lines.length > 2) { lines.length = 2; lines[1] = `${lines[1].slice(0, -1)}…`; }
      return lines;
    };
    const drawBubble = (a, P) => {
      if (!a.bubble || nowRef.current > a.bubbleUntil) return;
      ctx.font = '600 11.5px system-ui,sans-serif';
      const lines = wrap(a.bubble, 170);
      const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 16;
      const h = lines.length * 14 + 10;
      const x = Math.min(Math.max(a.x - w / 2, 6), W - w - 6);
      let y = a.y - 70 - h; if (y < 4) y = 4;
      ctx.shadowColor = 'rgba(0,0,0,.18)'; ctx.shadowBlur = 6; rr(x, y, w, h, 8, a.bubbleErr ? '#fee2e2' : P.bubble); ctx.shadowBlur = 0;
      ctx.beginPath(); ctx.moveTo(a.x - 5, y + h); ctx.lineTo(a.x + 5, y + h); ctx.lineTo(a.x, y + h + 6); ctx.fillStyle = a.bubbleErr ? '#fee2e2' : P.bubble; ctx.fill();
      ctx.fillStyle = '#1d1b16'; ctx.textAlign = 'left'; lines.forEach((l, k) => ctx.fillText(l, x + 8, y + 16 + k * 14));
    };
    const drawPapers = () => {
      for (const p of papersRef.current) {
        const t = p.t; const x = p.x + (ARCHIVE.x - p.x) * t; const y = p.y + (ARCHIVE.y - p.y) * t - Math.sin(t * Math.PI) * 60;
        ctx.save(); ctx.translate(x, y); ctx.rotate(t * 6); rr(-7, -9, 14, 18, 2, '#ffffff'); ctx.fillStyle = '#94a3b8';
        for (let k = 0; k < 3; k += 1) ctx.fillRect(-4, -5 + k * 4, 8, 1.5);
        ctx.restore();
      }
    };

    const frame = (t) => {
      const dt = Math.min(0.05, (t - last) / 1000); last = t; nowRef.current += dt;
      update(dt);
      const P = isDark()
        ? { floor: '#1b1e25', plank: '#20242c', lib: '#1f2d29', meet: '#272a40', arch: '#2f2a22', desk: '#4a3f31', deskTop: '#5a4c3a', cabinet: '#3b4150', drawer: '#4b5263', screen: '#0f141a', glow: '#67e8f9', ink: '#f4f4f5', muted: '#a1a1aa', label: 'rgba(244,244,245,.5)', bubble: '#ffffff' }
        : { floor: '#ebe6dc', plank: '#e3ddd1', lib: '#d5e3d1', meet: '#dcdcf0', arch: '#eadcc5', desk: '#a07d55', deskTop: '#b8936a', cabinet: '#8b95a7', drawer: '#a9b2c1', screen: '#26313a', glow: '#a5f3fc', ink: '#18181b', muted: '#71717a', label: 'rgba(24,24,27,.45)', bubble: '#ffffff' };
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      drawRoom(P);
      agentsRef.current.forEach((a) => drawDesk(a, P));
      [...agentsRef.current].sort((a, b) => a.y - b.y).forEach((a) => drawAgent(a, P));
      drawPapers();
      agentsRef.current.forEach((a) => drawBubble(a, P));
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); };
  }, [ready, selected, refreshRoster]);

  const onCanvasClick = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * W;
    const y = ((e.clientY - r.top) / r.height) * H;
    let best = null; let bd = 42;
    for (const a of agentsRef.current) { const d = Math.hypot(a.x - x, a.y - 26 - y); if (d < bd) { bd = d; best = a; } }
    if (best) setSelected(best.key);
  };

  const runCycle = async () => {
    setRunning(true);
    setRunMsg('Döngü çalışıyor; adımları ofiste izleyebilirsiniz.');
    try {
      const res = await examService.triggerAgentCycle({ target_count_per_subject: 1 });
      setRunMsg(res?.message || 'Döngü tamamlandı.');
    } catch (e) {
      setRunMsg(e?.response?.data?.detail || 'Döngü başlatılamadı.');
    } finally {
      setRunning(false);
    }
  };

  const agentName = (key) => roster.find((r) => r.key === key)?.name || key;
  const sel = roster.find((r) => r.key === selected);
  const connLabel = { live: 'Canlı', connecting: 'Bağlanıyor…', offline: 'Bağlantı koptu, yeniden deneniyor', denied: 'Yetki yok' }[conn];
  const connColor = { live: 'bg-emerald-500', connecting: 'bg-amber-400', offline: 'bg-red-500', denied: 'bg-red-500' }[conn];

  if (error) {
    return (
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-3xl p-8 text-center space-y-3">
        <Building2 className="w-8 h-8 mx-auto text-zinc-400" />
        <p className="text-sm text-zinc-600 dark:text-zinc-300">{error}</p>
        <button type="button" onClick={() => window.location.reload()} className="px-4 py-2 rounded-xl bg-indigo-600 text-white text-sm font-bold inline-flex items-center gap-2"><RefreshCw className="w-4 h-4" />Yenile</button>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="space-y-4 scroll-mt-4">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-3">
        <div>
          <h3 className="text-2xl font-black tracking-tight text-zinc-900 dark:text-zinc-100 flex items-center gap-2"><Building2 className="w-6 h-6 text-indigo-500" />Ajan Ofisi</h3>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 max-w-2xl">Soru bankası ajanlarının gerçek çalışmaları. Bir ajan iş aldığında yerine yürür; yazdığı her soru arşive uçar. Bir figüre tıklayarak son adımlarını görün.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-2 px-3 py-2 rounded-xl bg-zinc-100 dark:bg-zinc-800 text-xs font-bold text-zinc-700 dark:text-zinc-200">
            <span className={`w-2 h-2 rounded-full ${connColor} ${conn === 'live' ? 'animate-pulse' : ''}`} />
            <Radio className="w-3.5 h-3.5" />{connLabel}
          </span>
          <button type="button" onClick={runCycle} disabled={running || !ready} className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-sm font-bold inline-flex items-center gap-2">
            <Play className="w-4 h-4" />{running ? 'Döngü çalışıyor…' : 'Döngüyü şimdi çalıştır'}
          </button>
        </div>
      </div>
      {runMsg && <p className="text-xs text-zinc-500 dark:text-zinc-400">{runMsg} Döngü her branş için 1 soru üretir ve Gemini kotası kullanır.</p>}

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4 items-start">
        <div className="xl:col-span-2 space-y-3">
          <div className="relative rounded-3xl overflow-hidden border border-zinc-200 dark:border-zinc-800 bg-zinc-100 dark:bg-zinc-900" style={{ aspectRatio: `${W}/${H}` }}>
            {ready ? (
              <canvas ref={canvasRef} onClick={onCanvasClick} className="absolute inset-0 w-full h-full cursor-pointer" aria-label="Ajan ofisi canlı görünümü" />
            ) : (
              <div className="absolute inset-0 flex items-center justify-center text-sm text-zinc-400">Ofis yükleniyor… (sunucu uykudaysa 30-60 sn sürebilir)</div>
            )}
          </div>
          <div className="flex flex-wrap gap-2 text-xs">
            <span className="px-3 py-1.5 rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 font-bold">Bankada {bank.total} soru</span>
            <span className="px-3 py-1.5 rounded-full bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 font-bold">Son 24 saat +{bank.last_24h}</span>
            {Object.entries(bank.by_type || {}).map(([k, v]) => (
              <span key={k} className="px-3 py-1.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 font-semibold">{k}: {v}</span>
            ))}
          </div>
        </div>

        <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-3xl p-4 space-y-3">
          <h4 className="text-sm font-black text-zinc-900 dark:text-zinc-100">Ekip</h4>
          <div className="space-y-1 max-h-[300px] overflow-auto pr-1">
            {roster.map((r) => (
              <button key={r.key} type="button" onClick={() => setSelected(r.key)} className={`w-full text-left flex items-center gap-2.5 px-2.5 py-2 rounded-xl border transition ${selected === r.key ? 'bg-indigo-50 dark:bg-indigo-950/40 border-indigo-200 dark:border-indigo-800' : 'border-transparent hover:bg-zinc-50 dark:hover:bg-zinc-800/60'}`}>
                <span className="w-3 h-3 rounded-full shrink-0" style={{ background: r.shirt }} />
                <span className="min-w-0">
                  <span className="block text-xs font-bold text-zinc-900 dark:text-zinc-100">{r.name}{r.busy > 0 && <span className="ml-1.5 text-[10px] text-emerald-600 dark:text-emerald-400">● çalışıyor</span>}</span>
                  <span className="block text-[11px] text-zinc-500 dark:text-zinc-400 truncate">{r.status}</span>
                </span>
              </button>
            ))}
          </div>
          {sel && (
            <div className="border-t border-zinc-200 dark:border-zinc-800 pt-3 space-y-1.5">
              <p className="text-xs font-black text-zinc-900 dark:text-zinc-100">{sel.name} <span className="font-medium text-zinc-500">· {sel.role}</span></p>
              {sel.history.length === 0 && <p className="text-[11px] text-zinc-400">Bu oturumda henüz bir adım görülmedi.</p>}
              {sel.history.map((h) => (
                <p key={h.id} className="text-[11px] text-zinc-600 dark:text-zinc-300"><span className="font-mono text-zinc-400 mr-1.5">{timeLabel(h.ts)}</span>{h.text}</p>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-3xl p-4">
          <h4 className="text-sm font-black text-zinc-900 dark:text-zinc-100 mb-2">Canlı akış</h4>
          <ul className="space-y-1 max-h-72 overflow-auto text-xs">
            {feed.length === 0 && <li className="text-zinc-400">Henüz olay yok. Ajanlar 6 saatte bir otomatik çalışır; hemen izlemek için “Döngüyü şimdi çalıştır”a basın.</li>}
            {feed.map((ev) => (
              <li key={ev.id} className="flex gap-2 border-t border-zinc-100 dark:border-zinc-800 pt-1">
                <span className="font-mono text-zinc-400 shrink-0">{timeLabel(ev.ts)}</span>
                <span className="font-bold text-zinc-700 dark:text-zinc-200 shrink-0">{agentName(ev.agent)}</span>
                <span className={ev.phase === 'error' ? 'text-red-500' : ev.phase === 'bank' ? 'text-emerald-600 dark:text-emerald-400' : 'text-zinc-600 dark:text-zinc-300'}>{ev.text}</span>
              </li>
            ))}
          </ul>
        </div>
        <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-3xl p-4">
          <h4 className="text-sm font-black text-zinc-900 dark:text-zinc-100 mb-2">Son raporlar (veritabanı)</h4>
          <ul className="space-y-1 max-h-72 overflow-auto text-xs">
            {reports.length === 0 && <li className="text-zinc-400">Henüz rapor yok.</li>}
            {reports.map((r, k) => (
              <li key={`${r.created_at}-${k}`} className="flex gap-2 border-t border-zinc-100 dark:border-zinc-800 pt-1">
                <span className="font-mono text-zinc-400 shrink-0">{r.created_at ? new Date(r.created_at).toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''}</span>
                <span className="font-bold text-zinc-700 dark:text-zinc-200 shrink-0">{agentName(r.agent)}</span>
                <span className="text-zinc-600 dark:text-zinc-300">{r.summary}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
