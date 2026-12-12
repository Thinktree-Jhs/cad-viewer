/* 도면 파싱 전용 웹워커 — 무거운 WASM 변환을 메인 화면과 분리한다.
 * 파일은 워커 메모리 안에서만 처리되고 어디로도 전송되지 않는다.
 */
import { parseCadBuffer } from './cad.js';

self.postMessage({ type: 'ready' });

self.onmessage = async (ev) => {
  const data = ev.data;
  if (!data || data.type === 'ping') {
    self.postMessage({ type: 'pong' });
    return;
  }
  const { id, buffer, name } = data;
  try {
    self.postMessage({ type: 'progress', id, stage: 'engine' });
    const database = await parseCadBuffer(buffer, name);
    self.postMessage({ type: 'done', id, database });
  } catch (err) {
    self.postMessage({ type: 'error', id, message: err?.message || String(err) });
  }
};
