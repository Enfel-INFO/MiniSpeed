/* ==========================================================================
   MiniSpeed — measurement engine (speedtest.js)
   --------------------------------------------------------------------------
   Follows the lab sheet "MiniSpeed: build your own mobile speed test":
     1. Latency + jitter : 1 warm-up GET /__down?bytes=0, then 10 timed ones
     2. Download (10 s)  : repeated GET /__down?bytes=25000000, live every 250 ms,
                           2 s warm-up excluded, 1 or 4 parallel connections,
                           stop at 100 MB, loaded latency every 500 ms
     3. Upload (8 s)     : repeated POST /__up with a 5 MB body, same rules
   All numbers are REAL measurements against Cloudflare's public speed test.
   Nothing here touches the page (DOM): the UI lives in app.js.
   ========================================================================== */

/* Every tunable value is here, so a live change during the oral
   (e.g. warm-up 3 s) is a one-line edit. */
export const CONFIG = {
  base: 'https://speed.cloudflare.com',
  latencyCount: 10,               // timed requests after the first one
  latencyTimeoutMs: 4000,         // give up on one ping after this
  downloadDurationMs: 10000,      // Part 3: 10 s
  uploadDurationMs: 8000,         // Part 4: 8 s
  warmupMs: 2000,                 // first 2 s are not counted
  sampleIntervalMs: 250,          // live display refresh
  downloadRequestBytes: 25_000_000,
  uploadRequestBytes: 5_000_000,
  maxDownloadBytes: 100_000_000,  // protect mobile data
  maxUploadBytes: 100_000_000,    // same protection for upload (not in the sheet, safety only)
  loadedPingIntervalMs: 500,
};

/* ---------- small maths helpers ---------- */

export function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/* Jitter = average of |difference| between consecutive values (lab sheet). */
export function jitter(values) {
  if (values.length < 2) return null;
  let sum = 0;
  for (let i = 1; i < values.length; i++) sum += Math.abs(values[i] - values[i - 1]);
  return sum / (values.length - 1);
}

const toMbps = (bytes, ms) => (ms > 0 ? (bytes * 8) / (ms / 1000) / 1e6 : 0);

function abortError() {
  return new DOMException('Test stopped', 'AbortError');
}

/* A child AbortController that also aborts when the parent aborts. */
function childController(parentSignal) {
  const ctrl = new AbortController();
  if (parentSignal.aborted) ctrl.abort();
  else parentSignal.addEventListener('abort', () => ctrl.abort(), { once: true });
  return ctrl;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const id = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(id); reject(abortError()); }, { once: true });
  });
}

let requestCounter = 0;
const uniqueUrl = (path) => `${CONFIG.base}${path}${path.includes('?') ? '&' : '?'}n=${Date.now()}-${requestCounter++}`;

/* ---------- one latency probe ----------
   Same definition as the sheet: time from sending the request to receiving
   the status code (fetch resolves when the response headers arrive). */
async function timedPing(signal, timeoutMs = CONFIG.latencyTimeoutMs) {
  const ctrl = childController(signal);
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const url = uniqueUrl('/__down?bytes=0');
  try {
    const t0 = performance.now();
    const res = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
    const t1 = performance.now();
    await res.arrayBuffer(); // empty body; reading it frees the connection for reuse
    if (!res.ok) throw new Error(`Server answered HTTP ${res.status}`);
    return { ms: t1 - t0, url, status: res.status };
  } catch (e) {
    if (signal.aborted) throw abortError();
    if (ctrl.signal.aborted) throw new Error('A latency request timed out');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/* Browsers cannot open a raw TCP socket (no Socket.connect), so instead we read
   the TCP and TLS handshake times that the browser itself measured for the
   first request (Resource Timing API; Cloudflare sends Timing-Allow-Origin). */
async function connectionTiming(url) {
  await new Promise((r) => setTimeout(r, 50)); // the entry is added just after the response ends
  const e = performance.getEntriesByName(url).pop();
  if (!e) return { available: false };
  const protocol = e.nextHopProtocol || null;
  if (e.connectStart === 0 && e.connectEnd === 0) return { available: false, protocol };
  if (e.connectEnd - e.connectStart < 0.01) return { available: true, reused: true, protocol };
  const tlsStart = e.secureConnectionStart > 0 ? e.secureConnectionStart : e.connectEnd;
  return {
    available: true,
    reused: false,
    protocol,
    dnsMs: Math.max(0, e.domainLookupEnd - e.domainLookupStart),
    tcpMs: tlsStart - e.connectStart,
    tlsMs: e.connectEnd - tlsStart,
  };
}

/* ---------- Phase 1: latency and jitter ---------- */
async function runLatency(signal, state, emit) {
  state.phase = 'latency';
  emit();

  const first = await timedPing(signal);
  state.firstRequestMs = first.ms;
  state.connection = await connectionTiming(first.url);
  emit();

  for (let i = 0; i < CONFIG.latencyCount; i++) {
    if (signal.aborted) throw abortError();
    const p = await timedPing(signal);
    state.latencySamples.push(p.ms);
    state.latency = median(state.latencySamples);
    state.jitter = jitter(state.latencySamples);
    state.minLatency = Math.min(...state.latencySamples);
    state.phaseProgress = (i + 1) / CONFIG.latencyCount;
    emit();
  }
}

/* ---------- download worker: one "connection" ----------
   Cloudflare's speed test answers in HTTP/1.1, so each parallel fetch uses its
   own TCP connection (browsers allow up to 6 per host). JavaScript runs on one
   thread, so a plain number is a safe shared counter (no AtomicLong needed). */
async function downloadWorker(signal, counter) {
  while (!signal.aborted) {
    try {
      const res = await fetch(uniqueUrl(`/__down?bytes=${CONFIG.downloadRequestBytes}`), {
        cache: 'no-store',
        signal,
      });
      if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        counter.bytes += value.byteLength; // count every block as it arrives
        if (counter.bytes >= counter.limit) counter.onLimit();
      }
    } catch (e) {
      if (signal.aborted) return;
      throw e;
    }
  }
}

/* ---------- upload worker ----------
   fetch() cannot report upload progress, so we use XMLHttpRequest, whose
   upload.onprogress tells how many bytes of the body have been sent so far.
   Like setFixedLengthStreamingMode on Android, these are bytes handed to the
   network stack, not yet confirmed by the server (see lab question 5). */
let uploadBody = null;
function getUploadBody() {
  if (!uploadBody) {
    const data = new Uint8Array(CONFIG.uploadRequestBytes);
    for (let i = 0; i < data.length; i += 65536) {
      crypto.getRandomValues(data.subarray(i, Math.min(i + 65536, data.length)));
    }
    uploadBody = new Blob([data]); // random bytes: nothing on the path can compress them
  }
  return uploadBody;
}

function uploadOnce(signal, counter) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve();
    const body = getUploadBody();
    const xhr = new XMLHttpRequest();
    let sent = 0;
    const add = (loaded) => {
      if (loaded > sent) {
        counter.bytes += loaded - sent;
        sent = loaded;
        if (counter.bytes >= counter.limit) counter.onLimit();
      }
    };
    const onAbort = () => xhr.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    xhr.upload.onprogress = (e) => add(e.loaded);
    xhr.onload = () => {
      add(body.size);
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`Upload failed: HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('Upload request failed (network or CORS)'));
    xhr.onabort = () => resolve();
    xhr.onloadend = () => signal.removeEventListener('abort', onAbort);
    xhr.open('POST', uniqueUrl('/__up'));
    xhr.send(body);
  });
}

async function uploadWorker(signal, counter) {
  while (!signal.aborted) {
    try {
      await uploadOnce(signal, counter);
    } catch (e) {
      if (signal.aborted) return;
      throw e;
    }
  }
}

/* ---------- loaded latency: a ping every 500 ms during the download ---------- */
async function loadedPinger(signal, state, emit) {
  while (!signal.aborted) {
    const t0 = performance.now();
    try {
      const p = await timedPing(signal, 5000);
      if (signal.aborted) return;
      state.loadedSamples.push(p.ms);
      state.loadedLatency = median(state.loadedSamples);
      emit();
    } catch (e) {
      if (signal.aborted) return;
      /* a lost ping under heavy load is itself a symptom; skip it and keep going */
    }
    const wait = CONFIG.loadedPingIntervalMs - (performance.now() - t0);
    try { await sleep(Math.max(0, wait), signal); } catch { return; }
  }
}

/* ---------- Phases 2 and 3: timed throughput ---------- */
async function runThroughput(kind, signal, state, emit, connections) {
  const isDown = kind === 'download';
  const duration = isDown ? CONFIG.downloadDurationMs : CONFIG.uploadDurationMs;
  const ctrl = childController(signal);
  const samples = []; // { t (ms since start), bytes (cumulative), mbps (this 250 ms interval) }
  let finished = null;

  state.phase = kind;
  state.phaseProgress = 0;
  state[`${kind}Samples`] = samples;
  emit();

  const start = performance.now();
  samples.push({ t: 0, bytes: 0, mbps: 0 });

  /* Called once: freezes the byte count and the end time, then cancels every request. */
  const finish = (reason) => {
    if (finished) return;
    finished = { t: performance.now() - start, bytes: counter.bytes, reason };
    ctrl.abort();
  };

  const counter = {
    bytes: 0,
    limit: isDown ? CONFIG.maxDownloadBytes : CONFIG.maxUploadBytes,
    onLimit: () => finish('limit'),
  };

  const tick = setInterval(() => {
    if (finished) return;
    const t = performance.now() - start;
    const prev = samples[samples.length - 1];
    const mbps = toMbps(counter.bytes - prev.bytes, t - prev.t);
    samples.push({ t, bytes: counter.bytes, mbps });
    state[`${kind}Live`] = mbps;
    state.phaseProgress = Math.min(1, t / duration);
    emit();
  }, CONFIG.sampleIntervalMs);
  const stopTimer = setTimeout(() => finish('time'), duration);

  const workers = [];
  for (let i = 0; i < connections; i++) {
    workers.push(isDown ? downloadWorker(ctrl.signal, counter) : uploadWorker(ctrl.signal, counter));
  }
  const pinger = isDown ? loadedPinger(ctrl.signal, state, emit) : Promise.resolve();

  let failure = null;
  try {
    await Promise.all(workers);
  } catch (e) {
    failure = e;
  } finally {
    clearInterval(tick);
    clearTimeout(stopTimer);
    if (!finished) finish(failure ? 'error' : 'time');
    await pinger.catch(() => {});
  }

  if (signal.aborted) throw abortError();
  if (failure && finished.bytes === 0) throw failure;

  /* Final result = average between the end of the warm-up and the end. */
  const end = finished;
  const afterWarmup = samples.find((s) => s.t >= CONFIG.warmupMs && s.t < end.t);
  let result;
  let warmupExcluded = true;
  if (afterWarmup) {
    result = toMbps(end.bytes - afterWarmup.bytes, end.t - afterWarmup.t);
  } else {
    // The 100 MB limit was reached before the warm-up ended (very fast link).
    result = toMbps(end.bytes, end.t);
    warmupExcluded = false;
  }

  state[kind] = result;
  state[`${kind}Live`] = result;
  state[`${kind}Info`] = {
    bytes: end.bytes,
    durationMs: end.t,
    stoppedBy: end.reason, // 'time' | 'limit' | 'error'
    warmupExcluded,
    connections,
  };
  state.phaseProgress = 1;
  emit();
}

/* ---------- Cloudflare metadata: ISP / operator name and server location ----------
   Android's TelephonyManager is not reachable from a web page. Cloudflare's
   /meta endpoint tells which network (AS organisation) the request came from:
   on 4G this is your operator, on Wi-Fi your internet provider. */
export async function fetchMeta(timeoutMs = 4000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${CONFIG.base}/meta`, { cache: 'no-store', signal: ctrl.signal });
    if (!res.ok) return null;
    const m = await res.json();
    return {
      isp: m.asOrganization || null,
      asn: m.asn || null,
      country: m.country || null,
      city: m.city || null,
      server: m.colo ? `${m.colo.city || ''} (${m.colo.iata || '?'})`.trim() : null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* Network type from the Network Information API (Chrome on Android only). */
export function getNetworkType() {
  const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  if (!c) return { type: null, label: 'Unknown', supported: false };
  const labels = {
    wifi: 'Wi-Fi', cellular: 'Mobile', ethernet: 'Ethernet', bluetooth: 'Bluetooth',
    wimax: 'WiMAX', none: 'Offline', other: 'Other', unknown: 'Unknown',
  };
  const type = c.type || null;
  return {
    type,
    label: type ? labels[type] || type : 'Unknown',
    supported: Boolean(c.type),
    effectiveType: c.effectiveType || null, // browser estimate ("4g"…), NOT the radio technology
    saveData: Boolean(c.saveData),
  };
}

/* ---------- full test ---------- */
export function newState(connections) {
  return {
    phase: 'idle',
    phaseProgress: 0,
    connections,
    latency: null, jitter: null, minLatency: null, latencySamples: [],
    firstRequestMs: null, connection: null,
    download: null, downloadLive: null, downloadSamples: [], downloadInfo: null,
    loadedLatency: null, loadedSamples: [],
    upload: null, uploadLive: null, uploadSamples: [], uploadInfo: null,
    startedAt: null, finishedAt: null,
  };
}

/**
 * Runs latency → download (+ loaded latency) → upload.
 * @param {{connections: 1|4, signal: AbortSignal, onUpdate: (state) => void}} options
 * @returns {Promise<object>} the final state
 */
export async function runSpeedTest({ connections = 1, signal, onUpdate = () => {} }) {
  const state = newState(connections);
  state.startedAt = Date.now();
  const emit = () => onUpdate(state);

  try { performance.setResourceTimingBufferSize(2000); } catch { /* old browser */ }
  performance.clearResourceTimings();

  await runLatency(signal, state, emit);
  await runThroughput('download', signal, state, emit, connections);
  await runThroughput('upload', signal, state, emit, connections);

  state.phase = 'done';
  state.finishedAt = Date.now();
  emit();
  return state;
}
