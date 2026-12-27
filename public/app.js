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
let currentRoomId = null;

const isMobileDevice = /Android|iPhone|iPad|iPod|Opera Mini|IEMobile|WPDesktop/i.test(navigator.userAgent);
const iceServers = {
  iceServers: [
    {
      urls: "stun:stun.relay.metered.ca:80",
    },
    {
      urls: "turn:global.relay.metered.ca:80",
      username: "5ffc7c7f20cc1b91faf8227b",
      credential: "Wp92kTZS36tt7A1Y",
    },
    {
      urls: "turn:global.relay.metered.ca:80?transport=tcp",
      username: "5ffc7c7f20cc1b91faf8227b",
      credential: "Wp92kTZS36tt7A1Y",
    },
    {
      urls: "turn:global.relay.metered.ca:443",
      username: "5ffc7c7f20cc1b91faf8227b",
      credential: "Wp92kTZS36tt7A1Y",
    },
    {
      urls: "turns:global.relay.metered.ca:443?transport=tcp",
      username: "5ffc7c7f20cc1b91faf8227b",
      credential: "Wp92kTZS36tt7A1Y",
    },
  ]
};

socket.on('online-count', (count) => {
  onlineCountSpan.innerText = count;
});

async function loadDevicesAndStart() {
  try {
    const initialStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true }).catch(() => null);
    if (initialStream) {
      initialStream.getTracks().forEach(t => t.stop());
    }

    const devices = await navigator.mediaDevices.enumerateDevices();
    const videoDevices = devices.filter(d => d.kind === 'videoinput');
    const audioDevices = devices.filter(d => d.kind === 'audioinput');

    cameraSelect.innerHTML = '';
    micSelect.innerHTML = '';

    if (videoDevices.length === 0) {
      blockUser("No camera detected! Connect a camera to use SafeChat.");
      return;
    }

    videoDevices.forEach((cam, index) => {
      const option = document.createElement('option');
      option.value = cam.deviceId;
      option.text = cam.label || `Camera ${index + 1}`;
      cameraSelect.appendChild(option);
    });

    audioDevices.forEach((mic, index) => {
      const option = document.createElement('option');
      option.value = mic.deviceId;
      option.text = mic.label || `Microphone ${index + 1}`;
      micSelect.appendChild(option);
    });

    await startSelectedDevices();
  } catch (err) {
    blockUser("Camera/Mic access denied. Allow browser permissions and refresh.");
  }
}

async function isRegistryRenamedVirtualCam(videoTrack, videoElement) {
  const caps = videoTrack.getCapabilities ? videoTrack.getCapabilities() : {};

  const hardwareSensorKeys = [
    'brightness',
    'contrast',
    'saturation',
    'sharpness',
    'whiteBalanceMode',
    'exposureMode',
    'focusMode',
    'powerLineFrequency',
    'backlightCompensation'
  ];
  const hasRealHardwareControls = hardwareSensorKeys.some(key => caps[key] !== undefined);
  if (!hasRealHardwareControls) {
    return true;
  }

  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 48;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const getFrameData = () => {
    ctx.drawImage(videoElement, 0, 0, 64, 48);
    return ctx.getImageData(0, 0, 64, 48).data;
  };

  const frame1 = getFrameData();
  await new Promise(r => setTimeout(r, 400));
  const frame2 = getFrameData();

  let diffPixels = 0;
  for (let i = 0; i < frame1.length; i += 4) {
    const rDiff = Math.abs(frame1[i] - frame2[i]);
    const gDiff = Math.abs(frame1[i + 1] - frame2[i + 1]);
    const bDiff = Math.abs(frame1[i + 2] - frame2[i + 2]);
    if (rDiff + gDiff + bDiff > 15) diffPixels++;
  }

  return diffPixels < 5;
}

async function startSelectedDevices() {
  try {
    if (localStream) {
      localStream.getTracks().forEach(t => t.stop());
    }

    const selectedVideoId = cameraSelect.value;
    const selectedAudioId = micSelect.value;

    localStream = await navigator.mediaDevices.getUserMedia({
      video: selectedVideoId ? { deviceId: { exact: selectedVideoId } } : true,
      audio: selectedAudioId ? { deviceId: { exact: selectedAudioId } } : true
    });

    localVideo.srcObject = localStream;
    await localVideo.play().catch(() => {});

    const videoTrack = localStream.getVideoTracks()[0];
    const cameraLabel = videoTrack.label.toLowerCase();

    if (isMobileDevice) {
      statusDiv.style.color = "#4ade80";
      statusDiv.innerText = "Verified Safe (Mobile Device)";
    } else {
      const virtualKeywords = ['obs', 'virtual', 'manycam', 'splitcam', 'snap', 'xsplit', 'ndi', 'youcam', 'droidcam', 'iriun'];
      const isVirtualByName = virtualKeywords.some(word => cameraLabel.includes(word));
      const isVirtualByHardware = await isRegistryRenamedVirtualCam(videoTrack, localVideo);

      if (isVirtualByName || isVirtualByHardware) {
        const pluginVerified = await checkSafeChatPlugin();
        if (!pluginVerified) {
          blockUser("Virtual camera detected! Run OBS with your SafeChat Gate Plugin active to use a virtual cam.");
          return;
        }
        statusDiv.style.color = "#4ade80";
        statusDiv.innerText = "Verified Safe (SafeChat Gate Plugin Active)";
        startContinuousHeartbeat();
      } else {
        if (heartbeatInterval) clearInterval(heartbeatInterval);
        statusDiv.style.color = "#4ade80";
        statusDiv.innerText = "Verified Safe (Native Hardware Camera)";
      }
    }

    if (peerConnection) {
      const senders = peerConnection.getSenders();
      const videoSender = senders.find(s => s.track && s.track.kind === 'video');
      const audioSender = senders.find(s => s.track && s.track.kind === 'audio');
      if (videoSender) videoSender.replaceTrack(localStream.getVideoTracks()[0]);
      if (audioSender && localStream.getAudioTracks()[0]) {
        audioSender.replaceTrack(localStream.getAudioTracks()[0]);
      }
    } else {
      startBtn.disabled = false;
    }
  } catch (err) {
    blockUser("Could not open that camera/mic (it may be in use by another app). Try another option in the dropdown.");
  }
}

cameraSelect.addEventListener('change', startSelectedDevices);
micSelect.addEventListener('change', startSelectedDevices);

// Matches your exact C++ plugin on port 4455
async function checkSafeChatPlugin() {
  try {
    const res = await fetch('http://localhost:4455/verify', { signal: AbortSignal.timeout(1200) });
    const data = await res.json();
    return (
      data.safe === true &&
      data.locked === true &&
      data.collection === "SafeChat" &&
      data.pluginVersion === "1.0.0"
    );
  } catch (e) {
    return false;
  }
}

function startContinuousHeartbeat() {
  if (heartbeatInterval) clearInterval(heartbeatInterval);
  heartbeatInterval = setInterval(async () => {
    const isSafe = await checkSafeChatPlugin();
    if (!isSafe) {
      cleanupCall();
      blockUser("Call disconnected: SafeChat OBS Plugin closed or unauthorized output detected.");
    }
  }, 2000);
}

function blockUser(message) {
  if (heartbeatInterval) clearInterval(heartbeatInterval);
  statusDiv.style.color = "#f87171";
  statusDiv.innerText = message;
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

function cleanupCall() {
  if (peerConnection) {
    peerConnection.close();
    peerConnection = null;
  }
  remoteVideo.srcObject = null;
  currentRoomId = null;
  chatInput.disabled = true;
  sendMsgBtn.disabled = true;
}

function resetMessages(sysText) {
  messagesDiv.innerHTML = '';
  appendMessage(sysText, 'msg-sys');
}

function appendMessage(text, className) {
  const div = document.createElement('div');
  div.className = className;
  div.innerText = text;
  messagesDiv.appendChild(div);
  messagesDiv.scrollTop = messagesDiv.scrollHeight;
}

startBtn.onclick = () => {
  statusDiv.style.color = "#4ade80";
  statusDiv.innerText = "Searching for another verified user...";
  startBtn.disabled = true;
  nextBtn.disabled = false;
  stopBtn.disabled = false;
  resetMessages("Searching for partner...");
  socket.emit('find-match', getPreferences());
};

nextBtn.onclick = () => {
  cleanupCall();
  socket.emit('leave-chat');
  statusDiv.style.color = "#4ade80";
  statusDiv.innerText = "Skipping... Searching for next user...";
  resetMessages("Skipped. Searching for next partner...");
  socket.emit('find-match', getPreferences());
};

stopBtn.onclick = () => {
  cleanupCall();
  socket.emit('leave-chat');

  statusDiv.style.color = "#fbbf24";
  statusDiv.innerText = "Chat stopped. Click 'Start Safe Chat' to rejoin.";
  startBtn.disabled = false;
  nextBtn.disabled = true;
  stopBtn.disabled = true;
};

function sendChatMessage() {
  const text = chatInput.value.trim();
  if (!text || !currentRoomId) return;
  socket.emit('chat-message', { roomId: currentRoomId, text });
  appendMessage(`You: ${text}`, 'msg-me');
  chatInput.value = '';
}

sendMsgBtn.onclick = sendChatMessage;
chatInput.onkeypress = (e) => {
  if (e.key === 'Enter') sendChatMessage();
};

socket.on('chat-message', (text) => {
appendMessage(Stranger: ${text}, 'msg-stranger');
});
socket.on('partner-left', () => {
cleanupCall();
statusDiv.style.color = "#fbbf24";
statusDiv.innerText = "Stranger left the chat. Searching for someone new...";
resetMessages("Stranger disconnected. Searching...");
socket.emit('find-match', getPreferences());
});
socket.on('match-found', async ({ roomId, initiator, partnerGender, partnerCountry }) => {
currentRoomId = roomId;
statusDiv.style.color = "#4ade80";
statusDiv.innerText = Connected! (${partnerGender.toUpperCase()} • ${partnerCountry});
resetMessages(Matched with ${partnerGender.toUpperCase()} from ${partnerCountry}! Say hi!);
chatInput.disabled = false;
sendMsgBtn.disabled = false;
peerConnection = new RTCPeerConnection(iceServers);
localStream.getTracks().forEach(track => peerConnection.addTrack(track, localStream));
peerConnection.ontrack = (event) => {
remoteVideo.srcObject = event.streams[0];
};
peerConnection.onicecandidate = (event) => {
if (event.candidate) {
socket.emit('signal', { roomId, candidate: event.candidate });
}
};
if (initiator) {
const offer = await peerConnection.createOffer();
await peerConnection.setLocalDescription(offer);
socket.emit('signal', { roomId, offer });
}
});
socket.on('signal', async (data) => {
if (!peerConnection) return;
if (data.offer) {
await peerConnection.setRemoteDescription(new RTCSessionDescription(data.offer));
const answer = await peerConnection.createAnswer();
await peerConnection.setLocalDescription(answer);
socket.emit('signal', { roomId: data.roomId, answer });
} else if (data.answer) {
await peerConnection.setRemoteDescription(new RTCSessionDescription(data.answer));
} else if (data.candidate) {
await peerConnection.addIceCandidate(new RTCIceCandidate(data.candidate));
}
});
loadDevicesAndStart();
