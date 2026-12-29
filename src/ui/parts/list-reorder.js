// The caller owns persistence. Only replace slots occupied by members of this visible group.
function moveVisibleItems(order, visible, id, anchor, after) {
  const members = new Set(visible);
  if (id === anchor || !members.has(id) || !members.has(anchor)) return null;
  const next = visible.filter((item) => item !== id);
  next.splice(next.indexOf(anchor) + Number(after), 0, id);
  const position = next.indexOf(id);
  if (position === visible.indexOf(id)) return null;
  let index = 0;
  return {
    order: order.map((item) => (members.has(item) ? next[index++] : item)),
    position: position + 1,
    count: next.length,
  };
}

function orderScrollParent(node) {
  for (let el = node; el; el = el.parentElement) {
    if (
      el.scrollHeight > el.clientHeight &&
      /auto|scroll/.test(window.getComputedStyle(el).overflowY)
    ) {
      return el;
    }
  }
  return document.scrollingElement;
}

// Wrapped chips may have different widths. Pick the physical line before testing x.
function orderDropTarget(items, x, y, wrapped) {
  let line = [];
  let bottom = -Infinity;
  for (const item of items) {
    const rect = item.row.getBoundingClientRect();
    if (rect.bottom <= rect.top) continue;
    if (!wrapped) {
      if (y <= rect.bottom) return { item, after: y >= (rect.top + rect.bottom) / 2 };
    } else {
      if (line.length && rect.top >= bottom) {
        if (y < (bottom + rect.top) / 2) break;
        line = [];
      }
      line.push({ item, rect });
      bottom = Math.max(bottom, rect.bottom);
    }
  }
  for (const { item, rect } of line) {
    if (x <= rect.right) return { item, after: x >= (rect.left + rect.right) / 2 };
  }
  return { item: line.at(-1)?.item || items.at(-1), after: true };
}

function createListReorder(onRelease) {
  let cancel = null;
  function bind(list, tr, move, { wrapped = false } = {}) {
    const items = [];
    function start(ev, source) {
      if (cancel || ev.isPrimary === false || ev.button !== 0 || items.length < 2) return;
      const { handle, row } = source;
      const { pointerId, clientX: startX, clientY: startY } = ev;
      const scroll = orderScrollParent(list);
      let dragging = false;
      let marked = null;
      let frame = null;
      let x = startX;
      let y = startY;
      let observer;

      function preview() {
        if (marked) delete marked.dataset.orderInsert;
        marked = null;
        const bounds = list.getBoundingClientRect();
        const viewport =
          scroll && scroll !== document.scrollingElement
            ? scroll.getBoundingClientRect()
            : { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth };
        if (
          [bounds, viewport].some((r) => x < r.left || x > r.right || y < r.top || y > r.bottom)
        ) {
          return null;
        }
        const { item, after } = orderDropTarget(items, x, y, wrapped);
        const from = items.indexOf(source);
        const slot = items.indexOf(item) + Number(after);
        if (slot === from || slot === from + 1) return null;
        marked = item.row;
        marked.dataset.orderInsert = wrapped
          ? after
            ? 'right'
            : 'left'
          : after
            ? 'bottom'
            : 'top';
        return { item, after };
      }

      function autoScroll() {
        frame = null;
        if (!scroll || !dragging) return;
        const rect =
          scroll === document.scrollingElement
            ? { top: 0, bottom: window.innerHeight }
            : scroll.getBoundingClientRect();
        const bounds = list.getBoundingClientRect();
        if (
          x < bounds.left ||
          x > bounds.right ||
          y < bounds.top ||
          y > bounds.bottom ||
          y < rect.top ||
          y > rect.bottom
        )
          return;
        const edge = Math.min(36, (rect.bottom - rect.top) / 4);
        const dy = Math.max(0, y - rect.bottom + edge) - Math.max(0, rect.top + edge - y);
        if (!dy) return;
        const before = scroll.scrollTop;
        scroll.scrollTop += Math.sign(dy) * Math.ceil(Math.abs(dy) / 3);
        if (before === scroll.scrollTop) return;
        preview();
        frame = window.requestAnimationFrame(autoScroll);
      }

      function update(event) {
        if (event.pointerId !== pointerId) return;
        x = event.clientX;
        y = event.clientY;
        if (!dragging && Math.hypot(x - startX, y - startY) < 5) return;
        dragging = true;
        row.dataset.orderDragging = 'true';
        preview();
        if (frame === null) autoScroll();
      }

      function finish(drop) {
        if (cancel !== abort) return;
        cancel = null;
        observer?.disconnect();
        if (frame !== null) window.cancelAnimationFrame(frame);
        document.removeEventListener('pointermove', update, true);
        document.removeEventListener('pointerup', release, true);
        document.removeEventListener('pointercancel', abortPointer, true);
        handle.removeEventListener('lostpointercapture', abortPointer);
        handle.removeEventListener('blur', abort);
        window.removeEventListener('blur', abort);
        window.removeEventListener('keydown', escape, true);
        try {
          if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
        } catch {}
        delete row.dataset.orderDragging;
        if (marked) delete marked.dataset.orderInsert;
        if (drop && handle.isConnected && drop.item.row.isConnected) {
          move(source.id, drop.item.id, drop.after, source.label);
        }
        onRelease?.();
      }

      function abort() {
        finish(null);
      }
      function abortPointer(event) {
        if (event.pointerId === pointerId) abort();
      }
      function release(event) {
        if (event.pointerId !== pointerId) return;
        x = event.clientX;
        y = event.clientY;
        finish(dragging ? preview() : null);
      }
      function escape(event) {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        abort();
      }

      try {
        handle.setPointerCapture?.(pointerId);
      } catch {
        // WebView 可能已释放指针，仍可由 document 接收后续事件。
      }
      cancel = abort;
      document.addEventListener('pointermove', update, true);
      document.addEventListener('pointerup', release, true);
      document.addEventListener('pointercancel', abortPointer, true);
      handle.addEventListener('lostpointercapture', abortPointer);
      handle.addEventListener('blur', abort);
      window.addEventListener('blur', abort);
      window.addEventListener('keydown', escape, true);
      if (window.MutationObserver) {
        observer = new window.MutationObserver(() => {
          if (!handle.isConnected || items.some((item) => !list.contains(item.row))) abort();
        });
        observer.observe(document.body, { childList: true, subtree: true });
      }
    }

    return (row, id, label) => {
      const handle = el('button', 'braid-order-handle');
      handle.type = 'button';
      handle.title = tr.orderHandle(label);
      handle.setAttribute('aria-label', handle.title);
      handle.dataset.orderId = id;
      row.classList.add('braid-order-item');
      const item = { row, handle, id, label };
      items.push(item);
      handle.addEventListener('click', (ev) => ev.stopPropagation());
      handle.addEventListener('pointerdown', (ev) => start(ev, item));
      handle.addEventListener('keydown', (ev) => {
        const delta = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[ev.key];
        if (!delta) return;
        ev.preventDefault();
        ev.stopPropagation();
        const target = items[items.indexOf(item) + delta];
        if (!cancel && target) move(id, target.id, delta > 0, label);
      });
      return handle;
    };
  }

  return {
    bind,
    move: moveVisibleItems,
    get active() {
      return Boolean(cancel);
    },
    cancel: () => cancel?.(),
  };
}
