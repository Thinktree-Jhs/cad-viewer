/* PDF 도면 엔진 — pdf.js를 앱 폴더(vendor/pdfjs) 안의 파일로만 불러온다.
 * - 런타임에 외부 CDN을 부르지 않는다. 필요하면 워커·CMap·표준폰트도 모두 로컬 경로에서 읽는다.
 * - 파일 내용은 브라우저 메모리 안에서만 처리하고 어디로도 보내지 않는다.
 * - 렌더링 결과는 캔버스(래스터)이며, 화면 이동·확대는 렌더러가 그 캔버스를 변환해 그린다.
 */

const PKG = new URL('../vendor/pdfjs/', import.meta.url).href;

let libPromise = null;

/** pdf.js 모듈을 한 번만 불러오고 워커 경로를 앱 폴더 안으로 고정한다. */
export function loadPdfLib() {
  if (!libPromise) {
    libPromise = import(new URL('../vendor/pdfjs/pdf.min.mjs', import.meta.url).href)
      .then((lib) => {
        // 워커도 같은 사이트의 로컬 파일만 쓴다(외부 요청 없음)
        lib.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
        return lib;
      })
      .catch((err) => {
        libPromise = null;
        throw new Error(
          'PDF 엔진을 불러오지 못했습니다. 새로고침 후 다시 시도해 주세요. (' + (err?.message || err) + ')'
        );
      });
  }
  return libPromise;
}

export function pdfErrorMessage(err) {
  const name = err?.name || '';
  const msg = String(err?.message || err || '');
  if (name === 'PasswordException' || /password/i.test(msg)) {
    return '암호가 걸린 PDF입니다. 암호를 푼 뒤 다시 열어 주세요.';
  }
  if (name === 'InvalidPDFException' || /invalid pdf/i.test(msg)) {
    return 'PDF 파일을 읽지 못했습니다. 파일이 손상되었거나 PDF 형식이 아닐 수 있습니다.';
  }
  if (name === 'MissingPDFException') {
    return 'PDF 파일 내용이 비어 있습니다.';
  }
  return 'PDF를 열지 못했습니다' + (msg ? ': ' + msg : '.');
}

/**
 * 파일 내용(ArrayBuffer)을 pdf.js 문서로 연다.
 * CMap·표준폰트 경로를 앱 폴더로 지정해 한국어 CID 폰트 PDF도 오프라인에서 열린다.
 */
export async function openPdfDocument(buffer, onStage) {
  const lib = await loadPdfLib();
  onStage?.('engine');
  const task = lib.getDocument({
    data: new Uint8Array(buffer),
    cMapUrl: PKG + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: PKG + 'standard_fonts/',
    disableAutoFetch: true,
    disableStream: true,
    isEvalSupported: false, // 동적 코드 실행 없이 처리(보안)
  });
  let doc;
  try {
    doc = await task.promise;
  } catch (err) {
    throw new Error(pdfErrorMessage(err));
  }
  return doc;
}

/** 한 페이지를 주어진 배율(pt → px)로 캔버스에 그린다. */
export async function renderPageToCanvas(doc, pageNum, scale) {
  const page = await doc.getPage(pageNum);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  const ctx = canvas.getContext('2d', { alpha: false });
  // 흰 종이를 먼저 깐다(투명 PDF 배경이 검게 보이지 않게)
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport, background: 'rgb(255,255,255)' }).promise;
  page.cleanup?.();
  return { canvas, widthPt: base.width, heightPt: base.height, scale };
}

/** 야간 반전용 복사본 — 흰 종이를 어둡게, 검은 선을 밝게 바꾼다. */
export function makeDarkCopy(source) {
  const canvas = document.createElement('canvas');
  canvas.width = source.width;
  canvas.height = source.height;
  const ctx = canvas.getContext('2d');
  ctx.filter = 'invert(1) hue-rotate(180deg)';
  ctx.drawImage(source, 0, 0);
  return canvas;
}
