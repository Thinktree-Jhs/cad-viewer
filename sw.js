/* 오프라인 캐시 — 앱 파일과 도면 엔진(WASM)을 기기에 저장한다.
 * 도면 파일 자체는 캐시에 저장하지 않는다(사용자가 연 파일은 메모리에서만 처리).
 */
const VERSION = 'cad-viewer-v1';
const SHELL = [
  './',
  './index.html',
  './css/app.css',
  './js/app.js',
  './js/renderer.js',
  './js/scene.js',
  './js/cad.js',
  './js/colors.js',
  './js/units.js',
  './js/parse-worker.js',
  './vendor/libredwg/dist/libredwg-web.js',
  './vendor/libredwg/wasm/libredwg-web.js',
  './vendor/libredwg/wasm/libredwg-web.wasm',
  './manifest.json',
  './icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './sample/sample-plan.dxf',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(VERSION);
      // 일부 파일이 없어도 설치는 계속한다.
      await Promise.allSettled(SHELL.map((url) => cache.add(new Request(url, { cache: 'reload' }))));
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 외부 요청은 건드리지 않는다

  event.respondWith(
    (async () => {
      const cache = await caches.open(VERSION);
      const cached = await cache.match(req, { ignoreSearch: false });
      if (cached) return cached;
      try {
        const res = await fetch(req);
        if (res && res.ok && res.type === 'basic') cache.put(req, res.clone());
        return res;
      } catch (err) {
        // 오프라인에서 페이지 이동이면 앱 첫 화면을 보여 준다
        if (req.mode === 'navigate') {
          const shell = await cache.match('./index.html');
          if (shell) return shell;
        }
        throw err;
      }
    })()
  );
});
