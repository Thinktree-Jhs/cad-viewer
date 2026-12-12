/* DWG/DXF → 브라우저 메모리 안에서만 파싱 (libredwg WebAssembly) */
import { LibreDwg, Dwg_File_Type } from '../vendor/libredwg/dist/libredwg-web.js';

let libPromise = null;

/** WebAssembly 모듈을 한 번만 초기화한다. (wasm 파일은 앱 폴더 안에 있다) */
export function loadLib() {
  if (!libPromise) {
    libPromise = LibreDwg.create().catch((err) => {
      libPromise = null;
      throw new Error('도면 엔진(WASM)을 불러오지 못했습니다. 새로고침 후 다시 시도해 주세요. (' + (err?.message || err) + ')');
    });
  }
  return libPromise;
}

export function detectFormat(buffer, name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  if (ext === 'dwg') return 'DWG';
  if (ext === 'dxf') return 'DXF';
  const bytes = new Uint8Array(buffer, 0, Math.min(8, buffer.byteLength));
  let sig = '';
  for (const b of bytes) sig += String.fromCharCode(b);
  if (/^AC1\d\d\d/.test(sig)) return 'DWG';
  if (sig.indexOf('SECTION') >= 0 || sig.indexOf('0\r\n') >= 0 || sig.indexOf('0\n') >= 0) return 'DXF';
  return 'DXF';
}

/**
 * 파일 내용(ArrayBuffer)을 도면 데이터베이스로 변환한다.
 * 이 함수는 브라우저(또는 웹워커) 안에서만 실행되며 네트워크를 쓰지 않는다.
 */
export async function parseCadBuffer(buffer, name) {
  const lib = await loadLib();
  const format = detectFormat(buffer, name);
  let dwg;
  try {
    dwg = lib.dwg_read_data(buffer, format === 'DWG' ? Dwg_File_Type.DWG : Dwg_File_Type.DXF);
  } catch (err) {
    throw new Error(
      format === 'DWG'
        ? 'DWG 파일을 읽지 못했습니다. 파일이 손상되었거나 아주 오래된 형식일 수 있습니다. AutoCAD에서 DXF로 저장한 뒤 열어 보세요.'
        : 'DXF 파일을 읽지 못했습니다. 파일이 손상되었거나 지원하지 않는 형식일 수 있습니다.'
    );
  }
  if (!dwg) {
    throw new Error(
      format === 'DWG'
        ? 'DWG 파일을 읽지 못했습니다. AutoCAD에서 "다른 이름으로 저장 → DXF"로 저장한 파일을 열어 보세요.'
        : 'DXF 파일을 읽지 못했습니다. 파일 내용을 확인해 주세요.'
    );
  }
  let database;
  try {
    database = lib.convert(dwg);
  } catch (err) {
    lib.dwg_free?.(dwg);
    throw new Error('도면 구조를 해석하지 못했습니다: ' + (err?.message || err));
  }
  try {
    lib.dwg_free(dwg);
  } catch (_) {
    /* 메모리 해제 실패는 무시 (페이지 종료 시 정리됨) */
  }
  return slimDatabase(database);
}

/** 화면에 필요한 부분만 남겨 워커 → 메인 스레드로 넘길 수 있게 한다. */
export function slimDatabase(database) {
  const layers = (database.tables?.LAYER?.entries ?? []).map((l) => ({
    name: l.name,
    colorIndex: l.colorIndex,
    color: l.color,
    off: !!l.off,
    frozen: !!l.frozen,
  }));
  const blocks = (database.tables?.BLOCK_RECORD?.entries ?? []).map((b) => ({
    name: b.name,
    basePoint: b.basePoint || { x: 0, y: 0, z: 0 },
    entities: b.entities ?? [],
  }));
  return {
    entities: database.entities ?? [],
    tables: { LAYER: { entries: layers }, BLOCK_RECORD: { entries: blocks } },
    header: {
      INSUNITS: database.header?.INSUNITS ?? 0,
      EXTMIN: database.header?.EXTMIN,
      EXTMAX: database.header?.EXTMAX,
    },
  };
}
