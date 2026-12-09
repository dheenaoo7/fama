const LANG_META = {
  hi: { label: 'Hindi', key: 'hi' },
  en: { label: 'English', key: 'en' },
  'hi-en': { label: 'Hi+En', key: 'hi-en' },
};

function normalizeLang(lang) {
  if (!lang) return LANG_META['en'];
  const raw = String(lang).trim().toLowerCase();
  if (raw === 'hi' || raw === 'hindi' || raw === 'hi-in') {
    return LANG_META.hi;
  }
  if (
    raw === 'hi+en' ||
    raw === 'hi-en' ||
    raw === 'hinglish' ||
    raw === 'mixed' ||
    raw === 'auto' ||
    raw === 'bilingual'
  ) {
    return LANG_META['hi-en'];
  }
  return LANG_META.en;
}

function normalizeTranscriptLines(transcript) {
  if (!transcript) return [];
  const rawItems =
    transcript.segments || transcript.lines || transcript.items || null;

  if (Array.isArray(rawItems) && rawItems.length > 0) {
    return rawItems
      .map((item) => {
        if (typeof item === 'string') {
          return { text: item.trim(), lang: transcript.language || transcript.lang || 'en' };
        }
        return {
          text: String(item.text || '').trim(),
          lang: item.language || item.lang || transcript.language || transcript.lang || 'en',
          speaker: item.speaker || 'user',
        };
      })
      .filter((item) => item.text.length > 0);
  }

  if (typeof transcript.text === 'string' && transcript.text.trim()) {
    return transcript.text
      .split(/\n+/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((text) => ({
        text,
        lang: transcript.language || transcript.lang || 'en',
      }));
  }

  return [];
}

/**
 * Creates the floating teleprompter-style transcript roll inside `container`.
 * @param {HTMLElement} container
 * @returns {{ clear: () => void, setInterim: (text: string, lang?: string) => void, addFinal: (text: string, lang?: string) => void, load: (transcript: object) => void, follow: () => void, destroy: () => void }}
 */
export function createRoll(container) {
  if (!container) {
    throw new Error('createRoll requires a valid DOM container');
  }

  container.classList.add('roll-root');

  // History header chip (hidden in live mode)
  const historyChip = document.createElement('div');
  historyChip.className = 'roll-history-chip';
  historyChip.hidden = true;

  const historyTitle = document.createElement('span');
  historyTitle.className = 'roll-history-title';
  historyChip.appendChild(historyTitle);

  const historyCloseBtn = document.createElement('button');
  historyCloseBtn.type = 'button';
  historyCloseBtn.className = 'roll-history-close';
  historyCloseBtn.textContent = '✕';
  historyCloseBtn.setAttribute('aria-label', 'Return to live transcript');
  historyChip.appendChild(historyCloseBtn);

  // Masked scrollable viewport
  const viewport = document.createElement('div');
  viewport.className = 'roll-viewport';
  viewport.tabIndex = 0;
  viewport.setAttribute('role', 'region');
  viewport.setAttribute('aria-label', 'Transcript roll');

  const list = document.createElement('div');
  list.className = 'roll-list';
  viewport.appendChild(list);

  const emptyEl = document.createElement('div');
  emptyEl.className = 'roll-empty';
  emptyEl.textContent = 'Start recording to see live captions…';
  viewport.appendChild(emptyEl);

  // Floating "↓ Live" resume chip
  const liveChip = document.createElement('button');
  liveChip.type = 'button';
  liveChip.className = 'roll-live-chip';
  liveChip.textContent = '↓ Live';
  liveChip.hidden = true;
  liveChip.setAttribute('aria-label', 'Jump to latest line and resume auto-follow');

  // Visually hidden polite live region (holds FINAL lines only)
  const srMirror = document.createElement('div');
  srMirror.className = 'sr-only';
  srMirror.setAttribute('aria-live', 'polite');
  srMirror.setAttribute('aria-atomic', 'false');

  container.append(historyChip, viewport, liveChip, srMirror);

  // State
  let mode = 'live'; // 'live' | 'history'
  let autoFollow = true;
  let liveLines = []; // { text, lang }
  let liveInterimText = '';
  let interimEl = null;

  let programmaticUntil = 0;
  let effectsRaf = null;
  let disposed = false;

  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  let reducedMotion = motionQuery.matches;
  const onMotionChange = (e) => {
    reducedMotion = e.matches;
  };
  motionQuery.addEventListener('change', onMotionChange);

  // Keep top/bottom spacer padding synced to half viewport height so any line snaps cleanly to center
  function syncVerticalPadding() {
    const half = Math.max(80, Math.round(viewport.clientHeight / 2));
    viewport.style.setProperty('--roll-half-h', `${half}px`);
    scheduleEffects();
  }

  const resizeObserver = new ResizeObserver(syncVerticalPadding);
  resizeObserver.observe(viewport);
  syncVerticalPadding();

  function updateEmptyVisibility() {
    const hasLines = list.children.length > 0;
    emptyEl.hidden = hasLines;
  }

  function updateLiveChip() {
    const hasLines = list.children.length > 0;
    liveChip.hidden = autoFollow || !hasLines;
  }

  function setAutoFollow(next) {
    if (autoFollow === next) return;
    autoFollow = next;
    updateLiveChip();
  }

  function createLineElement(text, lang, isInterim, speaker = 'user') {
    const row = document.createElement('div');
    row.className = `roll-line ${isInterim ? 'is-interim' : 'is-final'} is-entering`;
    row.dataset.speaker = speaker;

    const pill = document.createElement('span');
    pill.className = 'roll-lang-pill';
    if (isInterim) {
      pill.classList.add('is-placeholder');
      pill.textContent = 'Live';
      pill.setAttribute('aria-hidden', 'true');
    } else {
      const meta = normalizeLang(lang);
      pill.dataset.lang = meta.key;
      pill.textContent = speaker === 'bolt' ? `Bolt · ${meta.label}` : meta.label;
    }

    const textSpan = document.createElement('p');
    textSpan.className = 'roll-text';
    textSpan.textContent = text;

    row.append(pill, textSpan);

    row.addEventListener(
      'animationend',
      () => {
        row.classList.remove('is-entering');
      },
      { once: true }
    );

    return row;
  }

  function centerElement(el, instant = false) {
    if (!el) return;
    const targetTop =
      el.offsetTop - viewport.clientHeight / 2 + el.offsetHeight / 2;
    const behavior = instant || reducedMotion ? 'auto' : 'smooth';
    programmaticUntil = performance.now() + (behavior === 'smooth' ? 520 : 80);
    viewport.scrollTo({ top: Math.max(0, targetTop), behavior });
    scheduleEffects();
  }

  // Distance-from-center blur (0..1.5 px) and scale (1..0.96)
  function applyDistanceEffects() {
    effectsRaf = null;
    if (disposed) return;

    const vRect = viewport.getBoundingClientRect();
    const halfH = vRect.height / 2;
    if (halfH <= 0) return;

    const midY = vRect.top + halfH;
    const rows = list.children;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rect = row.getBoundingClientRect();
      const rowMid = rect.top + rect.height / 2;
      const normDist = Math.abs(rowMid - midY) / halfH; // 0 at center, 1 at viewport edge

      // Sharp center band matches mask-image 30%–70% opaque core
      const t = Math.max(0, Math.min(1, (normDist - 0.34) / 0.66));
      const blur = (t * 1.5).toFixed(2);
      const scale = (1 - t * 0.04).toFixed(4);

      row.style.setProperty('--line-blur', `${blur}px`);
      row.style.setProperty('--line-scale', scale);
    }
  }

  function scheduleEffects() {
    if (effectsRaf !== null || disposed) return;
    effectsRaf = requestAnimationFrame(applyDistanceEffects);
  }

  function isNearLastLine() {
    const last = list.lastElementChild;
    if (!last) return true;
    const idealTop =
      last.offsetTop - viewport.clientHeight / 2 + last.offsetHeight / 2;
    return Math.abs(viewport.scrollTop - idealTop) < Math.max(24, last.offsetHeight * 0.65);
  }

  // Detect manual scrolling vs programmatic auto-follow
  const pauseOnUserScroll = () => {
    if (list.children.length > 1) {
      programmaticUntil = 0;
    }
  };

  const onScroll = () => {
    scheduleEffects();
    if (performance.now() < programmaticUntil) return;

    if (isNearLastLine()) {
      setAutoFollow(true);
    } else {
      setAutoFollow(false);
    }
  };

  const onKeyDown = (e) => {
    const rows = Array.from(list.children);
    if (rows.length === 0) return;

    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();

    // Find currently centered line
    const vRect = viewport.getBoundingClientRect();
    const midY = vRect.top + vRect.height / 2;
    let closestIdx = rows.length - 1;
    let minDist = Infinity;

    for (let i = 0; i < rows.length; i++) {
      const rect = rows[i].getBoundingClientRect();
      const dist = Math.abs(rect.top + rect.height / 2 - midY);
      if (dist < minDist) {
        minDist = dist;
        closestIdx = i;
      }
    }

    const nextIdx =
      e.key === 'ArrowUp'
        ? Math.max(0, closestIdx - 1)
        : Math.min(rows.length - 1, closestIdx + 1);

    setAutoFollow(nextIdx === rows.length - 1);
    centerElement(rows[nextIdx], false);
  };

  viewport.addEventListener('wheel', pauseOnUserScroll, { passive: true });
  viewport.addEventListener('touchstart', pauseOnUserScroll, { passive: true });
  viewport.addEventListener('pointerdown', pauseOnUserScroll, { passive: true });
  viewport.addEventListener('scroll', onScroll, { passive: true });
  viewport.addEventListener('keydown', onKeyDown);

  function renderLiveBuffer() {
    list.innerHTML = '';
    interimEl = null;

    for (const item of liveLines) {
      const row = createLineElement(item.text, item.lang, false, item.speaker);
      row.classList.remove('is-entering');
      list.appendChild(row);
    }

    if (liveInterimText) {
      interimEl = createLineElement(liveInterimText, null, true);
      interimEl.classList.remove('is-entering');
      list.appendChild(interimEl);
    }

    updateEmptyVisibility();
    setAutoFollow(true);
    if (list.lastElementChild) {
      centerElement(list.lastElementChild, true);
    }
    scheduleEffects();
  }

  function exitHistoryMode() {
    if (mode === 'live') return;
    mode = 'live';
    historyChip.hidden = true;
    historyTitle.textContent = '';
    renderLiveBuffer();
  }

  historyCloseBtn.addEventListener('click', exitHistoryMode);
  liveChip.addEventListener('click', () => follow());

  // --- Public API ---

  function clear() {
    mode = 'live';
    historyChip.hidden = true;
    historyTitle.textContent = '';
    liveLines = [];
    liveInterimText = '';
    interimEl = null;
    list.innerHTML = '';
    srMirror.textContent = '';
    setAutoFollow(true);
    updateEmptyVisibility();
    scheduleEffects();
  }

  function setInterim(text) {
    const clean = typeof text === 'string' ? text.trim() : '';
    liveInterimText = clean;

    if (mode !== 'live') return;

    if (!clean) {
      if (interimEl) {
        interimEl.remove();
        interimEl = null;
        updateEmptyVisibility();
        scheduleEffects();
      }
      return;
    }

    if (interimEl) {
      // Mutate in place — no layout jump
      const textEl = interimEl.querySelector('.roll-text');
      if (textEl) textEl.textContent = clean;
      if (autoFollow) centerElement(interimEl, true);
      scheduleEffects();
      return;
    }

    interimEl = createLineElement(clean, null, true);
    list.appendChild(interimEl);
    updateEmptyVisibility();
    updateLiveChip();

    if (autoFollow) {
      centerElement(interimEl, false);
    } else {
      scheduleEffects();
    }
  }

  function addFinal(text, lang, speaker = 'user') {
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean) return;

    const meta = normalizeLang(lang);
    liveLines.push({ text: clean, lang: meta.key, speaker });
    liveInterimText = '';

    // Visually hidden aria-live mirror receives final lines only
    const srLine = document.createElement('p');
    srLine.textContent = `${speaker === 'bolt' ? 'Bolt' : 'You'}: ${clean}`;
    srMirror.appendChild(srLine);
    while (srMirror.children.length > 25) {
      srMirror.firstElementChild.remove();
    }

    if (mode !== 'live') return;

    let targetRow;
    if (interimEl && speaker === 'user') {
      // Replace interim line IN PLACE without layout jump
      targetRow = interimEl;
      interimEl = null;
      targetRow.classList.remove('is-interim');
      targetRow.classList.add('is-final');

      const pill = targetRow.querySelector('.roll-lang-pill');
      if (pill) {
        pill.classList.remove('is-placeholder');
        pill.removeAttribute('aria-hidden');
        pill.dataset.lang = meta.key;
        pill.textContent = meta.label;
      }

      const textEl = targetRow.querySelector('.roll-text');
      if (textEl) textEl.textContent = clean;

      if (autoFollow) {
        centerElement(targetRow, true);
      } else {
        scheduleEffects();
      }
    } else {
      targetRow = createLineElement(clean, meta.key, false, speaker);
      if (interimEl) list.appendChild(interimEl); // keep the live line last
      list.appendChild(targetRow);
      updateEmptyVisibility();
      updateLiveChip();

      if (autoFollow) {
        centerElement(targetRow, false);
      } else {
        scheduleEffects();
      }
    }
  }

  function load(transcript) {
    const lines = normalizeTranscriptLines(transcript);
    mode = 'history';
    interimEl = null;

    const title =
      (transcript && (transcript.title || transcript.name || transcript.created_at)) ||
      'Saved transcript';
    historyTitle.textContent = String(title);
    historyChip.hidden = false;

    list.innerHTML = '';
    for (const item of lines) {
      const row = createLineElement(item.text, item.lang, false, item.speaker);
      row.classList.remove('is-entering');
      list.appendChild(row);
    }

    updateEmptyVisibility();
    setAutoFollow(true);
    if (list.lastElementChild) {
      centerElement(list.lastElementChild, true);
    }
    scheduleEffects();
  }

  function follow() {
    setAutoFollow(true);
    const last = list.lastElementChild;
    if (last) {
      centerElement(last, false);
    }
  }

  function destroy() {
    if (disposed) return;
    disposed = true;

    if (effectsRaf !== null) {
      cancelAnimationFrame(effectsRaf);
      effectsRaf = null;
    }

    resizeObserver.disconnect();
    motionQuery.removeEventListener('change', onMotionChange);
    viewport.removeEventListener('wheel', pauseOnUserScroll);
    viewport.removeEventListener('touchstart', pauseOnUserScroll);
    viewport.removeEventListener('pointerdown', pauseOnUserScroll);
    viewport.removeEventListener('scroll', onScroll);
    viewport.removeEventListener('keydown', onKeyDown);
    historyCloseBtn.removeEventListener('click', exitHistoryMode);

    container.innerHTML = '';
  }

  return {
    clear,
    setInterim,
    addFinal,
    load,
    follow,
    destroy,
  };
}
