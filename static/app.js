import { createMascot } from "/static/mascot.js";
import { createRoll } from "/static/roll.js";
import { createVoice } from "/static/voice.js";

const $ = (s) => document.querySelector(s);
const PAGE = 10;
const ENGINE = "gemini";
const mascot = createMascot($("#mascotMount"));
const roll = createRoll($("#rollMount"));
const state = { recording: false, ws: null, ctx: null, stream: null, node: null, started: 0, timer: null, offset: 0, editingId: null };

// ---------- helpers ----------
const fmtDur = (ms) => { const s = Math.round(ms / 1000); return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };
const tag = (lang) => `<span class="tag ${lang}">${{ hi: "Hindi", en: "English", mixed: "Hi+En", other: "Other", unknown: "?" }[lang] || lang}</span>`;
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const status = (msg) => { $("#status").textContent = msg; };

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { "Content-Type": "application/json" }, ...opts });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || res.statusText);
  return res.status === 204 ? null : res.json();
}

// ---------- text to speech (browser Web Speech API) ----------
// A generation counter makes cancel() safe: events from cancelled utterances are ignored.
let pending = 0;
let gen = 0;
let speakingSince = 0;
function cancelSpeech() {
  if (!("speechSynthesis" in window)) return;
  gen += 1;
  const was = pending > 0;
  pending = 0;
  speakingSince = 0;
  speechSynthesis.cancel();
  if (was) onSpeechDrain();
}
/**
 * auto: Bolt-initiated speech (fillers, call replies) respects the mute toggle;
 * user-initiated read-aloud (🔊 in history) always plays.
 */
function speak(text, { queue = false, auto = false } = {}) {
  if (!("speechSynthesis" in window)) return;
  if (auto && voice.muted) return;
  if (state.recording && !call.active) return; // never talk into an open dictation mic
  if (!queue) cancelSpeech();
  // Split by script so Hindi is read by a Hindi voice and English by an English one.
  const parts = [];
  for (const p of text.match(/[\u0900-\u097F][\u0900-\u097F\s,.!?।]*|[^\u0900-\u097F]+/g) || [text]) {
    // punctuation-only pieces ("…") are glued to the previous piece instead of spoken alone
    if (/[\p{L}\p{N}]/u.test(p)) parts.push(p);
    else if (parts.length) parts[parts.length - 1] += p;
  }
  const voices = speechSynthesis.getVoices();
  const pickVoice = (code) => voices.find((v) => v.lang.replace("_", "-").startsWith(code));
  const g = gen;
  for (const p of parts) {
    const u = new SpeechSynthesisUtterance(p);
    const hindi = /[\u0900-\u097F]/.test(p);
    u.lang = hindi ? "hi-IN" : "en-IN";
    u.voice = (hindi ? pickVoice("hi") : pickVoice("en-IN") || pickVoice("en")) || null;
    u.pitch = 1.25; // a little brighter: Bolt is a small robot
    u.rate = 1.06;
    pending += 1;
    u.onstart = () => {
      if (g !== gen) return;
      if (!speakingSince) { speakingSince = performance.now(); onSpeechStart(); }
      mascot.setState("speaking");
    };
    u.onboundary = () => { if (g === gen) mascot.onWord(); };
    const done = () => {
      if (g !== gen) return;
      pending = Math.max(0, pending - 1);
      if (pending === 0) { speakingSince = 0; onSpeechDrain(); }
    };
    u.onend = done;
    u.onerror = done;
    speechSynthesis.speak(u);
  }
}

const voice = createVoice({ mascot, say: (t, o = {}) => speak(t, { ...o, auto: true }), isRecording: () => state.recording });
let lastLang = null;

function renderMute() {
  $("#mute").textContent = voice.muted ? "🔇" : "🔊";
  $("#mute").title = voice.muted ? "Robot voice off" : "Robot voice on";
}
$("#mute").onclick = () => { voice.setMuted(!voice.muted); renderMute(); };
renderMute();

// ---------- call mode: live, turn-taking conversation ----------
// Half-duplex: while Bolt talks, the mic sends silence so Bolt never transcribes itself.
// The user can still barge in (loud speech over Bolt, tapping Bolt, or Space).
const call = {
  active: false, awaiting: false, gotReply: false, turn: 0, gated: false,
  timers: [], leakMax: 0, overSince: 0, lastFillerAt: 0, ungateTimer: null,
  preroll: [], // the last ~0.8 s of real mic audio while gated, replayed on barge-in
};
const PREROLL_FRAMES = 8; // 8 x 100 ms
const PRESTART_FRAMES = 50; // keep up to 5 s of speech captured before the server is ready
let prestart = null; // frames captured before "ready"; null once streaming

function setGate(on) {
  clearTimeout(call.ungateTimer);
  if (on && !call.gated) { call.preroll = []; call.env = 0; }
  call.gated = on;
  $("#mascotMount").classList.toggle("is-talking", on);
}

function onSpeechStart() {
  if (!call.active) return;
  setGate(true);
  call.leakMax = 0;
  call.overSince = 0;
}

function onSpeechDrain() {
  if (call.active) {
    // short tail so the end of Bolt's own voice isn't picked up
    call.ungateTimer = setTimeout(() => setGate(false), 250);
    mascot.setState(call.awaiting ? "processing" : "listening");
    if (!call.awaiting) status("Listening… (tap Bolt or press Space to interrupt him)");
  } else if (!state.recording) mascot.setState("idle");
}

function clearFillers() {
  call.timers.forEach(clearTimeout);
  call.timers = [];
}

function scheduleFillers(text, lang) {
  clearFillers();
  const now = performance.now();
  if (now - call.lastFillerAt < 3000) return; // don't stack fillers on quick follow-ups
  const still = () => call.active && call.awaiting && !call.gotReply;
  call.timers.push(setTimeout(() => {
    if (!still()) return;
    call.lastFillerAt = performance.now();
    speak(voice.fillerLine(text, lang), { queue: true, auto: true });
  }, 300));
  for (const at of [4000, 9000]) {
    call.timers.push(setTimeout(() => { if (still()) speak(voice.waitLine(lang), { queue: true, auto: true }); }, at));
  }
}

function interrupt(reason) {
  if (!call.active || !call.gated) return;
  clearFillers();
  call.awaiting = false;
  cancelSpeech();
  setGate(false);
  if (state.ws?.readyState === 1) {
    state.ws.send(JSON.stringify({ type: "interrupt" }));
    // the words that triggered the barge-in were muted; send them now so they aren't lost
    for (const f of call.preroll) state.ws.send(f);
  }
  call.preroll = [];
  mascot.setState("listening");
  status(reason === "voice" ? "Go ahead, I'm listening…" : "Okay, I'll stop. Go ahead…");
}

/** Barge-in: the user talks over Bolt. Calibrate to Bolt's own echo for the first 500 ms. */
function bargeCheck(level) {
  const now = performance.now();
  // Level messages arrive every ~3 ms and dip between syllables, so follow a peak
  // envelope that decays over ~150 ms instead of the raw value.
  const dt = now - (call.envAt || now);
  call.envAt = now;
  call.env = Math.max(level, (call.env || 0) * Math.exp(-dt / 150));
  if (!speakingSince || now - speakingSince < 500) { call.leakMax = Math.max(call.leakMax, call.env); return; }
  const threshold = Math.max(0.35, call.leakMax * 2.2);
  if (call.env > threshold) {
    if (!call.overSince) call.overSince = now;
    else if (now - call.overSince > 220) interrupt("voice");
  } else call.overSince = 0;
}

$("#mascotMount").addEventListener("pointerup", () => interrupt("tap"));
window.addEventListener("keydown", (e) => {
  if (e.code === "Space" && call.gated && !e.target.closest("input, textarea, select, button")) {
    e.preventDefault();
    interrupt("key");
  }
});

// ---------- mode toggle ----------
state.mode = localStorage.getItem("bolt-mode") || "call";
function renderMode() {
  document.querySelectorAll("#modeToggle [data-mode]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === state.mode)));
  if (!state.recording) setRecording(false);
}
$("#modeToggle").onclick = (e) => {
  const b = e.target.closest("[data-mode]");
  if (!b || state.recording) return;
  state.mode = b.dataset.mode;
  localStorage.setItem("bolt-mode", state.mode);
  renderMode();
};

// ---------- live session (dictation or call) ----------
async function start() {
  cancelSpeech();
  voice.unlock();
  lastLang = null;
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch {
    mascot.setState("error");
    return status("Microphone permission denied.");
  }
  $("#record").disabled = true;
  status("Connecting…");
  const isCall = state.mode === "call";
  Object.assign(call, { active: isCall, awaiting: false, gotReply: false, turn: 0, lastFillerAt: 0 });
  setGate(false);
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws/transcribe?engine=${ENGINE}&mode=${state.mode}`);
  ws.binaryType = "arraybuffer";
  state.ws = ws;
  prestart = [];

  ws.onmessage = async (ev) => {
    const m = JSON.parse(ev.data);
    switch (m.type) {
      case "ready":
        for (const f of prestart || []) ws.send(f);
        prestart = null;
        roll.clear();
        mascot.setState("listening"); // only once the server is ready AND the mic worklet runs
        voice.ready();
        status(isCall ? "You're on a call with Bolt. Say hi!" : "Listening…");
        break;
      case "interim":
        roll.setInterim(m.text);
        mascot.onWord();
        break;
      case "final":
        roll.addFinal(m.text, m.language, "user");
        mascot.onWord();
        lastLang = m.language;
        if (isCall) {
          call.awaiting = true;
          call.gotReply = false;
          if (!call.gated) mascot.setState("processing");
          scheduleFillers(m.text, m.language);
        } else voice.backchannel(); // soft non-verbal "mm-hmm" in dictation
        break;
      case "reply_start":
        call.turn = m.turn;
        call.gotReply = false;
        break;
      case "reply":
        if (m.turn !== call.turn) break; // a reply the user already talked over
        if (!call.gotReply) { call.gotReply = true; clearFillers(); }
        roll.addFinal(m.text, m.language, "bolt");
        speak(m.text, { queue: true, auto: true });
        break;
      case "reply_end":
        if (m.turn === call.turn) {
          call.awaiting = false;
          if (pending === 0) onSpeechDrain();
        }
        break;
      case "reply_error":
        clearFillers();
        call.awaiting = false;
        roll.addFinal(m.message, "en", "bolt");
        speak(m.message, { queue: true, auto: true });
        if (pending === 0) onSpeechDrain();
        break;
      case "error":
        mascot.setState("error");
        voice.error();
        status("⚠️ " + m.message);
        break;
      case "saved":
        if (m.transcript) {
          mascot.setState("saved");
          if (isCall) voice.savedChime(); else voice.saved(m.transcript);
          status(`Saved as “${m.transcript.title}”.`);
        } else {
          mascot.setState("idle");
          status("Nothing was heard, so nothing was saved.");
        }
        loadList();
        break;
    }
  };
  ws.onclose = () => {
    prestart = null;
    if (state.recording || state.ctx) { stopAudio(); mascot.setState("idle"); }
    endCall();
    setRecording(false);
  };
  ws.onerror = () => { mascot.setState("error"); status("Connection error."); };
  // Start capturing right away (handlers are attached, so "ready" can't be missed);
  // frames are held in `prestart` until the server is ready, so first words aren't lost.
  startAudio().catch(() => status("Could not open the microphone."));
}

async function startAudio() {
  const ctx = new AudioContext();
  await ctx.audioWorklet.addModule("/static/pcm-worklet.js");
  const src = ctx.createMediaStreamSource(state.stream);
  const node = new AudioWorkletNode(ctx, "pcm-worklet");
  node.port.onmessage = (e) => {
    if (e.data instanceof ArrayBuffer) {
      if (prestart) {
        prestart.push(e.data);
        if (prestart.length > PRESTART_FRAMES) prestart.shift();
        return;
      }
      if (state.ws?.readyState !== 1) return;
      if (call.gated) {
        // While Bolt talks, keep the stream alive with silence instead of his own echo.
        call.preroll.push(e.data);
        if (call.preroll.length > PREROLL_FRAMES) call.preroll.shift();
        state.ws.send(new ArrayBuffer(e.data.byteLength));
      } else state.ws.send(e.data);
      return;
    }
    const level = Math.min(1, e.data.level * 2.5);
    call.lastLevel = level;
    if (call.gated) bargeCheck(level);
    else mascot.setLevel(level);
  };
  src.connect(node);
  Object.assign(state, { ctx, node });
  setRecording(true);
}

function stopAudio() {
  state.node?.disconnect();
  state.ctx?.close();
  state.stream?.getTracks().forEach((t) => t.stop());
  Object.assign(state, { ctx: null, node: null, stream: null });
  mascot.setLevel(0);
}

function endCall() {
  if (!call.active) return;
  clearFillers();
  Object.assign(call, { active: false, awaiting: false });
  cancelSpeech();
  setGate(false);
}

function stop() {
  const wasCall = call.active;
  endCall();
  stopAudio();
  setRecording(false);
  mascot.setState("processing");
  if (!wasCall) voice.thinking(lastLang);
  status(wasCall ? "Ending the call…" : "Finishing up…");
  if (state.ws?.readyState === 1) state.ws.send(JSON.stringify({ type: "stop" }));
}

function setRecording(on) {
  state.recording = on;
  const b = $("#record");
  const isCall = state.mode === "call";
  b.disabled = false;
  b.classList.toggle("is-recording", on);
  clearInterval(state.timer);
  if (on) {
    state.started = Date.now();
    const tick = () => (b.textContent = `${isCall ? "■ End call" : "■ Stop"} · ${fmtDur(Date.now() - state.started)}`);
    tick();
    state.timer = setInterval(tick, 250);
  } else b.textContent = isCall ? "📞 Start call" : "● Dictate";
  $("#modeToggle").classList.toggle("is-locked", on);
}

$("#record").onclick = () => (state.recording ? stop() : start());
renderMode();

// ---------- history (CRUD) ----------
let items = [];
async function loadList() {
  const params = new URLSearchParams({ limit: PAGE, offset: state.offset });
  if ($("#search").value.trim()) params.set("q", $("#search").value.trim());
  if ($("#langFilter").value) params.set("language", $("#langFilter").value);
  const page = await api(`/api/transcripts?${params}`);
  items = page.items;
  const list = $("#list");
  list.innerHTML = items.length ? "" : `<li class="empty">No transcripts yet. Tap Start and say something!</li>`;
  for (const t of items) {
    const li = $("#itemTpl").content.firstElementChild.cloneNode(true);
    li.dataset.id = t.id;
    li.querySelector(".item-title").innerHTML = esc(t.title) + tag(t.language);
    li.querySelector(".item-meta").textContent = `${new Date(t.created_at).toLocaleString()} · ${t.source}${t.duration_ms ? " · " + fmtDur(t.duration_ms) : ""}`;
    li.querySelector(".item-text").textContent = t.text;
    li.querySelector('[data-act="export"]').href = `/api/transcripts/${t.id}/export.txt`;
    list.appendChild(li);
  }
  $("#pageInfo").textContent = page.total ? `${state.offset + 1}–${state.offset + items.length} of ${page.total}` : "";
  $("#prev").disabled = state.offset === 0;
  $("#next").disabled = state.offset + items.length >= page.total;
}

$("#list").onclick = async (e) => {
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  const id = Number(btn.closest(".item").dataset.id);
  const t = items.find((x) => x.id === id);
  if (btn.dataset.act === "show") {
    if (state.recording) return;
    roll.load(await api(`/api/transcripts/${id}`));
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  if (btn.dataset.act === "speak") speak(t.text);
  if (btn.dataset.act === "edit") openEditor(id);
  if (btn.dataset.act === "delete" && confirm(`Delete “${t.title}”?`)) { await api(`/api/transcripts/${id}`, { method: "DELETE" }); loadList(); }
};

async function openEditor(id) {
  state.editingId = id;
  const t = id ? await api(`/api/transcripts/${id}`) : { title: "", text: "" };
  $("#editorHeading").textContent = id ? "Edit transcript" : "New transcript";
  $("#edTitle").value = t.title;
  $("#edText").value = t.text;
  $("#editor").showModal();
}

$("#editor").addEventListener("close", async () => {
  if ($("#editor").returnValue !== "save") return;
  const body = { title: $("#edTitle").value.trim() || null, text: $("#edText").value.trim() };
  try {
    if (state.editingId) await api(`/api/transcripts/${state.editingId}`, { method: "PATCH", body: JSON.stringify(body) });
    else await api("/api/transcripts", { method: "POST", body: JSON.stringify(body) });
    loadList();
  } catch (err) { alert("Save failed: " + err.message); }
});
$("#edSpeak").onclick = () => speak($("#edText").value);
$("#new").onclick = () => openEditor(null);

let debounce;
$("#search").oninput = () => { clearTimeout(debounce); debounce = setTimeout(() => { state.offset = 0; loadList(); }, 250); };
$("#langFilter").onchange = () => { state.offset = 0; loadList(); };
$("#prev").onclick = () => { state.offset = Math.max(0, state.offset - PAGE); loadList(); };
$("#next").onclick = () => { state.offset += PAGE; loadList(); };

// Call mode needs the chat model on the server; fall back to dictation without it.
api("/api/features").then((f) => {
  if (!f.call) {
    document.querySelector('#modeToggle [data-mode="call"]').disabled = true;
    if (state.mode === "call") { state.mode = "dictate"; renderMode(); }
  }
});
// Gemini is the only engine in the UI; fail loudly if the server has no key.
api("/api/engines").then((engines) => {
  if (!engines.find((e) => e.name === ENGINE && e.available)) {
    $("#record").disabled = true;
    status("Gemini is not configured on the server.");
  }
});
window.speechSynthesis?.getVoices();
// ?debug=1 exposes the widgets for manual/automated checks.
if (new URLSearchParams(location.search).has("debug")) window.bolt = { mascot, roll, voice, call, speak, interrupt, state, get pending() { return pending; } };
window.addEventListener("beforeunload", () => { mascot.destroy(); roll.destroy(); });
loadList();
