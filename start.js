'use strict';

const pwaStatus = document.getElementById('pwa-status');
const sw = navigator.serviceWorker;

function indicate(registration) {
  if (registration.waiting) {
    pwaStatus.textContent = '新版已準備好。完成操作後關閉此示範的所有頁面再重開。';
  } else if (sw.controller) {
    pwaStatus.textContent = '離線頁面已就緒。重新載入仍會還原預設假資料。';
  } else {
    pwaStatus.textContent = '正在準備離線頁面。';
  }
}

if (!window.isSecureContext || !sw || location.protocol === 'file:') {
  pwaStatus.textContent = '此入口可操作假資料，PWA 安裝與離線快取需透過受信任的網站入口。';
} else {
  sw.register('./sw.js', { scope: './', updateViaCache: 'none' }).then(registration => {
    const observe = worker => {
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'redundant' && !sw.controller) {
          pwaStatus.textContent = '離線頁面準備失敗，可繼續操作目前的假資料頁面。';
        } else {
          indicate(registration);
        }
      });
    };
    observe(registration.installing);
    registration.addEventListener('updatefound', () => observe(registration.installing));
    sw.addEventListener('controllerchange', () => indicate(registration));
    indicate(registration);
  }).catch(() => {
    pwaStatus.textContent = '離線頁面準備失敗，可繼續操作目前的假資料頁面。';
  });
}
