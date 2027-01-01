/* text.js — pure text helpers: Arabic-tolerant search folding, plain text of blocks,
   text prepared for speech, and splitting into chunks. No DOM here; also runs in node for tests. */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FatihaText = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var T = {};

  // ---------------------------------------------------------------- digits
  T.arDigits = function (n) {
    return String(n).replace(/[0-9]/g, function (d) { return String.fromCharCode(0x0660 + Number(d)); });
  };

  // ---------------------------------------------------------------- search folding
  // Tashkeel, Qur'anic marks, tatweel and invisible marks are dropped.
  var DROP = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u00AD]/;
  var LETTER = /[\p{L}\p{N}]/u;
  var FOLD = {
    'أ': 'ا', 'إ': 'ا', 'آ': 'ا', 'ٱ': 'ا',
    'ى': 'ي', 'ی': 'ي', 'ے': 'ي', 'ئ': 'ي',
    'ة': 'ه', 'ہ': 'ه', 'ھ': 'ه',
    'ؤ': 'و', 'ک': 'ك', 'ء': ''
  };

  function foldChar(ch) {
    var c = ch.charCodeAt(0);
    if (c < 0x80) {
      if ((c >= 48 && c <= 57) || (c >= 97 && c <= 122)) return ch;
      if (c >= 65 && c <= 90) return ch.toLowerCase();
      return ' ';
    }
    if (DROP.test(ch)) return '';
    if (Object.prototype.hasOwnProperty.call(FOLD, ch)) return FOLD[ch];
    if (c >= 0x0660 && c <= 0x0669) return String.fromCharCode(c - 0x0660 + 48);
    if (c >= 0x06F0 && c <= 0x06F9) return String.fromCharCode(c - 0x06F0 + 48);
    if ((c >= 0xFB50 && c <= 0xFDFF) || (c >= 0xFE70 && c <= 0xFEFC)) {
      // presentation forms and ligatures such as ﷺ: fold their spelled-out form
      var wide = ch.normalize('NFKC');
      if (wide === ch) return ' ';
      var out = '';
      for (var i = 0; i < wide.length; i++) out += foldChar(wide.charAt(i));
      return out;
    }
    if (c >= 0xD800 && c <= 0xDFFF) return ' ';
    return LETTER.test(ch) ? ch.toLowerCase() : ' ';
  }

  // Returns the folded text and, for each folded character, its index in the source.
  T.foldMap = function (s) {
    var out = [];
    var map = [];
    var lastSpace = true;
    for (var i = 0; i < s.length; i++) {
      var f = foldChar(s.charAt(i));
      for (var j = 0; j < f.length; j++) {
        var ch = f.charAt(j);
        if (ch === ' ') {
          if (lastSpace) continue;
          lastSpace = true;
        } else {
          lastSpace = false;
        }
        out.push(ch);
        map.push(i);
      }
    }
    if (out.length && out[out.length - 1] === ' ') { out.pop(); map.pop(); }
    map.push(s.length);
    return { text: out.join(''), map: map };
  };
  T.fold = function (s) { return T.foldMap(s).text; };

  // ---------------------------------------------------------------- inline text
  function isUrl(s) { return /^\s*(https?:\/\/|www\.)\S+\s*$/i.test(s); }

  // mode 'plain': what the reader sees. mode 'speech': what the voice says.
  function inlineText(nodes, mode, opt) {
    var out = '';
    for (var i = 0; i < (nodes ? nodes.length : 0); i++) {
      var nd = nodes[i];
      if (typeof nd === 'string') { out += nd; continue; }
      switch (nd[0]) {
        case 'b': case 'i': out += inlineText(nd[1], mode, opt); break;
        case 'a': {
          var label = inlineText(nd[2], mode, opt);
          if (mode === 'speech' && isUrl(label)) label = '';
          out += label;
          break;
        }
        case 'q':
          if (mode !== 'speech') out += nd[1];
          else if (opt && opt.skipAyat) out += ' ، ';
          else out += ' ' + nd[1].replace(/[\uFD3E\uFD3F]/g, '') + ' ، ';
          break;
        case 'n': if (mode !== 'speech') out += nd[1]; break;
        case 'ref': out += mode === 'speech' ? ' ، ' + nd[1].replace(/[\[\]]/g, '') + ' ، ' : nd[1]; break;
        case 'c': out += nd[1]; break;
        case 'br': out += mode === 'speech' ? ' ، ' : ' '; break;
        default: break; // 'rv' (the review tag) is never text
      }
    }
    return out;
  }
  T.plain = function (nodes) { return inlineText(nodes, 'plain').replace(/\s+/g, ' ').trim(); };

  // Visible text of one block (used by search and by result snippets).
  T.blockPlain = function (b) {
    switch (b.y) {
      case 'th': case 'tr': return b.cells.map(T.plain).filter(Boolean).join(' — ');
      case 'v': return b.a ? T.plain(b.a) + ' … ' + T.plain(b.b) : T.plain(b.c);
      case 'pre': return b.x || '';
      case 'hr': return '';
      default: return T.plain(b.c);
    }
  };

  // ---------------------------------------------------------------- speech text
  var PUNCT_RANK = { '.': 4, '؟': 4, '?': 4, '!': 4, '؛': 3, ':': 2, '،': 1, ',': 1 };

  T.prepareSpeech = function (s) {
    s = String(s || '');
    s = s.replace(/(?:https?:\/\/|www\.)[^\s<>()\[\]«»،؛]+/gi, ' ');
    s = s.replace(/\[\s*ي[\u064B-\u0652]*ر[\u064B-\u0652]*ا[\u064B-\u0652]*ج[\u064B-\u0652]*ع[\u064B-\u0652]*\s*\]/g, ' ');
    // honorific signs are read out in full
    s = s.replace(/[\uFDFA\u0610]/g, ' صلى الله عليه وسلم ')
         .replace(/\uFDFB/g, ' جل جلاله ')
         .replace(/\uFDF2/g, 'الله')
         .replace(/\u0611/g, ' عليه السلام ')
         .replace(/\u0612/g, ' رحمه الله ')
         .replace(/\u0613/g, ' رضي الله عنه ');
    // «هـ» after a number, or standing alone, is the Hijri year mark
    s = s.replace(/([0-9\u0660-\u0669])\s*\u0647\u0640(?![\u0621-\u064A])/g, '$1 هجرية')
         .replace(/(^|[^\u0621-\u064A\u0640])\u0647\u0640(?![\u0621-\u064A])/g, '$1هجرية');
    // verse-number marks, then the ornaments themselves
    s = s.replace(/[\uFD3E\uFD3F]\s*[0-9\u0660-\u0669]+\s*[\uFD3E\uFD3F]/g, ' ')
         .replace(/\u06DD\s*[0-9\u0660-\u0669]*/g, ' ')
         .replace(/[\uFD3E\uFD3F\u06DE\u06E9]/g, ' ');
    s = s.replace(/([0-9\u0660-\u0669])\s*[-–]\s*([0-9\u0660-\u0669])/g, '$1 إلى $2');
    s = s.replace(/…|\.{3,}/g, ' ، ')
         .replace(/\s[-–—]\s/g, ' ، ')
         .replace(/[()\[\]{}]/g, ' ، ')
         .replace(/[«»"“”„‹›]/g, ' ')
         .replace(/[*_#|`~^\\<>=•·◆◇■□▪▫●○]/g, ' ')
         .replace(/[\u0640\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u00AD]/g, '')
         .replace(/\s+/g, ' ');
    // punctuation: no space before it, and only the strongest mark of a run is kept
    s = s.replace(/\s+([.؟?!؛:،,])/g, '$1');
    s = s.replace(/[.؟?!؛:،,](?:\s*[.؟?!؛:،,])+/g, function (run) {
      var best = '،';
      for (var i = 0; i < run.length; i++) {
        var ch = run.charAt(i);
        if (PUNCT_RANK[ch] && PUNCT_RANK[ch] > PUNCT_RANK[best]) best = ch;
      }
      return best;
    });
    s = s.replace(/([.؟?!؛:،,])(?=\S)/g, function (m, p, off, str) {
      // keep decimals and times such as 1.5 or 10:30 intact
      var prev = str.charAt(off - 1), next = str.charAt(off + 1);
      return (/[0-9\u0660-\u0669]/.test(prev) && /[0-9\u0660-\u0669]/.test(next)) ? p : p + ' ';
    });
    s = s.replace(/^[\s.؟?!؛:،,]+/, '').replace(/[\s،,:؛]+$/, '').trim();
    return /[\p{L}\p{N}]/u.test(s) ? s : '';
  };

  // Short key of a spoken text, used to find its recording: letters only, so tashkeel may change.
  T.speechKey = function (s) {
    s = String(s).replace(/[^\u0621-\u063A\u0641-\u064A0-9A-Za-z]/g, '');
    var a = 0x811c9dc5, b = 5381;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      a = Math.imul(a ^ c, 16777619) >>> 0;
      b = (Math.imul(b, 33) + c) >>> 0;
    }
    return a.toString(36) + '-' + b.toString(36);
  };

  // Text the voice reads for one block. headers: cells of the table's header row.
  T.blockSpeech = function (b, headers, opt) {
    var s = '';
    switch (b.y) {
      case 'h': s = inlineText(b.c, 'speech', opt) + '.'; break;
      case 'p': s = inlineText(b.c, 'speech', opt); break;
      case 'li': s = (b.m != null ? b.m + '، ' : '') + inlineText(b.c, 'speech', opt); break;
      case 'v': s = b.a ? inlineText(b.a, 'speech', opt) + ' ، ' + inlineText(b.b, 'speech', opt) : inlineText(b.c, 'speech', opt); break;
      case 'tr': {
        var parts = [];
        for (var i = 0; i < b.cells.length; i++) {
          var cell = T.prepareSpeech(inlineText(b.cells[i], 'speech', opt));
          if (!cell) continue;
          var head = headers && headers[i] ? T.prepareSpeech(inlineText(headers[i], 'speech', opt)) : '';
          parts.push(head ? head + ': ' + cell : cell);
        }
        return parts.join('. ');
      }
      case 'pre': s = b.x || ''; break;
      default: return ''; // 'th' is read with each row; 'hr' is silent
    }
    return T.prepareSpeech(s);
  };

  // ---------------------------------------------------------------- chunks
  var SPLITS = [/[.؟?!؛]+\s+/g, /[،,:]\s+/g, /\s+/g];

  function splitAfter(text, rx) {
    var out = [];
    var last = 0;
    var m;
    rx.lastIndex = 0;
    while ((m = rx.exec(text))) {
      var end = m.index + m[0].length;
      out.push(text.slice(last, end));
      last = end;
      if (m[0].length === 0) rx.lastIndex++;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }

  function pieces(text, level, max) {
    if (text.length <= max) return [text];
    if (level >= SPLITS.length) {
      var hard = [];
      var pos = 0;
      while (pos < text.length) {
        var end = Math.min(text.length, pos + max);
        // never cut between a letter and its marks
        while (end < text.length && end > pos + 1 && DROP.test(text.charAt(end))) end--;
        hard.push(text.slice(pos, end));
        pos = end;
      }
      return hard;
    }
    var out = [];
    var parts = splitAfter(text, SPLITS[level]);
    for (var i = 0; i < parts.length; i++) {
      var sub = pieces(parts[i], level + 1, max);
      for (var j = 0; j < sub.length; j++) out.push(sub[j]);
    }
    return out;
  }

  // Split at sentence punctuation first, then commas, then spaces; pack up to max characters.
  T.chunk = function (text, max) {
    text = String(text || '').replace(/\s+/g, ' ').trim();
    if (!text) return [];
    if (text.length <= max) return [text];
    var list = pieces(text, 0, max);
    var out = [];
    var cur = '';
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (!p.trim()) continue;
      if (cur && (cur + p).trim().length > max) { out.push(cur.trim()); cur = ''; }
      cur += p;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };

  return T;
});
