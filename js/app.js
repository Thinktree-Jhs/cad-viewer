/* 앱 컨트롤러: 파일 열기 → 장면 만들기 → 화면·도구 연결 */
import { Viewer } from './renderer.js';
import { buildScene } from './scene.js';
import { parseCadBuffer } from './cad.js';
import { PdfView } from './pdfview.js';
import { formatDistance, unitInfo } from './units.js';
import { resolveToken } from './colors.js';

const $ = (id) => document.getElementById(id);

const el = {
  canvas: $('canvas'),
  welcome: $('welcome'),
  fileName: $('file-name'),
  loading: $('loading'),
  loadingText: $('loading-text'),
  toast: $('toast'),
  topbar: $('topbar'),
  toolbar: $('toolbar'),
  btnOpen: $('btn-open'),
  btnOpenMain: $('btn-open-main'),
  btnFit: $('btn-fit'),
  btnTheme: $('btn-theme'),
  btnLayers: $('btn-layers'),
  btnMeasure: $('btn-measure'),
  btnInfo: $('btn-info'),
  fileInput: $('file-input'),
  layerPanel: $('layer-panel'),
  layerList: $('layer-list'),
  layerCount: $('layer-count'),
  btnLayersAll: $('btn-layers-all'),
  btnLayersNone: $('btn-layers-none'),
  btnLayersClose: $('btn-layers-close'),
  scrim: $('scrim'),
  infoModal: $('info-modal'),
  btnInfoClose: $('btn-info-close'),
  bigFileModal: $('big-file-modal'),
  bigFileMessage: $('big-file-message'),
  btnBigCancel: $('btn-big-cancel'),
  btnBigContinue: $('btn-big-continue'),
  measureHud: $('measure-hud'),
  measureText: $('measure-text'),
  btnMeasureClear: $('btn-measure-clear'),
  btnMeasureClose: $('btn-measure-close'),
  pageBar: $('page-bar'),
  pageIndicator: $('page-indicator'),
  btnPagePrev: $('btn-page-prev'),
  btnPageNext: $('btn-page-next'),
  themeMeta: document.querySelector('meta[name="theme-color"]'),
};

const viewer = new Viewer(el.canvas);

/* PDF 보기(문서·페이지·고해상도 다시 그리기) */
const pdfView = new PdfView(viewer, {
  onPage: () => updatePdfUi(),
  onError: (err) => toast(err?.message || 'PDF 페이지를 그리지 못했습니다.', true, 7000),
});
viewer.onRasterNeeded = (needed) => pdfView.ensureResolution(needed);

const state = {
  scene: null,
  fileName: '',
  kind: 'cad', // 'cad' | 'pdf'
  theme: 'dark',
  measureMode: false,
  measures: [],
  pendingPoint: null,
  busy: false,
};

/* ------------------------------------------------------------------ */
/* 파싱 (웹워커 우선, 실패하면 메인 스레드)                            */
/* ------------------------------------------------------------------ */
class Parser {
  constructor() {
    this.worker = null;
    this.broken = false;
    this.ready = false;
    this.readyPromise = null;
    this.seq = 0;
    this.pending = new Map();
    this.onProgress = null;
    this.start();
  }

  start() {
    if (typeof Worker === 'undefined') {
      this.broken = true;
      return;
    }
    let resolveReady;
    this.readyPromise = new Promise((res) => {
      resolveReady = res;
      setTimeout(() => res(false), 15000);
    });
    const settle = (ok) => {
      this.ready = ok;
      if (!ok) this.broken = true;
      resolveReady(ok);
    };
    try {
      this.worker = new Worker(new URL('./parse-worker.js', import.meta.url), { type: 'module' });
    } catch (err) {
      this.broken = true;
      resolveReady(false);
      return;
    }
    this.worker.onmessage = (ev) => {
      const d = ev.data || {};
      if (d.type === 'ready') {
        settle(true);
        return;
      }
      if (d.type === 'progress') {
        if (this.onProgress) this.onProgress(d.stage);
        return;
      }
      const entry = this.pending.get(d.id);
      if (!entry) return;
      this.pending.delete(d.id);
      if (d.type === 'done') entry.resolve(d.database);
      else entry.reject(new Error(d.message || '도면을 읽지 못했습니다.'));
    };
    this.worker.onerror = (e) => {
      this.broken = true;
      settle(false);
      for (const [, entry] of this.pending) entry.reject(new Error('도면 처리기 오류: ' + (e.message || '알 수 없음')));
      this.pending.clear();
    };
  }

  async parse(buffer, name, onProgress) {
    if (!this.broken && this.worker) {
      const ok = this.ready ? true : await this.readyPromise;
      if (ok) {
        try {
          return await this.request(buffer, name, onProgress);
        } catch (err) {
          // 워커 자체 문제면 메인 스레드로 한 번 더 시도
          if (!this.broken) throw err;
        }
      }
    }
    this.onProgress = onProgress;
    return parseCadBuffer(buffer, name);
  }

  request(buffer, name, onProgress) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.onProgress = onProgress;
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.broken = true;
        reject(new Error('도면 처리 시간이 너무 오래 걸립니다. 파일이 너무 크거나 형식이 다를 수 있습니다.'));
      }, 180000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        this.worker.postMessage({ id, buffer, name });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.broken = true;
        reject(err);
      }
    });
  }
}

const parser = new Parser();

/* ------------------------------------------------------------------ */
/* 화면 상태                                                          */
/* ------------------------------------------------------------------ */
let toastTimer = 0;
function toast(message, isError = false, ms = 4200) {
  el.toast.textContent = message;
  el.toast.classList.toggle('error', isError);
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, ms);
}

function setLoading(on, text) {
  el.loading.hidden = !on;
  if (text) el.loadingText.textContent = text;
}

function setTheme(theme) {
  state.theme = theme;
  document.body.dataset.theme = theme;
  el.themeMeta?.setAttribute('content', theme === 'dark' ? '#12151b' : '#f2f4f7');
  viewer.setTheme(theme);
  if (state.scene) renderLayerList();
}

function enableTools(on) {
  for (const b of [el.btnFit, el.btnTheme, el.btnLayers, el.btnMeasure]) b.disabled = !on;
}

/* ------------------------------------------------------------------ */
/* 파일 열기                                                          */
/* ------------------------------------------------------------------ */
/* DWG·DXF는 이 용량부터 열기 전에 확인을 받는다. 모바일 브라우저는 메모리가 모자라면
 * 앱이 그냥 꺼지므로, 파싱을 시작하기 전에 물어보는 편이 안전하다.
 * PDF는 페이지 단위로 그려서 25MB를 넘어도 잘 열리므로 이 경고를 걸지 않는다. */
const BIG_FILE_LIMIT = 25 * 1024 * 1024;
const MAX_FILE_LIMIT = 200 * 1024 * 1024;

let bigFileAsk = null; // 큰 파일 확인창이 떠 있는 동안 이행(resolve) 함수를 담아 둔다

function askBigFile(file) {
  return new Promise((resolve) => {
    bigFileAsk = resolve;
    el.bigFileMessage.textContent =
      `선택한 파일(${formatSize(file.size)})은 용량이 커서 모바일 브라우저 메모리 한계로 열다가 앱이 멈추거나 꺼질 수 있습니다.` +
      ` (PDF로 저장해 여시면 훨씬 가볍게 열립니다.)\n계속 열어 볼까요?`;
    el.bigFileModal.hidden = false;
    el.btnBigCancel.focus(); // 실수로 큰 파일이 열리지 않도록 기본 초점은 [취소]
  });
}

function settleBigFile(go) {
  const resolve = bigFileAsk;
  if (!resolve) return;
  bigFileAsk = null;
  el.bigFileModal.hidden = true;
  resolve(!!go);
}

async function openFile(file) {
  if (!file || state.busy || bigFileAsk) return;
  const isPdf = /\.pdf$/i.test(file.name);
  if (!isPdf && !/\.(dwg|dxf)$/i.test(file.name)) {
    toast('DWG · DXF · PDF 파일만 열 수 있습니다.', true);
    return;
  }
  if (file.size === 0) {
    toast('빈 파일입니다.', true);
    return;
  }
  if (file.size > MAX_FILE_LIMIT) {
    toast('200MB가 넘는 파일은 열 수 없습니다.', true);
    return;
  }
  if (isPdf) return openPdfFile(file);
  if (file.size >= BIG_FILE_LIMIT) {
    const go = await askBigFile(file);
    if (!go) {
      // 취소: 파일 선택을 비우고 지금 화면(첫 화면 또는 기존 도면)을 그대로 둔다
      el.fileInput.value = '';
      return;
    }
  }
  return openCadFile(file);
}

async function openCadFile(file) {
  state.busy = true;
  exitMeasureMode();
  clearMeasures();
  setLoading(true, `도면을 여는 중… (${formatSize(file.size)})`);
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const t0 = performance.now();
  let buffer = null; // 원본 파일 바이트(파싱이 끝나면 바로 놓아준다)

  try {
    buffer = await file.arrayBuffer();
    const database = await parser.parse(buffer, file.name, (stage) => {
      if (stage === 'engine') setLoading(true, '도면을 해석하는 중…');
    });
    // 파싱이 끝난 원본 ArrayBuffer는 더 쓰지 않는다 → 참조를 끊어 GC가 곧바로 회수하게 한다.
    // (장면은 buildScene이 만든 별도 배열만 쓰므로 렌더링·측정·레이어에 영향 없음)
    buffer = null;
    setLoading(true, '화면을 준비하는 중…');
    await new Promise((r) => requestAnimationFrame(r));

    let scene;
    try {
      scene = buildScene(database);
    } catch (err) {
      console.error(err);
      throw new Error('도면을 화면에 옮기지 못했습니다: ' + (err?.message || err));
    }
    if (scene.stats.entities === 0) {
      throw new Error('이 파일에서 도면 객체를 찾지 못했습니다. 파일이 손상되었거나 빈 도면일 수 있습니다.');
    }
    state.scene = scene;
    state.kind = 'cad';
    state.fileName = file.name;
    viewer.setScene(scene);
    pdfView.close(); // PDF를 보던 중이면 문서를 정리한다(장면은 이미 교체됨)
    el.fileName.textContent = file.name;
    el.fileName.title = file.name;
    el.welcome.hidden = true;
    el.toolbar.hidden = false;
    el.btnLayers.classList.remove('is-na');
    enableTools(true);
    renderLayerList();
    updatePdfUi();

    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    const skipped = Object.values(scene.stats.unsupported).reduce((a, b) => a + b, 0);
    const focusHint = viewer.focusedMain ? ' · 본 도면만 맞춤(⛶ 한 번 더 = 전체)' : '';
    toast(
      `${file.name} · 객체 ${scene.stats.entities.toLocaleString('ko-KR')}개 · ${secs}초` +
        (skipped ? ` · 일부 객체 ${skipped.toLocaleString('ko-KR')}개는 표시하지 못했습니다` : '') +
        focusHint,
      false,
      5000
    );
  } catch (err) {
    console.warn('[open]', err?.message || err);
    setLoading(false);
    toast(err?.message || '도면을 열지 못했습니다.', true, 9000);
    if (!state.scene) {
      el.welcome.hidden = false;
      el.toolbar.hidden = true;
      el.fileName.textContent = '도면 없음';
    }
  } finally {
    buffer = null;
    setLoading(false);
    state.busy = false;
  }
}

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + 'MB';
  return Math.max(1, Math.round(bytes / 1024)) + 'KB';
}

/* ------------------------------------------------------------------ */
/* PDF 열기 · 페이지 이동                                              */
/* ------------------------------------------------------------------ */
function updatePdfUi() {
  const active = state.kind === 'pdf' && pdfView.active && pdfView.pageCount > 0;
  document.body.classList.toggle('pdf-mode', active);
  const multi = active && pdfView.pageCount > 1;
  el.pageBar.hidden = !multi;
  if (!multi) return;
  el.pageIndicator.textContent = `${pdfView.pageNum} / ${pdfView.pageCount}`;
  el.btnPagePrev.disabled = pdfView.pageNum <= 1;
  el.btnPageNext.disabled = pdfView.pageNum >= pdfView.pageCount;
}

async function openPdfFile(file) {
  state.busy = true;
  exitMeasureMode();
  clearMeasures();
  closeLayers();
  setLoading(true, `PDF를 여는 중… (${formatSize(file.size)})`);
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const t0 = performance.now();
  try {
    const buffer = await file.arrayBuffer();
    setLoading(true, 'PDF 페이지를 그리는 중…');
    const info = await pdfView.open(buffer); // 성공하면 장면이 뷰어에 들어간다
    if (!info) throw new Error('PDF를 열지 못했습니다.');
    state.kind = 'pdf';
    state.scene = pdfView.scene;
    state.fileName = file.name;
    el.fileName.textContent = file.name;
    el.fileName.title = file.name;
    el.welcome.hidden = true;
    el.toolbar.hidden = false;
    enableTools(true);
    el.btnLayers.classList.add('is-na');
    updatePdfUi();
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    toast(`${file.name} · ${info.pageCount}페이지 · ${secs}초`, false, 5000);
  } catch (err) {
    console.warn('[open-pdf]', err?.message || err);
    toast(err?.message || 'PDF를 열지 못했습니다.', true, 9000);
    if (!state.scene) {
      el.welcome.hidden = false;
      el.toolbar.hidden = true;
      el.fileName.textContent = '도면 없음';
    }
  } finally {
    setLoading(false);
    state.busy = false;
  }
}

async function goPage(delta) {
  if (state.kind !== 'pdf' || !pdfView.active) return;
  try {
    await (delta > 0 ? pdfView.next() : pdfView.prev());
  } catch (err) {
    toast(err?.message || '페이지를 넘기지 못했습니다.', true);
  }
}

/* ------------------------------------------------------------------ */
/* 레이어 패널                                                        */
/* ------------------------------------------------------------------ */
function renderLayerList() {
  const scene = state.scene;
  if (!scene) return;
  el.layerCount.textContent = `(${scene.layers.length})`;
  const frag = document.createDocumentFragment();
  scene.layers.forEach((layer, i) => {
    const row = document.createElement('div');
    row.className = 'layer-row' + (viewer.visible[i] ? '' : ' off');
    row.dataset.index = String(i);

    const eye = document.createElement('button');
    eye.className = 'eye';
    eye.type = 'button';
    eye.textContent = '👁';
    eye.setAttribute('aria-label', `${layer.name} 레이어 ${viewer.visible[i] ? '끄기' : '켜기'}`);
    eye.addEventListener('click', (ev) => {
      ev.stopPropagation();
      toggleLayer(i);
    });

    const sw = document.createElement('span');
    sw.className = 'swatch';
    sw.style.background = swatchColor(layer.token);

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = layer.name;

    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = layer.count ? layer.count.toLocaleString('ko-KR') : '';

    row.append(eye, sw, name, count);
    row.addEventListener('click', () => toggleLayer(i));
    frag.appendChild(row);
  });
  el.layerList.replaceChildren(frag);
}

function swatchColor(token) {
  return resolveToken(token, state.theme);
}

function toggleLayer(i) {
  viewer.visible[i] = !viewer.visible[i];
  viewer.requestDraw(false);
  const row = el.layerList.querySelector(`.layer-row[data-index="${i}"]`);
  if (row) {
    row.classList.toggle('off', !viewer.visible[i]);
    const eye = row.querySelector('.eye');
    if (eye) eye.setAttribute('aria-label', `${state.scene.layers[i].name} 레이어 ${viewer.visible[i] ? '끄기' : '켜기'}`);
  }
}

function setAllLayers(on) {
  if (!state.scene) return;
  viewer.visible = state.scene.layers.map(() => on);
  viewer.requestDraw(false);
  renderLayerList();
}

function openLayers() {
  if (!state.scene) return;
  renderLayerList();
  el.layerPanel.hidden = false;
  el.scrim.hidden = false;
  el.btnLayers.setAttribute('aria-pressed', 'true');
}
function closeLayers() {
  el.layerPanel.hidden = true;
  el.scrim.hidden = true;
  el.btnLayers.setAttribute('aria-pressed', 'false');
}
function toggleLayers() {
  if (state.kind === 'pdf') {
    toast('PDF는 레이어가 없습니다. 레이어는 DWG · DXF 도면에서만 켜고 끌 수 있습니다.', false, 4200);
    return;
  }
  if (el.layerPanel.hidden) openLayers();
  else closeLayers();
}

/* ------------------------------------------------------------------ */
/* 측정                                                               */
/* ------------------------------------------------------------------ */
function updateMeasureHud() {
  const n = state.measures.length;
  if (!state.measureMode) {
    el.measureHud.hidden = true;
    return;
  }
  el.measureHud.hidden = false;
  if (state.pendingPoint) {
    el.measureText.textContent = '두 번째 점을 탭하세요';
    return;
  }
  if (n > 0) {
    const last = state.measures[n - 1];
    const d = Math.hypot(last.bx - last.ax, last.by - last.ay);
    el.measureText.textContent = `📏 ${formatDistance(d, viewer.units)}`;
  } else {
    el.measureText.textContent = '두 점을 탭해 거리 재기';
  }
}

function toggleMeasure() {
  if (state.measureMode) exitMeasureMode();
  else enterMeasureMode();
}

function enterMeasureMode() {
  if (!state.scene) return;
  state.measureMode = true;
  state.pendingPoint = null;
  el.btnMeasure.setAttribute('aria-pressed', 'true');
  el.canvas.classList.add('measuring');
  viewer.pending = null;
  updateMeasureHud();
}

function exitMeasureMode() {
  state.measureMode = false;
  state.pendingPoint = null;
  el.btnMeasure.setAttribute('aria-pressed', 'false');
  el.canvas.classList.remove('measuring');
  el.measureHud.hidden = true;
  viewer.pending = null;
  viewer.requestDraw(false);
}

function clearMeasures() {
  state.measures = [];
  state.pendingPoint = null;
  viewer.measures = [];
  viewer.pending = null;
  viewer.requestDraw(false);
  updateMeasureHud();
}

function addMeasurePoint(sx, sy) {
  const [wx, wy] = viewer.screenToWorld(sx, sy);
  if (!state.pendingPoint) {
    state.pendingPoint = { x: wx, y: wy };
  } else {
    state.measures.push({ ax: state.pendingPoint.x, ay: state.pendingPoint.y, bx: wx, by: wy });
    state.pendingPoint = null;
  }
  viewer.measures = state.measures;
  viewer.pending = state.pendingPoint;
  viewer.requestDraw(false);
  updateMeasureHud();
}

/* ------------------------------------------------------------------ */
/* 포인터 제스처: 한 손가락 이동, 두 손가락 확대, 휠 확대             */
/* ------------------------------------------------------------------ */
const pointers = new Map();
let gesture = null;

function canvasPos(ev) {
  const rect = el.canvas.getBoundingClientRect();
  return [ev.clientX - rect.left, ev.clientY - rect.top];
}

/* 이동/확대 중에는 캔버스를 CSS로만 움직여(합성 레이어) 손가락을 즉시 따라오게 하고,
 * 손을 떼는 순간 실제 배율·중심으로 환산해 한 번만 다시 그린다. */
function applyCss(tx, ty, s) {
  el.canvas.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${s.toFixed(5)})`;
}
function clearCss() {
  if (el.canvas.style.transform) el.canvas.style.transform = '';
}

function commitGesture() {
  const g = gesture;
  gesture = null;
  if (!g || !g.css) {
    clearCss();
    return;
  }
  const { s, tx, ty } = g.css;
  clearCss();
  if (Math.abs(s - 1) < 0.001 && Math.abs(tx) < 0.6 && Math.abs(ty) < 0.6) return;
  const S = viewer.scale;
  const C0x = viewer.w / 2;
  const C0y = viewer.h / 2;
  const nextScale = Math.max(viewer.minScale, Math.min(viewer.maxScale, S * s));
  const k = nextScale / (S * s); // 한계에 걸렸을 때 보정
  viewer.scale = nextScale;
  viewer.cx += ((C0x * (1 - s) - tx) / (s * S)) * k;
  viewer.cy += ((C0y * (s - 1) + ty) / (s * S)) * k;
  viewer.clampView();
  viewer.requestDraw(false);
}

function startGesture(ev) {
  const rect = el.canvas.getBoundingClientRect();
  gesture = {
    mode: 'pan',
    rect,
    startX: ev.clientX,
    startY: ev.clientY,
    lastX: ev.clientX,
    lastY: ev.clientY,
    moved: 0,
    time: performance.now(),
    css: { s: 1, tx: 0, ty: 0 },
  };
}

function startPinch() {
  const [a, b] = [...pointers.values()];
  const rect = el.canvas.getBoundingClientRect();
  const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
  gesture = {
    mode: 'pinch',
    rect,
    dist,
    midX: (a.x + b.x) / 2 - rect.left,
    midY: (a.y + b.y) / 2 - rect.top,
    moved: 99,
    time: performance.now(),
    css: { s: 1, tx: 0, ty: 0 },
  };
}

el.canvas.addEventListener('pointerdown', (ev) => {
  if (!state.scene) return;
  el.canvas.setPointerCapture?.(ev.pointerId);
  pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
  if (pointers.size === 1) startGesture(ev);
  else if (pointers.size === 2) startPinch();
});

el.canvas.addEventListener('pointermove', (ev) => {
  if (!state.scene || !pointers.has(ev.pointerId) || !gesture) return;
  pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

  if (pointers.size >= 2 && gesture.mode === 'pinch') {
    const [a, b] = [...pointers.values()];
    const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    const midX = (a.x + b.x) / 2 - gesture.rect.left;
    const midY = (a.y + b.y) / 2 - gesture.rect.top;
    const s = Math.max(0.05, Math.min(30, dist / gesture.dist));
    gesture.css = { s, tx: midX - s * gesture.midX, ty: midY - s * gesture.midY };
    applyCss(gesture.css.tx, gesture.css.ty, gesture.css.s);
    return;
  }

  if (gesture.mode === 'pan') {
    const dx = ev.clientX - gesture.lastX;
    const dy = ev.clientY - gesture.lastY;
    gesture.lastX = ev.clientX;
    gesture.lastY = ev.clientY;
    gesture.moved += Math.abs(dx) + Math.abs(dy);
    if (gesture.moved > 4) {
      gesture.css.tx += dx;
      gesture.css.ty += dy;
      applyCss(gesture.css.tx, gesture.css.ty, 1);
    }
  }
});

function endPointer(ev) {
  if (!pointers.has(ev.pointerId)) return;
  const wasTap =
    gesture &&
    gesture.mode === 'pan' &&
    pointers.size === 1 &&
    gesture.moved < 8 &&
    performance.now() - gesture.time < 600;
  pointers.delete(ev.pointerId);
  if (pointers.size === 0) {
    if (wasTap && state.measureMode && !state.busy) {
      const [sx, sy] = canvasPos(ev);
      commitGesture();
      addMeasurePoint(sx, sy);
      return;
    }
    commitGesture();
  } else if (pointers.size === 1) {
    // 두 손가락 중 하나를 뗀 경우: 남은 손가락으로 새 이동 시작
    commitGesture();
    const [p] = [...pointers.values()];
    const rect = el.canvas.getBoundingClientRect();
    gesture = {
      mode: 'pan',
      rect,
      startX: p.x,
      startY: p.y,
      lastX: p.x,
      lastY: p.y,
      moved: 99,
      time: performance.now(),
      css: { s: 1, tx: 0, ty: 0 },
    };
  }
}
el.canvas.addEventListener('pointerup', endPointer);
el.canvas.addEventListener('pointercancel', endPointer);

el.canvas.addEventListener('wheel', (ev) => {
  if (!state.scene) return;
  ev.preventDefault();
  const rect = el.canvas.getBoundingClientRect();
  const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? 100 : 1;
  const factor = Math.exp(-ev.deltaY * unit * 0.0016);
  viewer.zoomAt(ev.clientX - rect.left, ev.clientY - rect.top, factor);
}, { passive: false });

el.canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());
el.canvas.addEventListener('dblclick', () => viewer.fit(0.06, 'toggle'));

/* ------------------------------------------------------------------ */
/* 버튼 연결                                                          */
/* ------------------------------------------------------------------ */
el.btnOpen.addEventListener('click', () => el.fileInput.click());
el.btnOpenMain.addEventListener('click', () => el.fileInput.click());
el.fileInput.addEventListener('change', () => {
  const file = el.fileInput.files?.[0];
  el.fileInput.value = '';
  if (file) openFile(file);
});
el.btnFit.addEventListener('click', () => viewer.fit());
el.btnTheme.addEventListener('click', () => setTheme(state.theme === 'dark' ? 'light' : 'dark'));
el.btnLayers.addEventListener('click', toggleLayers);
el.btnLayersClose.addEventListener('click', closeLayers);
el.btnLayersAll.addEventListener('click', () => setAllLayers(true));
el.btnLayersNone.addEventListener('click', () => setAllLayers(false));
el.btnMeasure.addEventListener('click', toggleMeasure);
el.btnMeasureClear.addEventListener('click', clearMeasures);
el.btnMeasureClose.addEventListener('click', exitMeasureMode);
el.btnPagePrev.addEventListener('click', () => goPage(-1));
el.btnPageNext.addEventListener('click', () => goPage(1));
el.btnInfo.addEventListener('click', () => {
  el.infoModal.hidden = false;
});
el.btnInfoClose.addEventListener('click', () => {
  el.infoModal.hidden = true;
});
el.infoModal.addEventListener('click', (ev) => {
  if (ev.target === el.infoModal) el.infoModal.hidden = true;
});
el.btnBigCancel.addEventListener('click', () => settleBigFile(false));
el.btnBigContinue.addEventListener('click', () => settleBigFile(true));
el.bigFileModal.addEventListener('click', (ev) => {
  if (ev.target === el.bigFileModal) settleBigFile(false);
});
el.scrim.addEventListener('click', closeLayers);

/* 드래그 앤 드롭 */
let dragDepth = 0;
window.addEventListener('dragenter', (ev) => {
  ev.preventDefault();
  dragDepth++;
  el.canvas.classList.add('dragging');
});
window.addEventListener('dragover', (ev) => ev.preventDefault());
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) el.canvas.classList.remove('dragging');
});
window.addEventListener('drop', (ev) => {
  ev.preventDefault();
  dragDepth = 0;
  el.canvas.classList.remove('dragging');
  const file = ev.dataTransfer?.files?.[0];
  if (file) openFile(file);
});

/* 키보드 */
window.addEventListener('keydown', (ev) => {
  if (ev.target instanceof HTMLInputElement) return;
  if (bigFileAsk) {
    if (ev.key === 'Escape') settleBigFile(false);
    return;
  }
  if (ev.key === 'f' || ev.key === 'F') viewer.fit();
  else if (ev.key === '+' || ev.key === '=') viewer.zoomCentered(1.25);
  else if (ev.key === '-' || ev.key === '_') viewer.zoomCentered(0.8);
  else if (ev.key === 'm' || ev.key === 'M') toggleMeasure();
  else if (ev.key === 'l' || ev.key === 'L') toggleLayers();
  else if (ev.key === 'b' || ev.key === 'B') setTheme(state.theme === 'dark' ? 'light' : 'dark');
  else if (ev.key === 'ArrowRight' || ev.key === 'PageDown') goPage(1);
  else if (ev.key === 'ArrowLeft' || ev.key === 'PageUp') goPage(-1);
  else if (ev.key === 'Escape') {
    closeLayers();
    el.infoModal.hidden = true;
    exitMeasureMode();
  }
});

/* 서비스 워커 (오프라인) */
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

/* 검증·디버깅용 핸들 (앱 동작에는 영향 없음) */
window.__cad = {
  viewer,
  state,
  pdf: pdfView,
  openFile,
  bigFileLimit: BIG_FILE_LIMIT,
  get bigFileAskOpen() {
    return !!bigFileAsk;
  },
  setTheme,
  toggleLayer,
  toggleMeasure,
  addMeasurePoint,
  clearMeasures,
  get measureMode() {
    return state.measureMode;
  },
  unitInfo,
};

setTheme(state.theme);
enableTools(false);
