import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from './paths.mjs';

function matchesSimpleSelector(node, sel) {
  if (!node || typeof node !== 'object') return false;
  const attrRe = /\[data-([a-z-]+)(?:=['"]([^'"]+)['"])?\]/gu;
  for (const m of sel.matchAll(attrRe)) {
    const key = m[1].replace(/-([a-z])/gu, (_, c) => c.toUpperCase());
    if (m[2] === undefined) {
      if (!(key in (node.dataset || {}))) return false;
    } else if (node.dataset?.[key] !== m[2]) {
      return false;
    }
  }
  const classMatches = sel.replace(attrRe, '').match(/\.[a-z0-9_-]+/giu) || [];
  const classes = String(node.className || '').split(/\s+/u);
  return classMatches.every((cls) => classes.includes(cls.slice(1)));
}

function collectMatches(root, sel, out = []) {
  for (const child of root.children || []) {
    if (matchesSimpleSelector(child, sel)) out.push(child);
    collectMatches(child, sel, out);
  }
  return out;
}

function resetDescendantScroll(node) {
  if (!node || typeof node !== 'object') return;
  if ('scrollTop' in node) node.scrollTop = 0;
  for (const child of node.children || []) resetDescendantScroll(child);
}

function createNodeClassList(node) {
  return {
    add(cls) {
      const parts = String(node.className || '')
        .split(/\s+/u)
        .filter(Boolean);
      if (!parts.includes(cls)) parts.push(cls);
      node.className = parts.join(' ');
    },
    remove(cls) {
      node.className = String(node.className || '')
        .split(/\s+/u)
        .filter((c) => c && c !== cls)
        .join(' ');
    },
    contains(cls) {
      return String(node.className || '')
        .split(/\s+/u)
        .includes(cls);
    },
  };
}

function createDomMutationMethods(node) {
  return {
    appendChild(child) {
      if (!child) return child;
      child.parentNode = node;
      node.children.push(child);
      return child;
    },
    append(...items) {
      for (const it of items) node.appendChild(it);
    },
    contains(descendant) {
      let cur = descendant;
      while (cur) {
        if (cur === node) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    replaceChildren(...items) {
      node.scrollTop = 0;
      node.children = [];
      for (const it of items) node.appendChild(it);
    },
    insertBefore(child, ref) {
      const wasConnected = child.parentNode !== null;
      const oldIdx = node.children.indexOf(child);
      if (oldIdx !== -1) node.children.splice(oldIdx, 1);
      if (wasConnected) resetDescendantScroll(child);
      const idx = node.children.indexOf(ref);
      child.parentNode = node;
      if (idx === -1) node.children.push(child);
      else node.children.splice(idx, 0, child);
      return child;
    },
    removeChild(child) {
      const idx = node.children.indexOf(child);
      if (idx !== -1) node.children.splice(idx, 1);
      if (child) child.parentNode = null;
      return child;
    },
    replaceWith(next) {
      if (!node.parentNode) return;
      const idx = node.parentNode.children.indexOf(node);
      if (idx !== -1) {
        next.parentNode = node.parentNode;
        node.parentNode.children[idx] = next;
      }
    },
    remove() {
      if (!node.parentNode) return;
      const idx = node.parentNode.children.indexOf(node);
      if (idx !== -1) node.parentNode.children.splice(idx, 1);
      node.parentNode = null;
    },
  };
}

export function createFakeNode(tag) {
  const listeners = new Map();
  let textVal = '';
  const node = {
    tagName: tag,
    className: '',
    hidden: false,
    disabled: false,
    isConnected: true,
    scrollTop: 0,
    textWrites: 0,
    rects: [{ width: 320, height: 600 }],
    style: {},
    dataset: {},
    attributes: {},
    children: [],
    parentNode: null,
    firstChild: null,
    get textContent() {
      return textVal;
    },
    set textContent(v) {
      textVal = String(v ?? '');
      node.textWrites += 1;
      node.scrollTop = 0;
      node.children = [];
    },
    get firstElementChild() {
      return node.children[0] || null;
    },
    get nextElementSibling() {
      if (!node.parentNode) return null;
      const idx = node.parentNode.children.indexOf(node);
      return idx >= 0 ? node.parentNode.children[idx + 1] || null : null;
    },
    getClientRects() {
      return node.rects;
    },
    setAttribute(name, val) {
      if (typeof name !== 'string') return;
      node.attributes[name] = String(val);
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/gu, (_, c) => c.toUpperCase());
        node.dataset[key] = String(val);
      }
    },
    getAttribute(name) {
      return name in node.attributes ? node.attributes[name] : null;
    },
    select() {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    click() {
      const ev = { stopPropagation() {} };
      for (const fn of listeners.get('click') || []) fn(ev);
    },
    emit(type, ev = {}) {
      for (const fn of listeners.get(type) || []) fn(ev);
    },
    querySelector: (sel) => collectMatches(node, sel)[0] || null,
    querySelectorAll: (sel) => collectMatches(node, sel),
    set innerHTML(_v) {
      node.firstChild = createFakeNode('svg');
    },
  };
  Object.assign(node, createDomMutationMethods(node));
  node.classList = createNodeClassList(node);
  return node;
}

export function createFakeDom() {
  const docListeners = new Map();
  const body = createFakeNode('body');
  const copied = [];
  const doc = {
    hidden: false,
    body,
    copied,
    createElement: createFakeNode,
    createTextNode: (t) => ({ textContent: String(t) }),
    execCommand(cmd) {
      if (cmd === 'copy' && body.children.length > 0) {
        copied.push(body.children[body.children.length - 1].value);
        return true;
      }
      return false;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    emit(type, payload) {
      for (const fn of docListeners.get(type) || []) fn(payload);
    },
    listenerCount: (type) => docListeners.get(type)?.size || 0,
  };
  return { doc, container: createFakeNode('div') };
}

export async function withFakeBoardEnv(fn) {
  const { doc, container } = createFakeDom();
  const timeouts = new Map();
  const observers = [];
  let nextTimerId = 1;
  const saved = {
    document: globalThis.document,
    IntersectionObserver: globalThis.IntersectionObserver,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    BraidBoard: globalThis.BraidBoard,
    localStorage: globalThis.localStorage,
  };
  // Pin the saved UI language so DOM assertions do not depend on the host
  // locale (readSavedLang falls back to navigator.language on a clean profile).
  const storage = new Map([['braid-board-lang', 'zh']]);
  globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear(),
  };
  globalThis.document = doc;
  globalThis.IntersectionObserver = class FakeIntersectionObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      this.observed = [];
      observers.push(this);
    }
    observe(target) {
      this.observed.push(target);
    }
    disconnect() {
      this.disconnected = true;
    }
    trigger(isIntersecting) {
      if (!this.disconnected) this.cb([{ isIntersecting }]);
    }
  };
  const makeFakeTimer = (id) => ({
    id,
    unref() {
      return this;
    },
    ref() {
      return this;
    },
    refresh() {
      return this;
    },
    [Symbol.toPrimitive]() {
      return id;
    },
  });
  const timerIdOf = (handle) =>
    handle && typeof handle === 'object' && 'id' in handle ? handle.id : handle;
  globalThis.setTimeout = (cb, ms) => {
    const id = nextTimerId++;
    timeouts.set(id, { cb, ms });
    return makeFakeTimer(id);
  };
  globalThis.clearTimeout = (id) => timeouts.delete(timerIdOf(id));
  globalThis.setInterval = (cb, ms) => {
    const id = nextTimerId++;
    timeouts.set(id, { cb, ms, interval: true });
    return makeFakeTimer(id);
  };
  globalThis.clearInterval = (id) => timeouts.delete(timerIdOf(id));

  const boardSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'ui', 'braid-board.js'), 'utf8');
  new Function(boardSrc)();
  try {
    await fn({ BraidBoard: globalThis.BraidBoard, doc, container, timeouts, observers });
  } finally {
    Object.assign(globalThis, saved);
  }
}

export async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((r) => process.nextTick(r));
  }
}

export function collectText(node) {
  if (!node) return '';
  if (!node.children || node.children.length === 0) return String(node.textContent || '');
  return node.children.map(collectText).join('');
}
