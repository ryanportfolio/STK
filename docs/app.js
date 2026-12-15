// Readings and small controls. The HTML carries dated values, so the page is
// right with no script and no fetch; this only replaces them with the current
// snapshot in data/gain.json. Each block (outline, read-back) is replaced whole
// or not at all, so a figure never sits beside another snapshot's sample or date.
// The scene (stage.js, scene.js) loads after first paint and is optional.

const number = value => typeof value === 'number' && Number.isFinite(value);

// The outline reduction cannot be zero in practice: 0..1, and not a rounding to 0%.
function share(value) {
  return number(value) && value >= 0.005 && value <= 1 ? value : null;
}

// The kept-out mean is not floored at zero: follow-up reads can add up to the
// whole file or more, so zero and small negatives are real values.
// A share of clamps: zero is a real value.
function part(value) {
  return number(value) && value >= 0 && value <= 1 ? value : null;
}

function mean(value) {
  return number(value) && value >= -1 && value <= 1 ? value : null;
}

function count(value) {
  return Number.isInteger(value) && value > 0 ? value.toLocaleString('en-US') : null;
}

function day(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;
}

function put(selector, text) {
  if (text === null) return;
  document.querySelectorAll(selector).forEach(node => { node.textContent = text; });
}

const percent = value => `~${Math.round(value * 100)}%`;

function render(data) {
  const outline = data && typeof data.outline === 'object' && data.outline ? data.outline : {};
  const back = data && typeof data.read_back === 'object' && data.read_back ? data.read_back : {};

  const reduction = share(outline.reduction_median);
  const sample = count(outline.clamps);
  const made = day(data && data.generated_at);
  if (reduction !== null && sample !== null && made !== null) {
    put('[data-fig="outline"]', percent(reduction));
    put('[data-sample="outline"]', sample);
    put('[data-date="outline"]', made);
    const short = part(outline.under_32kb_share);
    if (short !== null) {
      const tenths = Math.round(short * 10);
      put('[data-short]', short > 0.5 ? 'More than half' : tenths === 0 ? 'Almost none' : `About ${tenths} in 10`);
    }
  }

  const keptOut = mean(back.kept_out_mean);
  const most = part(back.read_most_back_share);
  const followed = count(back.clamps);
  if (keptOut === null || most === null || followed === null || day(back.snapshot_date) === null) return null;
  // Under half a percent, or below zero: nothing is kept out. Say so in a word.
  put('[data-fig="kept-out"]', keptOut < 0.005 ? 'none' : percent(keptOut));
  put('[data-fig="read-back"]', `${Math.round(most * 10)} of 10`);
  put('[data-sample="read-back"]', followed);
  put('[data-date="read-back"]', day(back.snapshot_date));
  return Math.max(0, keptOut);
}

// The share of the sheet that ends up inked is what was read back: 1 - kept out.
const gain = { keptOut: 0.2109, ready: null };
gain.ready = fetch('data/gain.json', { cache: 'no-cache' })
  .then(response => {
    if (!response.ok) throw new Error(String(response.status));
    return response.text();
  })
  .then(text => {
    const keptOut = render(JSON.parse(text.replace(/^﻿/, '')));
    if (keptOut !== null) gain.keptOut = keptOut;
  })
  .catch(() => {})
  .then(() => gain.keptOut);

// Where a load should land. A fresh load with a #fragment lands on its target;
// a reload or back/forward lands where the reader was. The browser does both
// itself, but text that appears with the scene moves everything below it while
// the browser's own scroll is still gliding, so the landing is set again once
// the layout has settled, unless the reader has already scrolled.
function landing() {
  let touched = false;
  for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown']) {
    window.addEventListener(type, () => { touched = true; }, { once: true, passive: true });
  }
  const key = `stk-scroll:${location.pathname}`;
  window.addEventListener('pagehide', () => {
    try { sessionStorage.setItem(key, String(Math.round(window.scrollY))); } catch { /* private mode */ }
  });
  const entry = performance.getEntriesByType('navigation')[0];
  const fresh = !entry || entry.type === 'navigate';
  let saved = null;
  try { saved = sessionStorage.getItem(key); } catch { /* private mode */ }
  const settle = () => {
    if (touched) return;
    let top = null;
    if (!fresh && saved !== null) top = Number(saved);
    else if (fresh && location.hash.length > 1) {
      let goal = null;
      try { goal = document.getElementById(decodeURIComponent(location.hash.slice(1))); } catch { /* bad escape */ }
      if (goal) {
        // Under the pinned sheet band a target has a scroll margin (styles.css).
        const margin = parseFloat(getComputedStyle(goal).scrollMarginTop) || 0;
        top = Math.max(0, goal.getBoundingClientRect().top + window.scrollY - margin);
      }
    }
    if (top !== null && Math.abs(top - window.scrollY) > 1) {
      window.scrollTo({ top, behavior: 'instant' });
    }
  };
  if (document.readyState === 'complete') settle();
  else window.addEventListener('load', settle, { once: true });
  return settle;
}

function wireCopy() {
  const button = document.querySelector('[data-copy]');
  const label = document.querySelector('[data-copy-label]');
  const block = document.querySelector('[data-commands]');
  if (!button || !label || !block || !navigator.clipboard) return;
  button.hidden = false;
  let timer = 0;
  button.addEventListener('click', () => {
    navigator.clipboard.writeText(block.textContent.trim() + '\n').then(() => {
      label.textContent = 'Copied';
      button.classList.add('copied');
      clearTimeout(timer);
      timer = setTimeout(() => {
        label.textContent = 'Copy commands';
        button.classList.remove('copied');
      }, 2200);
    }).catch(() => {});
  });
}

function startStage() {
  import('./stage.js')
    .then(stage => stage.start(gain).catch(error => {
      stage.abort();
      throw error;
    }))
    .catch(error => {
      document.documentElement.dataset.sceneState = 'off';
      if (typeof console !== 'undefined') console.warn('STK scene not started:', error);
    });
}

if (typeof document !== 'undefined' && document.querySelector) {
  wireCopy();
  if (typeof window !== 'undefined' && window.addEventListener) gain.settle = landing();
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => setTimeout(startStage, 0));
  }
}
