'use strict';

const el = id => document.getElementById(id);
const video = el('preview');
const camera = el('camera');
const torch = el('torch');
const zoom = el('zoom');
const shutter = el('shutter');
const dialog = el('upload-settings');
const queue = ShipmentQueue;
const seen = new Map();
const scanFrame = document.createElement('canvas');
const scanImage = document.createElement('canvas');
const scanContext = scanImage.getContext('2d', { willReadFrequently: true });
let stream;
let changing = false;
let scanTimer;
let generation = 0;
let controls = Promise.resolve();
let digitalZoom = 1;
let hardwareZoom;
let torchCap = false;
let storageOK = false;
let saving = false;
let uploading;
let uploadState;
let persistenceRequested = false;

function persistStorage() {
  if (persistenceRequested) return;
  persistenceRequested = true;
  navigator.storage?.persist?.().catch(() => {});
}

function cameraHelp(message, retry = false) {
  el('camera-help').textContent = message;
  el('start-panel').hidden = !message;
  el('start').hidden = !retry;
}

function captureStatus(message) {
  el('capture-status').textContent = message;
}

async function updateSummary() {
  try {
    const { count, pending, failed } = await queue.totals();
    storageOK = true;
    el('count').textContent = count;
    const status = {
      setup: 'Drive 연결', offline: '오프라인', unauthorized: '연결 키 확인', retry: '전송 재시도'
    }[uploadState] || (pending ? '전송 중' : '저장 완료');
    const pendingText = pending ? `대기 ${pending}장` : '';
    const failedText = failed ? `실패 ${failed}장` : '';
    let badge = [status, pendingText || failedText].filter(Boolean).join(' · ');
    if (!queueAvailable) badge = '온라인에서 다시 열기';
    el('sync-status').textContent = badge;
    el('settings-status').textContent = [status, pendingText, failedText].filter(Boolean).join(' · ');
    el('connection').dataset.ready = queueAvailable && uploadState === 'sent' && !pending && !failed;
  } catch {
    storageOK = false;
    el('sync-status').textContent = '기기 저장소 오류';
    el('settings-status').textContent = '기기 저장소를 열 수 없습니다.';
    captureStatus('기기 저장소를 열 수 없습니다. 앱을 다시 열어 주세요.');
  }
  shutter.disabled = !storageOK || !stream || saving;
}

let queueAvailable = true;
function backgroundSync() {
  navigator.serviceWorker?.getRegistration(location.href).then(reg =>
    reg?.sync?.register(queue.syncTag)).catch(() => {});
}

function upload() {
  if (uploading) return uploading;
  uploading = queue.flush(updateSummary).then(outcome => {
    uploadState = outcome;
    if (outcome === 'retry' || outcome === 'offline') backgroundSync();
  }).catch(() => { uploadState = 'retry'; }).finally(async () => {
    uploading = undefined;
    await updateSummary();
  });
  return uploading;
}

function stopCamera() {
  generation++;
  clearTimeout(scanTimer);
  const previous = stream;
  stream = undefined;
  video.srcObject = null;
  previous?.getTracks().forEach(track => track.stop());
  shutter.disabled = true;
  torch.disabled = true;
  torch.setAttribute('aria-pressed', 'false');
  torch.textContent = '조명';
  zoom.disabled = true;
}

async function listCameras(selectedId) {
  const list = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  const devices = list.filter(device => device.kind === 'videoinput' && device.deviceId);
  camera.replaceChildren(...devices.map((device, index) => new Option(`카메라 ${index + 1}`, device.deviceId)));
  if (!devices.length) camera.add(new Option('카메라 1', ''));
  if (devices.some(device => device.deviceId === selectedId)) camera.value = selectedId;
  camera.disabled = !stream || devices.length < 2;
}

function showZoom(value) {
  const formatted = Number(value).toFixed(1);
  el('zoom-value').textContent = `${formatted}×`;
  zoom.setAttribute('aria-valuetext', `${formatted}배`);
}

function setDigitalZoom(value) {
  digitalZoom = value;
  video.style.transform = `scale(${digitalZoom})`;
  showZoom(value);
}

function initControls(track) {
  const cap = track.getCapabilities?.() || {};
  const settings = track.getSettings();
  const hasZoom = Number.isFinite(cap.zoom?.min) && Number.isFinite(cap.zoom?.max) && cap.zoom.max > cap.zoom.min;
  hardwareZoom = hasZoom ? cap.zoom : null;
  torchCap = cap.torch === true || (Array.isArray(cap.torch) && cap.torch.includes(true));
  torch.disabled = !torchCap;
  torch.textContent = torchCap ? '조명' : '조명 미지원';
  zoom.min = hardwareZoom?.min ?? 1;
  zoom.max = hardwareZoom?.max ?? 3;
  zoom.step = hardwareZoom?.step || 0.1;
  zoom.value = hasZoom ? (settings.zoom ?? cap.zoom.min) : 1;
  setDigitalZoom(1);
  showZoom(zoom.value);
  zoom.disabled = false;
}

function changeControls(change) {
  const track = stream?.getVideoTracks()[0];
  if (!track) return;
  controls = controls.catch(() => {}).then(async () => {
    if (track !== stream?.getVideoTracks()[0]) return;
    const current = track.getSettings();
    const requested = { ...change };
    if (hardwareZoom && Number.isFinite(current.zoom)) requested.zoom ??= current.zoom;
    if (torchCap && typeof current.torch === 'boolean') requested.torch ??= current.torch;
    try {
      await track.applyConstraints({ advanced: [requested] });
    } catch {
      // Settings below determine whether the browser applied the controls.
    }
    if (track !== stream?.getVideoTracks()[0]) return;
    const actual = track.getSettings();
    if ('torch' in change) {
      torch.setAttribute('aria-pressed', String(actual.torch === true));
      if (actual.torch !== change.torch) captureStatus('조명 상태를 변경할 수 없습니다.');
    }
    if ('zoom' in change) {
      if (Math.abs(actual.zoom - change.zoom) <= (hardwareZoom?.step || 0.1) / 2 + 0.001) {
        showZoom(actual.zoom);
      } else {
        hardwareZoom = null;
        zoom.min = 1;
        zoom.max = 3;
        zoom.step = 0.1;
        zoom.value = Math.max(1, Math.min(3, change.zoom));
        setDigitalZoom(Number(zoom.value));
      }
    }
  });
}

async function startCamera(id = '') {
  if (changing) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    cameraHelp('카메라를 사용할 수 없습니다. HTTPS 주소를 브라우저에서 열어 주세요.');
    return;
  }
  changing = true;
  const oldId = stream?.getVideoTracks()[0]?.getSettings().deviceId;
  stopCamera();
  const version = generation;
  camera.disabled = true;
  cameraHelp('카메라 사용 권한을 허용해 주세요.');
  const constraints = deviceId => ({
    audio: false,
    video: { width: { ideal: 1920 }, height: { ideal: 1080 },
      ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'environment' } }) }
  });
  try {
    let next;
    try {
      next = await navigator.mediaDevices.getUserMedia(constraints(id));
    } catch (error) {
      if (!id) throw error;
      next = await navigator.mediaDevices.getUserMedia(constraints(oldId || ''));
      captureStatus('선택한 카메라를 열 수 없어 이전 카메라를 사용합니다.');
    }
    if (version !== generation) {
      next.getTracks().forEach(track => track.stop());
      return;
    }
    stream = next;
    const track = stream.getVideoTracks()[0];
    video.srcObject = stream;
    await video.play();
    if (version !== generation) return;
    initControls(track);
    track.addEventListener('ended', () => {
      if (stream !== next) return;
      stopCamera();
      cameraHelp('카메라 연결이 끊겼습니다.', true);
    });
    await listCameras(track.getSettings().deviceId || id);
    if (version !== generation) return;
    cameraHelp('');
    shutter.disabled = !storageOK;
    scheduleScan(version);
  } catch (error) {
    if (version !== generation) return;
    stopCamera();
    const message = error.name === 'NotAllowedError' ? '브라우저에서 카메라를 허용한 뒤 다시 시작해 주세요.' :
      error.name === 'NotFoundError' ? '사용 가능한 카메라가 없습니다.' : '카메라를 열지 못했습니다. 다시 시작해 주세요.';
    cameraHelp(message, true);
  } finally {
    changing = false;
  }
}

function drawFrame(canvas) {
  const w = video.videoWidth;
  const h = video.videoHeight;
  const ratio = video.clientWidth / video.clientHeight;
  const cropW = Math.min(w, h * ratio) / digitalZoom;
  const cropH = Math.min(h, w / ratio) / digitalZoom;
  const scale = Math.min(1, 1920 / Math.max(cropW, cropH));
  if (!w || !h || !Number.isFinite(scale) || ratio <= 0) return false;
  const width = Math.max(1, Math.round(cropW * scale));
  const height = Math.max(1, Math.round(cropH * scale));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  canvas.getContext('2d').drawImage(video, (w - cropW) / 2, (h - cropH) / 2, cropW, cropH, 0, 0, width, height);
  return true;
}

const nativeDetector = (async () => {
  try {
    const formats = await self.BarcodeDetector?.getSupportedFormats();
    if (formats?.length) return new BarcodeDetector({ formats });
  } catch { /* Use the bundled reader. */ }
  return null;
})();
const reader = self.ZXingBrowser && new ZXingBrowser.BrowserMultiFormatReader();

async function readCodes() {
  const scale = Math.min(1, 960 / Math.max(scanFrame.width, scanFrame.height));
  const width = Math.max(1, Math.round(scanFrame.width * scale));
  const height = Math.max(1, Math.round(scanFrame.height * scale));
  if (scanImage.width !== width) scanImage.width = width;
  if (scanImage.height !== height) scanImage.height = height;
  scanContext.drawImage(scanFrame, 0, 0, width, height);
  const native = await nativeDetector;
  if (native) {
    try {
      const codes = (await native.detect(scanImage)).map(result => result.rawValue).filter(Boolean);
      if (codes.length || !reader) return codes;
    } catch (error) {
      if (!reader) throw error;
    }
  }
  if (!reader) throw new Error('Barcode reader unavailable');
  try {
    return [reader.decodeFromCanvas(scanImage).getText()].filter(Boolean);
  } catch (error) {
    if (!['NotFoundException', 'ChecksumException', 'FormatException'].includes(error.constructor.kind)) throw error;
    return [];
  }
}

async function capture(canvas, code, capturedAt) {
  saving = true;
  shutter.disabled = true;
  try {
    const blob = await new Promise((resolve, reject) => canvas.toBlob(value =>
      value ? resolve(value) : reject(new Error('JPEG unavailable')), 'image/jpeg', 0.88));
    await queue.saveCapture(blob, code, capturedAt);
    const label = code.length > 40 ? `${code.slice(0, 40)}…` : code;
    captureStatus(label ? `${label} · 저장됨` : '수동 촬영 · 저장됨');
    el('flash').classList.remove('active');
    requestAnimationFrame(() => el('flash').classList.add('active'));
    void updateSummary();
    backgroundSync();
    void upload();
    return true;
  } catch {
    captureStatus('사진을 저장하지 못했습니다. 기기 저장 공간을 확인해 주세요.');
    return false;
  } finally {
    saving = false;
    shutter.disabled = !stream || !storageOK;
  }
}

function scheduleScan(version) {
  if (version !== generation) return;
  scanTimer = setTimeout(() => void scan(version), 220);
}

async function scan(version) {
  try {
    if (saving || !storageOK || document.hidden || video.readyState < 2 || !drawFrame(scanFrame)) return;
    const capturedAt = new Date();
    const codes = new Set(await readCodes());
    if (version !== generation || document.hidden) return;
    const now = performance.now();
    for (const [code, observation] of seen) {
      if (codes.has(code)) {
        observation.time = now;
        observation.missed = 0;
      } else if (++observation.missed >= 3 && now - observation.time >= 850) {
        seen.delete(code);
      }
    }
    if (saving) return;
    for (const code of codes) {
      if (!seen.has(code) && await capture(scanFrame, code, capturedAt)) {
        seen.set(code, { time: performance.now(), missed: 0 });
      }
      if (version !== generation) break;
    }
  } catch {
    if (version === generation) captureStatus('자동 인식을 이용할 수 없습니다. 수동 촬영은 가능합니다.');
  } finally {
    scheduleScan(version);
  }
}

el('start').addEventListener('click', () => void startCamera(camera.value));
camera.addEventListener('change', () => void startCamera(camera.value));
navigator.mediaDevices?.addEventListener('devicechange', () => {
  if (stream && !changing) void listCameras(stream.getVideoTracks()[0].getSettings().deviceId);
});
torch.addEventListener('click', () => changeControls({ torch: torch.getAttribute('aria-pressed') !== 'true' }));
zoom.addEventListener('input', () => {
  if (hardwareZoom) return;
  setDigitalZoom(Number(zoom.value));
});
zoom.addEventListener('change', () => {
  if (hardwareZoom) changeControls({ zoom: Number(zoom.value) });
});
shutter.addEventListener('click', () => {
  if (saving || !storageOK) return;
  persistStorage();
  const frame = document.createElement('canvas');
  if (drawFrame(frame)) void capture(frame, '', new Date());
});

el('connection').addEventListener('click', async () => {
  const settings = await queue.readSettings().catch(() => null);
  el('endpoint').value = settings?.endpoint || '';
  el('key').value = settings?.key || '';
  el('settings-error').hidden = true;
  if (!dialog.open) dialog.showModal();
});
el('close-settings').addEventListener('click', () => dialog.close());
dialog.addEventListener('close', () => { el('key').value = ''; });
el('settings-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const url = new URL(el('endpoint').value);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash || !/\/api\/captures\/?$/.test(url.pathname)) {
      throw new Error('https://로 시작하고 /api/captures로 끝나는 업로드 주소를 입력해 주세요.');
    }
    const key = el('key').value.trim();
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(key)) throw new Error('기기 연결 키를 확인해 주세요.');
    await queue.saveSettings({ endpoint: url.href.replace(/\/$/, ''), key });
    persistStorage();
    dialog.close();
    if (uploading) await uploading;
    uploadState = undefined;
    backgroundSync();
    void upload();
  } catch (error) {
    el('settings-error').textContent = error.message;
    el('settings-error').hidden = false;
  }
});

window.addEventListener('online', () => void upload());
window.addEventListener('offline', () => { uploadState = 'offline'; void updateSummary(); });
window.addEventListener('pagehide', stopCamera);
window.addEventListener('pageshow', event => {
  if (event.persisted) {
    void startCamera(camera.value);
    void upload();
  }
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void upload();
});
setInterval(() => { if (!document.hidden) void upload(); }, 30000);
if (navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener('message', event => {
    if (event.data?.shipmentUpload) {
      uploadState = event.data.shipmentUpload;
      void updateSummary();
    }
  });
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then(() => {
    navigator.serviceWorker.ready.then(backgroundSync);
  }).catch(() => { queueAvailable = false; void updateSummary(); });
}
void startCamera();
void updateSummary();
void upload();
