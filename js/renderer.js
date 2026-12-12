/* 캔버스 렌더러: 이동·확대, 레이어 표시, 배경 전환, 거리 측정 표시 */
import { resolveToken } from './colors.js';
import { formatDistance, formatMeters, unitInfo } from './units.js';

const TAU = Math.PI * 2;

/* 확대 상한 — 맞춤 배율 기준 최대 배수. 캔버스는 좌표를 32비트 실수로 다루므로
 * 화면 좌표가 너무 커지면 선이 흔들린다. 그 한도(CANVAS_PRECISION_PX)까지 연다. */
const MAX_ZOOM_FROM_FIT = 20000;
const MIN_ZOOM_FROM_FIT = 400;
const CANVAS_PRECISION_PX = 4e6;
const FIT_REPEAT_MS = 800; // 맞춤을 이 시간 안에 다시 누르면 전체 보기 ↔ 본 도면 전환

export class Viewer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.scene = null;
    this.theme = 'dark';
    this.scale = 1;
    this.cx = 0;
    this.cy = 0;
    this.fitScale = 1;
    this.fitAll = false; // true면 전체 보기(원거리 객체 포함)에 맞춤
    this.focusedMain = false; // 지금 보기가 본 도면 영역에 맞춰졌는지
    this._lastFitAt = -1e9;
    this.minScale = 1e-6;
    this.maxScale = 1e6;
    this.w = 1;
    this.h = 1;
    this.dpr = 1;
    this.rafId = 0;
    this.pendingInteractive = false;
    this.measures = [];
    this.pending = null;
    this.units = 0;
    this.visible = [];
    this.onRasterNeeded = null; // PDF 장면에서 더 선명한 그림이 필요할 때 앱에 알린다
    this.resizeObserver = null;
    this.resize();
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(canvas.parentElement || canvas);
    }
    window.addEventListener('resize', () => this.resize());
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    // 폰에서 픽셀을 너무 많이 쓰면 느려지므로 2배까지로 제한
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    if (this.scene) this.updateLimits();
    this.draw(false);
  }

  setScene(scene) {
    this.scene = scene;
    this.units = scene?.units ?? 0;
    this.measures = [];
    this.pending = null;
    this.visible = scene ? scene.layers.map((l) => l.visible !== false) : [];
    this.fitAll = false;
    this.focusedMain = false;
    this._lastFitAt = -1e9;
    this.fit();
  }

  hasScene() {
    return !!this.scene;
  }

  /* ---------- 좌표 변환 ---------- */
  worldToScreen(x, y) {
    return [(x - this.cx) * this.scale + this.w / 2, this.h / 2 - (y - this.cy) * this.scale];
  }
  screenToWorld(sx, sy) {
    return [(sx - this.w / 2) / this.scale + this.cx, this.cy - (sy - this.h / 2) / this.scale];
  }

  /* ---------- 보기 조작 ---------- */
  /**
   * 도면 맞춤.
   * - 본 도면 영역(mainBbox)이 있으면 먼저 그 영역에 꽉 차게 맞춘다.
   * - 맞춤을 짧은 시간 안에 다시 누르면 전체 보기(원거리 객체 포함)와 오간다.
   * mode: 'auto'(기본) | 'toggle' | 'main' | 'full'
   */
  fit(pad = 0.06, mode = 'auto') {
    const scene = this.scene;
    if (!scene) return;
    const full = scene.bboxFull || scene.bbox;
    if (!full) return;
    const main = scene.mainBbox || null;

    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const repeated = now - (this._lastFitAt || 0) < FIT_REPEAT_MS;
    this._lastFitAt = now;

    let showAll = false;
    if (mode === 'full') showAll = true;
    else if (mode === 'main') showAll = false;
    else if (mode === 'toggle') showAll = !!main && !this.fitAll;
    else if (main && repeated) showAll = !this.fitAll;
    const b = showAll || !main ? full : main;
    this.fitAll = showAll && !!main;
    this.focusedMain = !!main && !showAll;

    const bw = Math.max(b.maxX - b.minX, 1e-9);
    const bh = Math.max(b.maxY - b.minY, 1e-9);
    const s = Math.min(this.w / bw, this.h / bh) * (1 - pad * 2);
    this.scale = s > 0 && Number.isFinite(s) ? s : 1;
    this.fitScale = this.scale;
    this.updateLimits();
    this.cx = (b.minX + b.maxX) / 2;
    this.cy = (b.minY + b.maxY) / 2;
    if (!Number.isFinite(this.cx)) {
      this.cx = 0;
      this.cy = 0;
    }
    this.requestDraw(false);
  }

  /** 축소·확대 한도 — 축소는 전체 도면까지, 확대는 캔버스 정밀도가 버티는 데까지. */
  updateLimits() {
    const scene = this.scene;
    if (!scene) return;
    const full = scene.bboxFull || scene.bbox;
    if (!full) return;
    const fw = Math.max(full.maxX - full.minX, 1e-9);
    const fh = Math.max(full.maxY - full.minY, 1e-9);
    const fullFit = Math.min(this.w / fw, this.h / fh);
    const fit = this.fitScale > 0 ? this.fitScale : fullFit;
    this.minScale = Math.max(Math.min(fullFit, fit) * 0.15, 1e-9);

    // 좌표 크기는 '본 도면' 기준으로 본다(멀리 떨어진 점은 그리기 정밀도에 영향이 작다)
    const core = scene.mainBbox || full;
    const absMax = Math.max(
      Math.abs(core.minX),
      Math.abs(core.maxX),
      Math.abs(core.minY),
      Math.abs(core.maxY),
      1e-9
    );
    const precisionCap = CANVAS_PRECISION_PX / (absMax * Math.max(1, this.dpr));
    this.maxScale = Math.max(
      fit * MIN_ZOOM_FROM_FIT,
      Math.min(fit * MAX_ZOOM_FROM_FIT, Math.max(precisionCap, fit))
    );
    if (this.scale > this.maxScale) this.scale = this.maxScale;
  }

  clampView() {
    const b = this.scene?.bboxFull || this.scene?.bbox;
    if (!b) return;
    const bw = b.maxX - b.minX;
    const bh = b.maxY - b.minY;
    const mx = Math.max(bw * 0.5, 1e-6);
    const my = Math.max(bh * 0.5, 1e-6);
    this.cx = Math.max(b.minX - mx, Math.min(b.maxX + mx, this.cx));
    this.cy = Math.max(b.minY - my, Math.min(b.maxY + my, this.cy));
  }

  zoomAt(sx, sy, factor) {
    if (!this.scene) return;
    const next = Math.max(this.minScale, Math.min(this.maxScale, this.scale * factor));
    if (next === this.scale) return;
    const [wx, wy] = this.screenToWorld(sx, sy);
    this.scale = next;
    // 커서 아래 지점을 고정
    this.cx = wx - (sx - this.w / 2) / this.scale;
    this.cy = wy + (sy - this.h / 2) / this.scale;
    this.clampView();
    this.requestDraw(true);
  }

  zoomCentered(factor) {
    this.zoomAt(this.w / 2, this.h / 2, factor);
  }

  panByPixels(dx, dy) {
    if (!this.scene) return;
    this.cx -= dx / this.scale;
    this.cy += dy / this.scale;
    this.clampView();
    this.requestDraw(true);
  }

  /* ---------- 그리기 예약 ---------- */
  requestDraw(interactive = false) {
    this.pendingInteractive = this.pendingInteractive || interactive;
    if (interactive) {
      // 이동/확대가 멈추면 글자·채우기까지 포함해 다시 그린다
      clearTimeout(this.settleTimer);
      this.settleTimer = setTimeout(() => this.requestDraw(false), 160);
    }
    if (this.rafId) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      const inter = this.pendingInteractive;
      this.pendingInteractive = false;
      this.draw(inter);
    });
  }

  bgColor() {
    return this.theme === 'dark' ? '#12151b' : '#ffffff';
  }

  setTheme(theme) {
    this.theme = theme;
    this.requestDraw(false);
  }

  /* ---------- 실제 그리기 ---------- */
  draw(interactive = false) {
    const { ctx, w, h, dpr, scene } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = this.bgColor();
    ctx.fillRect(0, 0, Math.round(w * dpr), Math.round(h * dpr));
    if (!scene) return;

    const s = this.scale * dpr;
    ctx.setTransform(s, 0, 0, -s, (w / 2 - this.cx * this.scale) * dpr, (h / 2 + this.cy * this.scale) * dpr);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 1 / this.scale;

    const visible = this.visible;
    // 0) PDF 등 래스터 장면: 페이지 그림을 도면 좌표에 맞춰 먼저 깔고,
    //    지금 배율에서 해상도가 부족하면 앱에 다시 그리기를 요청한다.
    if (scene.raster) this.drawRaster(scene, interactive);
    // 1) 채우기(실선 해치·솔리드) — 이동 중에는 생략
    if (!interactive) {
      for (const f of scene.fills) {
        if (!visible[f.li]) continue;
        ctx.fillStyle = resolveToken(f.token, this.theme);
        ctx.fill(f.path, 'evenodd');
      }
    }
    // 2) 선
    for (const st of scene.strokes) {
      if (!visible[st.li]) continue;
      ctx.strokeStyle = resolveToken(st.token, this.theme);
      ctx.stroke(st.path);
    }
    // 2-1) 무한선(RAY/XLINE): 지금 보이는 범위에 맞춰 긋는다
    if (scene.infinites && scene.infinites.length) {
      const halfW = this.w / 2 / this.scale;
      const halfH = this.h / 2 / this.scale;
      const diag = Math.hypot(halfW, halfH) * 1.8;
      ctx.lineWidth = 1 / this.scale;
      for (const inf of scene.infinites) {
        if (!visible[inf.li]) continue;
        const len = Math.hypot(inf.dx, inf.dy);
        if (len < 1e-9) continue;
        const ux = inf.dx / len;
        const uy = inf.dy / len;
        const back = inf.kind === 'RAY' ? 0 : diag;
        ctx.strokeStyle = resolveToken(inf.token, this.theme);
        ctx.beginPath();
        ctx.moveTo(inf.x - ux * back, inf.y - uy * back);
        ctx.lineTo(inf.x + ux * diag, inf.y + uy * diag);
        ctx.stroke();
      }
    }

    // 3) 글자 — 이동 중에는 생략, 너무 작으면 생략
    if (!interactive) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      this.drawTexts();
      this.drawPoints();
    }

    // 4) 측정 표시
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.drawMeasures();
  }

  /** PDF 페이지 그림을 월드 좌표(도면 좌표)에 그린다. */
  drawRaster(scene, interactive) {
    const r = scene.raster;
    if (!r || !r.canvas) return;
    const { ctx } = this;
    let img = r.canvas;
    if (this.theme === 'dark' && r.buildDark) {
      try {
        img = r.buildDark();
      } catch (_) {
        img = r.canvas;
      }
    }
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    // 월드 좌표는 y가 위로 커지므로, 그림은 페이지 높이에서 위아래를 뒤집어 앉힌다
    ctx.translate(0, r.heightPt);
    ctx.scale(1, -1);
    ctx.drawImage(img, 0, 0, r.widthPt, r.heightPt);
    ctx.restore();
    if (!interactive && this.onRasterNeeded) {
      const needed = this.scale * this.dpr;
      if (!r.scale || needed > r.scale * 0.95) this.onRasterNeeded(needed);
    }
  }

  drawTexts() {
    const { ctx, dpr, scene } = this;
    const scale = this.scale;
    if (!scene.texts.length) return;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    for (const t of scene.texts) {
      if (!this.visible[t.li]) continue;
      const px = t.h * scale;
      if (px < 4.2) continue; // 너무 작으면 읽을 수 없어 건너뛴다
      const [sx, sy] = this.worldToScreen(t.x, t.y);
      if (sx < -2000 || sy < -2000 || sx > this.w + 2000 || sy > this.h + 2000) continue;
      const sizePx = Math.min(px, 900);
      ctx.save();
      ctx.translate(sx * dpr, sy * dpr);
      if (t.rot) ctx.rotate(-t.rot);
      ctx.scale(dpr, dpr);
      ctx.font = `${sizePx.toFixed(1)}px "Malgun Gothic", "Noto Sans KR", system-ui, sans-serif`;
      ctx.fillStyle = resolveToken(t.token, this.theme);
      ctx.textAlign = t.ha === 'center' ? 'center' : t.ha === 'right' ? 'right' : 'left';

      const lines = this.wrapLines(t, sizePx);
      const lineH = sizePx * 1.35;
      const n = lines.length;
      let y0 = 0;
      if (t.va === 'top') y0 = sizePx * 0.82;
      else if (t.va === 'middle') y0 = (-(n - 1) * lineH) / 2 + sizePx * 0.36;
      else if (t.va === 'bottom') y0 = -(n - 1) * lineH - sizePx * 0.16;

      for (let i = 0; i < n; i++) {
        ctx.fillText(lines[i], 0, y0 + i * lineH);
      }
      ctx.restore();
    }
  }

  /** POINT 객체를 화면에 작은 점으로 표시 */
  drawPoints() {
    const { ctx, dpr } = this;
    const pts = this.scene?.points;
    if (!pts || !pts.length) return;
    ctx.save();
    ctx.scale(dpr, dpr);
    for (const p of pts) {
      if (!this.visible[p.li]) continue;
      const [x, y] = this.worldToScreen(p.x, p.y);
      if (x < -4 || y < -4 || x > this.w + 4 || y > this.h + 4) continue;
      ctx.fillStyle = resolveToken(p.token, this.theme);
      ctx.fillRect(x - 1.5, y - 1.5, 3, 3);
    }
    ctx.restore();
  }

  /** MTEXT 폭 제한에 맞춰 줄바꿈 (한글은 글자 단위로 끊는다) */  wrapLines(t, sizePx) {
    const lines = t.lines;
    const maxPx = t.maxW > 0 ? t.maxW * this.scale : 0;
    if (!maxPx || maxPx < sizePx * 1.2) return lines;
    const ctx = this.ctx;
    const out = [];
    for (const line of lines) {
      if (ctx.measureText(line).width <= maxPx) {
        out.push(line);
        continue;
      }
      let cur = '';
      const tokens = line.match(/\S+\s*|\s+/g) || [line];
      for (const tk of tokens) {
        if (ctx.measureText(cur + tk).width <= maxPx) {
          cur += tk;
          continue;
        }
        if (cur) out.push(cur.trimEnd());
        if (ctx.measureText(tk).width <= maxPx) {
          cur = tk;
        } else {
          // 한 단어가 폭보다 길면 글자 단위로 자른다
          cur = '';
          for (const ch of tk) {
            if (ctx.measureText(cur + ch).width > maxPx && cur) {
              out.push(cur);
              cur = ch;
            } else {
              cur += ch;
            }
          }
        }
      }
      if (cur) out.push(cur.trimEnd());
    }
    return out.length ? out : lines;
  }

  drawMeasures() {
    const { ctx, dpr } = this;
    const accent = this.theme === 'dark' ? '#ff9f43' : '#d2691e';
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = accent;
    ctx.fillStyle = accent;

    for (const m of this.measures) {
      const [ax, ay] = this.worldToScreen(m.ax, m.ay);
      const [bx, by] = this.worldToScreen(m.bx, m.by);
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
      ctx.setLineDash([]);
      for (const [px, py] of [[ax, ay], [bx, by]]) {
        ctx.beginPath();
        ctx.arc(px, py, 4, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = this.bgColor();
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.strokeStyle = accent;
      }
      this.labelAt((ax + bx) / 2, (ay + by) / 2, m);
    }

    if (this.pending) {
      const [px, py] = this.worldToScreen(this.pending.x, this.pending.y);
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px - 7, py);
      ctx.lineTo(px + 7, py);
      ctx.moveTo(px, py - 7);
      ctx.lineTo(px, py + 7);
      ctx.stroke();
    }
    ctx.restore();
  }

  labelAt(x, y, m) {
    const ctx = this.ctx;
    const dist = Math.hypot(m.bx - m.ax, m.by - m.ay);
    const main = formatDistance(dist, this.units);
    const sub = unitInfo(this.units).unitless ? '' : formatMeters(dist, this.units);
    const subText = sub && sub !== main ? sub : '';
    ctx.font = '700 13px system-ui, sans-serif';
    const w1 = ctx.measureText(main).width;
    ctx.font = '11px system-ui, sans-serif';
    const w2 = subText ? ctx.measureText(subText).width : 0;
    const bw = Math.max(w1, w2) + 16;
    const bh = subText ? 34 : 22;
    const bx = x - bw / 2;
    const by = y - bh - 10;
    ctx.fillStyle = this.theme === 'dark' ? 'rgba(18,21,27,0.9)' : 'rgba(255,255,255,0.94)';
    ctx.strokeStyle = this.theme === 'dark' ? '#ff9f43' : '#d2691e';
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(bx, by, bw, bh, 6);
    else ctx.rect(bx, by, bw, bh);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = this.theme === 'dark' ? '#ffd9a8' : '#8a4500';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.font = '700 13px system-ui, sans-serif';
    ctx.fillText(main, x, by + 4);
    if (subText) {
      ctx.font = '11px system-ui, sans-serif';
      ctx.fillStyle = this.theme === 'dark' ? '#c9b391' : '#6b5030';
      ctx.fillText(subText, x, by + 20);
    }
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }
}
