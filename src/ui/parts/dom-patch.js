/* Keyed DOM patcher: keeps matching nodes mounted, patches them in place and moves only the
   children that are actually out of order, so scroll position, focus and text selection survive
   a refresh. `create(item, idx)` must return a finished node; `update(node, item, idx)` runs for
   reused nodes and is expected to be cheap and idempotent when nothing changed. */

function patchKeyProp(keyAttr) {
  return String(keyAttr || 'data-patch-key')
    .replace(/^data-/u, '')
    .replace(/-([a-z])/gu, (_match, char) => char.toUpperCase());
}

function readPatchKey(node, keyAttr, keyProp) {
  const dataset = node && node.dataset;
  if (dataset && dataset[keyProp] !== undefined) return String(dataset[keyProp]);
  if (node && typeof node.getAttribute === 'function') {
    const raw = node.getAttribute(keyAttr);
    if (raw !== null && raw !== undefined) return String(raw);
  }
  return null;
}

function writePatchKey(node, keyAttr, keyProp, key) {
  if (!node) return;
  if (node.dataset) node.dataset[keyProp] = key;
  else if (typeof node.setAttribute === 'function') node.setAttribute(keyAttr, key);
}

function dropPatchNode(node) {
  if (!node) return;
  if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
    node.parentNode.removeChild(node);
    return;
  }
  if (typeof node.remove === 'function') node.remove();
}

function indexPatchChildren(container, keyAttr, keyProp) {
  const kept = new Map();
  const children = Array.prototype.slice.call(container.children || []);
  for (const node of children) {
    const key = readPatchKey(node, keyAttr, keyProp);
    if (key === null || kept.has(key)) dropPatchNode(node);
    else kept.set(key, node);
  }
  return kept;
}

function collectPatchNodes(container, items, kept, opts) {
  const ordered = [];
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    const key = String(opts.getKey(item, idx));
    const reused = kept.get(key);
    if (reused) {
      kept.delete(key);
      if (opts.update) opts.update(reused, item, idx);
      ordered.push(reused);
      continue;
    }
    const node = opts.create(item, idx);
    if (!node) continue;
    writePatchKey(node, opts.keyAttr, opts.keyProp, key);
    ordered.push(node);
  }
  return ordered;
}

function patchKeyedChildren(container, items, options) {
  if (!container) return [];
  const opts = options || {};
  const keyAttr = opts.keyAttr || 'data-patch-key';
  const keyProp = patchKeyProp(keyAttr);
  const kept = indexPatchChildren(container, keyAttr, keyProp);
  const ordered = collectPatchNodes(container, Array.isArray(items) ? items : [], kept, {
    keyAttr,
    keyProp,
    getKey: opts.getKey || ((item) => item && item.key),
    create: opts.create || (() => null),
    update: typeof opts.update === 'function' ? opts.update : null,
  });
  for (const stale of kept.values()) dropPatchNode(stale);
  let anchor = container.firstElementChild || null;
  for (const node of ordered) {
    if (node === anchor) {
      anchor = node.nextElementSibling || null;
      continue;
    }
    container.insertBefore(node, anchor);
  }
  return ordered;
}
