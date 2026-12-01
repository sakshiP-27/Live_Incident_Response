// Plays a WHEP (WebRTC) stream and keeps it alive. Reports when the last real frame was shown,
// so the product can tell a live picture from a frozen one.

const RETRY_MS = 1500;
const STALL_MS = 4000;

function waitForIce(pc, timeoutMs = 2500) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', check);
      clearTimeout(timer);
      resolve();
    };
    const check = () => pc.iceGatheringState === 'complete' && done();
    const timer = setTimeout(done, timeoutMs);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

/**
 * @param {string} url WHEP endpoint
 * @param {HTMLVideoElement} video
 * @param {(info:{state:string,lastFrameAt:number|null})=>void} onInfo
 * @returns {() => void} stop
 */
export function playWhep(url, video, onInfo) {
  let pc = null;
  let cancelled = false;
  let retry = null;
  let stallTimer = null;
  let lastFrameAt = null;
  let state = 'connecting';
  let lastTime = -1;
  let lastProgress = Date.now();
  let frameCbId = null;

  const emit = () => onInfo({ state, lastFrameAt });
  const setState = (s) => {
    state = s;
    emit();
  };

  const frameLoop = () => {
    if (cancelled) return;
    if (typeof video.requestVideoFrameCallback === 'function') {
      frameCbId = video.requestVideoFrameCallback(() => {
        lastFrameAt = Date.now();
        emit();
        frameLoop();
      });
    }
  };
  const tick = setInterval(() => {
    if (cancelled) return;
    if (typeof video.requestVideoFrameCallback !== 'function' && video.currentTime !== lastTime) {
      lastFrameAt = Date.now();
    }
    if (video.currentTime !== lastTime) {
      lastTime = video.currentTime;
      lastProgress = Date.now();
    } else if (state === 'playing' && Date.now() - lastProgress > STALL_MS) {
      scheduleRetry();
    }
    emit();
  }, 500);

  const closePc = () => {
    pc?.close();
    pc = null;
  };
  const scheduleRetry = () => {
    if (cancelled || retry) return;
    closePc();
    setState('reconnecting');
    retry = setTimeout(() => {
      retry = null;
      connect();
    }, RETRY_MS);
  };

  async function connect() {
    if (cancelled) return;
    try {
      const next = new RTCPeerConnection({ iceServers: [] });
      next.addTransceiver('video', { direction: 'recvonly' });
      next.ontrack = (e) => {
        video.srcObject = e.streams[0] || new MediaStream([e.track]);
        video.play().catch(() => undefined);
        lastProgress = Date.now();
        setState('playing');
      };
      const offer = await next.createOffer();
      await next.setLocalDescription(offer);
      await waitForIce(next);
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/sdp' }, body: next.localDescription?.sdp || offer.sdp });
      if (!res.ok) throw new Error(`WHEP ${res.status}`);
      await next.setRemoteDescription({ type: 'answer', sdp: await res.text() });
      if (cancelled) return next.close();
      pc = next;
      pc.onconnectionstatechange = () => {
        if (pc && ['failed', 'disconnected', 'closed'].includes(pc.connectionState)) scheduleRetry();
      };
    } catch {
      scheduleRetry();
    }
  }

  frameLoop();
  connect();
  return () => {
    cancelled = true;
    clearInterval(tick);
    if (retry) clearTimeout(retry);
    if (frameCbId !== null && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(frameCbId);
    closePc();
    video.srcObject = null;
  };
}
