const socket = io();
const localVideo = document.getElementById('localVideo');
const remoteVideo = document.getElementById('remoteVideo');
const statusDiv = document.getElementById('status');
const startBtn = document.getElementById('startBtn');
const nextBtn = document.getElementById('nextBtn');
const stopBtn = document.getElementById('stopBtn');
const cameraSelect = document.getElementById('cameraSelect');
const micSelect = document.getElementById('micSelect');

let localStream;
let peerConnection;
let heartbeatInterval;

const isMobileDevice = /Android|iPhone|iPad|iPod|Opera Mini|IEMobile|WPDesktop/i.test(navigator.userAgent);
const iceServers = {
  iceServers: [
    {
      urls: "stun:stun.relay.metered.ca:80",
    },
    {
      urls: "turn:global.relay.metered.ca:80",
      username: "3ab4e79c6aa4cb10eaa74f35",
      credential: "g8ogoxjoa2RRlMoj",
    },
    {
      urls: "turn:global.relay.metered.ca:80?transport=tcp",
      username: "3ab4e79c6aa4cb10eaa74f35",
      credential: "g8ogoxjoa2RRlMoj",
    },
    {
      urls: "turn:global.relay.metered.ca:443",
      username: "3ab4e79c6aa4cb10eaa74f35",
      credential: "g8ogoxjoa2RRlMoj",
    },
    {
      urls: "turns:global.relay.metered.ca:443?transport=tcp",
      username: "3ab4e79c6aa4cb10eaa74f35",
      credential: "g8ogoxjoa2RRlMoj",
    },
  ]
};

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
      const bannedCams = ['manycam', 'splitcam', 'snap camera', 'xsplit', 'ndi', 'youcam', 'droidcam', 'iriun'];
      if (bannedCams.some(cam => cameraLabel.includes(cam))) {
        blockUser("Virtual camera blocked. Switch to a physical webcam in the dropdown above.");
        return;
      }

      const isOBSByName = cameraLabel.includes('obs');
      const isSpoofedByDriver = await isRegistryRenamedVirtualCam(videoTrack, localVideo);

      if (isOBSByName || isSpoofedByDriver) {
        const pluginVerified = await checkSafeChatPlugin();
        if (!pluginVerified) {
          blockUser("Virtual or Registry-renamed camera blocked! Switch to a physical webcam above or enable the SafeChat OBS Plugin.");
          return;
        }
        statusDiv.style.color = "#4ade80";
        statusDiv.innerText = "Verified Safe (SafeChat OBS Plugin Active)";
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

async function checkSafeChatPlugin() {
  try {
    const res = await fetch('http://localhost:4499/verify', { signal: AbortSignal.timeout(1200) });
    const data = await res.json();
    return (
      data.pluginId === "SAFECHAT_OFFICIAL_ANTI_RECORD" &&
      data.safe === true &&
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
      if (peerConnection) peerConnection.close();
      remoteVideo.srcObject = null;
      blockUser("Call disconnected: OBS streaming/recording started or SafeChat plugin was closed.");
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

startBtn.onclick = () => {
  statusDiv.style.color = "#4ade80";
  statusDiv.innerText = "Searching for another verified user...";
  startBtn.disabled = true;
  nextBtn.disabled = false;
  stopBtn.disabled = false;
  socket.emit('find-match', getPreferences());
};

nextBtn.onclick = () => {
  if (peerConnection) {
    peerConnection.close();
    peerConnection = null;
  }
  remoteVideo.srcObject = null;
  socket.emit('leave-chat');
  statusDiv.style.color = "#4ade80";
  statusDiv.innerText = "Skipping... Searching for next user...";
  socket.emit('find-match', getPreferences());
};

stopBtn.onclick = () => {
  if (peerConnection) {
    peerConnection.close();
    peerConnection = null;
  }
  remoteVideo.srcObject = null;
  socket.emit('leave-chat');

  statusDiv.style.color = "#fbbf24";
  statusDiv.innerText = "Chat stopped. Click 'Start Safe Chat' to rejoin.";
  startBtn.disabled = false;
  nextBtn.disabled = true;
  stopBtn.disabled = true;
};

socket.on('partner-left', () => {
  if (peerConnection) {
    peerConnection.close();
    peerConnection = null;
  }
  remoteVideo.srcObject = null;
  statusDiv.style.color = "#fbbf24";
  statusDiv.innerText = "Stranger left the chat. Searching for someone new...";
  socket.emit('find-match', getPreferences());
});

socket.on('match-found', async ({ roomId, initiator, partnerGender, partnerCountry }) => {
  statusDiv.style.color = "#4ade80";
  statusDiv.innerText = `Connected! (${partnerGender.toUpperCase()} • ${partnerCountry})`;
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
