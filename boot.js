// 새 버전이 나오면 파일을 모두 새로 받은 뒤에 앱을 연다.
// 브라우저가 옛 파일을 10분쯤 붙들고 있어서, 그냥 열면 새 파일과 섞여 앱이 시작하지 못한다.
const V = document.documentElement.dataset.v;
const FILES = ['./', 'index.html', 'styles.css', 'app.js', 'config.js', 'drive.js', 'claude.js', 'store.js', 'search.js', 'when.js', 'ocr-core.js', 'preview.js', 'ocr-worker.js'];
const renew = () => Promise.allSettled(FILES.map((f) => fetch(f, { cache: 'reload' })));

if (localStorage.getItem('appVersion') !== V) {
  await renew();
  localStorage.setItem('appVersion', V);
}
try {
  await import('./app.js');
} catch (e) {
  if (navigator.onLine && sessionStorage.getItem('renewed') !== V) {
    sessionStorage.setItem('renewed', V);
    await renew();
    location.reload();
  } else {
    const p = document.createElement('p');
    p.style.padding = '16px';
    p.textContent = `앱을 시작하지 못했습니다. 페이지를 새로고침해 주세요. (${V}, ${e.message})`;
    document.querySelector('main').prepend(p);
    throw e;
  }
}
