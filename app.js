/* ==========================================================================
   MiniSpeed — user interface (app.js)
   Buttons, live display, phase indicator, history, PWA install.
   All measuring is done in speedtest.js.
   ========================================================================== */
import { CONFIG, runSpeedTest, fetchMeta, getNetworkType, newState } from './speedtest.js';

const $ = (id) => document.getElementById(id);
const HISTORY_KEY = 'minispeed.history.v1';
const CONN_KEY = 'minispeed.connections';
const HISTORY_MAX = 100;

const el = {
  startBtn: $('startBtn'), stopBtn: $('stopBtn'), status: $('status'),
  netType: $('netType'), netIsp: $('netIsp'), netServer: $('netServer'),
  hero: document.querySelector('.hero'), heroLabel: $('heroLabel'), heroValue: $('heroValue'), heroSub: $('heroSub'),
  spark: $('spark'), barFill: $('barFill'),
  vLatency: $('vLatency'), vJitter: $('vJitter'), vDownload: $('vDownload'), vUpload: $('vUpload'), vLoaded: $('vLoaded'),
  sDownload: $('sDownload'), sUpload: $('sUpload'), sLoaded: $('sLoaded'),
  cardLatency: $('cardLatency'), cardJitter: $('cardJitter'), cardDownload: $('cardDownload'),
  cardUpload: $('cardUpload'), cardLoaded: $('cardLoaded'),
  details: $('details'), historyList: $('historyList'), historyEmpty: $('historyEmpty'),
  exportBtn: $('exportBtn'), clearBtn: $('clearBtn'),
  installBtn: $('installBtn'), onlineChip: $('onlineChip'), onlineText: $('onlineText'),
  segBtns: [...document.querySelectorAll('.seg-btn')],
  steps: [...document.querySelectorAll('.steps li')],
};

let controller = null;     // AbortController of the running test
const savedConn = Number(localStorage.getItem(CONN_KEY));
let connections = el.segBtns.some((b) => Number(b.dataset.conn) === savedConn) ? savedConn : 1;
let meta = null;           // Cloudflare /meta answer (ISP, server)
let metaFailed = false;
let wakeLock = null;

/* ---------- formatting ---------- */
function fmtMs(v) {
  if (v == null || !isFinite(v)) return '—';
  return v < 10 ? v.toFixed(1) : Math.round(v).toString();
}
function fmtMbps(v) {
  if (v == null || !isFinite(v)) return '—';
  if (v < 10) return v.toFixed(2);
  if (v < 100) return v.toFixed(1);
  return Math.round(v).toString();
}
function setText(node, text) {
  if (node.textContent !== text) {
    node.textContent = text;
    node.classList.remove('bump');
    void node.offsetWidth; // restart the CSS animation
    node.classList.add('bump');
  }
}

/* ---------- network panel ---------- */
function renderNetwork() {
  const net = getNetworkType();
  let label = net.label;
  if (!net.supported) label = 'Not exposed by this browser';
  if (net.effectiveType && net.supported) label += ` · ${net.effectiveType.toUpperCase()} estimate`;
  el.netType.textContent = label;
  el.netIsp.textContent = meta?.isp ? meta.isp : (metaFailed ? 'Unavailable' : (navigator.onLine ? 'Looking up…' : '—'));
  el.netServer.textContent = meta?.server ? `Cloudflare ${meta.server}` : 'Cloudflare';
}

async function refreshMeta() {
  if (!navigator.onLine) return;
  const m = await fetchMeta();
  if (m) meta = m;
  metaFailed = !m && !meta;
  renderNetwork();
}

/* ---------- connections selector ---------- */
function renderSeg() {
  el.segBtns.forEach((b) => b.setAttribute('aria-checked', String(Number(b.dataset.conn) === connections)));
}
el.segBtns.forEach((b) => b.addEventListener('click', () => {
  connections = Number(b.dataset.conn);
  localStorage.setItem(CONN_KEY, String(connections));
  renderSeg();
}));

/* ---------- live rendering ---------- */
const ORDER = ['latency', 'download', 'upload', 'done'];
const PHASE_WEIGHT = { latency: 0.1, download: 0.5, upload: 0.4 };

let lastState = null;
function render(state) {
  lastState = state;
  // phase indicator
  const idx = ORDER.indexOf(state.phase);
  el.steps.forEach((li, i) => {
    li.classList.toggle('active', i === idx && state.phase !== 'done');
    li.classList.toggle('done', idx > i || state.phase === 'done');
  });
  let progress = 0;
  if (state.phase === 'latency') progress = PHASE_WEIGHT.latency * state.phaseProgress;
  else if (state.phase === 'download') progress = PHASE_WEIGHT.latency + PHASE_WEIGHT.download * state.phaseProgress;
  else if (state.phase === 'upload') progress = PHASE_WEIGHT.latency + PHASE_WEIGHT.download + PHASE_WEIGHT.upload * state.phaseProgress;
  else if (state.phase === 'done') progress = 1;
  el.barFill.style.width = `${(progress * 100).toFixed(1)}%`;

  // cards
  setText(el.vLatency, fmtMs(state.latency));
  setText(el.vJitter, fmtMs(state.jitter));
  setText(el.vDownload, fmtMbps(state.download ?? state.downloadLive));
  setText(el.vUpload, fmtMbps(state.upload ?? state.uploadLive));
  setText(el.vLoaded, fmtMs(state.loadedLatency));

  el.cardLatency.classList.toggle('live', state.phase === 'latency');
  el.cardJitter.classList.toggle('live', state.phase === 'latency');
  el.cardDownload.classList.toggle('live', state.phase === 'download');
  el.cardLoaded.classList.toggle('live', state.phase === 'download');
  el.cardUpload.classList.toggle('live', state.phase === 'upload');

  if (state.phase === 'download' && state.download == null) el.sDownload.textContent = 'live, every 250 ms';
  if (state.phase === 'upload' && state.upload == null) el.sUpload.textContent = 'live, every 250 ms';
  if (state.downloadInfo) el.sDownload.textContent = infoText(state.downloadInfo);
  if (state.uploadInfo) el.sUpload.textContent = infoText(state.uploadInfo);
  if (state.loadedSamples.length) {
    const rise = state.latency != null && state.loadedLatency != null ? state.loadedLatency - state.latency : null;
    el.sLoaded.textContent = `${state.loadedSamples.length} pings during download` +
      (rise != null ? ` · ${rise >= 0 ? '+' : ''}${fmtMs(rise)} ms vs idle` : '');
  }

  // hero: current throughput phase, otherwise download
  const upPhase = state.phase === 'upload';
  el.hero.classList.toggle('upload', upPhase);
  el.heroLabel.textContent = upPhase ? 'Upload' : 'Download';
  const heroVal = upPhase ? state.uploadLive : (state.download ?? state.downloadLive);
  el.heroValue.textContent = fmtMbps(heroVal);
  el.heroSub.textContent = heroSubtitle(state);

  drawSpark(upPhase ? state.uploadSamples : state.downloadSamples, upPhase);
}

function infoText(info) {
  const mb = (info.bytes / 1e6).toFixed(1);
  let t = `${mb} MB in ${(info.durationMs / 1000).toFixed(1)} s`;
  if (info.stoppedBy === 'limit') t += ' · 100 MB cap';
  if (info.stoppedBy === 'error') t += ' · interrupted';
  if (!info.warmupExcluded) t += ' · no warm-up';
  return t;
}

function heroSubtitle(s) {
  switch (s.phase) {
    case 'latency': return `Measuring latency… ${s.latencySamples.length}/${CONFIG.latencyCount}`;
    case 'download': return `Downloading on ${s.connections} connection${s.connections > 1 ? 's' : ''}…`;
    case 'upload': return `Uploading on ${s.connections} connection${s.connections > 1 ? 's' : ''}…`;
    case 'done': return `Upload ${fmtMbps(s.upload)} Mbit/s · Latency ${fmtMs(s.latency)} ms`;
    default: return 'Tap Start to measure your connection';
  }
}

/* Live chart of the 250 ms samples; the shaded zone is the warm-up. */
function drawSpark(samples, isUpload) {
  const c = el.spark;
  const dpr = window.devicePixelRatio || 1;
  const w = c.clientWidth, h = c.clientHeight;
  if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (!samples || samples.length < 2) return;

  const duration = isUpload ? CONFIG.uploadDurationMs : CONFIG.downloadDurationMs;
  const max = Math.max(1, ...samples.map((s) => s.mbps)) * 1.15;
  const x = (t) => (t / duration) * w;
  const y = (v) => h - 4 - (v / max) * (h - 8);

  ctx.fillStyle = 'rgba(255,255,255,0.04)';
  ctx.fillRect(0, 0, x(CONFIG.warmupMs), h);
  ctx.fillStyle = 'rgba(138,148,168,0.7)';
  ctx.font = '10px system-ui, sans-serif';
  ctx.fillText('warm-up', 4, 12);

  const color = isUpload ? '167,139,250' : '34,211,238';
  ctx.beginPath();
  samples.forEach((s, i) => (i ? ctx.lineTo(x(s.t), y(s.mbps)) : ctx.moveTo(x(s.t), y(s.mbps))));
  ctx.strokeStyle = `rgb(${color})`;
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.lineTo(x(samples[samples.length - 1].t), h);
  ctx.lineTo(0, h);
  ctx.closePath();
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, `rgba(${color},0.30)`);
  g.addColorStop(1, `rgba(${color},0)`);
  ctx.fillStyle = g;
  ctx.fill();
}

/* ---------- details panel (raw numbers for the report) ---------- */
function renderDetails(s) {
  const kv = (k, v) => `<div class="kv"><span>${k}</span><span>${v}</span></div>`;
  const list = (arr, f) => arr.map(f).join(', ');
  const c = s.connection;
  let conn = 'not available in this browser';
  if (c?.available && c.reused) conn = 'connection was already open (reused)';
  else if (c?.available) conn = `DNS ${fmtMs(c.dnsMs)} · TCP ${fmtMs(c.tcpMs)} · TLS ${fmtMs(c.tlsMs)} ms`;
  const samples250 = (arr) => list(arr.slice(1), (x) => `${(x.t / 1000).toFixed(2)}s:${fmtMbps(x.mbps)}`);

  el.details.innerHTML = [
    kv('Connections', s.connections),
    kv('HTTP protocol', c?.protocol || '—'),
    kv('First request (incl. set-up)', `${fmtMs(s.firstRequestMs)} ms`),
    kv('Connection set-up', conn),
    kv('Min latency', `${fmtMs(s.minLatency)} ms`),
    '<h4>10 latency samples (ms)</h4>',
    `<div class="samples">${list(s.latencySamples, fmtMs) || '—'}</div>`,
    '<h4>Loaded latency samples (ms)</h4>',
    `<div class="samples">${list(s.loadedSamples, fmtMs) || '—'}</div>`,
    `<h4>Download, every 250 ms (Mbit/s) — first ${CONFIG.warmupMs / 1000} s not counted</h4>`,
    `<div class="samples">${samples250(s.downloadSamples) || '—'}</div>`,
    '<h4>Upload, every 250 ms (Mbit/s)</h4>',
    `<div class="samples">${samples250(s.uploadSamples) || '—'}</div>`,
  ].join('');
}

/* ---------- history (localStorage = kept when the app is closed) ---------- */
function loadHistory() {
  try { return JSON.parse(localStorage.getItem(HISTORY_KEY)) || []; } catch { return []; }
}
function saveHistory(list) {
  localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, HISTORY_MAX)));
}
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}
function renderHistory() {
  const list = loadHistory();
  el.historyEmpty.hidden = list.length > 0;
  el.historyList.innerHTML = list.map((h) => {
    const d = new Date(h.date);
    const when = d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    return `<li class="card h-item">
      <div class="h-top">
        <span>${escapeHtml(when)}</span>
        <span class="h-net">${escapeHtml(h.network)} · ${escapeHtml(h.operator || '—')} · ${h.connections} conn</span>
      </div>
      <div class="h-vals">
        <div><b>${fmtMs(h.latency)}</b><span>Lat ms</span></div>
        <div><b>${fmtMs(h.jitter)}</b><span>Jit ms</span></div>
        <div><b>${fmtMbps(h.download)}</b><span>Down</span></div>
        <div><b>${fmtMbps(h.upload)}</b><span>Up</span></div>
        <div><b>${fmtMs(h.loadedLatency)}</b><span>Loaded</span></div>
      </div>
    </li>`;
  }).join('');
}

el.clearBtn.addEventListener('click', () => {
  if (!loadHistory().length) return;
  if (confirm('Delete all saved tests? This cannot be undone.')) {
    localStorage.removeItem(HISTORY_KEY);
    renderHistory();
  }
});

el.exportBtn.addEventListener('click', () => {
  const list = loadHistory();
  if (!list.length) return;
  const cols = ['date', 'network', 'operator', 'connections', 'latency_ms', 'jitter_ms', 'download_mbps', 'upload_mbps', 'loaded_latency_ms', 'server'];
  const rows = list.map((h) => [
    new Date(h.date).toISOString(), h.network, h.operator, h.connections,
    h.latency?.toFixed(1), h.jitter?.toFixed(1), h.download?.toFixed(2), h.upload?.toFixed(2), h.loadedLatency?.toFixed(1), h.server,
  ].map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','));
  const blob = new Blob([[cols.join(','), ...rows].join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `minispeed-history-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

/* ---------- Start / Stop ---------- */
function setRunning(running) {
  el.startBtn.disabled = running || !navigator.onLine;
  el.stopBtn.disabled = !running;
  el.segBtns.forEach((b) => (b.disabled = running));
}
function setStatus(text, kind = '') {
  el.status.textContent = text;
  el.status.className = `status ${kind}`;
}

async function startTest() {
  if (controller) return;
  if (!navigator.onLine) { setStatus('You are offline. Connect to the internet to run a test.', 'error'); return; }

  controller = new AbortController();
  setRunning(true);
  setStatus('');
  el.sDownload.textContent = `after ${CONFIG.warmupMs / 1000} s warm-up`;
  el.sUpload.textContent = `after ${CONFIG.warmupMs / 1000} s warm-up`;
  el.sLoaded.textContent = 'during download, every 500 ms';
  render(newState(connections));

  const net = getNetworkType(); // read at the start, like the operator
  renderNetwork();
  const metaPromise = fetchMeta().then((m) => { if (m) { meta = m; renderNetwork(); } return m; });

  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }

  let hiddenDuringTest = false;
  const onVis = () => { if (document.hidden) hiddenDuringTest = true; };
  document.addEventListener('visibilitychange', onVis);

  try {
    const s = await runSpeedTest({ connections, signal: controller.signal, onUpdate: render });
    renderDetails(s);
    await metaPromise;
    const entry = {
      date: s.finishedAt,
      network: net.label,
      operator: meta?.isp || null,
      server: meta?.server || null,
      connections: s.connections,
      latency: s.latency,
      jitter: s.jitter,
      download: s.download,
      upload: s.upload,
      loadedLatency: s.loadedLatency,
    };
    saveHistory([entry, ...loadHistory()]);
    renderHistory();
    setStatus(hiddenDuringTest
      ? 'Done — but the app was in the background, so results may be too low.'
      : 'Test complete and saved to History.', hiddenDuringTest ? 'error' : 'ok');
  } catch (e) {
    if (e.name === 'AbortError') {
      setStatus('Test stopped. Partial results are not saved.');
    } else {
      console.error(e);
      setStatus(`Test failed: ${e.message}`, 'error');
    }
  } finally {
    document.removeEventListener('visibilitychange', onVis);
    try { await wakeLock?.release(); } catch { /* ignore */ }
    wakeLock = null;
    controller = null;
    setRunning(false);
  }
}

el.startBtn.addEventListener('click', startTest);
el.stopBtn.addEventListener('click', () => controller?.abort());

/* ---------- online / offline ---------- */
function renderOnline() {
  const on = navigator.onLine;
  el.onlineChip.classList.toggle('offline', !on);
  el.onlineText.textContent = on ? 'Online' : 'Offline';
  if (!controller) el.startBtn.disabled = !on;
  if (!on && !controller) setStatus('Offline: you can browse your history, but a test needs the internet.');
  else if (on && el.status.textContent.startsWith('Offline')) setStatus('');
}
window.addEventListener('online', () => { renderOnline(); refreshMeta(); });
window.addEventListener('offline', renderOnline);
navigator.connection?.addEventListener?.('change', () => { renderNetwork(); if (!controller) refreshMeta(); });

/* ---------- PWA: service worker + install button ---------- */
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch((err) => console.warn('Service worker not registered:', err));
  });
}

let deferredPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  el.installBtn.hidden = false;
});
el.installBtn.addEventListener('click', async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  el.installBtn.hidden = true;
});
window.addEventListener('appinstalled', () => { el.installBtn.hidden = true; });

/* ---------- start-up ---------- */
renderSeg();
renderNetwork();
renderHistory();
renderOnline();
render(newState(connections));
refreshMeta();
window.addEventListener('resize', () => lastState && render(lastState));
