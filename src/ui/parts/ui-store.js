/* Minimal zero-dependency UI store and persisted appearance/lang/draft helpers. */
function createUiStore(initialState) {
  let state = Object.assign({}, initialState || {});
  const listeners = new Set();
  return {
    get: () => state,
    patch(partial) {
      const updates = typeof partial === 'function' ? partial(state) : partial;
      if (!updates || typeof updates !== 'object') return state;
      let changed = false;
      const next = Object.assign({}, state);
      for (const k of Object.keys(updates)) {
        if (next[k] !== updates[k]) {
          next[k] = updates[k];
          changed = true;
        }
      }
      if (!changed) return state;
      const prev = state;
      state = next;
      for (const fn of Array.from(listeners)) {
        try {
          fn(state, prev);
        } catch {}
      }
      return state;
    },
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {};
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    listenerCount: () => listeners.size,
  };
}

function readSavedLang() {
  try {
    const v = localStorage.getItem(LANG_STORAGE_KEY);
    if (v === 'zh' || v === 'en') return v;
  } catch {}
  return typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '') ? 'zh' : 'en';
}

function readSavedPalette() {
  try {
    const v = localStorage.getItem(PALETTE_STORAGE_KEY);
    if (v && BRAID_PALETTES.some((p) => p.id === v)) return v;
  } catch {}
  return 'claude';
}

function readSavedThemeMode() {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY);
    if (v === 'light' || v === 'dark' || v === 'system') return v;
  } catch {}
  return 'system';
}

const sharedUiStore = createUiStore({
  lang: null,
  palette: null,
  themeMode: null,
  workspace: '',
  selectedJobId: null,
  focusJob: null,
  drafts: {},
  updateAvailable: false,
  latestVersion: null,
});

function writeSavedLang(lang) {
  const next = lang === 'zh' || lang === 'en' ? lang : 'en';
  try {
    localStorage.setItem(LANG_STORAGE_KEY, next);
  } catch {}
  sharedUiStore.patch({ lang: next });
  return next;
}

function patchSharedUi(partial) {
  return sharedUiStore.patch(partial);
}

function subscribeSharedUi(listener) {
  return sharedUiStore.subscribe(listener);
}
