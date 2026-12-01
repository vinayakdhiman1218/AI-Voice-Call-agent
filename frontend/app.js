/* ==========================================================================
   VoxDesk dashboard — mic capture, VAD, WebSocket call loop and REST UI.
   No frameworks. No third-party scripts. All text is inserted with
   textContent, never innerHTML.
   ========================================================================== */

"use strict";

const TARGET_RATE = 16000;

const VAD = {
  threshold: 0.016,
  bargeMultiplier: 1.9,
  startBlocks: 2,
  silenceMs: 750,
  minSpeechMs: 300,
  maxUtteranceMs: 12000,
  preRollMs: 260,
};

const STATUS_MAP = {
  completed: ["Completed", "good"],
  in_progress: ["In progress", "info"],
  interrupted: ["Interrupted", "warn"],
  timeout: ["Timed out", "warn"],
  failed: ["Failed", "bad"],
};

const state = {
  meta: null,
  config: null,
  health: null,
  healthLoading: false,

  ws: null,
  callActive: false,
  connecting: false,
  ready: false,
  callId: null,
  agentName: "Agent",
  voice: null,

  serverStatus: "idle",
  startedAt: 0,
  elapsed: 0,
  serverDuration: null,
  timer: null,

  mic: null,
  micAttempt: 0,
  vad: createVad(),
  level: 0,
  levelRaf: 0,

  clipGeneration: 0,
  pendingClip: null,
  playQueue: [],
  currentAudio: null,
  currentUrl: null,

  liveBubble: null,
  liveText: "",
  transcriptCount: 0,

  calls: [],
  drawerCallId: null,
  drawerReturnFocus: null,

  alertTimer: null,
  connectTimer: null,
  saving: false,
};

const el = {};

document.addEventListener("DOMContentLoaded", init);

/* --------------------------------------------------------------------------
   Boot
   -------------------------------------------------------------------------- */
function init() {
  cacheElements();
  bindEvents();
  hydrate();
  observeSections();
}

function cacheElements() {
  const ids = [
    "orbStage", "callState", "callTimer", "levelBar", "callToggle",
    "callToggleLabel", "callHint", "callAlert", "liveBadge", "callMeta",
    "transcript", "transcriptEmpty", "copyTranscript",
    "configForm", "agentName", "voiceSelect", "voiceHint", "firstMessage",
    "systemPrompt", "firstMessageCount", "systemPromptCount", "saveConfig",
    "resetConfig", "saveNote",
    "refreshCalls", "clearCalls", "callsBody", "callsEmpty",
    "statCalls", "statMinutes", "statAvg", "statToday",
    "drawer", "drawerOverlay", "drawerTitle", "drawerMeta", "drawerTranscript",
    "drawerDelete", "drawerClose",
    "toasts", "llmPill", "llmPillText", "sttPill", "sttPillText",
    "ttsPill", "ttsPillText", "footDot", "footStatus",
  ];
  for (const id of ids) el[id] = document.getElementById(id);
}

async function hydrate() {
  try {
    await loadMeta();
  } catch (err) {
    showToast(err.message || "Could not load app settings.", "error");
  }

  try {
    await loadConfig();
  } catch (err) {
    showToast(err.message || "Could not load agent settings.", "error");
  }

  loadHealth();
  loadCalls();

  setInterval(loadHealth, 20000);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      loadHealth();
      loadCalls();
    }
  });
}

function bindEvents() {
  el.callToggle.addEventListener("click", () => {
    if (state.callActive || state.connecting) endCall();
    else startCall();
  });

  el.copyTranscript.addEventListener("click", copyTranscript);
  el.configForm.addEventListener("submit", saveConfig);
  el.resetConfig.addEventListener("click", () => {
    loadConfig().catch((err) => showToast(err.message, "error"));
  });

  el.firstMessage.addEventListener("input", updateCounters);
  el.systemPrompt.addEventListener("input", updateCounters);
  el.voiceSelect.addEventListener("change", updateVoiceHint);

  el.refreshCalls.addEventListener("click", () => {
    loadCalls().catch((err) => showToast(err.message, "error"));
  });
  el.clearCalls.addEventListener("click", clearAllCalls);

  el.drawerClose.addEventListener("click", closeDrawer);
  el.drawerOverlay.addEventListener("click", closeDrawer);
  el.drawerDelete.addEventListener("click", () => {
    if (state.drawerCallId != null) deleteCall(state.drawerCallId);
  });

  document.addEventListener("keydown", onGlobalKeydown);

  window.addEventListener("beforeunload", () => {
    if (state.callActive) sendJSON({ type: "hangup" });
    stopMic();
  });
}

function observeSections() {
  const links = Array.from(document.querySelectorAll(".nav-link"));
  const sections = links
    .map((link) => document.querySelector(link.getAttribute("href")))
    .filter(Boolean);
  if (!sections.length) return;

  const setActive = (id) => {
    for (const link of links) {
      link.classList.toggle("is-active", link.getAttribute("href") === id);
    }
  };

  let ticking = false;
  const update = () => {
    ticking = false;
    const marker = window.innerHeight * 0.32;
    let current = sections[0];
    for (const section of sections) {
      if (section.getBoundingClientRect().top - marker <= 0) current = section;
    }
    setActive(`#${current.id}`);
  };

  window.addEventListener(
    "scroll",
    () => {
      if (ticking) return;
      ticking = true;
      window.requestAnimationFrame(update);
    },
    { passive: true }
  );
  window.addEventListener("resize", update, { passive: true });
  update();
}

/* --------------------------------------------------------------------------
   Small utilities
   -------------------------------------------------------------------------- */
async function api(path, options = {}) {
  const opts = {
    ...options,
    headers: { Accept: "application/json", ...(options.headers || {}) },
    credentials: "same-origin",
  };
  if (opts.body && typeof opts.body === "object") {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(opts.body);
  }

  const response = await fetch(path, opts);
  const raw = await response.text();
  let data = null;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const detail = data && (data.detail || data.message);
    const message =
      typeof detail === "string" ? detail : `Request failed (${response.status}).`;
    throw new Error(message);
  }
  return data;
}

function createVad() {
  return { speaking: false, loudBlocks: 0, silenceMs: 0, speechMs: 0, preRoll: [] };
}

function downsample(input, inRate, outRate) {
  if (!input.length || !inRate || inRate === outRate) return input;

  const ratio = inRate / outRate;
  if (Number.isInteger(ratio) && ratio > 1) {
    const outLength = Math.floor(input.length / ratio);
    const out = new Float32Array(outLength);
    for (let i = 0; i < outLength; i += 1) {
      let sum = 0;
      const start = i * ratio;
      for (let j = 0; j < ratio; j += 1) sum += input[start + j];
      out[i] = sum / ratio;
    }
    return out;
  }

  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const position = i * ratio;
    const index = Math.floor(position);
    const next = Math.min(index + 1, input.length - 1);
    const fraction = position - index;
    out[i] = input[index] * (1 - fraction) + input[next] * fraction;
  }
  return out;
}

function rmsOf(samples) {
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, samples.length));
}

function toPcm16(samples) {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return out.buffer;
}

function formatClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const minutes = String(Math.floor(total / 60)).padStart(2, "0");
  const secs = String(total % 60).padStart(2, "0");
  return `${minutes}:${secs}`;
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  if (minutes < 60) return secs ? `${minutes}m ${secs}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) {
    return `Today · ${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  }
  return date.toLocaleString([], {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatTime(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function shortModel(name) {
  return String(name || "").replace(/:latest$/, "");
}

function isTypingTarget(target) {
  if (!target || !(target instanceof Element)) return false;
  if (target.closest("input, textarea, select, [contenteditable='true']")) return true;
  return Boolean(target.closest("button, a, [role='button']"));
}

/* --------------------------------------------------------------------------
   Toasts and alerts
   -------------------------------------------------------------------------- */
function showToast(message, kind = "info") {
  const node = document.createElement("div");
  node.className = `toast ${kind}`.trim();
  const text = document.createElement("span");
  text.textContent = message;
  node.append(text);
  el.toasts.append(node);

  window.setTimeout(() => {
    node.classList.add("leaving");
    window.setTimeout(() => node.remove(), 260);
  }, 4200);
}

function setAlert(message, isError = false) {
  el.callAlert.textContent = message;
  el.callAlert.classList.toggle("is-error", Boolean(isError));
  el.callAlert.hidden = false;
  if (state.alertTimer) window.clearTimeout(state.alertTimer);
  state.alertTimer = window.setTimeout(() => {
    el.callAlert.hidden = true;
  }, 9000);
}

function clearAlert() {
  if (state.alertTimer) window.clearTimeout(state.alertTimer);
  state.alertTimer = null;
  el.callAlert.hidden = true;
  el.callAlert.textContent = "";
}

/* --------------------------------------------------------------------------
   Health
   -------------------------------------------------------------------------- */
async function loadHealth() {
  if (state.healthLoading) return;
  state.healthLoading = true;
  try {
    const health = await api("/api/health");
    state.health = health;

    const llm = health.llm || {};
    const stt = health.stt || {};
    const llmReady = Boolean(llm.ok && llm.model_ready);
    const sttLoaded = Boolean(stt.loaded);

    setPill(
      "llmPill",
      "llmPillText",
      llmReady ? "ok" : llm.ok ? "warn" : "bad",
      llmReady
        ? `LLM · ${shortModel(llm.model)}`
        : llm.ok
          ? "LLM model missing"
          : "Ollama offline"
    );
    if (el.llmPill) {
      el.llmPill.title = llm.ok
        ? `Ollama at ${llm.url} · models: ${(llm.models || []).join(", ") || "none"}`
        : llm.error || "Ollama is not reachable.";
    }

    setPill(
      "sttPill",
      "sttPillText",
      sttLoaded ? "ok" : "warn",
      sttLoaded ? `Whisper ${stt.model}` : `Whisper ${stt.model} · loading`
    );

    const piper = Boolean(health.tts && health.tts.piper_fallback);
    setPill("ttsPill", "ttsPillText", "ok", piper ? "Edge TTS + Piper" : "Edge TTS");

    const allOk = llmReady && sttLoaded;
    el.footDot.className = `dot ${allOk ? "ok" : "warn"}`;
    el.footStatus.textContent = allOk ? "All systems ready" : "Services starting…";
  } catch {
    setPill("llmPill", "llmPillText", "bad", "Server offline");
    setPill("sttPill", "sttPillText", "bad", "Server offline");
    setPill("ttsPill", "ttsPillText", "bad", "Server offline");
    el.footDot.className = "dot bad";
    el.footStatus.textContent = "Cannot reach the server";
  } finally {
    state.healthLoading = false;
  }
}

function setPill(pillId, textId, kind, text) {
  const pill = el[pillId];
  const label = el[textId];
  if (pill) pill.className = `pill ${kind}`.trim();
  if (label) label.textContent = text;
}

/* --------------------------------------------------------------------------
   Agent settings
   -------------------------------------------------------------------------- */
async function loadMeta() {
  const meta = await api("/api/meta");
  state.meta = meta;

  const select = el.voiceSelect;
  select.replaceChildren();
  for (const voice of meta.voices || []) {
    const option = document.createElement("option");
    option.value = voice.id;
    option.textContent = `${voice.name} · ${voice.language} · ${voice.gender}`;
    select.append(option);
  }
  if (meta.default_voice) select.value = meta.default_voice;
}

async function loadConfig() {
  const config = await api("/api/config");
  state.config = config;

  el.agentName.value = config.agent_name || "";
  el.voiceSelect.value = config.voice || "";
  el.firstMessage.value = config.first_message || "";
  el.systemPrompt.value = config.system_prompt || "";

  el.saveNote.textContent = config.updated_at
    ? `Last saved ${formatDate(config.updated_at)}`
    : "Defaults loaded from local SQLite.";

  updateCounters();
  updateVoiceHint();
  renderIdleMeta();
}

async function saveConfig(event) {
  event.preventDefault();
  if (state.saving) return;

  const payload = {
    agent_name: el.agentName.value.trim(),
    voice: el.voiceSelect.value,
    first_message: el.firstMessage.value.trim(),
    system_prompt: el.systemPrompt.value.trim(),
  };

  if (!payload.agent_name) {
    showToast("Agent name is required.", "error");
    el.agentName.focus();
    return;
  }
  if (!payload.first_message) {
    showToast("A first message is required.", "error");
    el.firstMessage.focus();
    return;
  }
  if (!payload.system_prompt) {
    showToast("The system prompt cannot be empty.", "error");
    el.systemPrompt.focus();
    return;
  }

  state.saving = true;
  el.saveConfig.disabled = true;
  el.saveNote.textContent = "Saving…";

  try {
    const saved = await api("/api/config", { method: "PUT", body: payload });
    state.config = saved;
    el.saveNote.textContent = `Saved ${formatTime(saved.updated_at)}`;
    updateVoiceHint();
    renderIdleMeta();
    showToast("Agent settings saved", "success");
  } catch (err) {
    el.saveNote.textContent = "Save failed.";
    showToast(err.message || "Could not save settings.", "error");
  } finally {
    state.saving = false;
    el.saveConfig.disabled = false;
  }
}

function updateCounters() {
  el.firstMessageCount.textContent = `${el.firstMessage.value.length} / 600`;
  el.systemPromptCount.textContent = `${el.systemPrompt.value.length} / 12000`;
}

function updateVoiceHint() {
  const voice = (state.meta && state.meta.voices || []).find(
    (item) => item.id === el.voiceSelect.value
  );
  el.voiceHint.textContent = voice
    ? `${voice.language} · ${voice.gender} · ${voice.id}`
    : "Free neural voice from Edge TTS.";
}

function voiceLabel(id) {
  const voices = (state.meta && state.meta.voices) || [];
  const voice = voices.find((item) => item.id === id);
  if (!voice) return id || "Default voice";
  return `${voice.language} · ${voice.gender}`;
}

function renderIdleMeta() {
  if (state.callActive || state.connecting) return;
  const config = state.config || {};
  const name = config.agent_name || "Agent";
  const voice = state.voice || config.voice || null;
  el.callMeta.textContent = `${name} · ${voiceLabel(voice)}`;
}

/* --------------------------------------------------------------------------
   Call UI
   -------------------------------------------------------------------------- */
function renderStatus() {
  let status = "idle";
  if (state.connecting) {
    status = "connecting";
  } else if (state.callActive) {
    if (state.serverStatus === "thinking") status = "thinking";
    else if (isPlaying() || state.pendingClip || state.serverStatus === "speaking") {
      status = "speaking";
    } else {
      status = "listening";
    }
  }

  const labels = {
    idle: "Ready to call",
    connecting: "Connecting…",
    listening: "Listening",
    thinking: "Thinking",
    speaking: "Speaking",
  };
  el.callState.textContent = labels[status] || "Ready to call";
  el.orbStage.dataset.state = status === "connecting" ? "thinking" : status;
}

function startLevelLoop() {
  if (state.levelRaf) return;
  const tick = () => {
    const value = Math.max(0, Math.min(1, state.level));
    el.levelBar.style.transform = `scaleX(${value.toFixed(3)})`;
    state.level *= 0.9;
    state.levelRaf = window.requestAnimationFrame(tick);
  };
  state.levelRaf = window.requestAnimationFrame(tick);
}

function stopLevelLoop() {
  if (state.levelRaf) window.cancelAnimationFrame(state.levelRaf);
  state.levelRaf = 0;
  state.level = 0;
  el.levelBar.style.transform = "scaleX(0)";
}

function startTimer() {
  stopTimer(false);
  state.startedAt = Date.now();
  state.elapsed = 0;
  el.callTimer.textContent = "00:00";
  state.timer = window.setInterval(() => {
    state.elapsed = (Date.now() - state.startedAt) / 1000;
    el.callTimer.textContent = formatClock(state.elapsed);
  }, 500);
}

function stopTimer(updateElapsed = true) {
  if (updateElapsed && state.startedAt) {
    state.elapsed = (Date.now() - state.startedAt) / 1000;
  }
  if (state.timer) window.clearInterval(state.timer);
  state.timer = null;
  state.startedAt = 0;
}

async function startCall() {
  if (state.callActive || state.connecting) return;

  clearAlert();
  clearTranscript();
  state.vad = createVad();
  state.clipGeneration += 1;
  state.pendingClip = null;
  state.serverStatus = "listening";
  state.serverDuration = null;
  state.transcriptCount = 0;
  state.liveBubble = null;
  state.liveText = "";
  state.elapsed = 0;

  state.connecting = true;
  el.callToggle.disabled = true;
  el.callToggle.classList.remove("is-active");
  el.callToggleLabel.textContent = "Connecting…";
  el.transcriptEmpty.hidden = true;
  renderStatus();

  try {
    await requestMic(12000);
  } catch (err) {
    state.connecting = false;
    el.callToggle.disabled = false;
    el.callToggleLabel.textContent = "Start call";
    renderStatus();
    setAlert(micErrorMessage(err), true);
    return;
  }

  // The call may have been cancelled while the permission prompt was open.
  if (!state.connecting) return;

  let socket;
  try {
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    socket = new WebSocket(`${protocol}//${window.location.host}/ws/call`);
  } catch {
    stopMic();
    state.connecting = false;
    el.callToggle.disabled = false;
    el.callToggleLabel.textContent = "Start call";
    renderStatus();
    setAlert("Could not open the call connection.", true);
    return;
  }

  socket.binaryType = "arraybuffer";
  state.ws = socket;

  state.connectTimer = window.setTimeout(() => {
    if (!state.callActive && state.connecting) {
      setAlert("The voice server did not respond. Check the terminal and try again.", true);
      finishCall("connect-failed", false);
    }
  }, 12000);

  socket.onmessage = (event) => {
    if (typeof event.data === "string") {
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        return;
      }
      if (payload && typeof payload === "object") handleServerEvent(payload);
    } else if (event.data instanceof ArrayBuffer) {
      handleAudioChunk(event.data);
    }
  };

  socket.onerror = () => {
    if (!state.callActive) {
      setAlert("Could not reach the voice server. Is it running?", true);
    }
  };

  socket.onclose = () => {
    if (state.ws !== socket) return;
    state.ws = null;
    if (state.callActive || state.connecting) {
      finishCall(state.ready ? "disconnected" : "connect-failed", true);
    }
  };
}

function endCall() {
  if (state.connecting && !state.callActive) {
    finishCall("completed", false);
    return;
  }
  if (!state.callActive) return;

  sendJSON({ type: "hangup" });
  el.callToggle.disabled = true;
  el.callToggleLabel.textContent = "Ending…";

  window.setTimeout(() => {
    if (state.callActive) finishCall("disconnected", true);
  }, 2000);
}

function finishCall(reason = "completed", notify = true) {
  if (!state.callActive && !state.connecting) return;

  if (state.connectTimer) {
    window.clearTimeout(state.connectTimer);
    state.connectTimer = null;
  }

  const wasReady = state.ready;
  stopTimer();
  stopPlayback();
  stopMic();
  stopLevelLoop();
  closeSocket();

  state.callActive = false;
  state.connecting = false;
  state.ready = false;
  state.serverStatus = "idle";
  state.pendingClip = null;
  state.clipGeneration += 1;
  state.vad = createVad();

  const duration =
    typeof state.serverDuration === "number" && Number.isFinite(state.serverDuration)
      ? state.serverDuration
      : state.elapsed;
  state.serverDuration = null;

  el.callToggle.disabled = false;
  el.callToggle.classList.remove("is-active");
  el.callToggleLabel.textContent = "Start call";
  el.liveBadge.hidden = true;
  el.callTimer.textContent = formatClock(duration);
  el.callHint.textContent =
    "Allow microphone access when prompted. Audio stays on this machine.";
  el.callMeta.textContent = `${state.agentName} · ${voiceLabel(state.voice)}`;

  removeLiveBubble();
  if (state.transcriptCount === 0) el.transcriptEmpty.hidden = false;

  renderStatus();

  if (notify) {
    if (reason === "connect-failed") {
      showToast("Could not start the call.", "error");
    } else if (wasReady) {
      showToast("Call disconnected.", "error");
    }
  }

  loadCalls().catch(() => {});
}

function closeSocket() {
  const socket = state.ws;
  state.ws = null;
  if (!socket) return;
  socket.onmessage = null;
  socket.onerror = null;
  socket.onclose = null;
  try {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close();
    }
  } catch {
    /* already closed */
  }
}

function micErrorMessage(error) {
  const name = error && error.name;
  if (name === "TimeoutError") {
    return "Microphone access was not granted. Allow it in the site settings, then start the call again.";
  }
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone permission was blocked. Allow it in your browser settings and try again.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No microphone was found. Connect one and try again.";
  }
  if (name === "NotReadableError") {
    return "The microphone is busy in another app. Close it and try again.";
  }
  return (error && error.message) || "Could not start the microphone.";
}

/* --------------------------------------------------------------------------
   Server events
   -------------------------------------------------------------------------- */
function handleServerEvent(event) {
  switch (event.type) {
    case "ready":
      onReady(event);
      break;
    case "status":
      if (typeof event.state === "string") {
        state.serverStatus = event.state;
        renderStatus();
      }
      break;
    case "assistant_delta":
      onAssistantDelta(String(event.text || ""));
      break;
    case "transcript":
      onFinalTranscript(String(event.role || ""), String(event.text || ""));
      break;
    case "audio_start":
      handleAudioStart(event);
      break;
    case "audio_end":
      handleAudioEnd(event);
      break;
    case "error":
      onServerError(event);
      break;
    case "call_ended":
      onCallEnded(event);
      break;
    default:
      break;
  }
}

function onReady(event) {
  if (state.connectTimer) {
    window.clearTimeout(state.connectTimer);
    state.connectTimer = null;
  }

  state.connecting = false;
  state.callActive = true;
  state.ready = true;
  state.callId = event.call_id ?? null;
  state.agentName = event.agent_name || state.agentName;
  state.voice = event.voice || state.voice;
  state.serverStatus = "listening";

  el.callToggle.disabled = false;
  el.callToggle.classList.add("is-active");
  el.callToggleLabel.textContent = "End call";
  el.liveBadge.hidden = false;
  el.callMeta.textContent = `${state.agentName} · ${voiceLabel(state.voice)}`;
  el.callHint.textContent =
    "Speak naturally. Start talking any time to interrupt the agent.";
  el.transcriptEmpty.hidden = true;

  startTimer();
  startLevelLoop();
  renderStatus();

  showToast(`Call #${state.callId} connected`, "success");
}

function onCallEnded(event) {
  const duration = Number(event.duration_seconds);
  state.serverDuration = Number.isFinite(duration) ? duration : state.elapsed;
  const finalDuration = state.serverDuration;

  finishCall("completed", false);
  showToast(`Call ended · ${formatDuration(finalDuration)}`, "info");
}

function onServerError(event) {
  const message = String(event.message || "Something went wrong.");
  setAlert(message, Boolean(event.fatal));
  showToast(message, "error");
}

/* --------------------------------------------------------------------------
   Transcript
   -------------------------------------------------------------------------- */
function makeBubble(role, text, options = {}) {
  const { at = null, live = false, who = null } = options;
  const bubble = document.createElement("div");
  bubble.className = `bubble ${role === "user" ? "user" : "agent"}${live ? " live" : ""}`;

  const label = document.createElement("span");
  label.className = "bubble-who";
  label.textContent = who || (role === "user" ? "You" : state.agentName || "Agent");

  const body = document.createElement("p");
  body.textContent = text;

  bubble.append(label, body);

  if (at) {
    const time = document.createElement("span");
    time.className = "bubble-time";
    time.textContent = formatTime(at);
    bubble.append(time);
  }

  return bubble;
}

function appendTranscriptBubble(role, text, at = null, live = false) {
  const bubble = makeBubble(role, text, { at, live });
  el.transcript.append(bubble);
  el.transcriptEmpty.hidden = true;
  el.transcript.scrollTop = el.transcript.scrollHeight;
  return bubble;
}

function onAssistantDelta(text) {
  if (!state.callActive || !text) return;

  if (!state.liveBubble) {
    state.liveText = "";
    state.liveBubble = appendTranscriptBubble("assistant", "", null, true);
    state.transcriptCount += 1;
  }

  state.liveText += text;
  const body = state.liveBubble.querySelector("p");
  if (body) body.textContent = state.liveText;
  el.transcript.scrollTop = el.transcript.scrollHeight;
}

function onFinalTranscript(role, text) {
  if (!text) return;

  if (role === "assistant" && state.liveBubble) {
    const body = state.liveBubble.querySelector("p");
    if (body) body.textContent = text;
    state.liveBubble.classList.remove("live");
    state.liveBubble = null;
    state.liveText = "";
    el.transcript.scrollTop = el.transcript.scrollHeight;
    return;
  }

  if (role === "user") removeLiveBubble();

  appendTranscriptBubble(role === "user" ? "user" : "assistant", text, new Date().toISOString());
  state.transcriptCount += 1;
}

function removeLiveBubble() {
  if (!state.liveBubble) return;
  state.liveBubble.remove();
  state.liveBubble = null;
  state.liveText = "";
  state.transcriptCount = Math.max(0, state.transcriptCount - 1);
}

function clearTranscript() {
  for (const node of el.transcript.querySelectorAll(".bubble")) node.remove();
  state.liveBubble = null;
  state.liveText = "";
  state.transcriptCount = 0;
  el.transcriptEmpty.hidden = false;
}

function copyTranscript() {
  const bubbles = Array.from(el.transcript.querySelectorAll(".bubble"));
  if (!bubbles.length) {
    showToast("There is nothing to copy yet.", "info");
    return;
  }
  const lines = bubbles.map((bubble) => {
    const who = bubble.querySelector(".bubble-who");
    const body = bubble.querySelector("p");
    return `${who ? who.textContent : ""}: ${body ? body.textContent : ""}`;
  });
  const text = lines.join("\n");

  if (!navigator.clipboard || !navigator.clipboard.writeText) {
    showToast("Clipboard is not available in this browser.", "error");
    return;
  }
  navigator.clipboard.writeText(text).then(
    () => showToast("Transcript copied", "success"),
    () => showToast("Your browser blocked clipboard access.", "error")
  );
}

/* --------------------------------------------------------------------------
   Microphone + VAD
   -------------------------------------------------------------------------- */
function requestMic(timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      state.micAttempt += 1;
      const error = new Error("Microphone permission timed out.");
      error.name = "TimeoutError";
      reject(error);
    }, timeoutMs);

    ensureMic().then(
      () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve();
      },
      (error) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        reject(error);
      }
    );
  });
}

async function ensureMic() {
  if (state.mic) return;

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error("This browser does not support microphone capture.");
  }

  const attempt = (state.micAttempt += 1);

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
    video: false,
  });

  // A timeout, hang-up or reload happened while the permission prompt was open.
  if (state.micAttempt !== attempt) {
    stream.getTracks().forEach((track) => track.stop());
    return;
  }

  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) {
    stream.getTracks().forEach((track) => track.stop());
    throw new Error("Web Audio is not supported in this browser.");
  }

  try {
    let ctx;
    try {
      ctx = new AudioContextClass({ sampleRate: TARGET_RATE });
    } catch {
      ctx = new AudioContextClass();
    }
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch {
        /* a click on Start call should have resumed it */
      }
    }

    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor
      ? ctx.createScriptProcessor(4096, 1, 1)
      : ctx.createJavaScriptNode(4096, 1, 1);
    const sink = ctx.createGain();
    sink.gain.value = 0;

    processor.onaudioprocess = (event) => {
      if (!state.callActive) return;
      const input = event.inputBuffer.getChannelData(0);
      handleMicFrame(downsample(input, ctx.sampleRate, TARGET_RATE));
    };

    source.connect(processor);
    processor.connect(sink);
    sink.connect(ctx.destination);

    state.mic = { ctx, stream, source, processor, sink };
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    throw error;
  }
}

function stopMic() {
  state.micAttempt += 1;

  const mic = state.mic;
  state.mic = null;
  if (!mic) return;

  try {
    mic.processor.disconnect();
  } catch {
    /* ignore */
  }
  try {
    mic.source.disconnect();
  } catch {
    /* ignore */
  }
  try {
    mic.sink.disconnect();
  } catch {
    /* ignore */
  }
  try {
    mic.stream.getTracks().forEach((track) => track.stop());
  } catch {
    /* ignore */
  }
  try {
    mic.ctx.close();
  } catch {
    /* ignore */
  }
}

function handleMicFrame(samples) {
  if (!state.callActive || !samples.length) return;

  const rms = rmsOf(samples);
  state.level = Math.min(1, Math.max(state.level * 0.82, rms * 10));

  const frameMs = (samples.length / TARGET_RATE) * 1000;
  const threshold = isPlaying() || state.serverStatus === "speaking"
    ? VAD.threshold * VAD.bargeMultiplier
    : VAD.threshold;

  const vad = state.vad;
  const pcm = toPcm16(samples);

  if (!vad.speaking) {
    vad.preRoll.push(pcm);
    const keep = Math.max(2, Math.ceil(VAD.preRollMs / frameMs));
    while (vad.preRoll.length > keep) vad.preRoll.shift();

    if (rms >= threshold) {
      vad.loudBlocks += 1;
      if (vad.loudBlocks >= VAD.startBlocks) {
        vad.speaking = true;
        vad.speechMs = 0;
        vad.silenceMs = 0;
        interruptAgent();
        for (const chunk of vad.preRoll) sendAudio(chunk);
        vad.preRoll = [];
        vad.speechMs += frameMs;
      }
    } else {
      vad.loudBlocks = 0;
    }
    return;
  }

  sendAudio(pcm);
  vad.speechMs += frameMs;

  if (rms >= threshold) {
    vad.silenceMs = 0;
  } else {
    vad.silenceMs += frameMs;
  }

  if (vad.silenceMs >= VAD.silenceMs || vad.speechMs >= VAD.maxUtteranceMs) {
    finishUtterance();
  }
}

function finishUtterance() {
  const vad = state.vad;
  const hadSpeech = vad.speechMs >= VAD.minSpeechMs;

  vad.speaking = false;
  vad.loudBlocks = 0;
  vad.silenceMs = 0;
  vad.speechMs = 0;
  vad.preRoll = [];

  if (hadSpeech) sendJSON({ type: "commit" });
  else sendJSON({ type: "cancel" });
}

function interruptAgent() {
  const busy =
    state.serverStatus === "speaking" ||
    state.serverStatus === "thinking" ||
    isPlaying() ||
    Boolean(state.pendingClip);
  if (!busy) return;

  sendJSON({ type: "cancel" });
  state.clipGeneration += 1;
  state.pendingClip = null;
  stopPlayback();
  removeLiveBubble();
}

function sendJSON(payload) {
  const socket = state.ws;
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function sendAudio(buffer) {
  const socket = state.ws;
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  try {
    socket.send(buffer);
  } catch {
    /* socket closed mid-send */
  }
}

/* --------------------------------------------------------------------------
   Playback queue (one MP3/WAV clip per sentence)
   -------------------------------------------------------------------------- */
function isPlaying() {
  return Boolean(state.currentAudio) || state.playQueue.length > 0;
}

function handleAudioStart(event) {
  state.pendingClip = {
    id: event.id || null,
    mime: event.mime || "audio/mpeg",
    chunks: [],
    generation: state.clipGeneration,
  };
}

function handleAudioChunk(buffer) {
  if (!state.pendingClip) return;
  state.pendingClip.chunks.push(buffer);
}

function handleAudioEnd(event) {
  const clip = state.pendingClip;
  state.pendingClip = null;

  if (!clip || clip.generation !== state.clipGeneration) return;
  if (event && clip.id && event.id && clip.id !== event.id) return;
  if (!clip.chunks.length) return;

  const blob = new Blob(clip.chunks, { type: clip.mime });
  const url = URL.createObjectURL(blob);
  state.playQueue.push(url);
  if (!state.currentAudio) playNextClip();
  renderStatus();
}

function playNextClip() {
  if (state.currentAudio) return;

  const url = state.playQueue.shift();
  if (!url) {
    renderStatus();
    return;
  }

  const audio = new Audio(url);
  audio.preload = "auto";
  state.currentAudio = audio;
  state.currentUrl = url;

  audio.onended = () => {
    destroyCurrentAudio();
    playNextClip();
  };
  audio.onerror = () => {
    destroyCurrentAudio();
    playNextClip();
  };

  audio.play().catch(() => {
    destroyCurrentAudio();
    playNextClip();
  });

  renderStatus();
}

function destroyCurrentAudio() {
  const audio = state.currentAudio;
  const url = state.currentUrl;
  state.currentAudio = null;
  state.currentUrl = null;

  if (audio) {
    audio.onended = null;
    audio.onerror = null;
    try {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    } catch {
      /* ignore */
    }
  }
  if (url) URL.revokeObjectURL(url);
}

function stopPlayback() {
  for (const url of state.playQueue) URL.revokeObjectURL(url);
  state.playQueue = [];
  destroyCurrentAudio();
  renderStatus();
}

/* --------------------------------------------------------------------------
   Calls table + stats
   -------------------------------------------------------------------------- */
async function loadCalls() {
  const data = await api("/api/calls?limit=100");
  state.calls = Array.isArray(data.calls) ? data.calls : [];
  renderCalls();
  renderStats(data.stats || {});
}

function renderStats(stats) {
  el.statCalls.textContent = String(stats.total_calls ?? 0);
  el.statMinutes.textContent = `${Number(stats.total_minutes || 0).toFixed(1)} min`;
  el.statAvg.textContent = formatDuration(stats.avg_seconds || 0);
  el.statToday.textContent = String(stats.calls_today ?? 0);
}

function statusBadge(status) {
  const [label, kind] = STATUS_MAP[status] || [String(status || "Unknown"), ""];
  const badge = document.createElement("span");
  badge.className = `status ${kind}`.trim();
  badge.textContent = label;
  return badge;
}

function statusLabel(status) {
  const entry = STATUS_MAP[status];
  return entry ? entry[0] : String(status || "Unknown");
}

function renderCalls() {
  const body = el.callsBody;
  body.replaceChildren();
  el.callsEmpty.hidden = state.calls.length > 0;
  if (!state.calls.length) return;

  const fragment = document.createDocumentFragment();

  for (const call of state.calls) {
    const row = document.createElement("tr");
    row.className = "call-row";
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.setAttribute("aria-label", `Open call ${call.id}`);

    row.addEventListener("click", () => openDrawer(call.id));
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openDrawer(call.id);
      }
    });

    const callCell = document.createElement("td");
    const stack = document.createElement("div");
    stack.className = "cell-stack";
    const title = document.createElement("strong");
    title.textContent = `#${call.id}`;
    const count = document.createElement("span");
    const messages = Number(call.message_count || 0);
    count.textContent = `${messages} message${messages === 1 ? "" : "s"}`;
    stack.append(title, count);
    callCell.append(stack);

    const agentCell = document.createElement("td");
    agentCell.className = "col-agent";
    agentCell.textContent = call.agent_name || "—";

    const startedCell = document.createElement("td");
    startedCell.textContent = formatDate(call.started_at);

    const durationCell = document.createElement("td");
    durationCell.textContent = formatDuration(call.duration_seconds);

    const turnsCell = document.createElement("td");
    turnsCell.className = "col-turns";
    turnsCell.textContent = String(call.turn_count ?? 0);

    const statusCell = document.createElement("td");
    statusCell.append(statusBadge(call.status));

    const actionsCell = document.createElement("td");
    const actions = document.createElement("div");
    actions.className = "row-actions";

    const view = document.createElement("button");
    view.type = "button";
    view.className = "row-action";
    view.textContent = "View";
    view.addEventListener("click", (event) => {
      event.stopPropagation();
      openDrawer(call.id);
    });

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "row-action danger";
    remove.textContent = "Delete";
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      deleteCall(call.id);
    });

    actions.append(view, remove);
    actionsCell.append(actions);

    row.append(
      callCell,
      agentCell,
      startedCell,
      durationCell,
      turnsCell,
      statusCell,
      actionsCell
    );
    fragment.append(row);
  }

  body.append(fragment);
}

async function deleteCall(id) {
  if (!window.confirm(`Delete call #${id}? This cannot be undone.`)) return;
  try {
    await api(`/api/calls/${id}`, { method: "DELETE" });
    if (state.drawerCallId === id) closeDrawer();
    showToast(`Call #${id} deleted`, "success");
    await loadCalls();
  } catch (err) {
    showToast(err.message || "Could not delete the call.", "error");
  }
}

async function clearAllCalls() {
  if (!state.calls.length) {
    showToast("There are no calls to delete.", "info");
    return;
  }
  if (!window.confirm(`Delete all ${state.calls.length} calls? This cannot be undone.`)) {
    return;
  }
  try {
    await api("/api/calls", { method: "DELETE" });
    closeDrawer();
    showToast("Call history cleared", "success");
    await loadCalls();
  } catch (err) {
    showToast(err.message || "Could not clear the call history.", "error");
  }
}

/* --------------------------------------------------------------------------
   Drawer
   -------------------------------------------------------------------------- */
async function openDrawer(id) {
  try {
    const call = await api(`/api/calls/${id}`);
    state.drawerCallId = id;

    el.drawerTitle.textContent = `Call #${call.id}`;
    el.drawerMeta.textContent = [
      call.agent_name,
      voiceLabel(call.voice),
      formatDate(call.started_at),
      formatDuration(call.duration_seconds),
      `${call.turn_count || 0} turns`,
      statusLabel(call.status),
    ]
      .filter(Boolean)
      .join(" · ");

    const container = el.drawerTranscript;
    container.replaceChildren();

    const messages = (call.messages || []).filter((message) => message.role !== "system");
    if (!messages.length) {
      const empty = document.createElement("p");
      empty.className = "drawer-empty";
      empty.textContent = "No messages were recorded for this call.";
      container.append(empty);
    } else {
      for (const message of messages) {
        container.append(
          makeBubble(message.role, message.text, {
            at: message.created_at,
            who: message.role === "user" ? "Caller" : call.agent_name || "Agent",
          })
        );
      }
    }

    state.drawerReturnFocus = document.activeElement;
    el.drawerOverlay.hidden = false;
    window.requestAnimationFrame(() => el.drawerOverlay.classList.add("show"));
    el.drawer.classList.add("open");
    el.drawer.setAttribute("aria-hidden", "false");
    document.body.classList.add("drawer-open");
    el.drawerClose.focus();
  } catch (err) {
    showToast(err.message || "Could not load that call.", "error");
  }
}

function closeDrawer() {
  if (!el.drawer.classList.contains("open")) return;

  el.drawer.classList.remove("open");
  el.drawer.setAttribute("aria-hidden", "true");
  el.drawerOverlay.classList.remove("show");
  document.body.classList.remove("drawer-open");
  state.drawerCallId = null;

  window.setTimeout(() => {
    if (!el.drawer.classList.contains("open")) el.drawerOverlay.hidden = true;
  }, 300);

  const previous = state.drawerReturnFocus;
  state.drawerReturnFocus = null;
  if (previous && typeof previous.focus === "function") previous.focus();
}

/* --------------------------------------------------------------------------
   Keyboard shortcuts
   -------------------------------------------------------------------------- */
function onGlobalKeydown(event) {
  if (event.key === "Escape" && el.drawer.classList.contains("open")) {
    closeDrawer();
    return;
  }

  if (event.code !== "Space" || event.metaKey || event.ctrlKey || event.altKey) return;
  if (isTypingTarget(event.target)) return;
  if (el.drawer.classList.contains("open")) return;

  event.preventDefault();
  if (state.callActive || state.connecting) endCall();
  else startCall();
}
