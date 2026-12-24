'use strict';
(() => {
  const open = document.getElementById('open');
  const kindField = document.getElementById('kind');
  const status = document.getElementById('status');
  const originField = document.getElementById('origin');
  const deployField = document.getElementById('deploy');
  let active = null;
  let attempted = false;
  let phase = '未收到本輪可辨識的初次接線訊息';
  let wrongOrigin = false;
  let wrongSource = false;
  const diagnostic = () => {
    if (phase !== '未收到本輪可辨識的初次接線訊息') return phase;
    if (wrongOrigin && wrongSource) return '曾收到來源網域不符及來源窗口不符的初次訊息';
    if (wrongOrigin) return '收到初次訊息，但來源網域不符';
    if (wrongSource) return '收到初次訊息，但來源窗口不符';
    return phase;
  };
  const show = () => { status.textContent = '診斷版 D2｜' + diagnostic() + '。'; };
  // WindowProxy identity, not a claimed URL or caller-supplied identity.
  // The HTML standard allows limited cross-origin access to Window.top.
  // Direct-frame identity remains a valid fallback on implementations that
  // do not expose top; only descendants of THIS opened popup can pass.
  const popupMembership = (source, popup) => {
    if (!source || !popup || source === popup || source === window) return {ok:false};
    let unreadable = false;
    try {
      const top = source.top;
      if (top) return {ok:top === popup};
    } catch (_) { unreadable = true; }
    try {
      const count = Math.min(popup.length, 8);
      for (let i = 0; i < count; i++) {
        if (popup.frames[i] === source) return {ok:true};
      }
    } catch (_) { unreadable = true; }
    return {ok:false, unreadable};
  };
  const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(32)),
    n => n.toString(16).padStart(2, '0')).join('');

  const stop = message => {
    if (active) { clearTimeout(active.timeout); active = null; }
    status.textContent = message;
    open.disabled = true;
  };
  addEventListener('offline', () => stop('連線中斷。測試已停止。'), {once:true});
  open.addEventListener('click', () => {
    if (attempted || !navigator.onLine) return;
    const deploy = deployField.value.trim();
    const origin = originField.value.trim();
    if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,}\/exec$/.test(deploy) ||
        !/^https:\/\/[a-z0-9-]+-script\.googleusercontent\.com$/.test(origin)) {
      status.textContent = '請輸入已獨立核對的部署網址與 iframe 來源。';
      return;
    }
    attempted = true;
    open.disabled = true;
    const popup = window.open(deploy, '_blank', 'popup');
    deployField.value = '';
    originField.value = '';
    if (!popup) { stop('瀏覽器未開啟測試視窗。'); return; }
    active = {popup, origin, kind:kindField.value, timeout:setTimeout(() => stop('診斷版 D2｜握手逾時：' + diagnostic() + '。'), 120000)};
    show();
  });
  addEventListener('message', event => {
    const s = active;
    if (!s || !navigator.onLine || !event.data) return;
    if (event.origin !== s.origin) {
      if (!s.peer && event.data.type === 'P04_HELLO' && /^[0-9a-f]{64}$/.test(event.data.hello || '')) {
        // A diagnostic alone cannot establish trust. Count only a frame of this popup.
        if (popupMembership(event.source, s.popup).ok) { wrongOrigin = true; show(); }
      }
      return;
    }
    if (!s.peer && event.data.type === 'P04_HELLO' && /^[0-9a-f]{64}$/.test(event.data.hello || '')) {
      const membership = popupMembership(event.source, s.popup);
      if (!membership.ok) {
        if (membership.unreadable) { stop('診斷版 D2｜來源窗口無法驗證。'); return; }
        wrongSource = true; show(); return;
      }
      s.peer = event.source;
      s.hello = event.data.hello;
      s.challenge = nonce();
      phase = '來源與窗口已核對，等待伺服器提問';
      show();
      s.peer.postMessage({type:'P04_CHALLENGE', hello:s.hello, challenge:s.challenge, kind:s.kind}, s.origin);
      return;
    }
    if (s.peer !== event.source || event.data.hello !== s.hello || event.data.challenge !== s.challenge) return;
    if (!popupMembership(event.source, s.popup).ok) { stop('診斷版 D2｜來源窗口歸屬失效。'); return; }
    if (event.data.type === 'P04_SERVER_CHALLENGE' && !s.echoed &&
        /^[0-9a-f]{64}$/.test(event.data.serverChallenge || '')) {
      s.echoed = true;
      phase = '伺服器提問已收到，等待身分驗證結果';
      show();
      s.peer.postMessage({type:'P04_SERVER_ECHO', hello:s.hello, challenge:s.challenge,
        serverChallenge:event.data.serverChallenge},s.origin);
      return;
    }
    if (s.echoed && event.data.type === 'P04_VERIFIED') stop('Google 身分與此窗口的接線已驗證。');
  });
  status.textContent = '診斷版 D2｜準備驗證。';
  if (!navigator.onLine) stop('離線時停止測試。');
})();
