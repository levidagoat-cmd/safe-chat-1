const socket = io();
const localVideo = document.getElementById('localVideo');
const remoteVideo = document.getElementById('remoteVideo');
const statusDiv = document.getElementById('status');
const onlineCountSpan = document.getElementById('onlineCount');

const startBtn = document.getElementById('startBtn');
const nextBtn = document.getElementById('nextBtn');
const stopBtn = document.getElementById('stopBtn');
const cameraSelect = document.getElementById('cameraSelect');
const micSelect = document.getElementById('micSelect');

const messagesDiv = document.getElementById('messages');
const chatInput = document.getElementById('chatInput');
const sendMsgBtn = document.getElementById('sendMsgBtn');

let localStream;
let peerConnection;
let heartbeatInterval;
let heartbeatFailures = 0;
let currentRoomId = null;
let matchTimeout = null;
let searching = false;
let wasSearchingBeforeDisconnect = false;

const REMOTE_VOLUME_BOOST = 1.5;
const MIC_VOLUME_BOOST = 1.5;
let audioCtx = null;
let remoteGain = null;
let micGain = null;
let micDest = null;
let micSource = null;
let audioStreamAttached = null;
let boostedAudioTrack = null;

function applyMicBoost() {
  try {
    const audioTrack = localStream && localStream.getAudioTracks()[0];
    if (!audioTrack) return;
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    if (!micGain) {
      micGain = audioCtx.createGain();
      micGain.gain.value = MIC_VOLUME_BOOST;
      micDest = audioCtx.createMediaStreamDestination();
      micGain.connect(micDest);
    }
    if (micSource) { try { micSource.disconnect(); } catch (e) {} }
    micSource = audioCtx.createMediaStreamSource(new MediaStream([audioTrack]));
    micSource.connect(micGain);
    const processedTrack = micDest.stream.getAudioTracks()[0];
    boostedAudioTrack = processedTrack;
    if (peerConnection) {
      const sender = peerConnection.getSenders().find(s => s.track && s.track.kind === 'audio');
      if (sender && sender.track !== processedTrack) sender.replaceTrack(processedTrack);
    }
  } catch (e) {}
}

function setupRemoteAudio(stream) {
  try {
    if (audioStreamAttached === stream) return;
    audioStreamAttached = stream;
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      remoteGain = audioCtx.createGain();
      remoteGain.gain.value = REMOTE_VOLUME_BOOST;
      remoteGain.connect(audioCtx.destination);
    }
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    const source = audioCtx.createMediaStreamSource(stream);
    source.connect(remoteGain);
    remoteVideo.muted = true;
  } catch (e) {}
}

['pointerdown', 'keydown', 'touchstart'].forEach(ev =>
  document.addEventListener(ev, () => {
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  })
);

const isMobileDevice = /Android|iPhone|iPad|iPod|Opera Mini|IEMobile|WPDesktop/i.test(navigator.userAgent);

const BASE_STUN = { urls: 'stun:stun.l.google.com:19302' };
let iceServers = {
  iceServers: [BASE_STUN, { urls: 'stun:stun1.l.google.com:19302' }]
};


async function fetchTurnCredentials() {
  try {
    const res = await fetch('/api/turn-credentials');
    const servers = await res.json();
    if (Array.isArray(servers)) {
      const valid = servers.filter(s => s && s.urls && /^(stun|turn|turns):/.test(s.urls));
      iceServers = { iceServers: [...iceServers.iceServers, ...valid] };
    }
  } catch (e) {
    console.warn('Using fallback STUN servers.');
  }
}
fetchTurnCredentials();

function pauseForBackground() {
  searching = false;
  wasSearchingBeforeDisconnect = false;
  if (heartbeatInterval) { clearInterval(heartbeatInterval); heartbeatInterval = null; }
  socket.emit('leave-chat');
  cleanupCall();
  if (localStream) {
    localStream.getTracks().forEach(t => t.stop());
    localStream = null;
  }
  localVideo.srcObject = null;
  startBtn.disabled = true;
  nextBtn.disabled = true;
  stopBtn.disabled = true;
  statusDiv.style.color = "#fbbf24";
  statusDiv.innerText = "Paused — reopen to resume";
  statusDiv.style.cursor = "pointer";
  statusDiv.onclick = () => {
    statusDiv.onclick = null;
    statusDiv.style.cursor = "default";
    loadDevicesAndStart();
  };
}

function resumeFromBackground() {
  statusDiv.onclick = null;
  statusDiv.style.cursor = "default";
  loadDevicesAndStart();
}

if (isMobileDevice) {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') pauseForBackground();
    else if (document.visibilityState === 'visible') resumeFromBackground();
  });
  window.addEventListener('pagehide', pauseForBackground);
}

socket.on('online-count', (count) => {
  if (onlineCountSpan) onlineCountSpan.innerText = count;
});

socket.on('queue-status', ({ ahead }) => {
  if (searching) {
    statusDiv.innerText = ahead > 0 ? `Searching... (${ahead} ahead)` : "Searching...";
  }
});

socket.on('disconnect', () => {
  wasSearchingBeforeDisconnect = searching;
  searching = false;
  cleanupCall();
  statusDiv.style.color = "#fbbf24";
  statusDiv.innerText = "Connection lost. Reconnecting...";
});

socket.on('connect', () => {
  if (wasSearchingBeforeDisconnect) {
    wasSearchingBeforeDisconnect = false;
    searching = true;
    statusDiv.style.color = "#4ade80";
    statusDiv.innerText = "Searching...";
    socket.emit('find-match', getPreferences());
  }
});

async function loadDevicesAndStart() {
  try {
    const initialStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true }).catch(() => null);
    if (initialStream) initialStream.getTracks().forEach(t => t.stop());

    const devices = await navigator.mediaDevices.enumerateDevices();
    const videoDevices = devices.filter(d => d.kind === 'videoinput');
    const audioDevices = devices.filter(d => d.kind === 'audioinput');

    cameraSelect.innerHTML = '';
    micSelect.innerHTML = '';

    if (videoDevices.length === 0) {
      blockUser("No camera detected! Connect a camera to use OffCam.");
      return;
    }

    videoDevices.forEach((cam, i) => {
      const opt = document.createElement('option');
      opt.value = cam.deviceId;
      opt.text = cam.label || `Camera ${i + 1}`;
      cameraSelect.appendChild(opt);
    });

    audioDevices.forEach((mic, i) => {
      const opt = document.createElement('option');
      opt.value = mic.deviceId;
      opt.text = mic.label || `Microphone ${i + 1}`;
      micSelect.appendChild(opt);
    });

    await startSelectedDevices();
  } catch (err) {
    blockUser("Camera access denied.");
  }
}

async function isVirtualHardware(videoTrack, videoElement) {
  const caps = videoTrack.getCapabilities ? videoTrack.getCapabilities() : {};
  const hwKeys = ['brightness', 'contrast', 'saturation', 'sharpness', 'whiteBalanceMode', 'exposureMode', 'focusMode', 'powerLineFrequency', 'backlightCompensation'];
  if (!hwKeys.some(k => caps[k] !== undefined)) return true;

  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 48;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const grab = () => {
    ctx.drawImage(videoElement, 0, 0, 64, 48);
    return ctx.getImageData(0, 0, 64, 48).data;
  };

  const f1 = grab();
  await new Promise(r => setTimeout(r, 400));
  const f2 = grab();

  let diff = 0;
  for (let i = 0; i < f1.length; i += 4) {
    if (Math.abs(f1[i] - f2[i]) + Math.abs(f1[i + 1] - f2[i + 1]) + Math.abs(f1[i + 2] - f2[i + 2]) > 15) diff++;
  }
  return diff < 5;
}
async function startSelectedDevices() {
  try {
    if (localStream) localStream.getTracks().forEach(t => t.stop());

    const vId = cameraSelect.value;
    const aId = micSelect.value;

    localStream = await navigator.mediaDevices.getUserMedia({
      video: vId ? { deviceId: { exact: vId } } : true,
      audio: aId ? { deviceId: { exact: aId } } : true
    });

    localVideo.srcObject = localStream;
    await localVideo.play().catch(() => {});

    const videoTrack = localStream.getVideoTracks()[0];
    const label = videoTrack.label.toLowerCase();

    if (isMobileDevice) {
      const vWords = ['obs', 'virtual', 'manycam', 'splitcam', 'snap', 'xsplit', 'ndi', 'youcam', 'droidcam', 'iriun'];
      if (vWords.some(w => label.includes(w))) {
        blockUser("Virtual cameras aren't supported on mobile. Use your phone's camera directly.");
        return;
      }
      statusDiv.style.color = "#4ade80";
      statusDiv.innerText = "Verified Safe (Mobile)";
    } else {
      const vWords = ['obs', 'virtual', 'manycam', 'splitcam', 'snap', 'xsplit', 'ndi', 'youcam', 'droidcam', 'iriun'];
      const isVirt = vWords.some(w => label.includes(w)) || await isVirtualHardware(videoTrack, localVideo);

      if (isVirt) {
        const ok = await checkSafeChatPlugin();
        if (!ok) {
          blockUser("Virtual camera detected! Run OBS with the OffCam Gate Plugin active to use a virtual cam.");
          return;
        }
        statusDiv.style.color = "#4ade80";
        statusDiv.innerText = "Verified Safe (OffCam OBS Plugin Active)";
        startContinuousHeartbeat();
      } else {
        if (heartbeatInterval) clearInterval(heartbeatInterval);
        statusDiv.style.color = "#4ade80";
        statusDiv.innerText = "Verified Safe (Native Cam)";
      }
    }

    if (peerConnection) {
      const senders = peerConnection.getSenders();
      const vs = senders.find(s => s.track && s.track.kind === 'video');
      const as = senders.find(s => s.track && s.track.kind === 'audio');
      if (vs) vs.replaceTrack(localStream.getVideoTracks()[0]);
      if (as && localStream.getAudioTracks()[0]) as.replaceTrack(localStream.getAudioTracks()[0]);
    } else {
      startBtn.disabled = false;
    }
    applyMicBoost();
  } catch (err) {
    blockUser("Cannot open camera/mic.");
  }
}

cameraSelect.addEventListener('change', startSelectedDevices);
micSelect.addEventListener('change', startSelectedDevices);

async function refreshDeviceLists() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const videoDevices = devices.filter(d => d.kind === 'videoinput');
    const audioDevices = devices.filter(d => d.kind === 'audioinput');
    const prevCam = cameraSelect.value;
    const prevMic = micSelect.value;

    cameraSelect.innerHTML = '';
    micSelect.innerHTML = '';
    videoDevices.forEach((cam, i) => {
      const opt = document.createElement('option');
      opt.value = cam.deviceId;
      opt.text = cam.label || `Camera ${i + 1}`;
      cameraSelect.appendChild(opt);
    });
    audioDevices.forEach((mic, i) => {
      const opt = document.createElement('option');
      opt.value = mic.deviceId;
      opt.text = mic.label || `Microphone ${i + 1}`;
      micSelect.appendChild(opt);
    });
    if ([...cameraSelect.options].some(o => o.value === prevCam)) cameraSelect.value = prevCam;
    if ([...micSelect.options].some(o => o.value === prevMic)) micSelect.value = prevMic;
  } catch (e) {}
}
navigator.mediaDevices.addEventListener('devicechange', refreshDeviceLists);

async function checkSafeChatPlugin() {
  try {
    const res = await fetch('http://localhost:4455/verify', { signal: AbortSignal.timeout(1200) });
    const data = await res.json();
    return data.safe === true && data.locked === true && data.collection === "SafeChat" && data.pluginVersion === "1.0.0";
  } catch (e) {
    return false;
  }
}

function startContinuousHeartbeat() {
  if (heartbeatInterval) clearInterval(heartbeatInterval);
  heartbeatFailures = 0;
  heartbeatInterval = setInterval(async () => {
    if (await checkSafeChatPlugin()) {
      heartbeatFailures = 0;
      return;
    }
    heartbeatFailures++;
    if (heartbeatFailures >= 3) {
      cleanupCall();
      blockUser("Call disconnected: OffCam OBS Plugin closed or unauthorized output detected.");
    }
  }, 2000);
}

function blockUser(msg) {
  if (heartbeatInterval) clearInterval(heartbeatInterval);
  statusDiv.style.color = "#f87171";
  statusDiv.innerText = msg + " (Tap here to retry)";
  statusDiv.style.cursor = "pointer";
  statusDiv.onclick = () => {
    statusDiv.onclick = null;
    statusDiv.style.cursor = "default";
    loadDevicesAndStart();
  };
  if (localStream) localStream.getTracks().forEach(t => t.stop());
  startBtn.disabled = true;
  nextBtn.disabled = true;
  stopBtn.disabled = true;
}

function getPreferences() {
  return {
    myGender: document.getElementById('myGender').value,
    myCountry: document.getElementById('myCountry').value,
    prefCountry: document.getElementById('prefCountry').value
  };
}

const afkOverlay = document.getElementById('afkOverlay');
const afkYes = document.getElementById('afkYes');
const AFK_SAMPLE_MS = 5000;
const AFK_DARK_LUMA = 30;
const AFK_DIFF_EPS = 12;
let afkCanvas = null;
let afkCtx = null;
let afkLastPixels = null;
let afkStillMs = 0;
let afkIntervalMs = 30000;
let afkPopupOpen = false;

function showAfkPopup() {
  afkPopupOpen = true;
  afkOverlay.hidden = false;
}

afkYes.onclick = () => {
  afkOverlay.hidden = true;
  afkPopupOpen = false;
  afkStillMs = 0;
  afkLastPixels = null;
  afkIntervalMs = Math.min(afkIntervalMs + 30000, 120000);
};

function afkTick() {
  if (!peerConnection || afkPopupOpen || !localStream) return;
  if (!localVideo.videoWidth) return;
  if (!afkCanvas) {
    afkCanvas = document.createElement('canvas');
    afkCanvas.width = 64;
    afkCanvas.height = 48;
    afkCtx = afkCanvas.getContext('2d', { willReadFrequently: true });
  }
  afkCtx.drawImage(localVideo, 0, 0, 64, 48);
  const data = afkCtx.getImageData(0, 0, 64, 48).data;

  let lumaSum = 0;
  let diffCount = 0;
  for (let i = 0; i < data.length; i += 4) {
    lumaSum += data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
    if (afkLastPixels) {
      const d = Math.abs(data[i] - afkLastPixels[i]) + Math.abs(data[i + 1] - afkLastPixels[i + 1]) + Math.abs(data[i + 2] - afkLastPixels[i + 2]);
      if (d > 15) diffCount++;
    }
  }
  const avgLuma = lumaSum / (data.length / 4);
  afkLastPixels = data;

  if (avgLuma < AFK_DARK_LUMA && diffCount < AFK_DIFF_EPS) {
    afkStillMs += AFK_SAMPLE_MS;
    if (afkStillMs >= afkIntervalMs) showAfkPopup();
  } else {
    afkStillMs = 0;
  }
}
setInterval(afkTick, AFK_SAMPLE_MS);

function cleanupCall() {
  if (afkOverlay) { afkOverlay.hidden = true; afkPopupOpen = false; }
  if (matchTimeout) {
    clearTimeout(matchTimeout);
    matchTimeout = null;
  }
  if (peerConnection) {
    peerConnection.oniceconnectionstatechange = null;
    peerConnection.close();
    peerConnection = null;
  }
  remoteVideo.srcObject = null;
  remoteVideo.muted = false;
  audioStreamAttached = null;
  currentRoomId = null;
  chatInput.disabled = true;
  sendMsgBtn.disabled = true;
}

function triggerAutoSkip(reasonText) {
  cleanupCall();
  searching = true;
  socket.emit('leave-chat');
  statusDiv.style.color = "#fbbf24";
  statusDiv.innerText = reasonText;
  resetMessages(reasonText);
  socket.emit('find-match', getPreferences());
}

function resetMessages(txt) {
  messagesDiv.innerHTML = '';
  appendMessage(txt, 'msg-sys');
}

function appendMessage(txt, cls) {
  const d = document.createElement('div');
  d.className = cls;
  d.innerText = txt;
  messagesDiv.appendChild(d);
  messagesDiv.scrollTop = messagesDiv.scrollHeight;
}

startBtn.onclick = () => {
  searching = true;
  statusDiv.style.color = "#4ade80";
  statusDiv.innerText = "Searching...";
  startBtn.disabled = true;
  nextBtn.disabled = false;
  stopBtn.disabled = false;
  resetMessages("Searching for partner...");
  socket.emit('find-match', getPreferences());
};

nextBtn.onclick = () => {
  cleanupCall();
  searching = true;
  socket.emit('leave-chat');
  statusDiv.style.color = "#4ade80";
  statusDiv.innerText = "Skipping...";
  resetMessages("Skipped. Searching...");
  socket.emit('find-match', getPreferences());
};

stopBtn.onclick = () => {
  searching = false;
  cleanupCall();
  socket.emit('leave-chat');
  statusDiv.style.color = "#fbbf24";
  statusDiv.innerText = "Stopped.";
  startBtn.disabled = false;
  nextBtn.disabled = true;
  stopBtn.disabled = true;
};

function sendChatMessage() {
  const txt = chatInput.value.trim();
  if (!txt || !currentRoomId) return;
  socket.emit('chat-message', { roomId: currentRoomId, text: txt });
  appendMessage(`You: ${txt}`, 'msg-me');
  chatInput.value = '';
}

sendMsgBtn.onclick = sendChatMessage;
chatInput.onkeypress = (e) => { if (e.key === 'Enter') sendChatMessage(); };

socket.on('chat-message', (txt) => appendMessage(`Stranger: ${txt}`, 'msg-stranger'));

socket.on('partner-left', () => {
  triggerAutoSkip("Stranger left. Auto-skipping...");
});

socket.on('match-found', async ({ roomId, initiator, partnerGender, partnerCountry }) => {
  if (!localStream) return;
  currentRoomId = roomId;
  searching = false;
  afkStillMs = 0;
  afkIntervalMs = 30000;
  afkLastPixels = null;
  if (afkOverlay) afkOverlay.hidden = true;
  afkPopupOpen = false;
  statusDiv.style.color = "#fbbf24";
  statusDiv.innerText = `Connecting (${partnerGender.toUpperCase()} • ${partnerCountry})...`;
  resetMessages(`Connecting with ${partnerGender.toUpperCase()} from ${partnerCountry}...`);
  chatInput.disabled = false;
  sendMsgBtn.disabled = false;

  const videoTrack = localStream.getVideoTracks()[0];
  if (videoTrack) remoteVideo.srcObject = new MediaStream([videoTrack]);

  peerConnection = new RTCPeerConnection(iceServers);
  localStream.getTracks().forEach(t => {
    peerConnection.addTrack(t.kind === 'audio' && boostedAudioTrack ? boostedAudioTrack : t, localStream);
  });

  matchTimeout = setTimeout(() => {
    triggerAutoSkip("Connection timed out. Auto-skipping...");
  }, 8000);

  peerConnection.ontrack = (e) => {
    if (matchTimeout) {
      clearTimeout(matchTimeout);
      matchTimeout = null;
    }
    statusDiv.style.color = "#4ade80";
    statusDiv.innerText = `Connected (${partnerGender.toUpperCase()} • ${partnerCountry})`;
    remoteVideo.srcObject = e.streams[0];
    setupRemoteAudio(e.streams[0]);
  };

  peerConnection.oniceconnectionstatechange = () => {
    if (!peerConnection) return;
    const state = peerConnection.iceConnectionState;
    if (state === 'disconnected' || state === 'failed' || state === 'closed') {
      triggerAutoSkip("Stranger disconnected. Auto-skipping...");
    }
  };

  peerConnection.onicecandidate = (e) => { if (e.candidate) socket.emit('signal', { roomId, candidate: e.candidate }); };

  if (initiator) {
    const offer = await peerConnection.createOffer();
    await peerConnection.setLocalDescription(offer);
    socket.emit('signal', { roomId, offer });
  }
});

socket.on('signal', async (d) => {
  if (!peerConnection) return;
  if (d.offer) {
    await peerConnection.setRemoteDescription(new RTCSessionDescription(d.offer));
    const ans = await peerConnection.createAnswer();
    await peerConnection.setLocalDescription(ans);
    socket.emit('signal', { roomId: d.roomId, answer: ans });
  } else if (d.answer) {
    await peerConnection.setRemoteDescription(new RTCSessionDescription(d.answer));
  } else if (d.candidate) {
    await peerConnection.addIceCandidate(new RTCIceCandidate(d.candidate));
  }
});

loadDevicesAndStart();
