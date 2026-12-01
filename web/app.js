/* ==========================================================================
   VoxDesk — hosted browser demo.
   Speech recognition + speech synthesis come from the browser (free).
   Replies come from /api/chat (Gemini free tier, key stays on the server).
   History and settings live in localStorage. All text is inserted with
   textContent, never innerHTML.
   ========================================================================== */

"use strict";

const CONFIG_KEY = "voxdesk.config.v1";
const CALLS_KEY = "voxdesk.calls.v1";
const KEY_KEY = "voxdesk.key.v1";
const MAX_CALLS = 100;

const LANGUAGES = [
  { id: "en-IN", label: "English (India)" },
  { id: "en-US", label: "English (US)" },
  { id: "hi-IN", label: "Hindi (India)" },
];

const DEFAULT_CONFIG = {
  agent_name: "Neerja",
  language: "en-IN",
  first_message: "Hi, this is Neerja from Acme Services. How can I help you today?",
  system_prompt:
    "You are Neerja, a friendly and professional voice assistant on a live phone call.\n\n" +
    "Rules:\n" +
    "- Keep every reply short and natural: one to three sentences, like a real person talking.\n" +
    "- Speak in the same language the caller uses (English, Hindi or Hinglish).\n" +
    "- Never use markdown, bullet points, emojis, asterisks or links: your words are spoken aloud.\n" +
    "- Ask only one question at a time and wait for the answer.\n" +
    "- If you did not understand something, ask them to repeat it once.\n" +
    "- Never invent prices, dates, bookings or policies. If you do not know, offer to connect them to a human.",
};

const STATUS_MAP = {
  completed: ["Completed", "good"],
  in_progress: ["In progress", "info"],
  interrupted: ["Interrupted", "warn"],
  failed: ["Failed", "bad"],
};

const Recognition =
  typeof window !== "undefined"
    ? window.SpeechRecognition || window.webkitSpeechRecognition
    : null;

const state = {
  config: null,
  calls: [],
  key: "",

  call: null,
  startedAt: 0,
  elapsed: 0,
  timer: 0,

  recognition: null,
  listening: false,
  wantListen: false,
  busy: false,
  speaking: false,

  micStream: null,
  audioCtx: null,
  analyser: null,
  levelRaf: 0,
  level: 0,

  server: { configured: null, serverKey: false, model: null, reachable: null },

  drawerCallId: null,
  drawerReturnFocus: null,
  saving: false,
};

const el = {};

document.addEventListener("DOMContentLoaded", init);

/* --------------------------------------------------------------------------
   Boot
   -------------------------------------------------------------------------- */
function init() {
  cacheElements();
  state.config = loadConfig();
  state.calls = loadCalls();
  state.key = loadKey();

  fillLanguages();
  bindEvents();
  applyConfigToForm();
  if (state.key) el.apiKey.placeholder = "Key saved — paste a new one to replace it";
  renderCalls();
  updateSupport();
  refreshVoices();
  if (typeof speechSynthesis !== "undefined") {
    speechSynthesis.addEventListener?.("voiceschanged", refreshVoices);
    speechSynthesis.onvoiceschanged = refreshVoices;
  }
  checkServer();
  observeSections();

  window.setInterval(checkServer, 60000);
}

function cacheElements() {
  const ids = [
    "orbStage", "callState", "callTimer", "levelBar", "callToggle",
    "callToggleLabel", "callHint", "callAlert", "setupAlert", "liveBadge", "callMeta",
    "transcript", "transcriptEmpty", "copyTranscript",
    "configForm", "agentName", "languageSelect", "languageHint", "firstMessage",
    "systemPrompt", "firstMessageCount", "systemPromptCount", "saveConfig",
    "resetConfig", "saveNote",
    "apiKey", "saveKey", "clearKey", "brainPill", "brainPillText",
    "refreshCalls", "clearCalls", "callsBody", "callsEmpty",
    "statCalls", "statMinutes", "statAvg", "statToday",
    "drawer", "drawerOverlay", "drawerTitle", "drawerMeta", "drawerTranscript",
    "drawerDelete", "drawerClose",
    "toasts", "llmPill", "llmPillText", "sttPill", "sttPillText",
    "ttsPill", "ttsPillText", "footDot", "footStatus",
  ];
  for (const id of ids) el[id] = document.getElementById(id);
}

function bindEvents() {
  el.callToggle.addEventListener("click", () => {
    if (state.call) endCall();
    else startCall().catch((err) => showToast(err.message || "Could not start the call.", "error"));
  });

  el.copyTranscript.addEventListener("click", copyTranscript);
  el.configForm.addEventListener("submit", saveConfig);
  el.resetConfig.addEventListener("click", resetConfig);

  el.firstMessage.addEventListener("input", updateCounters);
  el.systemPrompt.addEventListener("input", updateCounters);
  el.languageSelect.addEventListener("change", () => {
    updateLanguageHint();
    speakVoicePreview();
  });

  el.refreshCalls.addEventListener("click", () => {
    state.calls = loadCalls();
    renderCalls();
    showToast("History refreshed", "info");
  });

  el.clearCalls.addEventListener("click", clearAllCalls);

  el.saveKey.addEventListener("click", saveKeyValue);
  el.clearKey.addEventListener("click", removeKeyValue);
  el.apiKey.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      saveKeyValue();
    }
  });

  el.drawerClose.addEventListener("click", closeDrawer);
  el.drawerOverlay.addEventListener("click", closeDrawer);
  el.drawerDelete.addEventListener("click", () => {
    if (state.drawerCallId != null) deleteCall(state.drawerCallId);
  });

  document.addEventListener("keydown", onGlobalKeydown);
  window.addEventListener("beforeunload", () => {
    stopSpeaking();
    stopListening();
    teardownMic();
  });
}

function fillLanguages() {
  el.languageSelect.replaceChildren();
  for (const language of LANGUAGES) {
    const option = document.createElement("option");
    option.value = language.id;
    option.textContent = language.label;
    el.languageSelect.append(option);
  }
}

function observeSections() {
  const links = Array.from(document.querySelectorAll(".nav-link"));
  const sections = links
    .map((link) => document.querySelector(link.getAttribute("href")))
    .filter(Boolean);
  if (!sections.length) return;

  let ticking = false;
  const update = () => {
    ticking = false;
    const marker = window.innerHeight * 0.32;
    let current = sections[0];
    for (const section of sections) {
      if (section.getBoundingClientRect().top - marker <= 0) current = section;
    }
    for (const link of links) {
      link.classList.toggle("is-active", link.getAttribute("href") === `#${current.id}`);
    }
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
   Storage
   -------------------------------------------------------------------------- */
function loadConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return { ...DEFAULT_CONFIG };
    return {
      agent_name: String(parsed.agent_name || DEFAULT_CONFIG.agent_name).slice(0, 80),
      language: LANGUAGES.some((item) => item.id === parsed.language)
        ? parsed.language
        : DEFAULT_CONFIG.language,
      first_message: String(parsed.first_message || DEFAULT_CONFIG.first_message).slice(0, 600),
      system_prompt: String(parsed.system_prompt || DEFAULT_CONFIG.system_prompt).slice(0, 12000),
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function persistConfig() {
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(state.config));
    return true;
  } catch {
    showToast("Could not save settings: browser storage is blocked.", "error");
    return false;
  }
}

function loadCalls() {
  try {
    const raw = localStorage.getItem(CALLS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidCall).slice(0, MAX_CALLS);
  } catch {
    return [];
  }
}

function isValidCall(call) {
  return (
    call &&
    typeof call === "object" &&
    Number.isFinite(Number(call.id)) &&
    Array.isArray(call.messages)
  );
}

function persistCalls() {
  try {
    localStorage.setItem(CALLS_KEY, JSON.stringify(state.calls.slice(0, MAX_CALLS)));
  } catch {
    showToast("Browser storage is full, older calls were not saved.", "error");
  }
}

/* Gemini keys from AI Studio are ~39 characters. The endpoint re-validates. */
function looksLikeKey(value) {
  return /^[A-Za-z0-9_-]{20,80}$/.test(String(value || "").trim());
}

function loadKey() {
  try {
    const raw = localStorage.getItem(KEY_KEY);
    return looksLikeKey(raw) ? String(raw).trim() : "";
  } catch {
    return "";
  }
}

function persistKey(value) {
  try {
    if (value) localStorage.setItem(KEY_KEY, value);
    else localStorage.removeItem(KEY_KEY);
    return true;
  } catch {
    showToast("Could not save the key: browser storage is blocked.", "error");
    return false;
  }
}

function hasBrainKey() {
  return Boolean(state.key) || state.server.serverKey === true;
}

/* --------------------------------------------------------------------------
   Utilities
   -------------------------------------------------------------------------- */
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
  const sameDay = date.toDateString() === new Date().toDateString();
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

function languageLabel(id) {
  const language = LANGUAGES.find((item) => item.id === id);
  return language ? language.label : "English (India)";
}

function shortModel(name) {
  return String(name || "").replace(/:latest$/, "");
}

function isTypingTarget(target) {
  if (!target || !(target instanceof Element)) return false;
  if (target.closest("input, textarea, select, [contenteditable='true']")) return true;
  return Boolean(target.closest("button, a, [role='button']"));
}

function cleanForSpeech(text) {
  return String(text || "")
    .replace(/[*_#`~]/g, "")
    .replace(/\[(.*?)\]\((.*?)\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/* --------------------------------------------------------------------------
   Server + capability status
   -------------------------------------------------------------------------- */
async function checkServer() {
  try {
    const response = await fetch("/api/chat", { headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error("bad status");
    const data = await response.json();
    state.server = {
      configured: Boolean(data.configured),
      serverKey: Boolean(data.server_key),
      model: data.model || null,
      reachable: true,
    };
  } catch {
    state.server = { configured: false, serverKey: false, model: null, reachable: false };
  }
  updateStatusPills();
}

function updateSupport() {
  if (!Recognition) {
    el.callToggle.disabled = true;
    el.callToggleLabel.textContent = "Browser unsupported";
    el.callHint.textContent =
      "This browser cannot recognise speech. Use Chrome, Edge or Safari on a desktop.";
    setAlert(
      "Speech recognition is unavailable here. Chrome, Edge or Safari on desktop works best.",
      true
    );
    return;
  }

  if (typeof speechSynthesis === "undefined") {
    el.callHint.textContent =
      "This browser cannot speak the replies aloud. The transcript will still work.";
  }
}

function updateStatusPills() {
  const speechOk = Boolean(Recognition);
  const voiceOk = typeof speechSynthesis !== "undefined";
  const server = state.server;

  setPill(
    "sttPill",
    "sttPillText",
    speechOk ? "ok" : "bad",
    speechOk ? "Browser speech" : "Speech unsupported"
  );
  setPill(
    "ttsPill",
    "ttsPillText",
    voiceOk ? "ok" : "warn",
    voiceOk ? (pickVoice(state.config.language) ? "Browser voice" : "Default voice") : "Voice unavailable"
  );

  if (server.reachable === null) {
    setPill("llmPill", "llmPillText", "warn", "Checking brain…");
    setPill("brainPill", "brainPillText", "warn", "Checking…");
    return;
  }
  if (!server.reachable) {
    setPill("llmPill", "llmPillText", "bad", "Brain offline");
    setPill("brainPill", "brainPillText", "bad", "Server offline");
    el.footDot.className = "dot bad";
    el.footStatus.textContent = "Cannot reach the server";
    return;
  }

  const serverKey = Boolean(server.serverKey);
  if (serverKey) {
    setPill("llmPill", "llmPillText", "ok", `Gemini · ${shortModel(server.model)}`);
    setPill("brainPill", "brainPillText", "ok", "Site key active");
    el.setupAlert.hidden = true;
    el.footDot.className = "dot ok";
    el.footStatus.textContent = "Ready to call";
    return;
  }

  if (state.key) {
    setPill("llmPill", "llmPillText", "ok", "Gemini · your key");
    setPill("brainPill", "brainPillText", "ok", "Key saved");
    el.setupAlert.hidden = true;
    el.footDot.className = "dot ok";
    el.footStatus.textContent = "Ready to call";
    return;
  }

  setPill("llmPill", "llmPillText", "warn", "Brain needs a key");
  setPill("brainPill", "brainPillText", "warn", "No key yet");
  el.setupAlert.textContent =
    "Add your free Gemini key under Agent setup to switch the brain on. Speech, transcript and history already work.";
  el.setupAlert.hidden = false;
  el.footDot.className = "dot warn";
  el.footStatus.textContent = "AI brain needs a key";
}

function setPill(pillId, textId, kind, text) {
  const pill = el[pillId];
  const label = el[textId];
  if (pill) pill.className = `pill ${kind}`.trim();
  if (label) label.textContent = text;
}

/* --------------------------------------------------------------------------
   Alerts + toasts
   -------------------------------------------------------------------------- */
let alertTimer = 0;

function setAlert(message, isError = false) {
  el.callAlert.textContent = message;
  el.callAlert.classList.toggle("is-error", Boolean(isError));
  el.callAlert.hidden = false;
  if (alertTimer) window.clearTimeout(alertTimer);
  alertTimer = window.setTimeout(() => {
    el.callAlert.hidden = true;
  }, 9000);
}

function clearAlert() {
  if (alertTimer) window.clearTimeout(alertTimer);
  alertTimer = 0;
  el.callAlert.hidden = true;
  el.callAlert.textContent = "";
}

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

/* --------------------------------------------------------------------------
   Config form
   -------------------------------------------------------------------------- */
function applyConfigToForm() {
  const config = state.config;
  el.agentName.value = config.agent_name;
  el.languageSelect.value = config.language;
  el.firstMessage.value = config.first_message;
  el.systemPrompt.value = config.system_prompt;
  updateCounters();
  updateLanguageHint();
  renderIdleMeta();
}

function updateCounters() {
  el.firstMessageCount.textContent = `${el.firstMessage.value.length} / 600`;
  el.systemPromptCount.textContent = `${el.systemPrompt.value.length} / 12000`;
}

function updateLanguageHint() {
  const language = el.languageSelect.value;
  const voice = pickVoice(language);
  el.languageHint.textContent = voice
    ? `${voice.name}${voice.lang ? ` (${voice.lang})` : ""} — provided by your device.`
    : "No matching voice found on this device; the default voice will be used.";
}

function saveConfig(event) {
  event.preventDefault();
  if (state.saving) return;

  const next = {
    agent_name: el.agentName.value.trim(),
    language: el.languageSelect.value,
    first_message: el.firstMessage.value.trim(),
    system_prompt: el.systemPrompt.value.trim(),
  };

  if (!next.agent_name) {
    showToast("Agent name is required.", "error");
    el.agentName.focus();
    return;
  }
  if (!LANGUAGES.some((item) => item.id === next.language)) {
    showToast("Choose a supported language.", "error");
    return;
  }
  if (!next.first_message) {
    showToast("A first message is required.", "error");
    el.firstMessage.focus();
    return;
  }
  if (!next.system_prompt) {
    showToast("The system prompt cannot be empty.", "error");
    el.systemPrompt.focus();
    return;
  }

  state.saving = true;
  el.saveConfig.disabled = true;
  state.config = next;

  if (persistConfig()) {
    el.saveNote.textContent = `Saved ${formatTime()}`;
    showToast("Agent settings saved", "success");
    updateLanguageHint();
    updateStatusPills();
    renderIdleMeta();
  }
  state.saving = false;
  el.saveConfig.disabled = false;
}

function resetConfig() {
  state.config = { ...DEFAULT_CONFIG };
  persistConfig();
  applyConfigToForm();
  updateStatusPills();
  showToast("Settings reset to defaults", "info");
}

/* --------------------------------------------------------------------------
   API key
   -------------------------------------------------------------------------- */
function saveKeyValue() {
  const value = el.apiKey.value.trim();
  if (!value) {
    showToast("Paste a Gemini key first.", "error");
    el.apiKey.focus();
    return;
  }
  if (!looksLikeKey(value)) {
    showToast("That does not look like a Gemini key. Copy the whole AIza… value.", "error");
    el.apiKey.focus();
    return;
  }

  if (!persistKey(value)) return;
  state.key = value;
  el.apiKey.value = "";
  el.apiKey.placeholder = "Key saved — paste a new one to replace it";
  updateStatusPills();
  showToast("Gemini key saved in this browser", "success");
  checkServer();
}

function removeKeyValue() {
  if (!state.key && !el.apiKey.value) {
    showToast("No key is saved in this browser.", "info");
    return;
  }
  persistKey("");
  state.key = "";
  el.apiKey.value = "";
  el.apiKey.placeholder = "AIza…";
  updateStatusPills();
  showToast("Key removed from this browser", "info");
}

function renderIdleMeta() {
  if (state.call) return;
  el.callMeta.textContent = `${state.config.agent_name} · ${languageLabel(state.config.language)}`;
}

/* --------------------------------------------------------------------------
   Voices
   -------------------------------------------------------------------------- */
function refreshVoices() {
  if (typeof speechSynthesis === "undefined") return;
  const voices = speechSynthesis.getVoices();
  if (!voices.length) return;
  state.voicesReady = true;
  updateLanguageHint();
  updateStatusPills();
}

function pickVoice(languageId) {
  if (typeof speechSynthesis === "undefined") return null;
  const voices = speechSynthesis.getVoices();
  if (!voices.length) return null;

  const normalise = (value) => String(value || "").replace("_", "-").toLowerCase();
  const wanted = normalise(languageId);

  return (
    voices.find((voice) => normalise(voice.lang) === wanted) ||
    voices.find((voice) => normalise(voice.lang).startsWith(wanted.split("-")[0])) ||
    voices.find((voice) => voice.default) ||
    voices[0] ||
    null
  );
}

function speakVoicePreview() {
  if (state.call || typeof speechSynthesis === "undefined") return;
  const voice = pickVoice(el.languageSelect.value);
  const sample = el.languageSelect.value.startsWith("hi")
    ? "नमस्ते, मैं आपकी मदद के लिए तैयार हूँ।"
    : "Hi, this is how I sound on a call.";
  const utterance = new SpeechSynthesisUtterance(sample);
  if (voice) {
    utterance.voice = voice;
    utterance.lang = voice.lang;
  }
  speechSynthesis.cancel();
  speechSynthesis.speak(utterance);
}

/* --------------------------------------------------------------------------
   Call UI
   -------------------------------------------------------------------------- */
function renderStatus() {
  let status = "idle";
  if (!state.call) {
    status = "idle";
  } else if (state.busy) {
    status = "thinking";
  } else if (state.speaking) {
    status = "speaking";
  } else {
    status = "listening";
  }

  const labels = {
    idle: "Ready to call",
    listening: "Listening",
    thinking: "Thinking",
    speaking: "Speaking",
  };
  el.callState.textContent = labels[status];
  el.orbStage.dataset.state = status;
}

function startTimer() {
  stopTimer();
  state.startedAt = Date.now();
  state.elapsed = 0;
  el.callTimer.textContent = "00:00";
  state.timer = window.setInterval(() => {
    state.elapsed = (Date.now() - state.startedAt) / 1000;
    el.callTimer.textContent = formatClock(state.elapsed);
  }, 500);
}

function stopTimer() {
  if (state.timer) window.clearInterval(state.timer);
  state.timer = 0;
}

function startLevelLoop() {
  if (state.levelRaf) return;
  const tick = () => {
    if (state.analyser) {
      const data = new Uint8Array(state.analyser.fftSize);
      state.analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i += 1) {
        const value = (data[i] - 128) / 128;
        sum += value * value;
      }
      const rms = Math.sqrt(sum / data.length);
      state.level = Math.min(1, Math.max(state.level * 0.8, rms * 4));
    } else {
      state.level *= 0.9;
    }
    el.levelBar.style.transform = `scaleX(${state.level.toFixed(3)})`;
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

/* --------------------------------------------------------------------------
   Microphone (permission + level meter only)
   -------------------------------------------------------------------------- */
async function requestMic() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error("This browser does not support microphone capture.");
  }

  const stream = await new Promise((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error("Microphone permission timed out."), { name: "TimeoutError" }));
    }, 12000);

    navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    }).then(
      (result) => {
        if (settled) {
          result.getTracks().forEach((track) => track.stop());
          return;
        }
        settled = true;
        window.clearTimeout(timer);
        resolve(result);
      },
      (error) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        reject(error);
      }
    );
  });

  state.micStream = stream;

  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (AudioContextClass) {
    try {
      const ctx = new AudioContextClass();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      state.audioCtx = ctx;
      state.analyser = analyser;
    } catch {
      state.audioCtx = null;
      state.analyser = null;
    }
  }
}

function teardownMic() {
  stopLevelLoop();
  if (state.micStream) {
    try {
      state.micStream.getTracks().forEach((track) => track.stop());
    } catch {
      /* ignore */
    }
  }
  state.micStream = null;
  state.analyser = null;
  if (state.audioCtx) {
    try {
      state.audioCtx.close();
    } catch {
      /* ignore */
    }
  }
  state.audioCtx = null;
}

function micErrorMessage(error) {
  const name = error && error.name;
  if (name === "TimeoutError") {
    return "Microphone access was not granted. Allow it in the site settings and try again.";
  }
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone permission was blocked. Allow the microphone for this site and try again.";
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
   Speech synthesis
   -------------------------------------------------------------------------- */
let speechToken = 0;

function speak(text, onDone) {
  const clean = cleanForSpeech(text);
  if (typeof speechSynthesis === "undefined" || !clean) {
    onDone?.();
    return;
  }

  const token = ++speechToken;
  speechSynthesis.cancel();

  const utterance = new SpeechSynthesisUtterance(clean);
  const voice = pickVoice(state.config.language);
  if (voice) {
    utterance.voice = voice;
    utterance.lang = voice.lang;
  } else {
    utterance.lang = state.config.language;
  }
  utterance.rate = 1;
  utterance.pitch = 1;
  utterance.volume = 1;

  state.speaking = true;
  renderStatus();

  let keepAlive = 0;
  const finish = () => {
    if (token !== speechToken) return;
    state.speaking = false;
    if (keepAlive) window.clearInterval(keepAlive);
    renderStatus();
    onDone?.();
  };

  utterance.onend = finish;
  utterance.onerror = finish;

  keepAlive = window.setInterval(() => {
    if (token === speechToken && speechSynthesis.speaking) speechSynthesis.resume();
  }, 10000);

  try {
    speechSynthesis.speak(utterance);
  } catch {
    finish();
  }
}

function stopSpeaking() {
  speechToken += 1;
  state.speaking = false;
  if (typeof speechSynthesis !== "undefined") {
    try {
      speechSynthesis.cancel();
    } catch {
      /* ignore */
    }
  }
}

/* --------------------------------------------------------------------------
   Speech recognition
   -------------------------------------------------------------------------- */
function buildRecognition() {
  const recognition = new Recognition();
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;
  recognition.lang = state.config.language;

  recognition.onstart = () => {
    state.listening = true;
    renderStatus();
  };

  recognition.onend = () => {
    state.listening = false;
    renderStatus();
    if (state.call && state.wantListen && !state.busy && !state.speaking) {
      window.setTimeout(() => {
        if (state.call && state.wantListen && !state.busy && !state.speaking) startListening();
      }, 300);
    }
  };

  recognition.onerror = (event) => {
    state.listening = false;
    const reason = event && event.error;

    if (reason === "aborted" || reason === "no-speech") return;

    if (reason === "not-allowed" || reason === "service-not-allowed") {
      setAlert("Microphone or speech recognition permission was denied.", true);
      endCall();
      return;
    }
    if (reason === "audio-capture") {
      setAlert("No microphone is available.", true);
      endCall();
      return;
    }
    if (reason === "network") {
      setAlert("The browser's speech service is unreachable. Check your connection.", true);
      return;
    }
    setAlert("Speech recognition stopped. Tap End call and start again.", true);
  };

  recognition.onresult = (event) => {
    if (!state.call || state.busy || state.speaking) return;

    let finalText = "";
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i];
      if (result.isFinal) finalText += result[0].transcript;
    }

    const text = finalText.replace(/\s+/g, " ").trim();
    if (text) handleUserTurn(text);
  };

  return recognition;
}

function startListening() {
  if (!state.call || state.busy || state.speaking || !state.recognition) return;
  state.wantListen = true;
  if (state.listening) return;
  try {
    state.recognition.start();
  } catch {
    /* already started */
  }
}

function stopListening() {
  state.wantListen = false;
  state.listening = false;
  if (!state.recognition) return;
  try {
    state.recognition.abort();
  } catch {
    /* ignore */
  }
}

/* --------------------------------------------------------------------------
   Call lifecycle
   -------------------------------------------------------------------------- */
async function startCall() {
  if (state.call) return;

  if (!Recognition) {
    setAlert("This browser cannot recognise speech. Chrome, Edge or Safari works best.", true);
    return;
  }
  if (state.server.reachable === false) {
    showToast("The server is unreachable. Check the deployment.", "error");
  }

  if (!hasBrainKey()) {
    setAlert("Add your free Gemini key under Agent setup first — it takes about a minute.", true);
    document.getElementById("agent").scrollIntoView({ behavior: "smooth", block: "start" });
    window.setTimeout(() => el.apiKey.focus(), 400);
    return;
  }

  clearAlert();
  clearTranscript();
  state.busy = false;
  state.speaking = false;
  el.callMeta.textContent = `${state.config.agent_name} · ${languageLabel(state.config.language)}`;
  el.callToggle.disabled = true;
  el.callToggleLabel.textContent = "Connecting…";
  el.callHint.textContent = "Allow the microphone when your browser asks.";

  try {
    await requestMic();
  } catch (error) {
    el.callToggle.disabled = false;
    el.callToggleLabel.textContent = "Start call";
    setAlert(micErrorMessage(error), true);
    return;
  }

  if (state.call) {
    teardownMic();
    return;
  }

  const nextId = state.calls.reduce((max, item) => Math.max(max, Number(item.id) || 0), 0) + 1;
  state.call = {
    id: nextId,
    agent_name: state.config.agent_name,
    language: state.config.language,
    started_at: new Date().toISOString(),
    duration_seconds: 0,
    status: "in_progress",
    turn_count: 0,
    messages: [],
  };
  state.recognition = buildRecognition();

  el.callToggle.disabled = false;
  el.callToggle.classList.add("is-active");
  el.callToggleLabel.textContent = "End call";
  el.liveBadge.hidden = false;
  el.transcriptEmpty.hidden = true;
  el.callHint.textContent =
    "Speak after the greeting. Your browser handles the listening and the voice.";
  startTimer();
  startLevelLoop();

  addMessage("assistant", state.config.first_message);

  speak(state.config.first_message, () => {
    if (state.call) startListening();
  });
}

function endCall() {
  if (!state.call) return;

  const call = state.call;
  stopListening();
  stopSpeaking();
  stopTimer();
  teardownMic();

  state.elapsed = state.startedAt ? (Date.now() - state.startedAt) / 1000 : 0;
  call.duration_seconds = Math.max(1, Math.round(state.elapsed));
  call.turn_count = call.messages.filter((message) => message.role === "user").length;
  call.status = state.busy ? "interrupted" : "completed";

  if (call.messages.length) {
    state.calls.unshift(call);
    state.calls = state.calls.slice(0, MAX_CALLS);
    persistCalls();
  }

  state.call = null;
  state.recognition = null;
  state.busy = false;
  state.speaking = false;
  state.wantListen = false;

  el.callToggle.disabled = false;
  el.callToggle.classList.remove("is-active");
  el.callToggleLabel.textContent = "Start call";
  el.liveBadge.hidden = true;
  el.callTimer.textContent = formatClock(call.duration_seconds);
  el.callHint.textContent =
    "Chrome or Edge on desktop works best. Allow the microphone when prompted.";
  renderIdleMeta();
  renderStatus();
  renderCalls();

  showToast(`Call ended · ${formatDuration(call.duration_seconds)}`, "info");
}

/* --------------------------------------------------------------------------
   Conversation
   -------------------------------------------------------------------------- */
async function handleUserTurn(text) {
  if (!state.call || state.busy) return;

  stopListening();
  state.busy = true;
  renderStatus();
  addMessage("user", text);

  const call = state.call;
  const body = {
    agent_name: call.agent_name,
    language: call.language,
    system_prompt: state.config.system_prompt,
    messages: call.messages.map((message) => ({ role: message.role, text: message.text })),
  };
  if (state.key) body.api_key = state.key;

  let reply = "";
  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.message || "The assistant is unavailable right now.");
    }
    reply = String(data.reply || "").trim();
    if (!reply) throw new Error("The assistant returned an empty reply.");
  } catch (error) {
    if (state.call !== call) return;
    state.busy = false;
    setAlert(error.message || "Could not reach the assistant.", true);
    showToast("Reply failed. Check the AI configuration.", "error");
    startListening();
    return;
  }

  if (state.call !== call) return;

  addMessage("assistant", reply);
  state.busy = false;
  speak(reply, () => {
    if (state.call === call) startListening();
  });
}

/* --------------------------------------------------------------------------
   Transcript UI
   -------------------------------------------------------------------------- */
function makeBubble(role, text, options = {}) {
  const { at = null, who = null } = options;
  const bubble = document.createElement("div");
  bubble.className = `bubble ${role === "user" ? "user" : "agent"}`;

  const label = document.createElement("span");
  label.className = "bubble-who";
  label.textContent = who || (role === "user" ? "You" : state.config.agent_name || "Agent");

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

function addMessage(role, text) {
  if (!state.call) return;
  const message = { role, text, created_at: new Date().toISOString() };
  state.call.messages.push(message);

  const bubble = makeBubble(role, text, { at: message.created_at });
  el.transcript.append(bubble);
  el.transcriptEmpty.hidden = true;
  el.transcript.scrollTop = el.transcript.scrollHeight;
}

function clearTranscript() {
  for (const node of el.transcript.querySelectorAll(".bubble")) node.remove();
  el.transcriptEmpty.hidden = false;
}

function copyTranscript() {
  const bubbles = Array.from(el.transcript.querySelectorAll(".bubble"));
  if (!bubbles.length) {
    showToast("There is nothing to copy yet.", "info");
    return;
  }
  const text = bubbles
    .map((bubble) => {
      const who = bubble.querySelector(".bubble-who");
      const body = bubble.querySelector("p");
      return `${who ? who.textContent : ""}: ${body ? body.textContent : ""}`;
    })
    .join("\n");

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
   History
   -------------------------------------------------------------------------- */
function computeStats() {
  const calls = state.calls;
  const totalSeconds = calls.reduce((sum, call) => sum + (Number(call.duration_seconds) || 0), 0);
  const today = new Date().toDateString();
  return {
    total_calls: calls.length,
    total_seconds: totalSeconds,
    avg_seconds: calls.length ? totalSeconds / calls.length : 0,
    total_minutes: totalSeconds / 60,
    calls_today: calls.filter((call) => new Date(call.started_at).toDateString() === today).length,
  };
}

function renderStats() {
  const stats = computeStats();
  el.statCalls.textContent = String(stats.total_calls);
  el.statMinutes.textContent = `${stats.total_minutes.toFixed(1)} min`;
  el.statAvg.textContent = formatDuration(stats.avg_seconds);
  el.statToday.textContent = String(stats.calls_today);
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
  renderStats();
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
    const messages = call.messages.length;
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

    row.append(callCell, agentCell, startedCell, durationCell, turnsCell, statusCell, actionsCell);
    fragment.append(row);
  }

  body.append(fragment);
}

function deleteCall(id) {
  if (!window.confirm(`Delete call #${id}? This cannot be undone.`)) return;
  state.calls = state.calls.filter((call) => Number(call.id) !== Number(id));
  persistCalls();
  if (state.drawerCallId === id) closeDrawer();
  renderCalls();
  showToast(`Call #${id} deleted`, "success");
}

function clearAllCalls() {
  if (!state.calls.length) {
    showToast("There are no calls to delete.", "info");
    return;
  }
  if (!window.confirm(`Delete all ${state.calls.length} calls? This cannot be undone.`)) return;
  state.calls = [];
  persistCalls();
  closeDrawer();
  renderCalls();
  showToast("Call history cleared", "success");
}

/* --------------------------------------------------------------------------
   Drawer
   -------------------------------------------------------------------------- */
function openDrawer(id) {
  const call = state.calls.find((item) => Number(item.id) === Number(id));
  if (!call) {
    showToast("That call is no longer in this browser.", "error");
    return;
  }

  state.drawerCallId = call.id;
  el.drawerTitle.textContent = `Call #${call.id}`;
  el.drawerMeta.textContent = [
    call.agent_name,
    languageLabel(call.language),
    formatDate(call.started_at),
    formatDuration(call.duration_seconds),
    `${call.turn_count || 0} turns`,
    statusLabel(call.status),
  ]
    .filter(Boolean)
    .join(" · ");

  const container = el.drawerTranscript;
  container.replaceChildren();

  const messages = call.messages || [];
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
   Keyboard shortcut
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
  if (state.call) endCall();
  else startCall().catch((err) => showToast(err.message || "Could not start the call.", "error"));
}
