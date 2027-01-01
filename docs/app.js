/* app.js — the reader: views, routing, rendering, settings, search, bookmarks and the listening bar.
   The book arrives as data (book.json, or inline in the one-file build) and is drawn with DOM calls only. */
(function () {
  'use strict';

  var T = window.FatihaText;
  var doc = document;
  var rootEl = doc.documentElement;
  var ar = T.arDigits;
  function $(id) { return doc.getElementById(id); }

  var PFX = 'madarij-book.';
  var SIZE_COUNT = 6;
  var RATES = [0.8, 0.9, 1, 1.1, 1.2, 1.3];
  var RESULTS_STEP = 40;
  var NOTE_DEVICE = 'الصوت آلي من جهازك، وقد يخطئ في النطق والإعراب، وليس تلاوةً للقرآن.';
  var NOTE_CLAUDE = 'الصوت آلي، وقد يخطئ في النطق والإعراب، وليس تلاوةً للقرآن.';

  function readJson(id) {
    var el = $(id);
    if (!el) return null;
    try { return JSON.parse(el.textContent); } catch (e) { return null; }
  }
  var META = readJson('book-meta') || {};

  // ---------------------------------------------------------------- storage (with an in-memory fallback)
  var mem = {};
  var store = {
    get: function (key, fallback) {
      var raw = null;
      try { raw = window.localStorage.getItem(PFX + key); } catch (e) { raw = null; }
      if (raw == null && Object.prototype.hasOwnProperty.call(mem, key)) raw = mem[key];
      if (raw == null) return fallback;
      try {
        var v = JSON.parse(raw);
        return v && typeof v === 'object' ? v : fallback;
      } catch (e2) { return fallback; }
    },
    set: function (key, value) {
      var raw = JSON.stringify(value);
      mem[key] = raw;
      try { window.localStorage.setItem(PFX + key, raw); } catch (e) { /* kept in memory only */ }
    }
  };

  // ---------------------------------------------------------------- state
  var book = null;            // array of chapters
  var bookError = false;
  var chByKey = {};           // chapter key -> chapter index
  var secByKey = {};          // section key -> {ci, bi}
  var pendingRoute = null;
  var view = 'cover';
  var curCi = -1;             // chapter drawn in #chapter
  var blockEls = [];
  var sawReview = false;
  var memo = {};              // chapter index -> top block (this visit only)
  var listScroll = {};        // scroll offsets of the list views
  var lastHash = '';
  var userScrollAt = 0;
  var readingEl = null;
  var sheetOpen = null;
  var sheetOpener = null;
  var undoMark = null;
  var toastTimer = 0;
  var saveTimer = 0;
  var scrollTick = false;

  var settings = (function () {
    var s = store.get('settings', {}) || {};
    return {
      v: 1,
      size: typeof s.size === 'number' && s.size >= 0 && s.size < SIZE_COUNT ? Math.round(s.size) : 1,
      theme: s.theme === 'light' || s.theme === 'sepia' || s.theme === 'dark' ? s.theme : null,
      rate: RATES.indexOf(s.rate) >= 0 ? s.rate : 1,
      voice: typeof s.voice === 'string' ? s.voice : '',
      skipAyat: s.skipAyat === true
    };
  })();
  var position = store.get('position', null);
  var marks = (function () {
    var m = store.get('bookmarks', null);
    return m && Array.isArray(m.items) ? m.items.filter(function (x) { return x && typeof x.k === 'string'; }) : [];
  })();
  var search = { q: '', results: [], exact: 0, shown: 0, index: null, terms: [] };
  var player = null;
  var listen = { status: 'idle', pos: null, engine: null };

  var main = $('main');

  // ---------------------------------------------------------------- small helpers
  function h(tag, props, text) {
    var el = doc.createElement(tag);
    if (props) {
      for (var k in props) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) continue;
        if (k === 'class') el.className = props[k];
        else el.setAttribute(k, props[k]);
      }
    }
    if (text != null) el.textContent = text;
    return el;
  }
  function saveSettings() { store.set('settings', settings); }
  function countWord(n, one, two, few, many) {
    if (n === 1) return one;
    if (n === 2) return two;
    var m = n % 100;
    return ar(n) + ' ' + (m >= 3 && m <= 10 ? few : many);
  }
  function rateLabel(r) { return ar(r.toFixed(1)).replace('.', '٫'); }
  function reducedMotion() {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; }
  }
  function toast(text, ms) {
    var el = $('toast');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, ms || 3800);
  }

  // ---------------------------------------------------------------- inline and block rendering
  function renderInline(nodes, parent) {
    for (var i = 0; i < (nodes ? nodes.length : 0); i++) {
      var nd = nodes[i];
      if (typeof nd === 'string') { parent.appendChild(doc.createTextNode(nd)); continue; }
      var el = null;
      switch (nd[0]) {
        case 'b': el = h('strong'); renderInline(nd[1], el); break;
        case 'i': el = h('em'); renderInline(nd[1], el); break;
        case 'a':
          if (/^https?:\/\//i.test(nd[1])) {
            el = h('a', { class: 'src', href: nd[1], target: '_blank', rel: 'noopener noreferrer' });
          } else {
            el = h('span');
          }
          renderInline(nd[2], el);
          break;
        case 'q': el = h('span', { class: 'ayah' }, nd[1]); break;
        case 'n': el = h('span', { class: 'ayah-n' }, nd[1]); break;
        case 'pg': el = h('span', { class: 'ref', title: 'الجزء والصفحة في الأصل' }, nd[1]); break;   // page in the original, never read aloud
        case 'ref': el = h('span', { class: 'ref' }, nd[1]); break;
        case 'rv': el = h('span', { class: 'rv', title: 'لم يُطابَق بعدُ على مصدره' }, 'يُراجَع'); sawReview = true; break;
        case 'c': el = h('code', null, nd[1]); break;
        case 'br': el = h('br'); break;
        default: break;
      }
      if (el) parent.appendChild(el);
    }
  }
  function isAyahOnly(nodes) {
    return nodes && nodes.length === 1 && typeof nodes[0] !== 'string' && nodes[0][0] === 'q';
  }
  function bind(el, bi) { el.setAttribute('data-b', String(bi)); blockEls[bi] = el; return el; }

  function listenButton(bi, primary) {
    var b = h('button', { type: 'button', class: 'btn listen-btn' + (primary ? ' btn-primary' : ''), 'data-listen': String(bi) });
    b.appendChild(h('span', { class: 'tri', 'aria-hidden': 'true' }));
    b.appendChild(h('span', null, 'استمع'));
    return b;
  }
  function isMarked(key) {
    for (var i = 0; i < marks.length; i++) if (marks[i].k === key) return true;
    return false;
  }
  function paintMarkButton(b) {
    var on = isMarked(b.getAttribute('data-mark'));
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.lastChild.textContent = on ? 'أزل العلامة' : 'أضف علامة';
  }
  function markButton(key) {
    var b = h('button', { type: 'button', class: 'btn mark-btn', 'data-mark': key });
    b.appendChild(h('span', { class: 'rib', 'aria-hidden': 'true' }));
    b.appendChild(h('span', null, ''));
    paintMarkButton(b);
    return b;
  }

  function renderChapter(ci) {
    var ch = book[ci];
    var blocks = ch.blocks;
    var root = $('chapter');
    root.textContent = '';
    blockEls = new Array(blocks.length);
    readingEl = null;
    sawReview = false;

    var head = h('header', { class: 'ch-head' });
    head.appendChild(h('p', { class: 'kicker' }, 'تيسير مدارج السالكين'));
    var title = bind(h('h1', { class: 'ch-title' }), 0);
    renderInline(blocks[0].c, title);
    head.appendChild(title);
    var acts = h('div', { class: 'ch-actions' });
    acts.appendChild(listenButton(0, true));
    acts.appendChild(markButton(ch.k));
    head.appendChild(acts);
    root.appendChild(head);

    var i = 1;
    var n = blocks.length;
    while (i < n) {
      var b = blocks[i];
      var el;
      if (b.y === 'h') {
        if (b.l === 3 && b.k) {
          el = h('div', { class: 'sec' + (isAyahOnly(b.c) ? ' is-ayah' : '') });
          var st = bind(h('h2', { class: 'sec-title' }), i);
          renderInline(b.c, st);
          el.appendChild(st);
          var sa = h('div', { class: 'sec-actions' });
          sa.appendChild(listenButton(i, false));
          sa.appendChild(markButton(b.k));
          el.appendChild(sa);
        } else {
          el = bind(h('h3', { class: 'sub-title' }), i);
          renderInline(b.c, el);
        }
        root.appendChild(el);
        i++;
      } else if (b.y === 'li') {
        el = h('div', { class: 'list', role: 'list' });
        while (i < n && blocks[i].y === 'li') {
          var li = blocks[i];
          var row = bind(h('div', { class: 'li' + (li.d ? ' d' + Math.min(3, li.d) : ''), role: 'listitem' }), i);
          var marker = h('span', { class: 'li-m' + (li.m == null && !li.k ? ' dot' : ''), 'aria-hidden': li.m == null ? 'true' : 'false' });
          if (li.m != null) marker.textContent = ar(li.m) + '.';
          row.appendChild(marker);
          var body = h('div', { class: 'li-c' });
          renderInline(li.c, body);
          row.appendChild(body);
          el.appendChild(row);
          i++;
        }
        root.appendChild(el);
      } else if (b.y === 'v') {
        el = h('blockquote', { class: 'poem' });
        var g = b.g;
        while (i < n && blocks[i].y === 'v' && blocks[i].g === g) {
          var v = blocks[i];
          var line = bind(h('p', { class: 'verse' + (v.a ? ' two' : '') + (v.q ? ' prose-q' : '') }), i);
          if (v.a) {
            var ha = h('span', { class: 'hemi-a' });
            renderInline(v.a, ha);
            var hb = h('span', { class: 'hemi-b' });
            renderInline(v.b, hb);
            line.appendChild(ha);
            line.appendChild(hb);
          } else {
            renderInline(v.c, line);
          }
          el.appendChild(line);
          i++;
        }
        root.appendChild(el);
      } else if (b.y === 'th' || b.y === 'tr') {
        el = h('table', { class: 'tbl' });
        var tg = b.g;
        var headers = null;
        var tbody = h('tbody');
        while (i < n && (blocks[i].y === 'th' || blocks[i].y === 'tr') && blocks[i].g === tg) {
          var r = blocks[i];
          var c;
          if (r.y === 'th') {
            headers = r.cells;
            var thead = h('thead');
            var htr = h('tr');
            for (c = 0; c < r.cells.length; c++) {
              var th = h('th', { scope: 'col' });
              renderInline(r.cells[c], th);
              htr.appendChild(th);
            }
            thead.appendChild(htr);
            el.appendChild(thead);
            blockEls[i] = el;
          } else {
            var tr = bind(h('tr', { class: 'row' }), i);
            for (c = 0; c < r.cells.length; c++) {
              var td = h('td');
              if (headers && headers[c] && headers[c].length) {
                var lab = h('span', { class: 'cell-l' });
                renderInline(headers[c], lab);
                td.appendChild(lab);
              }
              var val = h('span', { class: 'cell-v' });
              renderInline(r.cells[c], val);
              td.appendChild(val);
              tr.appendChild(td);
            }
            tbody.appendChild(tr);
          }
          i++;
        }
        el.appendChild(tbody);
        root.appendChild(el);
      } else if (b.y === 'pre') {
        root.appendChild(bind(h('pre', null, b.x), i));
        i++;
      } else if (b.y === 'hr') {
        el = h('div', { class: 'rule', role: 'separator' });
        blockEls[i] = el;
        root.appendChild(el);
        i++;
      } else {
        el = bind(h('p'), i);
        renderInline(b.c, el);
        root.appendChild(el);
        i++;
      }
    }

    if (sawReview) {
      var lg = h('p', { class: 'legend' });
      lg.appendChild(h('span', { class: 'rv' }, 'يُراجَع'));
      lg.appendChild(doc.createTextNode(' علامة على نصٍّ لم يُطابَق بعدُ على مصدره.'));
      root.appendChild(lg);
    }

    var nav = h('nav', { class: 'ch-nav', 'aria-label': 'التنقل بين الأبواب' });
    if (ci + 1 < book.length) nav.appendChild(chapterNavButton(ci + 1, 'التالي', true));
    else nav.appendChild(h('p', { class: 'ch-end' }, 'تم الكتاب، والحمد لله.'));
    if (ci > 0) nav.appendChild(chapterNavButton(ci - 1, 'السابق', false));
    var toc = h('button', { type: 'button', class: 'btn btn-quiet', 'data-go': 'contents' }, 'الفهرس');
    nav.appendChild(toc);
    root.appendChild(nav);
    curCi = ci;
  }
  function chapterNavButton(ci, label, primary) {
    var b = h('button', { type: 'button', class: 'btn' + (primary ? ' btn-primary' : ''), 'data-ch': String(ci) });
    b.appendChild(h('span', { class: 'dir' }, label));
    b.appendChild(h('span', { class: 'ttl' }, book[ci].t));
    return b;
  }

  // ---------------------------------------------------------------- scrolling and position
  function blockTop(el) {
    return el.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
  }
  function scrollToBlock(bi, how) {
    var el = blockEls[bi];
    if (!el) { main.scrollTop = 0; return; }
    if (how === 'center') {
      var rect = el.getBoundingClientRect();
      var box = main.getBoundingClientRect();
      if (rect.top >= box.top + 8 && rect.bottom <= box.bottom - 8) return;   // already in full view
      var top = Math.max(0, blockTop(el) - Math.max(12, (main.clientHeight - rect.height) / 2));
      try { main.scrollTo({ top: top, behavior: reducedMotion() ? 'auto' : 'smooth' }); } catch (e) { main.scrollTop = top; }
      return;
    }
    main.scrollTop = bi === 0 ? 0 : Math.max(0, blockTop(el) - 12);
  }
  function flash(bi) {
    var el = blockEls[bi];
    if (!el) return;
    el.classList.remove('is-target');
    void el.offsetWidth;
    el.classList.add('is-target');
    setTimeout(function () { el.classList.remove('is-target'); }, 3400);
  }
  function topBlock() {
    var limit = main.getBoundingClientRect().top + 6;
    for (var i = 0; i < blockEls.length; i++) {
      var el = blockEls[i];
      if (el && el.getBoundingClientRect().bottom > limit) return i;
    }
    return 0;
  }
  function sectionAt(ci, bi) {
    var secs = book[ci].secs;
    var found = null;
    for (var i = 0; i < secs.length; i++) {
      if (secs[i].i <= bi) found = secs[i]; else break;
    }
    return found;
  }
  function savePosition() {
    if (view !== 'chapter' || !book || curCi < 0) return;
    var bi = topBlock();
    var sec = sectionAt(curCi, bi);
    memo[curCi] = bi;
    position = { v: 1, c: book[curCi].k, n: book[curCi].n, t: book[curCi].t, b: bi, s: sec ? sec.k : null, ver: META.version || '', at: Date.now() };
    store.set('position', position);
  }
  function resolvePosition() {
    if (!book || !position || typeof position !== 'object') return null;
    var ci = chByKey[position.c];
    if (ci == null) {
      for (var i = 0; i < book.length; i++) if (book[i].t === position.t) { ci = i; break; }
    }
    if (ci == null) return null;
    var last = book[ci].blocks.length - 1;
    var bi = Math.max(0, Math.min(last, Number(position.b) || 0));
    if (position.ver !== META.version && position.s && secByKey[position.s] && secByKey[position.s].ci === ci) {
      // the book changed since the position was saved: trust the section, not the block number
      var secs = book[ci].secs;
      var start = secByKey[position.s].bi;
      var end = last + 1;
      for (var j = 0; j < secs.length; j++) if (secs[j].i > start) { end = secs[j].i; break; }
      if (bi < start || bi >= end) bi = start;
    }
    return { ci: ci, bi: bi };
  }
  function updateProgress() {
    if (view !== 'chapter') return;
    var room = main.scrollHeight - main.clientHeight;
    var pct = room > 4 ? Math.max(0, Math.min(100, Math.round(main.scrollTop / room * 100))) : 100;
    $('progress-fill').style.width = pct + '%';
    $('progress').setAttribute('aria-valuenow', String(pct));
  }
  function onScroll() {
    if (scrollTick) return;
    scrollTick = true;
    window.requestAnimationFrame(function () {
      scrollTick = false;
      updateProgress();
      clearTimeout(saveTimer);
      saveTimer = setTimeout(savePosition, 350);
    });
  }

  // ---------------------------------------------------------------- views and routing
  var VIEWS = ['cover', 'contents', 'chapter', 'search', 'bookmarks', 'wait'];
  function showView(name) {
    for (var i = 0; i < VIEWS.length; i++) $('view-' + VIEWS[i]).hidden = VIEWS[i] !== name;
    view = name;
    $('progress').hidden = name !== 'chapter';
    $('nav-contents').classList.toggle('is-here', name === 'contents');
    $('nav-search').classList.toggle('is-here', name === 'search');
    $('nav-bookmarks').classList.toggle('is-here', name === 'bookmarks');
  }
  function parseHash(hs) {
    var s = String(hs || '').replace(/^#/, '');
    if (s === '' || s === 'cover') return { view: 'cover' };
    if (s === 'contents' || s === 'search' || s === 'bookmarks') return { view: s };
    var m = /^(c-[0-9a-f]+)(?:-b([0-9]+))?$/.exec(s);
    if (m) return { view: 'chapter', key: m[1], b: m[2] != null ? Number(m[2]) : null };
    if (/^s-[0-9a-f]+$/.test(s)) return { view: 'chapter', key: s, b: null };
    return null;
  }
  function leaveView() {
    if (view === 'chapter') { clearTimeout(saveTimer); savePosition(); }
    else if (view !== 'wait') listScroll[view] = main.scrollTop;
  }
  function applyRoute(r, opts) {
    opts = opts || {};
    if (!r) return;
    if (r.view !== 'cover' && !book) {
      pendingRoute = [r, opts];
      leaveView();
      showView('wait');
      $('wait-text').textContent = bookError ? 'تعذّر تحميل نص الكتاب. تأكد من الاتصال بالإنترنت، ثم اضغط «أعد المحاولة».' : 'جارٍ تحميل الكتاب…';
      $('btn-reload').hidden = !bookError;
      return;
    }
    if (r.view === 'chapter') {
      var ci = chByKey[r.key];
      var target = r.b;
      if (ci == null && secByKey[r.key]) { ci = secByKey[r.key].ci; target = secByKey[r.key].bi; }
      if (ci == null) {
        toast('هذا الموضع غير موجود في النسخة الحالية من الكتاب.');
        r = { view: 'contents' };
      } else {
        leaveView();
        openChapter(ci, target, opts);
        return;
      }
    }
    leaveView();
    if (r.view === 'contents') paintToc();
    if (r.view === 'bookmarks') renderMarks();
    if (r.view === 'cover') paintCover();
    showView(r.view);
    main.scrollTop = opts.history || r.view === 'search' ? (listScroll[r.view] || 0) : (r.view === 'contents' ? (listScroll.contents || 0) : 0);
    if (r.view === 'search' && !search.q && !opts.history) {
      try { $('q').focus({ preventScroll: true }); } catch (e) { /* no focus */ }
    }
  }
  function openChapter(ci, target, opts) {
    if (curCi !== ci) renderChapter(ci);
    showView('chapter');
    var bi = null;
    var doFlash = false;
    if (target != null && target < book[ci].blocks.length) { bi = target; doFlash = !!opts.flash; }
    else if (opts.listen && listen.pos && listen.pos.ci === ci) bi = listen.pos.bi;
    else if (opts.resume || opts.initial) {
      var p = resolvePosition();
      if (p && p.ci === ci) bi = p.bi;
    } else if (opts.history && memo[ci] != null) bi = memo[ci];
    scrollToBlock(bi || 0);
    if (doFlash) flash(bi);
    if (listen.status !== 'idle' && listen.pos && listen.pos.ci === ci) markReading(listen.pos.bi, !!opts.listen);
    updateProgress();
    savePosition();
  }
  function go(name, opts) {
    var hash = '#' + name;
    applyRoute(parseHash(hash), opts || {});
    lastHash = hash;
    try { if (window.location.hash !== hash) window.location.hash = hash; } catch (e) { /* the view is already shown */ }
  }
  function blockHash(ci, bi) { return book[ci].k + (bi ? '-b' + bi : ''); }

  // ---------------------------------------------------------------- cover and contents
  function paintCover() {
    var p = resolvePosition();
    $('btn-start-lbl').textContent = p ? 'تابع القراءة' : 'ابدأ القراءة';
    var sub = $('btn-start-sub');
    sub.hidden = !p;
    sub.textContent = p ? book[p.ci].t : '';
  }
  function buildToc() {
    var toc = $('toc');
    toc.textContent = '';
    for (var ci = 0; ci < book.length; ci++) {
      var ch = book[ci];
      var li = h('li', { class: 'toc-item' });
      var row = h('div', { class: 'toc-row' });
      var open = h('button', { type: 'button', class: 'toc-ch', 'data-ck': ch.k });
      open.appendChild(h('span', { class: 'toc-n' }, /^الباب/.test(ch.t) ? ar(ch.n - 1) : '◆'));
      open.appendChild(h('span', { class: 'toc-t' }, ch.t));
      var here = h('span', { class: 'toc-here' }, 'توقفت هنا');
      here.hidden = true;
      open.appendChild(here);
      row.appendChild(open);
      li.appendChild(row);
      if (ch.secs.length) {
        var id = 'toc-s-' + ch.n;
        var x = h('button', { type: 'button', class: 'toc-x', 'aria-expanded': 'false', 'aria-controls': id,
          'aria-label': 'أقسام ' + ch.t + ': ' + countWord(ch.secs.length, 'قسم واحد', 'قسمان', 'أقسام', 'قسمًا') });
        x.appendChild(h('span', null, countWord(ch.secs.length, 'قسم واحد', 'قسمان', 'أقسام', 'قسمًا')));
        x.appendChild(h('span', { class: 'chev', 'aria-hidden': 'true' }));
        row.appendChild(x);
        var ul = h('ul', { class: 'toc-secs', id: id });
        ul.hidden = true;
        for (var s = 0; s < ch.secs.length; s++) {
          var sl = h('li');
          sl.appendChild(h('button', { type: 'button', class: 'toc-sec' + (ch.secs[s].ay ? ' is-ayah' : ''), 'data-sk': ch.secs[s].k }, ch.secs[s].t));
          ul.appendChild(sl);
        }
        li.appendChild(ul);
      }
      toc.appendChild(li);
    }
  }
  function paintToc() {
    var p = resolvePosition();
    var card = $('resume');
    card.hidden = !p;
    var secKey = null;
    if (p) {
      var sec = sectionAt(p.ci, p.bi);
      secKey = sec ? sec.k : null;
      $('resume-ttl').textContent = book[p.ci].t + (sec ? ' — ' + sec.t : '');
    }
    var rows = $('toc').querySelectorAll('.toc-ch');
    for (var i = 0; i < rows.length; i++) {
      var on = !!p && i === p.ci;
      rows[i].classList.toggle('is-here', on);
      rows[i].lastChild.hidden = !on;
    }
    var secs = $('toc').querySelectorAll('.toc-sec');
    for (var j = 0; j < secs.length; j++) secs[j].classList.toggle('is-here', secs[j].getAttribute('data-sk') === secKey);
  }

  // ---------------------------------------------------------------- bookmarks
  function saveMarks() { store.set('bookmarks', { v: 1, items: marks }); }
  function describeKey(key) {
    if (chByKey[key] != null) return { c: key, t: book[chByKey[key]].t, ct: '' };
    var s = secByKey[key];
    if (!s) return null;
    var ch = book[s.ci];
    var blk = ch.blocks[s.bi];
    return { c: ch.k, t: T.plain(blk.c), ct: ch.t, ay: isAyahOnly(blk.c) ? 1 : 0 };
  }
  function toggleMark(key) {
    var idx = -1;
    for (var i = 0; i < marks.length; i++) if (marks[i].k === key) idx = i;
    if (idx >= 0) {
      marks.splice(idx, 1);
      toast('أُزيلت العلامة.');
    } else {
      var d = describeKey(key);
      if (!d) return;
      marks.push({ k: key, c: d.c, t: d.t, ct: d.ct, ay: d.ay || 0, at: Date.now() });
      toast('أُضيفت العلامة. تجدها في «العلامات» أعلى الصفحة.');
    }
    saveMarks();
    var btns = $('chapter').querySelectorAll('[data-mark]');
    for (var j = 0; j < btns.length; j++) paintMarkButton(btns[j]);
  }
  function resolveMark(m) {
    if (secByKey[m.k]) return secByKey[m.k];
    if (chByKey[m.k] != null) return { ci: chByKey[m.k], bi: 0 };
    // the book changed: look for the same title, then fall back to the chapter
    for (var ci = 0; ci < book.length; ci++) {
      if (!m.ct && book[ci].t === m.t) return { ci: ci, bi: 0 };
      for (var s = 0; s < book[ci].secs.length; s++) {
        if (book[ci].secs[s].t === m.t && (!m.ct || book[ci].t === m.ct)) return { ci: ci, bi: book[ci].secs[s].i };
      }
    }
    if (chByKey[m.c] != null) return { ci: chByKey[m.c], bi: 0 };
    return null;
  }
  function renderMarks() {
    var list = $('marks');
    list.textContent = '';
    $('marks-empty').hidden = marks.length > 0;
    for (var i = 0; i < marks.length; i++) {
      var m = marks[i];
      var li = h('li', { class: 'mark-item' });
      var open = h('button', { type: 'button', class: 'mark-open', 'data-i': String(i) });
      open.appendChild(h('span', { class: 'mk-t' + (m.ay ? ' is-ayah' : '') }, m.t));
      open.appendChild(h('span', { class: 'mk-c' }, m.ct ? m.ct : 'باب كامل'));
      li.appendChild(open);
      li.appendChild(h('button', { type: 'button', class: 'btn btn-quiet mark-del', 'data-i': String(i), 'aria-label': 'احذف العلامة: ' + m.t }, 'احذف'));
      list.appendChild(li);
    }
    $('marks-undo').hidden = !undoMark;
  }

  // ---------------------------------------------------------------- search
  function ensureIndex() {
    if (search.index) return search.index;
    var idx = [];
    for (var ci = 0; ci < book.length; ci++) {
      var blocks = book[ci].blocks;
      var sec = '';
      for (var bi = 0; bi < blocks.length; bi++) {
        var b = blocks[bi];
        if (b.y === 'h' && b.l === 3) sec = T.plain(b.c);
        var text = T.blockPlain(b);
        if (!text) continue;
        idx.push({ ci: ci, bi: bi, text: text, fold: T.fold(text), sec: bi === 0 ? '' : sec });
      }
    }
    search.index = idx;
    return idx;
  }
  function runSearch(q) {
    search.q = q;
    search.results = [];
    search.exact = 0;
    search.shown = 0;
    $('results').textContent = '';
    $('btn-more').hidden = true;
    var fq = T.fold(q);
    if (!book) { $('search-status').textContent = 'جارٍ تحميل الكتاب…'; return; }
    if (fq.length < 2) {
      $('search-status').textContent = q.trim() ? 'اكتب حرفين على الأقل.' : '';
      return;
    }
    var terms = fq.split(' ').filter(Boolean);
    var idx = ensureIndex();
    var exact = [];
    var loose = [];
    for (var i = 0; i < idx.length; i++) {
      var e = idx[i];
      var at = e.fold.indexOf(fq);
      if (at >= 0) { exact.push({ e: e, at: at, len: fq.length }); continue; }
      if (terms.length < 2) continue;
      var first = -1;
      var firstLen = 0;
      var all = true;
      for (var t = 0; t < terms.length; t++) {
        var p = e.fold.indexOf(terms[t]);
        if (p < 0) { all = false; break; }
        if (first < 0 || p < first) { first = p; firstLen = terms[t].length; }
      }
      if (all) loose.push({ e: e, at: first, len: firstLen });
    }
    search.results = exact.concat(loose);
    search.exact = exact.length;
    search.terms = terms;
    search.phrase = fq;
    var n = search.results.length;
    $('search-status').textContent = n ? countWord(n, 'نتيجة واحدة', 'نتيجتان', 'نتائج', 'نتيجة') : 'لا توجد نتائج. جرّب كلمة أقصر أو صيغة أخرى.';
    showMoreResults();
  }
  function snippet(r, parent) {
    var s = r.e.text;
    var fm = T.foldMap(s);
    var map = fm.map;
    var last = map.length - 1;
    var oStart = map[Math.min(r.at, last)];
    var oEnd = map[Math.min(r.at + r.len, last)];
    var from = Math.max(0, oStart - 45);
    var to = Math.min(s.length, oEnd + 110);
    if (from > 0) { var sp = s.indexOf(' ', from); if (sp >= 0 && sp < oStart) from = sp + 1; }
    if (to < s.length) { var sp2 = s.lastIndexOf(' ', to); if (sp2 > oEnd) to = sp2; }
    var needles = [search.phrase].concat(search.terms);
    var ranges = [];
    for (var t = 0; t < needles.length; t++) {
      var needle = needles[t];
      var p = 0;
      while (needle && (p = fm.text.indexOf(needle, p)) >= 0) {
        var a = map[p];
        var b = map[Math.min(p + needle.length, last)];
        if (a >= from && b <= to && b > a) ranges.push([a, b]);
        p += needle.length;
      }
    }
    ranges.sort(function (x, y) { return x[0] - y[0] || y[1] - x[1]; });
    var pos = from;
    if (from > 0) parent.appendChild(doc.createTextNode('… '));
    for (var i = 0; i < ranges.length; i++) {
      if (ranges[i][0] < pos) continue;
      if (ranges[i][0] > pos) parent.appendChild(doc.createTextNode(s.slice(pos, ranges[i][0])));
      parent.appendChild(h('mark', null, s.slice(ranges[i][0], ranges[i][1])));
      pos = ranges[i][1];
    }
    if (pos < to) parent.appendChild(doc.createTextNode(s.slice(pos, to)));
    if (to < s.length) parent.appendChild(doc.createTextNode(' …'));
  }
  function showMoreResults() {
    var list = $('results');
    var end = Math.min(search.results.length, search.shown + RESULTS_STEP);
    for (var i = search.shown; i < end; i++) {
      var r = search.results[i];
      if (i === search.exact && search.exact > 0) {
        list.appendChild(h('li', { class: 'res-group' }, 'نتائج فيها الكلمات متفرقة:'));
      }
      var li = h('li');
      var btn = h('button', { type: 'button', class: 'result', 'data-i': String(i) });
      btn.appendChild(h('span', { class: 'res-where' }, book[r.e.ci].t + (r.e.sec ? ' — ' + r.e.sec : '')));
      var sn = h('span', { class: 'res-snip' });
      snippet(r, sn);
      btn.appendChild(sn);
      li.appendChild(btn);
      list.appendChild(li);
    }
    search.shown = end;
    $('btn-more').hidden = end >= search.results.length;
  }

  // ---------------------------------------------------------------- settings
  function effectiveTheme() {
    if (settings.theme) return settings.theme;
    var host = rootEl.getAttribute('data-theme');
    if (host === 'dark') return 'dark';
    if (host === 'light') return 'light';
    try { return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'; } catch (e) { return 'light'; }
  }
  function applySettings() {
    rootEl.setAttribute('data-size', String(settings.size));
    if (settings.theme) rootEl.setAttribute('data-reader-theme', settings.theme);
    else rootEl.removeAttribute('data-reader-theme');
    $('size-label').textContent = 'الحجم ' + ar(settings.size + 1) + ' من ' + ar(SIZE_COUNT);
    $('size-down').disabled = settings.size <= 0;
    $('size-up').disabled = settings.size >= SIZE_COUNT - 1;
    var eff = effectiveTheme();
    var picks = doc.querySelectorAll('[data-theme-pick]');
    for (var i = 0; i < picks.length; i++) picks[i].setAttribute('aria-pressed', picks[i].getAttribute('data-theme-pick') === eff ? 'true' : 'false');
    var ri = RATES.indexOf(settings.rate);
    var ids = ['pl', 'set'];
    for (var j = 0; j < ids.length; j++) {
      $(ids[j] + '-speed').textContent = rateLabel(settings.rate);
      $(ids[j] + '-slower').disabled = ri <= 0;
      $(ids[j] + '-faster').disabled = ri >= RATES.length - 1;
    }
    $('set-skip').checked = settings.skipAyat;
  }
  function setSize(delta) {
    var next = Math.max(0, Math.min(SIZE_COUNT - 1, settings.size + delta));
    if (next === settings.size) return;
    var keep = view === 'chapter' ? topBlock() : null;
    settings.size = next;
    saveSettings();
    applySettings();
    if (keep != null) { scrollToBlock(keep); updateProgress(); }
  }
  function setRate(delta) {
    var i = Math.max(0, Math.min(RATES.length - 1, RATES.indexOf(settings.rate) + delta));
    if (RATES[i] === settings.rate) return;
    settings.rate = RATES[i];
    saveSettings();
    applySettings();
    if (player) player.setRate(settings.rate);
  }
  function setVoice(value) {
    settings.voice = value;
    saveSettings();
    fillVoices();
    if (player) player.setVoice(value);
  }
  function fillVoices() {
    var groups = player ? player.voiceOptions() : [{ label: '', items: [{ value: '', label: 'الصوت الافتراضي' }] }];
    var known = false;
    var g, i;
    for (g = 0; g < groups.length; g++) for (i = 0; i < groups[g].items.length; i++) if (groups[g].items[i].value === settings.voice) known = true;
    var selects = [$('pl-voice'), $('set-voice')];
    for (var s = 0; s < selects.length; s++) {
      var sel = selects[s];
      sel.textContent = '';
      for (g = 0; g < groups.length; g++) {
        var parent = sel;
        if (groups[g].label) { parent = h('optgroup', { label: groups[g].label }); sel.appendChild(parent); }
        for (i = 0; i < groups[g].items.length; i++) parent.appendChild(h('option', { value: groups[g].items[i].value }, groups[g].items[i].label));
      }
      sel.value = known ? settings.voice : '';
    }
    var claude = player ? player.usesClaude() : false;
    var notes = doc.querySelectorAll('[data-voice-note]');
    for (var n = 0; n < notes.length; n++) notes[n].textContent = claude ? NOTE_CLAUDE : NOTE_DEVICE;
  }

  // ---------------------------------------------------------------- sheets (settings, audio help)
  function openSheet(id, opener) {
    closeSheet();
    var el = $(id);
    el.hidden = false;
    sheetOpen = el;
    sheetOpener = opener || null;
    var panel = el.querySelector('.sheet-panel');
    panel.scrollTop = 0;
    try { panel.focus({ preventScroll: true }); } catch (e) { /* no focus */ }
  }
  function closeSheet() {
    if (!sheetOpen) return;
    sheetOpen.hidden = true;
    sheetOpen = null;
    if (sheetOpener && sheetOpener.focus) { try { sheetOpener.focus({ preventScroll: true }); } catch (e) { /* no focus */ } }
    sheetOpener = null;
  }
  function pageUrl() {
    if (META.url) return META.url;
    var here = '';
    try { here = String(window.location.href).split('#')[0]; } catch (e) { here = ''; }
    var framed = false;
    try { framed = window.top !== window.self; } catch (e2) { framed = true; }
    if (framed) {
      var ref = '';
      try { ref = doc.referrer || ''; } catch (e3) { ref = ''; }
      if (/^https:\/\/[^/]+\/.+/.test(ref)) return ref;
    }
    return /^https?:\/\//.test(here) ? here : '';
  }
  var HELP_TEXT = {
    'no-engine': 'هذه النافذة لا تدعم القراءة الصوتية. افتح الكتاب في متصفح Chrome على هاتفك، ثم اضغط «استمع» هناك.',
    'no-arabic-voice': 'لا يوجد في هذا الجهاز صوت عربي يقرأ النص.',
    'device-failed': 'لم يستطع صوت الجهاز قراءة النص العربي.',
    'claude-off': 'القراءة الصوتية متوقفة في هذه النافذة، ولا يوجد في الجهاز صوت عربي بديل.'
  };
  function showAudioHelp(reason) {
    $('ah-why').textContent = HELP_TEXT[reason] || HELP_TEXT['device-failed'];
    var url = pageUrl();
    $('ah-open-wrap').hidden = !url;
    $('ah-url-wrap').hidden = !url;
    if (url) { $('ah-open').setAttribute('href', url); $('ah-url').textContent = url; }
    openSheet('audiohelp', null);
  }

  // ---------------------------------------------------------------- listening
  function markReading(bi, scroll) {
    var el = blockEls[bi];
    if (readingEl && readingEl !== el) readingEl.classList.remove('is-reading');
    readingEl = el || null;
    if (!el || !el.hasAttribute('data-b')) return;
    el.classList.add('is-reading');
    if (scroll && Date.now() - userScrollAt > 6000) scrollToBlock(bi, 'center');
  }
  function clearReading() {
    if (readingEl) readingEl.classList.remove('is-reading');
    readingEl = null;
  }
  function paintPlayer() {
    var st = listen.status;
    $('player').hidden = st === 'idle';
    if (st === 'idle') { rootEl.removeAttribute('data-listening'); clearReading(); $('toast').style.bottom = ''; return; }
    rootEl.setAttribute('data-listening', st);
    $('pl-kicker').textContent = st === 'playing' ? 'يُقرأ الآن' : (st === 'paused' ? 'القراءة متوقفة مؤقتًا' : 'جارٍ تجهيز الصوت…');
    $('pl-play-lbl').textContent = st === 'playing' ? 'إيقاف مؤقت' : (st === 'paused' ? 'تشغيل' : 'جارٍ التجهيز');
    $('pl-ico').className = 'ico ' + (st === 'playing' ? 'pause' : (st === 'paused' ? 'play' : 'wait'));
    var pos = listen.pos;
    var text = '';
    if (pos && book && book[pos.ci]) {
      var sec = sectionAt(pos.ci, pos.bi);
      text = book[pos.ci].t + (sec ? ' — ' + sec.t : '');
    }
    $('pl-text').textContent = text;
    $('pl-title').setAttribute('aria-label', 'انتقل إلى موضع القراءة: ' + text);
  }
  function onPlayer(type, d) {
    if (type === 'state') {
      listen.status = d.status;
      listen.engine = d.engine;
      if (d.pos) listen.pos = d.pos;
      paintPlayer();
      fillVoices();
    } else if (type === 'line') {
      var prev = listen.pos;
      listen.pos = d;
      if (view === 'chapter' && curCi === d.ci) markReading(d.bi, true);
      else if (view === 'chapter' && prev && prev.ci === curCi && prev.ci !== d.ci) go(book[d.ci].k, { listen: true });
      paintPlayer();
    } else if (type === 'voices') {
      fillVoices();
      rootEl.setAttribute('data-audio', d.ready);
    } else if (type === 'help') {
      showAudioHelp(d.reason);
    } else if (type === 'notice') {
      toast(d.text, 5200);
    } else if (type === 'end') {
      toast('انتهت القراءة: بلغنا آخر الكتاب.', 6000);
    }
  }
  function startListening(ci, bi) {
    if (!player) { showAudioHelp('no-engine'); return; }
    userScrollAt = 0;
    player.play(ci, bi);
  }

  // ---------------------------------------------------------------- book loading
  function indexBook() {
    chByKey = {};
    secByKey = {};
    for (var ci = 0; ci < book.length; ci++) {
      chByKey[book[ci].k] = ci;
      for (var s = 0; s < book[ci].secs.length; s++) secByKey[book[ci].secs[s].k] = { ci: ci, bi: book[ci].secs[s].i };
    }
  }
  function loadBook() {
    var inline = readJson('book-data');
    if (inline && inline.length) return Promise.resolve(inline);
    if (!META.data || !window.fetch) return Promise.reject(new Error('no data'));
    return window.fetch(META.data).then(function (r) {
      if (!r.ok) throw new Error('http ' + r.status);
      return r.json();
    });
  }
  function bootBook() {
    bookError = false;
    loadBook().then(function (data) {
      if (!Array.isArray(data) || !data.length) throw new Error('empty book');
      book = data;
      indexBook();
      buildToc();
      paintCover();
      if (pendingRoute) {
        var pr = pendingRoute;
        pendingRoute = null;
        applyRoute(pr[0], pr[1]);
      }
      if (search.q) runSearch(search.q);
    }).catch(function () {
      bookError = true;
      if (view === 'wait') {
        $('wait-text').textContent = 'تعذّر تحميل نص الكتاب. تأكد من الاتصال بالإنترنت، ثم اضغط «أعد المحاولة».';
        $('btn-reload').hidden = false;
      }
    });
  }

  // ---------------------------------------------------------------- wiring
  function wire() {
    $('nav-contents').addEventListener('click', function () { go('contents'); });
    $('nav-search').addEventListener('click', function () { go('search'); });
    $('nav-bookmarks').addEventListener('click', function () { go('bookmarks'); });
    $('nav-settings').addEventListener('click', function () { applySettings(); fillVoices(); openSheet('settings', $('nav-settings')); });
    $('btn-toc').addEventListener('click', function () { go('contents'); });
    $('btn-cover').addEventListener('click', function () { go('cover'); });
    $('btn-reload').addEventListener('click', function () {
      $('wait-text').textContent = 'جارٍ تحميل الكتاب…';
      $('btn-reload').hidden = true;
      bootBook();
    });
    $('btn-start').addEventListener('click', function () {
      if (!book) { go('contents'); return; }
      var p = resolvePosition();
      if (p) go(book[p.ci].k, { resume: true }); else go(book[0].k);
    });
    $('btn-resume').addEventListener('click', function () {
      var p = resolvePosition();
      if (p) go(book[p.ci].k, { resume: true });
    });

    $('toc').addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      if (b.classList.contains('toc-x')) {
        var open = b.getAttribute('aria-expanded') !== 'true';
        b.setAttribute('aria-expanded', open ? 'true' : 'false');
        $(b.getAttribute('aria-controls')).hidden = !open;
      } else if (b.hasAttribute('data-ck')) {
        go(b.getAttribute('data-ck'));
      } else if (b.hasAttribute('data-sk')) {
        go(b.getAttribute('data-sk'));
      }
    });

    $('chapter').addEventListener('click', function (e) {
      var ctl = e.target.closest('button, a, select, input, label');
      if (ctl) {
        if (ctl.hasAttribute('data-listen')) startListening(curCi, Number(ctl.getAttribute('data-listen')));
        else if (ctl.hasAttribute('data-mark')) toggleMark(ctl.getAttribute('data-mark'));
        else if (ctl.hasAttribute('data-ch')) go(book[Number(ctl.getAttribute('data-ch'))].k);
        else if (ctl.hasAttribute('data-go')) go(ctl.getAttribute('data-go'));
        return;
      }
      if (listen.status === 'idle') return;
      var blk = e.target.closest('[data-b]');
      var picked = '';
      try { picked = String(window.getSelection()); } catch (e2) { picked = ''; }
      if (blk && !picked) startListening(curCi, Number(blk.getAttribute('data-b')));
    });

    $('search-form').addEventListener('submit', function (e) {
      e.preventDefault();
      runSearch($('q').value);
      try { $('q').blur(); } catch (e2) { /* keep focus */ }
    });
    var typing = 0;
    $('q').addEventListener('input', function () {
      clearTimeout(typing);
      typing = setTimeout(function () { runSearch($('q').value); }, 300);
    });
    $('btn-more').addEventListener('click', showMoreResults);
    $('results').addEventListener('click', function (e) {
      var b = e.target.closest('.result');
      if (!b) return;
      var r = search.results[Number(b.getAttribute('data-i'))];
      if (r) go(blockHash(r.e.ci, r.e.bi), { flash: true });
    });

    $('marks').addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      var i = Number(b.getAttribute('data-i'));
      var m = marks[i];
      if (!m) return;
      if (b.classList.contains('mark-del')) {
        undoMark = { i: i, m: m };
        marks.splice(i, 1);
        saveMarks();
        renderMarks();
      } else {
        var p = resolveMark(m);
        if (p) go(blockHash(p.ci, p.bi), { flash: p.bi > 0 });
        else toast('تغيّر موضع هذه العلامة بعد تحديث الكتاب.');
      }
    });
    $('btn-undo').addEventListener('click', function () {
      if (!undoMark) return;
      marks.splice(Math.min(undoMark.i, marks.length), 0, undoMark.m);
      undoMark = null;
      saveMarks();
      renderMarks();
    });

    $('size-down').addEventListener('click', function () { setSize(-1); });
    $('size-up').addEventListener('click', function () { setSize(1); });
    var picks = doc.querySelectorAll('[data-theme-pick]');
    for (var i = 0; i < picks.length; i++) {
      picks[i].addEventListener('click', function () {
        settings.theme = this.getAttribute('data-theme-pick');
        saveSettings();
        applySettings();
      });
    }
    $('set-slower').addEventListener('click', function () { setRate(-1); });
    $('set-faster').addEventListener('click', function () { setRate(1); });
    $('pl-slower').addEventListener('click', function () { setRate(-1); });
    $('pl-faster').addEventListener('click', function () { setRate(1); });
    $('set-voice').addEventListener('change', function () { setVoice(this.value); });
    $('pl-voice').addEventListener('change', function () { setVoice(this.value); });
    $('set-skip').addEventListener('change', function () {
      settings.skipAyat = this.checked;
      saveSettings();
      if (player) player.refreshText();
    });

    $('pl-play').addEventListener('click', function () { if (player) player.toggle(); });
    $('pl-prev').addEventListener('click', function () { if (player) player.prev(); });
    $('pl-next').addEventListener('click', function () { if (player) player.next(); });
    $('pl-close').addEventListener('click', function () { if (player) player.stop(); });
    $('pl-more').addEventListener('click', function () {
      var open = this.getAttribute('aria-expanded') !== 'true';
      this.setAttribute('aria-expanded', open ? 'true' : 'false');
      $('pl-panel').hidden = !open;
    });
    $('pl-title').addEventListener('click', function () {
      if (listen.pos && book) { userScrollAt = 0; go(blockHash(listen.pos.ci, listen.pos.bi), { listen: true }); }
    });

    doc.addEventListener('click', function (e) {
      if (sheetOpen && e.target.closest('[data-close]')) closeSheet();
    });
    doc.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && sheetOpen) closeSheet();
    });
    $('ah-retry').addEventListener('click', function () {
      closeSheet();
      if (player) player.retry();
    });
    $('ah-copy').addEventListener('click', function () {
      var url = pageUrl();
      var done = function () { toast('نُسخ الرابط. الصقه في متصفح Chrome.'); };
      var manual = function () { toast('اضغط مطوّلًا على الرابط لنسخه.'); };
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done, manual);
        else manual();
      } catch (e) { manual(); }
    });

    main.addEventListener('scroll', onScroll, { passive: true });
    var touched = function () { userScrollAt = Date.now(); };
    main.addEventListener('touchmove', touched, { passive: true });
    main.addEventListener('wheel', touched, { passive: true });
    window.addEventListener('resize', updateProgress);
    window.addEventListener('hashchange', function () {
      if (window.location.hash === lastHash) return;
      lastHash = window.location.hash;
      applyRoute(parseHash(lastHash), { history: true });
    });
    window.addEventListener('pagehide', function () { if (view === 'chapter') savePosition(); });
  }

  // ---------------------------------------------------------------- start
  var started = false;
  function start(hot) {
    if (started) return;
    started = true;
    applySettings();
    wire();
    if (window.FatihaSpeech) {
      player = window.FatihaSpeech.createPlayer({
        book: function () { return book || []; },
        settings: function () { return settings; },
        opts: window.FATIHA_OPTS || {},
        on: onPlayer
      });
    }
    fillVoices();
    if (hot && typeof hot.q === 'string' && hot.q) { search.q = hot.q; $('q').value = hot.q; }
    try { lastHash = window.location.hash || ''; } catch (e) { lastHash = ''; }
    var first = parseHash(lastHash) || { view: 'cover' };
    bootBook();
    if (first.view !== 'cover') applyRoute(first, { initial: true });
  }

  // A republish reloads the page: hand the little unsaved state (the search words) to the new copy.
  var hot = null;
  try { hot = window.claude && window.claude.hot ? window.claude.hot : null; } catch (e) { hot = null; }
  try { if (hot && typeof hot.snapshot === 'function') hot.snapshot(function () { return { q: search.q }; }); } catch (e) { /* optional */ }
  if (hot && typeof hot.ready === 'function') {
    try { hot.ready(function (d) { start(d || {}); }); } catch (e) { start({}); }
    setTimeout(function () { start({}); }, 1500);
  } else {
    start((hot && hot.data) || {});
  }
})();
