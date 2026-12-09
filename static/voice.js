/*
 * Bolt's voice: small robot sounds and short spoken fillers.
 *
 * Rule: nothing VERBAL plays while the mic is open, or Gemini would transcribe the
 * robot's own words into the user's transcript. While listening Bolt only makes soft
 * non-verbal hums/chirps through Web Audio (which Chrome's echo canceller removes from
 * the mic). Spoken lines ("thinking…", repeating what you said) happen after Stop.
 */

const DEVANAGARI = /[\u0900-\u097F]/;

const THINKING = {
  en: ['Mm-hmm, thinking for a moment…', 'Hmm, give me a second…', 'Okay, let me note that down…', 'Got it, one moment…'],
  hi: ['हम्म, एक सेकंड…', 'अच्छा, लिख रहा हूँ…', 'ठीक है, एक पल…'],
};
const ECHO_PREFIX = {
  en: ['Got it. You said: ', 'Noted! ', 'Okay, ', 'I heard: '],
  hi: ['ठीक है। आपने कहा, ', 'समझ गया। ', 'अच्छा, '],
};

// Call mode: short lines that cover the gap while the LLM writes the real reply.
const FILLERS = {
  en: ['Mm-hmm…', 'Okay, let me think…', 'Hmm, good question…', 'Right, one sec…', 'Got it…', 'Ah, okay…'],
  hi: ['हम्म…', 'अच्छा, एक सेकंड…', 'ठीक है, सोचता हूँ…', 'हाँ, बताता हूँ…', 'अच्छा अच्छा…'],
};
const ECHO_SUFFIX = { en: ['… hmm.', '… let me see.', '… okay.'], hi: ['… हम्म।', '… अच्छा।', '… ठीक है।'] };
const WAIT = {
  en: ['Still thinking, almost there…', 'Bear with me a second…', 'Just a moment more…'],
  hi: ['बस एक पल और…', 'सोच रहा हूँ, बस थोड़ा सा…'],
};

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
let lastLine = '';
const fresh = (arr) => {
  const options = arr.filter((l) => l !== lastLine);
  lastLine = pick(options.length ? options : arr);
  return lastLine;
};

/** The last few words of what the user said, as a natural "repeat-back". */
export function echoOf(text, maxWords = 4) {
  const words = text.replace(/[?!.,;:।]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length < 3) return '';
  return words.slice(-maxWords).join(' ');
}

/** A short quote of what the user said: the whole thing if short, else its opening words. */
export function snippet(text, maxWords = 9) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords + 2) return words.join(' ');
  return words.slice(0, maxWords).join(' ').replace(/[,.;:!?।]+$/, '') + '…';
}

export function createVoice({ mascot, say, isRecording }) {
  let ctx = null;
  let muted = localStorage.getItem('bolt-muted') === '1';
  let lastBackchannel = 0;

  function audio() {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }

  /** Plays [{at, dur, from, to, type}] notes through a soft envelope. */
  function notes(seq, volume = 0.06, lowpass = 3000) {
    if (muted) return;
    const ac = audio();
    const t0 = ac.currentTime + 0.01;
    const out = ac.createGain();
    out.gain.value = volume;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = lowpass;
    lp.connect(out).connect(ac.destination);
    for (const n of seq) {
      const osc = ac.createOscillator();
      osc.type = n.type || 'sine';
      const g = ac.createGain();
      const s = t0 + n.at;
      const e = s + n.dur;
      osc.frequency.setValueAtTime(n.from, s);
      osc.frequency.exponentialRampToValueAtTime(n.to || n.from, e);
      // tiny vibrato makes hums sound less synthetic
      const lfo = ac.createOscillator();
      const lfoGain = ac.createGain();
      lfo.frequency.value = 5.5;
      lfoGain.gain.value = n.vibrato || 0;
      lfo.connect(lfoGain).connect(osc.frequency);
      g.gain.setValueAtTime(0.0001, s);
      g.gain.exponentialRampToValueAtTime(1, s + Math.min(0.04, n.dur / 3));
      g.gain.setValueAtTime(1, e - Math.min(0.06, n.dur / 3));
      g.gain.exponentialRampToValueAtTime(0.0001, e);
      osc.connect(g).connect(lp);
      osc.start(s);
      lfo.start(s);
      osc.stop(e + 0.02);
      lfo.stop(e + 0.02);
    }
  }

  const sounds = {
    ready: () => notes([{ at: 0, dur: 0.09, from: 660, to: 700, type: 'triangle' }, { at: 0.1, dur: 0.13, from: 880, to: 1046, type: 'triangle' }], 0.05),
    saved: () => notes([
      { at: 0, dur: 0.08, from: 784, type: 'triangle' },
      { at: 0.09, dur: 0.08, from: 988, type: 'triangle' },
      { at: 0.18, dur: 0.16, from: 1318, to: 1400, type: 'triangle' },
    ], 0.05),
    error: () => notes([{ at: 0, dur: 0.14, from: 440, to: 400, type: 'square' }, { at: 0.16, dur: 0.22, from: 330, to: 260, type: 'square' }], 0.025, 1200),
    // "mm-hmm": two voiced hums (low, then rising) through a dark filter.
    hum: () => {
      notes([
        { at: 0, dur: 0.2, from: 150, to: 142, type: 'sawtooth', vibrato: 2 },
        { at: 0.27, dur: 0.3, from: 158, to: 196, type: 'sawtooth', vibrato: 3 },
      ], 0.045, 650);
      mascot.murmur(0.6);
    },
  };

  function langOf(text, fallback) {
    if (fallback === 'hi' || fallback === 'mixed') return 'hi';
    return DEVANAGARI.test(text || '') ? 'hi' : 'en';
  }

  return {
    /** A quick acknowledgement right after the user finishes a sentence. */
    fillerLine(text, lang) {
      const l = langOf(text, lang);
      const echo = echoOf(text);
      if (echo && Math.random() < 0.35) return (lastLine = echo + pick(ECHO_SUFFIX[l]));
      return fresh(FILLERS[l]);
    },
    /** Said if the real reply is taking unusually long. */
    waitLine(lang) {
      return fresh(WAIT[langOf('', lang)]);
    },
    savedChime: () => sounds.saved(),
    get muted() { return muted; },
    setMuted(v) {
      muted = !!v;
      localStorage.setItem('bolt-muted', muted ? '1' : '0');
      if (muted) window.speechSynthesis?.cancel();
    },
    /** Unlock audio on a user gesture (browsers block audio until then). */
    unlock() { audio(); },
    ready: () => sounds.ready(),
    error: () => sounds.error(),
    /** Non-verbal "mm-hmm" when the user pauses (a final segment arrived). Rate-limited. */
    backchannel() {
      const now = performance.now();
      if (muted || now - lastBackchannel < 4500 || Math.random() > 0.6) return;
      lastBackchannel = now;
      sounds.hum();
    },
    /** Spoken filler right after Stop, while the final transcript is being saved. */
    thinking(lang) {
      if (muted || isRecording()) return;
      say(pick(THINKING[langOf('', lang)]), { queue: false });
    },
    /** After saving, repeat a short piece of what the user said. */
    saved(transcript) {
      sounds.saved();
      if (muted || isRecording() || !transcript?.text) return;
      const lang = langOf(transcript.text, transcript.language);
      // Let the happy hop play before talking again.
      setTimeout(() => {
        if (!muted && !isRecording()) say(pick(ECHO_PREFIX[lang]) + snippet(transcript.text), { queue: true });
      }, 650);
    },
  };
}
