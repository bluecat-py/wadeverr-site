/* wadeverr.space: room page shell (T2). Vanilla JS, no dependencies.
 *
 * Reads two files relative to the page:
 *   data/objects.json   [{ id, title, text, links?: [{ label, href }] }]
 *   data/hotspots.json  [{ id, label, points: [[x, y], ...], hitPadding }]
 *
 * Hotspot points are normalized (0..1) relative to the room image.
 * hitPadding is in CSS pixels: how far the invisible tap area extends past the
 * polygon. Whatever its value, the tap area is never smaller than 44 CSS px.
 * Several hotspots may share an id (e.g. guitar and amp both open "guitar").
 */
(function () {
  'use strict';

  var OBJECTS_URL = 'data/objects.json';
  var HOTSPOTS_URL = 'data/hotspots.json';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var MIN_TARGET = 44; // CSS px

  var root = document.documentElement;
  var page = document.getElementById('page');
  var room = document.getElementById('room');
  var overlay = document.getElementById('overlay');
  var labelEl = document.getElementById('hs-label');
  var menuList = document.getElementById('menu-list');
  var statusEl = document.getElementById('status');
  var modal = document.getElementById('modal');
  var card = document.getElementById('modal-card');
  var cardTitle = document.getElementById('modal-title');
  var cardBody = document.getElementById('modal-body');
  var cardLinks = document.getElementById('modal-links');
  var closeBtn = document.getElementById('modal-close');

  var objects = { map: {}, order: [] };
  var hotspots = [];      // { data, hit, box, g }
  var labelOwner = null;
  var lastTrigger = null;
  var isOpen = false;

  /* ---------- Visible height (in-app browsers get 100vh wrong) ---------- */

  function setAppHeight() {
    root.style.setProperty('--app-h', window.innerHeight + 'px');
  }
  setAppHeight();
  window.addEventListener('resize', setAppHeight);
  window.addEventListener('orientationchange', setAppHeight);

  /* ---------- The room's ratio comes from the image file itself ---------- */

  var roomImg = document.getElementById('room-img');

  // style.css holds a default for --room-w / --room-h; the real pixel size of the
  // master replaces it, so swapping the image never needs a code change.
  function applyImageRatio() {
    var w = roomImg.naturalWidth;
    var h = roomImg.naturalHeight;
    if (!w || !h) { return; }
    root.style.setProperty('--room-w', String(w));
    root.style.setProperty('--room-h', String(h));
    layoutOverlay();
  }
  if (roomImg.complete) { applyImageRatio(); }
  roomImg.addEventListener('load', applyImageRatio);

  /* ---------- Loading and validating data ---------- */

  function loadJSON(url) {
    return fetch(url, { cache: 'no-cache' }).then(function (res) {
      if (!res.ok) { throw new Error(url + ': HTTP ' + res.status); }
      return res.json();
    });
  }

  function isNum(n) { return typeof n === 'number' && isFinite(n); }
  function clamp(n, lo, hi) { return Math.min(Math.max(n, lo), hi); }

  function safeHref(href) {
    if (typeof href !== 'string') { return false; }
    try {
      var u = new URL(href, document.baseURI);
      return u.protocol === 'https:' || u.protocol === 'http:';
    } catch (e) {
      return false;
    }
  }

  function normalizeObjects(raw) {
    if (!Array.isArray(raw)) { throw new Error(OBJECTS_URL + ' must be an array'); }
    var map = {};
    var order = [];
    raw.forEach(function (o, i) {
      if (!o || typeof o.id !== 'string' || !o.id) {
        console.warn(OBJECTS_URL + ': entry ' + i + ' has no id; skipped');
        return;
      }
      if (map[o.id]) {
        console.warn(OBJECTS_URL + ': duplicate id "' + o.id + '"; skipped');
        return;
      }
      var links = [];
      if (Array.isArray(o.links)) {
        o.links.forEach(function (l) {
          if (l && typeof l.label === 'string' && safeHref(l.href)) {
            links.push({ label: l.label, href: l.href });
          } else {
            console.warn(OBJECTS_URL + ': invalid link in "' + o.id + '"; skipped');
          }
        });
      }
      map[o.id] = {
        id: o.id,
        title: (typeof o.title === 'string' && o.title) ? o.title : o.id,
        text: typeof o.text === 'string' ? o.text : '',
        links: links
      };
      order.push(o.id);
    });
    return { map: map, order: order };
  }

  function normalizeHotspots(raw, objs) {
    if (!Array.isArray(raw)) { throw new Error(HOTSPOTS_URL + ' must be an array'); }
    var out = [];
    raw.forEach(function (h, i) {
      if (!h || typeof h.id !== 'string' || !h.id) {
        console.warn(HOTSPOTS_URL + ': entry ' + i + ' has no id; skipped');
        return;
      }
      var pts = Array.isArray(h.points) ? h.points : [];
      var clean = [];
      var bad = false;
      pts.forEach(function (p) {
        if (Array.isArray(p) && isNum(p[0]) && isNum(p[1])) {
          clean.push([clamp(p[0], 0, 1), clamp(p[1], 0, 1)]);
        } else {
          bad = true;
        }
      });
      if (bad) {
        console.warn(HOTSPOTS_URL + ': "' + h.id + '" has an invalid point; skipped');
        return;
      }
      if (clean.length < 3) {
        console.info(HOTSPOTS_URL + ': "' + h.id + '" has fewer than 3 points; not drawn (still reachable from the menu)');
        return;
      }
      if (!objs.map[h.id]) {
        console.warn(HOTSPOTS_URL + ': "' + h.id + '" matches no object in ' + OBJECTS_URL + '; skipped');
        return;
      }
      out.push({
        id: h.id,
        label: (typeof h.label === 'string' && h.label) ? h.label : objs.map[h.id].title,
        points: clean,
        padding: (isNum(h.hitPadding) && h.hitPadding > 0) ? h.hitPadding : 0
      });
    });
    return out;
  }

  /* ---------- Hotspot overlay ---------- */

  function svgEl(name, attrs) {
    var el = document.createElementNS(SVG_NS, name);
    Object.keys(attrs).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    return el;
  }

  /* Each hotspot is two things in the overlay:
   *  - a "pad": an invisible, padded tap area, drawn in a layer underneath;
   *  - a focusable <g> holding the visible outline and the exact polygon.
   * Because every exact polygon sits above every pad, a tap that lands on an
   * object always opens that object, even where the padded area of a
   * neighbouring small object overlaps it. */
  function buildHotspots(list) {
    var padLayer = svgEl('g', { 'class': 'pads' });
    overlay.appendChild(padLayer);

    list.forEach(function (data) {
      var xs = data.points.map(function (p) { return p[0]; });
      var ys = data.points.map(function (p) { return p[1]; });
      // Point attributes are filled in by layoutOverlay() (pixel coordinates).
      var pad = svgEl('polygon', { 'class': 'hs-pad' });
      padLayer.appendChild(pad);

      var g = svgEl('g', {
        'class': 'hs',
        'role': 'button',
        'tabindex': '0',
        'aria-label': data.label,
        'data-object': data.id
      });
      var outline = svgEl('polygon', { 'class': 'hs-outline' });
      var core = svgEl('polygon', { 'class': 'hs-core' });
      g.appendChild(outline);
      g.appendChild(core);
      overlay.appendChild(g);

      var hs = {
        data: data,
        g: g,
        pad: pad,
        shapes: [pad, outline, core],
        box: {
          minX: Math.min.apply(null, xs), maxX: Math.max.apply(null, xs),
          minY: Math.min.apply(null, ys), maxY: Math.max.apply(null, ys)
        }
      };
      hotspots.push(hs);

      [pad, g].forEach(function (el) {
        el.addEventListener('click', function () { openCard(data.id, g); });
        el.addEventListener('pointerenter', function (e) {
          if (e.pointerType === 'mouse') { setHot(hs, true, true); }
        });
        el.addEventListener('pointerdown', function (e) {
          if (e.pointerType !== 'mouse') { setHot(hs, true, false); }   // press feedback on touch
        });
        el.addEventListener('pointerup', function () { setHot(hs, false); });
        el.addEventListener('pointercancel', function () { setHot(hs, false); });
        el.addEventListener('pointerleave', function () { setHot(hs, false); });
      });

      g.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
          e.preventDefault();
          if (!e.repeat) { openCard(data.id, g); }
        }
      });
      g.addEventListener('focus', function () {
        if (isFocusVisible(g)) { showLabel(hs); }
      });
      g.addEventListener('blur', function () { hideLabel(hs); });
    });
    layoutOverlay();
  }

  function isFocusVisible(el) {
    try { return el.matches(':focus-visible'); } catch (e) { return true; }
  }

  // Outline on (mouse hover or touch press). The text label is mouse-only.
  function setHot(hs, on, withLabel) {
    hs.g.classList.toggle('is-hot', on);
    if (on && withLabel) { showLabel(hs); } else if (!on) { hideLabel(hs); }
  }

  /* The overlay's viewBox always equals the room's size in CSS px, so one SVG
     unit is one screen pixel. (Normalized points are scaled here; strokes are
     then real pixels, which also keeps hit-testing correct in Chrome, where
     vector-effect: non-scaling-stroke is ignored.)
     Each tap area is padded by hitPadding, and by more if needed to reach 44 px. */
  function layoutOverlay() {
    var rect = room.getBoundingClientRect();
    var w = rect.width;
    var h = rect.height;
    if (!w || !h) { return; }
    overlay.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
    hotspots.forEach(function (hs) {
      var pts = hs.data.points.map(function (p) {
        return (Math.round(p[0] * w * 100) / 100) + ',' + (Math.round(p[1] * h * 100) / 100);
      }).join(' ');
      hs.shapes.forEach(function (s) { s.setAttribute('points', pts); });
      var bw = (hs.box.maxX - hs.box.minX) * w;
      var bh = (hs.box.maxY - hs.box.minY) * h;
      var pad = Math.max(hs.data.padding, (MIN_TARGET - Math.min(bw, bh)) / 2, 0);
      hs.pad.setAttribute('stroke-width', String(pad * 2));
    });
  }

  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(layoutOverlay).observe(room);
  } else {
    window.addEventListener('resize', layoutOverlay);
  }

  /* ---------- Hover / focus label ---------- */

  function showLabel(hs) {
    labelOwner = hs;
    labelEl.textContent = hs.data.label;
    var w = room.clientWidth;
    var h = room.clientHeight;
    var lw = labelEl.offsetWidth;
    var lh = labelEl.offsetHeight;
    var left = clamp((hs.box.minX + hs.box.maxX) / 2 * w - lw / 2, 4, Math.max(4, w - lw - 4));
    var top = hs.box.minY * h - lh - 8;               // above the object...
    if (top < 4) { top = hs.box.maxY * h + 8; }       // ...or below if no room
    top = clamp(top, 4, Math.max(4, h - lh - 4));
    labelEl.style.left = left + 'px';
    labelEl.style.top = top + 'px';
    labelEl.classList.add('is-visible');
  }

  function hideLabel(hs) {
    if (!hs || labelOwner === hs) {
      labelOwner = null;
      labelEl.classList.remove('is-visible');
    }
  }

  /* ---------- Fallback menu ---------- */

  function buildMenu(objs) {
    objs.order.forEach(function (id) {
      var li = document.createElement('li');
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'menu-btn';
      btn.textContent = objs.map[id].title;
      btn.addEventListener('click', function () { openCard(id, btn); });
      li.appendChild(btn);
      menuList.appendChild(li);
    });
  }

  /* ---------- Card (modal) ---------- */

  function focusables() {
    var nodes = card.querySelectorAll('button, a[href], [tabindex]:not([tabindex="-1"])');
    return Array.prototype.filter.call(nodes, function (el) {
      return !el.disabled && el.offsetParent !== null;
    });
  }

  function openCard(id, trigger) {
    var obj = objects.map[id];
    if (!obj) { console.warn('No object with id "' + id + '"'); return; }

    lastTrigger = trigger || null;
    hideLabel();

    cardTitle.textContent = obj.title;

    cardBody.textContent = '';
    obj.text.split(/\n+/).forEach(function (para) {
      if (!para.trim()) { return; }
      var p = document.createElement('p');
      p.textContent = para;
      cardBody.appendChild(p);
    });

    cardLinks.textContent = '';
    obj.links.forEach(function (l) {
      var li = document.createElement('li');
      var a = document.createElement('a');
      a.textContent = l.label;
      a.href = l.href;
      if (new URL(l.href, document.baseURI).origin !== window.location.origin) {
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
      }
      li.appendChild(a);
      cardLinks.appendChild(li);
    });

    modal.hidden = false;
    root.classList.add('modal-open');
    card.scrollTop = 0;
    card.focus();                       // the dialog itself: its title is announced first
    isOpen = true;
    page.setAttribute('inert', '');     // ignored by browsers without inert; the trap below covers them
    page.setAttribute('aria-hidden', 'true');
  }

  function closeCard() {
    if (!isOpen) { return; }
    isOpen = false;
    modal.hidden = true;
    root.classList.remove('modal-open');
    page.removeAttribute('inert');
    page.removeAttribute('aria-hidden');
    if (lastTrigger && document.contains(lastTrigger) && typeof lastTrigger.focus === 'function') {
      lastTrigger.focus({ preventScroll: true });
    }
    lastTrigger = null;
  }

  closeBtn.addEventListener('click', closeCard);

  // Click outside the card closes it. Both the press and the click must be on
  // the backdrop, so selecting text and releasing outside does not close it.
  var pressedBackdrop = false;
  modal.addEventListener('pointerdown', function (e) { pressedBackdrop = (e.target === modal); });
  modal.addEventListener('click', function (e) {
    if (e.target === modal && pressedBackdrop) { closeCard(); }
    pressedBackdrop = false;
  });

  document.addEventListener('keydown', function (e) {
    if (!isOpen) { return; }
    if (e.key === 'Escape' || e.key === 'Esc') {
      e.preventDefault();
      closeCard();
      return;
    }
    if (e.key === 'Tab') {
      var items = focusables();
      if (!items.length) { e.preventDefault(); card.focus(); return; }
      var first = items[0];
      var last = items[items.length - 1];
      var active = document.activeElement;
      if (!card.contains(active) || (active === card && e.shiftKey)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  // If focus ever lands outside the card while it is open, pull it back.
  document.addEventListener('focusin', function (e) {
    if (isOpen && !card.contains(e.target)) { card.focus(); }
  });

  /* ---------- Start ---------- */

  function showStatus(msg) {
    statusEl.textContent = msg;
    statusEl.hidden = false;
  }

  Promise.all([loadJSON(OBJECTS_URL), loadJSON(HOTSPOTS_URL)])
    .then(function (res) {
      objects = normalizeObjects(res[0]);
      buildMenu(objects);
      buildHotspots(normalizeHotspots(res[1], objects));
    })
    .catch(function (err) {
      console.error('Could not load the room data:', err);
      showStatus('The room objects could not be loaded. Try reloading the page.');
    });
})();
