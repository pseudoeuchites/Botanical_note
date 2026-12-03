/* 잎사귀 노트(Botanical Note) 최소 서비스 워커
 *
 * 안드로이드 크롬 83 처럼 예전 버전은 서비스 워커와 fetch 핸들러가 있어야
 * beforeinstallprompt(설치 배너)를 띄워 준다. 그 조건만 채우는 최소 워커다.
 *
 * 캐시는 하지 않는다. 모든 요청을 네트워크로 그대로 보내므로
 * 예전 index.html 이 남아 화면이 갱신되지 않는 일이 없다.
 */

self.addEventListener('install', () => {
  // 새 워커가 기다리지 않고 바로 활성화되게 한다.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  // 이미 열려 있는 페이지도 새 워커가 바로 제어하게 한다.
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;

  // GET 이 아닌 요청(POST 등)은 브라우저 기본 동작에 맡긴다.
  if (request.method !== 'GET') return;

  // 다른 출처(제미나이 API, 위키미디어 이미지 등)도 건드리지 않는다.
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;

  // 서버 응답을 그대로 받아야 하는 API 경로는 통과시킨다.
  if (url.pathname.indexOf('/api/') === 0) return;

  // 그 밖의 같은 출처 GET 요청은 캐시 없이 네트워크로 그대로 넘긴다(pass-through).
  event.respondWith(
    fetch(request).catch(function () {
      // 네트워크가 끊긴 경우에도 브라우저가 보던 것과 같은 오류로 끝난다.
      return Response.error();
    })
  );
});
