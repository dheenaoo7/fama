const $ = (s) => document.querySelector(s);
const PAGE = 10;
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
function speak(text) {
  if (!("speechSynthesis" in window)) return alert("Text-to-speech is not supported in this browser.");
  speechSynthesis.cancel();
  // Split on script so Hindi is read by a Hindi voice and English by an English one.
  const parts = text.match(/[\u0900-\u097F][\u0900-\u097F\s,.!?।]*|[^\u0900-\u097F]+/g) || [text];
  const voices = speechSynthesis.getVoices();
  const pick = (code) => voices.find((v) => v.lang.replace("_", "-").startsWith(code));
  for (const p of parts) {
    if (!p.trim()) continue;
    const u = new SpeechSynthesisUtterance(p);
    const hindi = /[\u0900-\u097F]/.test(p);
    u.lang = hindi ? "hi-IN" : "en-IN";
    u.voice = (hindi ? pick("hi") : pick("en-IN") || pick("en")) || null;
    speechSynthesis.speak(u);
  }
}

// ---------- engines ----------
async function loadEngines() {
  const engines = await api("/api/engines");
  const sel = $("#engine");
  sel.innerHTML = engines.map((e) => `<option value="${e.name}" ${e.available ? "" : "disabled"}>${esc(e.label)}${e.available ? "" : " (not configured)"}</option>`).join("");
  const first = engines.find((e) => e.available);
  if (first) sel.value = first.name; else { $("#record").disabled = true; status("No speech engine is configured on the server."); }
}

// ---------- live recording ----------
const live = $("#live");
function interimEl() {
  let el = live.querySelector(".interim");
  if (!el) { el = document.createElement("p"); el.className = "interim"; live.appendChild(el); }
  return el;
}
function addFinal(text, lang) {
  live.querySelector(".placeholder")?.remove();
  live.querySelector(".interim")?.remove();
  const p = document.createElement("p");
  p.className = "final";
  p.innerHTML = esc(text) + tag(lang);
  live.appendChild(p);
  live.scrollTop = live.scrollHeight;
}

async function start() {
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch { return status("Microphone permission denied."); }

  live.innerHTML = "";
  status("Connecting…");
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const params = new URLSearchParams({ engine: $("#engine").value, language: $("#language").value });
  const ws = new WebSocket(`${proto}://${location.host}/ws/transcribe?${params}`);
  ws.binaryType = "arraybuffer";
  state.ws = ws;

  ws.onmessage = async (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === "ready") { await startAudio(); status(`Listening (${m.engine})… speak now.`); }
    else if (m.type === "interim") { live.querySelector(".placeholder")?.remove(); interimEl().textContent = m.text; live.scrollTop = live.scrollHeight; }
    else if (m.type === "final") addFinal(m.text, m.language);
    else if (m.type === "error") status("⚠️ " + m.message);
    else if (m.type === "saved") {
      live.querySelector(".interim")?.remove();
      status(m.transcript ? `Saved as “${m.transcript.title}”.` : "Nothing was transcribed, so nothing was saved.");
      loadList();
    }
  };
  ws.onclose = () => { if (state.recording) stopAudio(); setRecording(false); };
  ws.onerror = () => status("Connection error.");
}

async function startAudio() {
  const ctx = new AudioContext();
  await ctx.audioWorklet.addModule("/static/pcm-worklet.js");
  const src = ctx.createMediaStreamSource(state.stream);
  const node = new AudioWorkletNode(ctx, "pcm-worklet");
  node.port.onmessage = (e) => {
    if (e.data instanceof ArrayBuffer) { if (state.ws?.readyState === 1) state.ws.send(e.data); }
    else $("#level").style.width = Math.min(100, e.data.level * 250) + "%";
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
  $("#level").style.width = "0";
}

function stop() {
  stopAudio();
  setRecording(false);
  status("Finishing up…");
  if (state.ws?.readyState === 1) state.ws.send(JSON.stringify({ type: "stop" }));
}

function setRecording(on) {
  state.recording = on;
  const b = $("#record");
  b.textContent = on ? "■ Stop" : "● Start recording";
  b.classList.toggle("recording", on);
  $("#engine").disabled = $("#language").disabled = on;
  clearInterval(state.timer);
  if (on) { state.started = Date.now(); state.timer = setInterval(() => ($("#timer").textContent = fmtDur(Date.now() - state.started)), 250); }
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
  list.innerHTML = items.length ? "" : `<li class="empty">No transcripts yet. Record something!</li>`;
  for (const t of items) {
    const li = $("#itemTpl").content.firstElementChild.cloneNode(true);
    li.dataset.id = t.id;
    li.querySelector(".item-title").innerHTML = esc(t.title) + tag(t.language);
    li.querySelector(".item-meta").textContent = `${new Date(t.created_at).toLocaleString()} · ${t.source}${t.duration_ms ? " · " + fmtDur(t.duration_ms) : ""} · ${t.engine}`;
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
  if (btn.dataset.act === "speak") speak(t.text);
  if (btn.dataset.act === "edit") openEditor(id);
  if (btn.dataset.act === "delete" && confirm(`Delete “${t.title}”?`)) { await api(`/api/transcripts/${id}`, { method: "DELETE" }); loadList(); }
};

async function openEditor(id) {
  state.editingId = id;
  const t = id ? await api(`/api/transcripts/${id}`) : { title: "", text: "", segments: [] };
  $("#editorHeading").textContent = id ? "Edit transcript" : "New transcript";
  $("#edTitle").value = t.title;
  $("#edTitle").required = !!id;
  $("#edText").value = t.text;
  $("#edSegments").innerHTML = t.segments.length
    ? "<b>Recorded segments</b>" + t.segments.map((s) => `<div>${fmtDur(s.offset_ms)} ${esc(s.text)}${tag(s.language)}</div>`).join("")
    : "";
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

speechSynthesis?.getVoices();
loadEngines();
loadList();
