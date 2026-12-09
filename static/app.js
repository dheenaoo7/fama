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

// ---------- text to speech (browser Web Speech API), mascot reacts to real events ----------
let pendingUtterances = 0;
function cancelSpeech() {
  if (!("speechSynthesis" in window)) return;
  const was = pendingUtterances > 0 || speechSynthesis.speaking;
  pendingUtterances = 0;
  speechSynthesis.cancel();
  if (was && !state.recording) mascot.setState("idle");
}
function speak(text, { queue = false } = {}) {
  if (!("speechSynthesis" in window)) return alert("Text-to-speech is not supported in this browser.");
  if (state.recording) return;
  if (!queue) cancelSpeech();
  // Split by script so Hindi is read by a Hindi voice and English by an English one.
  const parts = (text.match(/[\u0900-\u097F][\u0900-\u097F\s,.!?।]*|[^\u0900-\u097F]+/g) || [text]).filter((p) => p.trim());
  const voices = speechSynthesis.getVoices();
  const pick = (code) => voices.find((v) => v.lang.replace("_", "-").startsWith(code));
  for (const p of parts) {
    const u = new SpeechSynthesisUtterance(p);
    const hindi = /[\u0900-\u097F]/.test(p);
    u.lang = hindi ? "hi-IN" : "en-IN";
    u.voice = (hindi ? pick("hi") : pick("en-IN") || pick("en")) || null;
    u.pitch = 1.25; // a little brighter: Bolt is a small robot
    u.rate = 1.04;
    pendingUtterances += 1;
    u.onstart = () => mascot.setState("speaking");
    u.onboundary = () => mascot.onWord();
    const done = () => {
      pendingUtterances = Math.max(0, pendingUtterances - 1);
      if (pendingUtterances === 0 && !state.recording) mascot.setState("idle");
    };
    u.onend = done;
    u.onerror = done;
    speechSynthesis.speak(u);
  }
}

const voice = createVoice({ mascot, say: speak, isRecording: () => state.recording });
let lastLang = null;

function renderMute() {
  $("#mute").textContent = voice.muted ? "🔇" : "🔊";
  $("#mute").title = voice.muted ? "Robot sounds off" : "Robot sounds on";
}
$("#mute").onclick = () => { voice.setMuted(!voice.muted); renderMute(); };
renderMute();

// ---------- live recording ----------
async function start() {
  cancelSpeech();
  voice.unlock();
  lastLang = null;
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch {
    mascot.setState("error");
    return status("Microphone permission denied.");
  }
  $("#record").disabled = true;
  status("Connecting…");
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws/transcribe?engine=${ENGINE}`);
  ws.binaryType = "arraybuffer";
  state.ws = ws;

  ws.onmessage = async (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === "ready") {
      await startAudio();
      roll.clear();
      mascot.setState("listening"); // only once the server is ready AND the mic worklet runs
      voice.ready();
      status("Listening…");
    } else if (m.type === "interim") { roll.setInterim(m.text); mascot.onWord(); }
    else if (m.type === "final") {
      roll.addFinal(m.text, m.language);
      mascot.onWord();
      lastLang = m.language;
      voice.backchannel(); // soft non-verbal "mm-hmm" when the speaker pauses
    }
    else if (m.type === "error") { mascot.setState("error"); voice.error(); status("⚠️ " + m.message); }
    else if (m.type === "saved") {
      if (m.transcript) {
        mascot.setState("saved");
        voice.saved(m.transcript);
        status(`Saved as “${m.transcript.title}”.`);
      }
      else { mascot.setState("idle"); status("Nothing was heard, so nothing was saved."); }
      loadList();
    }
  };
  ws.onclose = () => {
    if (state.recording) { stopAudio(); mascot.setState("idle"); }
    setRecording(false);
  };
  ws.onerror = () => { mascot.setState("error"); status("Connection error."); };
}

async function startAudio() {
  const ctx = new AudioContext();
  await ctx.audioWorklet.addModule("/static/pcm-worklet.js");
  const src = ctx.createMediaStreamSource(state.stream);
  const node = new AudioWorkletNode(ctx, "pcm-worklet");
  node.port.onmessage = (e) => {
    if (e.data instanceof ArrayBuffer) { if (state.ws?.readyState === 1) state.ws.send(e.data); }
    else mascot.setLevel(Math.min(1, e.data.level * 2.5));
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

function stop() {
  stopAudio();
  setRecording(false);
  mascot.setState("processing");
  voice.thinking(lastLang);
  status("Finishing up…");
  if (state.ws?.readyState === 1) state.ws.send(JSON.stringify({ type: "stop" }));
}

function setRecording(on) {
  state.recording = on;
  const b = $("#record");
  b.disabled = false;
  b.classList.toggle("is-recording", on);
  clearInterval(state.timer);
  if (on) {
    state.started = Date.now();
    const tick = () => (b.textContent = `■ Stop · ${fmtDur(Date.now() - state.started)}`);
    tick();
    state.timer = setInterval(tick, 250);
  } else b.textContent = "● Start";
}

$("#record").onclick = () => (state.recording ? stop() : start());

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

// Gemini is the only engine in the UI; fail loudly if the server has no key.
api("/api/engines").then((engines) => {
  if (!engines.find((e) => e.name === ENGINE && e.available)) {
    $("#record").disabled = true;
    status("Gemini is not configured on the server.");
  }
});
window.speechSynthesis?.getVoices();
// ?debug=1 exposes the widgets for manual/automated checks.
if (new URLSearchParams(location.search).has("debug")) window.bolt = { mascot, roll, voice };
window.addEventListener("beforeunload", () => { mascot.destroy(); roll.destroy(); });
loadList();
