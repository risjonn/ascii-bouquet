// maker.js - the "make a bouquet" sheet: flower counts, colours and the message.
// It edits the recipe it is given (see gift.js) and reports what changed; main.js draws it.

import { THEMES, PAPERS, RIBBONS } from './builder.js';
import { FLOWERS, MAX_MAINS, MAX_FILLERS, MAX_MESSAGE, total, clip } from './gift.js';

const PAPER_NAMES = ['kraft', 'pink', 'lilac', 'cream', 'sage', 'sky blue'];
const RIBBON_NAMES = ['gold', 'white', 'red', 'pink', 'purple', 'mint'];

function make(tag, props = {}, ...children) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children);
  return el;
}

export function setUpMaker(root, { onFlowers, onColours, onMessage }) {
  const $ = (s) => root.querySelector(s);
  let recipe = null;

  // --- flowers: a chip with − n + for each kind ----------------------------
  const chips = FLOWERS.map((f) => {
    const name = f.name || f.kind, count = make('output');
    const button = (text, label, by) => {
      const b = make('button', { type: 'button', textContent: text });
      b.setAttribute('aria-label', `${label} ${name}`);
      b.addEventListener('click', (e) => {
        if (e.detail > 0) b.blur();   // so space goes back to pausing
        if (b.getAttribute('aria-disabled') === 'true') return;
        recipe.counts[f.kind] = (recipe.counts[f.kind] || 0) + by;
        syncFlowers();
        onFlowers();
      });
      return b;
    };
    const less = button('−', 'fewer', -1), more = button('+', 'more', 1);
    const el = make('div', { className: 'chip' }, make('span', { textContent: name }), less, count, more);
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', name);
    $(f.filler ? '#mk-fillers' : '#mk-mains').append(el);
    return { f, el, count, less, more };
  });

  function syncFlowers() {
    const mains = total(recipe.counts, false), fillers = total(recipe.counts, true);
    $('#mk-mains-n').textContent = `${mains} of ${MAX_MAINS}`;
    $('#mk-fillers-n').textContent = `${fillers} of ${MAX_FILLERS}`;
    for (const { f, el, count, less, more } of chips) {
      const n = recipe.counts[f.kind] || 0;
      count.textContent = n;
      el.classList.toggle('has', n > 0);
      // aria-disabled rather than disabled, so the button doesn't lose keyboard focus at a limit
      less.setAttribute('aria-disabled', String(n === 0 || (!f.filler && mains === 1)));   // a bouquet needs one flower
      more.setAttribute('aria-disabled', String(n >= f.max || (f.filler ? fillers >= MAX_FILLERS : mains >= MAX_MAINS)));
    }
  }

  // --- colours: radio buttons drawn as cards and swatches ------------------
  const radios = {};
  function choices(key, box, items) {
    radios[key] = items.map(({ name, look }, i) => {
      const input = make('input', { type: 'radio', name: `mk-${key}`, value: i });
      input.setAttribute('aria-label', name);
      input.addEventListener('change', () => { recipe[key] = i; onColours(); });
      $(box).append(make('label', { title: name }, input, look));
      return input;
    });
  }
  const dot = (color) => { const el = make('i'); el.style.background = color; return el; };
  choices('theme', '#mk-theme', THEMES.map((t) => ({ name: t.name, look: make('span', {}, t.name, make('b', {}, ...t.petals.slice(0, 5).map(dot))) })));
  choices('paper', '#mk-paper', PAPERS.map((c, i) => ({ name: PAPER_NAMES[i], look: dot(c) })));
  choices('ribbon', '#mk-ribbon', RIBBONS.map((c, i) => ({ name: RIBBON_NAMES[i], look: dot(c) })));

  // --- message -------------------------------------------------------------
  const text = $('#mk-text');
  const syncCount = () => { $('#mk-text-n').textContent = `${[...text.value].length} / ${MAX_MESSAGE}`; };
  function readText() {
    // one line, 80 characters; written back only when needed, as that moves the cursor
    const tidy = clip(text.value.replace(/\s*[\r\n]+\s*/g, ' '));
    if (tidy !== text.value) {
      const at = text.selectionStart;
      text.value = tidy;
      text.setSelectionRange(Math.min(at, tidy.length), Math.min(at, tidy.length));
    }
    recipe.message = tidy;
    syncCount();
    onMessage();
  }
  // text still being composed (Chinese, Japanese, …) is left alone until it's finished
  text.addEventListener('input', (e) => { if (!e.isComposing) readText(); });
  text.addEventListener('compositionend', readText);
  text.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    text.blur();
  });

  // --- tabs ----------------------------------------------------------------
  const tabs = [...root.querySelectorAll('[role="tab"]')];
  function showTab(tab) {
    text.blur();   // puts the keyboard away
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      document.getElementById(t.getAttribute('aria-controls')).classList.toggle('on', on);
    }
    $('.pages').scrollTop = 0;
  }
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => showTab(tab));
    tab.addEventListener('keydown', (e) => {
      const by = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (!by) return;
      e.preventDefault();
      const next = tabs[(i + by + tabs.length) % tabs.length];
      showTab(next);
      next.focus();
    });
  });
  showTab(tabs[0]);

  return {
    // show a recipe (also after it was changed from outside)
    show(r) {
      recipe = r;
      syncFlowers();
      for (const key of ['theme', 'paper', 'ribbon']) radios[key][r[key]].checked = true;
      if (text.value !== r.message) text.value = r.message;
      syncCount();
    },
    firstTab: () => showTab(tabs[0]),
  };
}
