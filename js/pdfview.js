/* PDF 보기 상태 — 문서 열기, 페이지 넘기기, 화면 배율에 맞춘 고해상도 다시 그리기.
 * 렌더러(renderer.js)는 장면(scene)에 붙은 래스터를 월드 좌표에 그리기만 하고,
 * 어느 배율로 다시 그릴지는 이 모듈이 판단한다.
 */
import { openPdfDocument, renderPageToCanvas, makeDarkCopy } from './pdf.js';

const MIN_SCALE = 2; // pt당 최소 렌더 배율(기본 고해상도)
const MAX_SCALE = 8; // pt당 최대 렌더 배율
const MAX_PIXELS = 8e6; // 한 페이지 래스터의 최대 픽셀 수(모바일 메모리 보호)
const UPGRADE_RATIO = 1.06; // 이 정도보다 선명하게 그릴 수 있으면 다시 그린다
const RESIZE_DELAY = 260; // 확대가 멈춘 뒤 다시 그리기까지 대기(ms)

export class PdfView {
  constructor(viewer, hooks = {}) {
    this.viewer = viewer;
    this.hooks = hooks;
    this.doc = null;
    this.pageNum = 1;
    this.pageCount = 0;
    this.widthPt = 0;
    this.heightPt = 0;
    this.raster = null;
    this.scene = null;
    this.token = 0;
    this.renderTimer = 0;
    this.pendingNeeded = 0;
    this.rendering = false;
  }

  get active() {
    return !!this.doc;
  }

  /** 새 PDF를 연다. 성공하면 장면을 뷰어에 넣고 첫 페이지를 그린 뒤 정보를 돌려준다.
   *  (여는 데 실패하면 이전에 보던 PDF는 그대로 둔다) */
  async open(buffer) {
    const doc = await openPdfDocument(buffer, (stage) => this.hooks.onStage?.(stage));
    this.close(); // 새 문서를 받은 뒤에 이전 문서를 정리한다
    const token = ++this.token;
    this.doc = doc;
    this.pageCount = doc.numPages || 1;
    this.pageNum = 1;

    const page = await doc.getPage(1);
    if (token !== this.token) {
      doc.destroy?.();
      return null;
    }
    const vp = page.getViewport({ scale: 1 });
    this.widthPt = vp.width;
    this.heightPt = vp.height;

    this.buildScene();
    this.viewer.setScene(this.scene); // fit()까지 수행
    this.hooks.onPage?.(this.pageNum, this.pageCount);

    await this.render(this.viewer.scale * this.viewer.dpr);
    this.viewer.requestDraw(false);
    return { pageCount: this.pageCount, widthPt: this.widthPt, heightPt: this.heightPt };
  }

  close() {
    this.token++;
    clearTimeout(this.renderTimer);
    this.renderTimer = 0;
    this.pendingNeeded = 0;
    this.rendering = false;
    if (this.doc) {
      try {
        this.doc.destroy();
      } catch (_) {
        /* 이미 닫힌 문서는 무시 */
      }
    }
    this.doc = null;
    this.pageNum = 1;
    this.pageCount = 0;
    this.raster = null;
    this.scene = null;
  }

  /** 렌더러가 월드 좌표로 그릴 장면(래스터 + 페이지 크기)을 만든다. */
  buildScene() {
    const bbox = { minX: 0, minY: 0, maxX: this.widthPt, maxY: this.heightPt };
    const scene = {
      kind: 'pdf',
      bbox,
      bboxFull: bbox,
      layers: [{ name: 'PDF (레이어 없음)', count: 0, visible: true }],
      fills: [],
      strokes: [],
      texts: [],
      points: [],
      infinites: [],
      stats: { entities: 0, unsupported: {} },
      raster: this.raster,
      pageNum: this.pageNum,
      pageCount: this.pageCount,
    };
    this.scene = scene;
    return scene;
  }

  planScale(needed) {
    const area = Math.max(1, this.widthPt * this.heightPt);
    const cap = Math.max(MIN_SCALE, Math.min(MAX_SCALE, Math.sqrt(MAX_PIXELS / area)));
    const raw = Math.max(needed * 1.3, MIN_SCALE);
    return Math.min(Math.max(raw, MIN_SCALE), cap);
  }

  /** 지금 화면 배율로 충분히 선명한지 보고, 부족하면 잠시 뒤 다시 그린다. */
  ensureResolution(needed) {
    if (!this.doc) return;
    this.pendingNeeded = Math.max(this.pendingNeeded, needed);
    if (this.renderTimer || this.rendering) return;
    const target = this.planScale(needed);
    if (this.raster && target <= this.raster.scale * UPGRADE_RATIO) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = 0;
      const n = this.pendingNeeded;
      this.pendingNeeded = 0;
      this.render(n);
    }, RESIZE_DELAY);
  }

  /** 페이지를 계획된 배율로 그려 장면에 붙인다. (겹치면 마지막 요청만 반영) */
  async render(needed) {
    if (!this.doc) return;
    const scale = this.planScale(needed);
    if (this.raster && scale <= this.raster.scale * UPGRADE_RATIO) return;
    const token = this.token;
    const pageNum = this.pageNum;
    this.rendering = true;
    let out = null;
    try {
      out = await renderPageToCanvas(this.doc, pageNum, scale);
    } catch (err) {
      this.rendering = false;
      // 페이지를 바꾸는 중이면 오류가 아니라 취소일 수 있다
      if (token === this.token) this.hooks.onError?.(err);
      return;
    }
    this.rendering = false;
    if (token !== this.token || pageNum !== this.pageNum || !this.scene) {
      out.canvas.width = 0; // 늦게 도착한 결과는 버린다
      return;
    }
    out.dark = null;
    out.buildDark = () => {
      if (!out.dark) out.dark = makeDarkCopy(out.canvas);
      return out.dark;
    };
    this.raster = out;
    this.scene.raster = out;
    this.viewer.requestDraw(false);
  }

  async goToPage(n) {
    if (!this.doc) return false;
    const target = Math.max(1, Math.min(this.pageCount, Math.round(n) || 1));
    if (target === this.pageNum && this.raster) {
      this.hooks.onPage?.(this.pageNum, this.pageCount);
      return false;
    }
    const token = ++this.token;
    clearTimeout(this.renderTimer);
    this.renderTimer = 0;
    this.pendingNeeded = 0;
    this.pageNum = target;
    this.raster = null;

    const page = await this.doc.getPage(target);
    if (token !== this.token) return false;
    const vp = page.getViewport({ scale: 1 });
    this.widthPt = vp.width;
    this.heightPt = vp.height;
    this.buildScene();
    this.viewer.setScene(this.scene); // 페이지마다 크기가 달라 맞춤을 다시 잡는다
    this.hooks.onPage?.(this.pageNum, this.pageCount);
    await this.render(this.viewer.scale * this.viewer.dpr);
    this.viewer.requestDraw(false);
    return true;
  }

  next() {
    return this.goToPage(this.pageNum + 1);
  }

  prev() {
    return this.goToPage(this.pageNum - 1);
  }
}
