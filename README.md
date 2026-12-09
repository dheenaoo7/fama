# Fama: real-time Hindi + English speech-to-text

*Fama, the Roman goddess of voice and spoken word.*

A web app that transcribes live speech as you talk, including mixed Hindi and English
("Hinglish"), and keeps a searchable history in PostgreSQL. It also has a **call mode**
where Fama's original 3D robot mascot, Bolt, listens and talks back like a voice call.

Built for the Procucev AI Tech Hiring Assignment 1 (Real-time Transcription).

## Features

**Assignment scope**
- **Live transcription:** words appear as you speak (interim text), then settle into
  final sentences. Hindi is written in Devanagari and English in Latin script, in the same
  sentence.
- **Stored in PostgreSQL:** every session is saved with its utterance segments, language
  tag (`hi` / `en` / `mixed`) and duration.
- **History dashboard with CRUD:** list, search, filter by language, paginate, view, edit,
  create, delete, and export to `.txt`.
- **Text-to-speech:** any transcript can be read aloud. Hindi parts use a Hindi voice and
  English parts an English voice.

**Extras**
- **Call mode:**
  - you talk, Bolt answers out loud
  - a short filler ("हम्म…", "Hmm, good question…") starts about 0.3 s after you pause, while
    the LLM writes the real reply
  - the reply is streamed and spoken sentence by sentence
  - you can interrupt by talking over him, tapping him, or pressing Space
- **3D mascot:** reacts only to real events:
  - cups his ears and glows with your actual mic level while listening
  - scratches his head while thinking
  - mouth LEDs and sound waves while speaking
  - drag to rotate
- **Two speech engines behind one interface:** Gemini Live (`gemini-3.5-transcribe-live`,
  the default) and self-hosted, open-source **faster-whisper** as a fallback.

## Architecture

```
Browser                                 FastAPI                          Google
───────                                 ───────                          ──────
mic → AudioWorklet (16 kHz PCM16) ──ws──► /ws/transcribe ──Live API────► gemini-3.5-transcribe-live
roll + mascot  ◄── interim/final ──────┤   │                               (streaming STT)
               ◄── reply sentences ────┤   └─ call mode: CallBrain ────► gemini-3.5-flash-lite
speechSynthesis (TTS)                   │                                   (streamed reply)
history UI  ◄──── REST /api/transcripts ┴── SQLAlchemy ──► PostgreSQL
```

- The **API key never reaches the browser**: audio is relayed through the backend.
- **Call mode is half-duplex:** while Bolt speaks, the mic sends silence, so Bolt never
  transcribes himself. The last ~0.8 s of real mic audio is kept and replayed if you barge
  in, so the first words of an interruption aren't lost.
- **Language hint:** each reply gets a per-turn hint from the language of your latest
  sentence, so Bolt answers in English when you switch to English.

**Stack:** Python 3.12, FastAPI, SQLAlchemy 2, PostgreSQL (SQLite for quick runs and
tests), `google-genai`, faster-whisper, and plain HTML/JS with Three.js (no build step).

## Run locally

```bash
# 1. Postgres
docker run -d --name stt-pg -e POSTGRES_USER=stt -e POSTGRES_PASSWORD=stt -e POSTGRES_DB=stt -p 55432:5432 postgres:16-alpine

# 2. Config
cp .env.example .env      # add your GEMINI_API_KEY (free key from aistudio.google.com)

# 3. Run
uv sync                       # add --extra whisper for the open-source engine
uv run uvicorn app.main:app --port 8000
```

Open http://localhost:8000 and allow microphone access. Use **📞 Call** to talk with Bolt,
or **✍️ Dictate** for plain transcription.

## Tests

```bash
uv run pytest                                                                   # SQLite
TEST_DATABASE_URL=postgresql://stt:stt@localhost:55432/stt uv run pytest        # Postgres
```

The suite has 17 tests. They cover CRUD and validation, search, filters and paging, the
live websocket session, call mode (sentence streaming, multi-turn history, the per-turn
language hint, interrupts) and language tagging. A fake speech engine and a fake LLM make
them run offline.

Real end-to-end checks against Gemini:
```bash
uv run python scripts/ws_client.py samples/mixed.pcm gemini        # dictation
uv run python scripts/call_client.py samples/q1.pcm samples/q2.pcm # two-turn call
```
(The `.pcm` clips are 16 kHz mono PCM16; make your own with `say`/`ffmpeg`. They aren't
committed.)

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/transcripts?q=&language=&limit=&offset=` | List, search, filter |
| POST | `/api/transcripts` | Create (manual) |
| GET | `/api/transcripts/{id}` | Read, with segments |
| PATCH | `/api/transcripts/{id}` | Update title or text |
| DELETE | `/api/transcripts/{id}` | Delete |
| GET | `/api/transcripts/{id}/export.txt` | Download |
| WS | `/ws/transcribe?engine=gemini&mode=dictate\|call` | Live session (protocol in `app/routes_live.py`) |

## Configuration (`.env`)

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | `sqlite:///./stt.db` | Postgres URLs (`postgres://…`) are accepted as-is |
| `GEMINI_API_KEY` | — | Enables Gemini Live STT and call mode |
| `CHAT_MODEL` | `gemini-3.5-flash-lite` | Writes Bolt's replies |
| `WHISPER_MODEL` | `base` | `""` disables the open-source engine |
| `WHISPER_DEVICE` | `cpu` | `mps` on Apple Silicon, `cuda` on NVIDIA |
| `MAX_SESSION_SECONDS` | `600` | Gemini Live sessions are capped at 10 minutes |

## The 3D mascot

`static/bolt.glb` is the robot the app loads. Every moving part is a named Empty pivot
(`Head`, `ShoulderL`, `ElbowL`, `WristL`, `EyeL`, `IrisL`, `Mouth0…6`, …), and
`static/mascot.js` animates them with a small 2-bone IK for the arms. The contract is in
`blender/DESIGN_BRIEF.md`. The current design was modelled through the Blender MCP; the
`.blend` sources are in `blender/`. `blender/build_bolt.py` rebuilds the earlier procedural
version headlessly. If the GLB fails to load, a built-in Three.js version of Bolt is shown.

## Known limitations

- **Call speed:** the first reply sentence on the Gemini free tier takes 0.8–5 s. The fillers
  cover the wait; they don't remove it.
- **Barge-in with speakers:** barge-in calibrates against Bolt's own echo, but it's only been
  tested with a simulated mic. On laptop speakers, headphones work best; tap or Space always
  works.
- **Voice quality:** TTS uses the browser's built-in voices, so quality varies by OS.
- **Whisper:** good at single-language speech, weak at code-mixed sentences (it writes English
  words in Devanagari), and slow on a small CPU.

## Deploy (Render, free)

`render.yaml` is a Render Blueprint: a free web service plus a free PostgreSQL in Singapore.
Open https://dashboard.render.com/blueprint/new?repo=https://github.com/dheenaoo7/fama,
paste `GEMINI_API_KEY` when asked, and apply. The free service sleeps after 15 minutes
idle, so the first visit takes about 30 s to wake up.

**Live:** https://bolt-stt.onrender.com

## AI tools used

- **Claude** (through the Hermes agent): implementation, tests and debugging.
- **Gemini** (through Blender MCP): 3D model design.
