/* speech.js — the listening layer. Three steps, in this order:
   1. the platform's `tts` capability (a Claude voice): `await claude.use("tts")`, lines handed over a few at a time;
   2. the device's own Arabic voice through speechSynthesis, one short utterance at a time;
   3. neither: the page is told, and shows an explanation.
   The player reads block by block, reports the block being read, and walks from one chapter into the next. */
(function (root) {
  'use strict';

  var T = root.FatihaText;

  var DEFAULTS = {
    deviceChunk: 180,       // longest utterance for the device voice, in characters
    claudeLine: 700,        // longest line for the Claude voice
    claudeFirst: 1,         // lines handed over when a reading starts (one, so that the voice starts soon)
    claudeAhead: 3,         // lines added whenever fewer than two are waiting
    claudeStartMs: 12000,   // Claude voice: nothing heard after this long shows a hint, and the wait goes on
    claudeGiveUpMs: 75000,  // and this much later it counts as a failure
    resumeCheckMs: 6000,    // Claude voice: no sign of life this long after resume, start the line again
    startTimeoutMs: 7000,   // device voice: no start event after this long
    fastEndMs: 120,         // device voice: an utterance that "ends" faster than this was not spoken
    fastEndCount: 3,
    voicesWaitMs: 4000,     // how long the voice list is polled after load
    voiceStartWaitMs: 1500, // how long a first tap waits for the voice list
    ttsGraceMs: 1200,       // a tap waits this long for claude.use() when the device voice could serve
    ttsWaitMs: 75000,       // and this long when nothing else could
    cancelDelayMs: 80,
    busyRetryMs: 2000,
    busyRetries: 5,
    rateWaitMs: [4000, 12000],
    otherRetryMs: 1500
  };
  var CLAUDE_VOICES = [
    ['buttery', 'الصوت الأول: ناعم'],
    ['airy', 'الصوت الثاني: خفيف'],
    ['glassy', 'الصوت الثالث: صافٍ'],
    ['rounded', 'الصوت الرابع: رخيم']
  ];
  var STOP_CODES = { viewer_stopped: 1, stopped: 1, cancelled: 1, canceled: 1, aborted: 1, replaced: 1, interrupted: 1 };

  function noop() {}
  function quiet(p) { if (p && typeof p.then === 'function') p.then(noop, noop); }

  function createPlayer(cfg) {
    var opt = {};
    var key;
    for (key in DEFAULTS) opt[key] = DEFAULTS[key];
    for (key in (cfg.opts || {})) if (Object.prototype.hasOwnProperty.call(DEFAULTS, key)) opt[key] = cfg.opts[key];

    var emit = cfg.on || noop;
    var st = { status: 'idle', pos: null, engine: null };
    var tts = { state: 'none', api: null, coolUntil: 0 };
    var dev = { exists: false, arabic: [], listed: false, failed: false, force: false };
    var cache = {};
    var lastLine = null;
    var lastPos = null;
    var blockSince = 0;
    var waitTimer = 0;
    var waitDeadline = 0;
    var wake = null;
    var diag = root.__fatihaDiag = root.__fatihaDiag || [];
    function note(s) {
      try {
        diag.push(new Date().toISOString().slice(11, 19) + ' ' + s);
        if (diag.length > 80) diag.shift();
      } catch (e) { /* diagnostics must never break the reading */ }
    }

    function settings() { return cfg.settings() || {}; }
    function book() { return cfg.book() || []; }
    function rate() {
      var r = Number(settings().rate) || 1;
      return Math.max(0.7, Math.min(1.5, r));
    }

    // ------------------------------------------------------------ the text to read, line by line
    function headersOf(ci, bi) {
      var blocks = book()[ci].blocks;
      var g = blocks[bi].g;
      for (var i = bi - 1; i >= 0; i--) {
        var b = blocks[i];
        if (b.g !== g || (b.y !== 'tr' && b.y !== 'th')) break;
        if (b.y === 'th') return b.cells;
      }
      return null;
    }
    function linesOf(ci, bi, max) {
      var id = ci + ':' + bi + ':' + max;
      if (cache[id]) return cache[id];
      var ch = book()[ci];
      var b = ch && ch.blocks[bi];
      var out = [];
      if (b) out = T.chunk(T.blockSpeech(b, b.y === 'tr' ? headersOf(ci, bi) : null, { skipAyat: !!settings().skipAyat }), max);
      cache[id] = out;
      return out;
    }
    // The first line at or after pos, walking over silent blocks and into later chapters.
    function firstLine(pos, max) {
      var bk = book();
      var ci = pos.ci, bi = pos.bi, k = pos.k || 0;
      while (ci < bk.length) {
        var n = bk[ci].blocks.length;
        while (bi < n) {
          var lines = linesOf(ci, bi, max);
          if (k < lines.length) return { ci: ci, bi: bi, k: k, text: lines[k] };
          bi++;
          k = 0;
        }
        ci++;
        bi = 0;
        k = 0;
      }
      return null;
    }
    function prevBlock(pos) {
      var bk = book();
      var ci = pos.ci, bi = pos.bi - 1;
      while (ci >= 0) {
        while (bi >= 0) {
          if (linesOf(ci, bi, opt.deviceChunk).length) return { ci: ci, bi: bi, k: 0 };
          bi--;
        }
        ci--;
        if (ci >= 0) bi = bk[ci].blocks.length - 1;
      }
      return null;
    }

    // ------------------------------------------------------------ state shared with the page
    function lockScreen() {
      try {
        if (wake || !root.navigator || !root.navigator.wakeLock || !root.navigator.wakeLock.request) return;
        root.navigator.wakeLock.request('screen').then(function (s) {
          wake = s;
          if (s.addEventListener) s.addEventListener('release', function () { if (wake === s) wake = null; });
          if (st.status !== 'playing' && st.status !== 'preparing') unlockScreen();
        }, noop);
      } catch (e) { /* the screen may sleep */ }
    }
    function unlockScreen() {
      try {
        if (!wake) return;
        var s = wake;
        wake = null;
        quiet(s.release());
      } catch (e) { /* nothing to release */ }
    }
    function setStatus(s) {
      st.status = s;
      if (s === 'playing' || s === 'preparing') lockScreen(); else unlockScreen();
      emit('state', { status: s, engine: st.engine, pos: st.pos ? { ci: st.pos.ci, bi: st.pos.bi } : null });
    }
    function announce(pos) {
      st.pos = { ci: pos.ci, bi: pos.bi, k: pos.k || 0 };
      lastPos = st.pos;
      if (lastLine && lastLine.ci === pos.ci && lastLine.bi === pos.bi) return;
      lastLine = { ci: pos.ci, bi: pos.bi };
      blockSince = Date.now();
      emit('line', { ci: pos.ci, bi: pos.bi });
    }
    function deviceUsable() { return dev.exists && !dev.failed && !(dev.listed && !dev.arabic.length && !dev.force); }
    function claudeUsable() { return tts.state === 'ready' && Date.now() >= tts.coolUntil; }
    function wanted() {
      var v = String(settings().voice || '');
      return v.indexOf('device') === 0 ? 'device' : 'auto';
    }
    function recFile(pos) {
      if (!rec.map || rec.off || !pos) return null;
      var bk = book();
      var b = bk[pos.ci] && bk[pos.ci].blocks[pos.bi];
      if (!b) return null;
      var t = T.blockSpeech(b, b.y === 'tr' ? headersOf(pos.ci, pos.bi) : null, {});
      return (t && rec.map[T.speechKey(t)]) || null;
    }
    function pickEngine() {
      if (recFile(st.pos)) return 'rec';   // also for a block marked 'skip', which that engine passes over
      if (wanted() === 'device' && deviceUsable()) return 'device';
      if (claudeUsable()) return 'claude';
      if (tts.state === 'pending') return 'wait';
      if (deviceUsable()) return 'device';
      return null;
    }
    function emitVoices() {
      emit('voices', { ready: rec.map || claudeUsable() || deviceUsable() ? 'ready' : (tts.state === 'pending' ? 'pending' : 'none') });
    }
    function helpReason() {
      if (dev.exists && dev.listed && !dev.arabic.length) return 'no-arabic-voice';
      if (dev.exists && dev.failed) return 'device-failed';
      if (tts.state === 'refused') return 'claude-off';
      return 'no-engine';
    }

    // ------------------------------------------------------------ engine 0: recorded narration, one file per block
    // audio/index.json maps the spoken text of a block (T.speechKey) to its file, so a block whose
    // text was changed after the recording is read by the next engine instead of the old recording.
    var rec = {
      map: null, off: false, a: null, gen: 0, pos: null,
      load: function () {
        var self = this;
        if (!root.document.querySelector('meta[name="fatiha-audio"]')) return;   // this copy has no recordings
        if (typeof root.fetch !== 'function' || typeof root.Audio !== 'function' || !/^https?:/.test(String(root.location && root.location.protocol))) return;
        root.fetch('audio/index.json').then(function (r) { return r.ok ? r.json() : null; }).then(function (m) {
          if (m && m.files) { self.map = m.files; emitVoices(); }
        }).catch(noop);
      },
      start: function (pos) {
        var self = this;
        var g = ++this.gen;
        var ln = firstLine({ ci: pos.ci, bi: pos.bi, k: 0 }, opt.deviceChunk);
        if (!ln) { playerFinished('rec'); return; }
        var file = recFile(ln);
        if (!file) { this.handOver(ln, pos); return; }
        if (file === 'skip') { this.start({ ci: ln.ci, bi: ln.bi + 1, k: 0 }); return; }   // a list of sources: not read
        this.pos = { ci: ln.ci, bi: ln.bi, k: 0 };
        var a = this.a || (this.a = new root.Audio());
        a.onplaying = function () { if (g === self.gen) engineSpeaking('rec'); };
        a.onended = function () { if (g === self.gen) self.start({ ci: ln.ci, bi: ln.bi + 1, k: 0 }); };
        a.onerror = function () { if (g === self.gen) { self.gen++; self.fail('file'); } };
        announce(ln);
        a.src = 'audio/' + file;
        a.playbackRate = a.defaultPlaybackRate = rate();
        this.go(g);
        var nx = firstLine({ ci: ln.ci, bi: ln.bi + 1, k: 0 }, opt.deviceChunk);
        var nf = nx && recFile(nx);
        if (nf && nf !== 'skip') root.fetch('audio/' + nf).catch(noop);   // the next paragraph, ready in time
      },
      go: function (g) {
        var self = this;
        var p = this.a.play();
        if (p && p.catch) p.catch(function (e) {
          if (g !== self.gen || (e && e.name === 'AbortError')) return;
          if (e && e.name === 'NotAllowedError') { enginePaused('rec'); emit('notice', { text: 'اضغط «تشغيل» لبدء القراءة.' }); return; }
          self.gen++;
          self.fail(String((e && e.name) || 'play'));
        });
      },
      fail: function (code) {
        note('recording failed: ' + code);
        if (claudeUsable() || deviceUsable()) { this.off = true; begin(); return; }
        enginePaused('rec');
        emit('notice', { text: 'تعذّر تحميل التسجيل. تأكد من الإنترنت، ثم اضغط «تشغيل».' });
      },
      // The next block has no recording: another voice goes on from there, or the reading ends politely.
      handOver: function (ln, from) {
        if (claudeUsable() || deviceUsable() || tts.state === 'pending') {
          st.pos = { ci: ln.ci, bi: ln.bi, k: 0 };
          begin();
          return;
        }
        st.engine = null;
        st.pos = null;
        lastLine = null;
        setStatus('idle');
        emit('notice', { text: 'انتهى الجزء المسجّل بالصوت. يمكنك متابعة القراءة.' });
      },
      pause: function () { if (this.a) this.a.pause(); },
      resume: function () {
        if (this.a && this.a.src && !this.a.error && this.pos && st.pos && this.pos.ci === st.pos.ci && this.pos.bi === st.pos.bi) this.go(this.gen);
        else this.start(st.pos);
      },
      seek: function (pos) { this.stop(); this.pos = null; },
      stop: function () { this.gen++; if (this.a) this.a.pause(); },
      setRate: function (r) { if (this.a) this.a.playbackRate = this.a.defaultPlaybackRate = r; }
    };

    // ------------------------------------------------------------ engine 1: the Claude voice (tts capability)
    var claude = {
      t: null, session: 0, sent: [], cur: -1, dead: true, live: false, started: false, paused: false,
      nextPos: null, startPos: null, exhausted: true, seq: 0, lineEvents: false,
      lastIdle: null, retryTimer: 0, watch: 0, tries: { busy: 0, rate: 0, other: 0 }, alive: 0,
      shape: 0,   // 0: lines with language and options; 1: plain lines; 2: one plain string at a time

      attach: function (t) {
        var self = this;
        this.t = t;
        try { if (typeof t.onState === 'function') t.onState(function (e) { self.onState(e || {}); }); } catch (e1) { /* optional */ }
        try { if (typeof t.onLine === 'function') t.onLine(function (e) { self.onLine(e || {}); }); } catch (e2) { /* optional */ }
        try { if (typeof t.onPosition === 'function') t.onPosition(function () { self.alive = Date.now(); }); } catch (e3) { /* optional */ }
      },
      voice: function () {
        var v = String(settings().voice || '');
        if (v.indexOf('claude:') !== 0) return '';
        v = v.slice(7);
        for (var i = 0; i < CLAUDE_VOICES.length; i++) if (CLAUDE_VOICES[i][0] === v) return v;
        return '';
      },
      clearTimers: function () {
        clearTimeout(this.retryTimer);
        clearTimeout(this.watch);
        this.retryTimer = 0;
        this.watch = 0;
      },
      start: function (pos) {
        var self = this;
        this.clearTimers();
        this.session++;
        this.sent = [];
        this.cur = -1;
        this.dead = false;
        this.live = true;
        this.started = false;
        this.paused = false;
        this.lastIdle = null;
        this.exhausted = false;
        this.nextPos = { ci: pos.ci, bi: pos.bi, k: pos.k || 0 };
        this.startPos = this.nextPos;
        this.alive = 0;
        this.send('speak', opt.claudeFirst);
        var s = this.session;
        this.watch = setTimeout(function () {
          if (s !== self.session || self.dead || self.started || self.paused) return;
          note('no sound yet after ' + opt.claudeStartMs + ' ms, still waiting');
          emit('notice', { text: 'لم يبدأ الصوت بعد. ارفع صوت الوسائط في هاتفك. وإن ظهرت أيقونة سماعة في زاوية الشاشة فاضغطها.' });
          self.watch = setTimeout(function () {
            if (s !== self.session || self.dead || self.started || self.paused) return;
            self.dead = true;
            try { quiet(self.t.stop()); } catch (e) { /* already silent */ }
            engineFailed('claude', 'timeout');
          }, opt.claudeGiveUpMs);
        }, opt.claudeStartMs);
      },
      take: function (n) {
        var out = [];
        while (out.length < n && !this.exhausted) {
          var ln = this.nextPos ? firstLine(this.nextPos, opt.claudeLine) : null;
          if (!ln) { this.exhausted = true; break; }
          ln.id = 'r' + this.session + '-' + (this.seq++);
          this.sent.push(ln);
          out.push(ln);
          this.nextPos = { ci: ln.ci, bi: ln.bi, k: ln.k + 1 };
        }
        if (!this.exhausted && !firstLine(this.nextPos, opt.claudeLine)) this.exhausted = true;
        return out;
      },
      send: function (method, n) {
        var self = this;
        if (this.shape === 2) n = 1;
        var batch = this.take(n);
        if (!batch.length) { this.finishIfDone(); return; }
        var s = this.session;
        var voice = this.voice();
        var lines = [];
        for (var i = 0; i < batch.length; i++) {
          var line = { text: batch[i].text, id: batch[i].id };
          if (this.shape === 0) line.language = 'ar';
          if (voice) line.voice = voice;
          lines.push(line);
        }
        var p;
        try {
          if (this.shape === 2) {
            p = this.t.speak(batch[0].text);
          } else if (method === 'speak') {
            var o = { rate: rate() };
            if (this.shape === 0) o.language = 'ar';
            if (voice) o.voice = voice;
            p = this.t.speak(lines, o);
          } else {
            p = this.t.add(lines);
          }
        } catch (e) { p = Promise.reject(e); }
        note(method + ' form' + this.shape + ' lines=' + batch.length + ' chars=' + batch[0].text.length);
        if (!this.lineEvents && this.cur < 0) announce(batch[0]);
        Promise.resolve(p).then(function () { self.done(s, batch); }, function (err) { self.fail(s, err, batch); });
      },
      topUp: function () {
        if (this.dead || this.exhausted || this.retryTimer || this.shape === 2) return;
        if (this.sent.length - 1 - this.cur < 2) this.send('add', opt.claudeAhead);
      },
      finishIfDone: function () {
        if (this.dead || !this.exhausted || this.cur < this.sent.length - 1) return false;
        this.dead = true;
        this.live = false;
        this.clearTimers();
        playerFinished('claude');
        return true;
      },
      done: function (s, batch) {
        if (s !== this.session || this.dead) return;
        var li = this.sent.indexOf(batch[batch.length - 1]);
        if (li > this.cur) this.cur = li;   // no line events: the batch is over
        this.started = true;
        clearTimeout(this.watch);
        if (!this.paused) engineSpeaking('claude');   // a call that resolved was spoken, even where no events arrive
        note('spoken to line ' + this.cur);
        if (this.finishIfDone()) return;
        if ((this.shape === 2 || !this.lineEvents) && this.cur >= this.sent.length - 1) {
          this.send('add', opt.claudeAhead);
          if (this.sent[this.cur + 1]) announce(this.sent[this.cur + 1]);
        } else {
          this.topUp();
        }
      },
      onLine: function (e) {
        if (this.dead) return;
        if (this.shape === 2) {      // one string at a time: the event only says that sound has begun
          this.started = true;
          this.alive = Date.now();
          clearTimeout(this.watch);
          if (!this.paused) engineSpeaking('claude');
          return;
        }
        var idx = -1;
        if (e.id != null) {
          for (var i = this.sent.length - 1; i >= 0; i--) if (this.sent[i].id === e.id) { idx = i; break; }
        } else if (typeof e.line === 'number' && this.sent[e.line]) {
          idx = e.line;
        }
        if (idx < 0) return;
        this.lineEvents = true;
        this.started = true;
        this.alive = Date.now();
        this.cur = idx;
        this.tries = { busy: 0, rate: 0, other: 0 };
        clearTimeout(this.watch);
        announce(this.sent[idx]);
        if (!this.paused) engineSpeaking('claude');
        this.topUp();
      },
      onState: function (e) {
        var state = e.state;
        var reason = e.reason;
        note('state ' + state + (reason ? ' / ' + reason : ''));
        if (state === 'speaking') {
          this.alive = Date.now();
          if (!this.dead && !this.paused) { this.started = true; clearTimeout(this.watch); engineSpeaking('claude'); }
          return;
        }
        if (state !== 'idle' || this.dead || !this.started) return;
        this.lastIdle = reason || 'idle';
        if (reason === 'viewer_stopped' || reason === 'time_limit') {
          this.dead = true;
          this.live = false;
          this.clearTimers();
          enginePaused('claude');
        } else if (reason === 'completed') {
          if (!this.finishIfDone()) this.topUp();
        }
      },
      fail: function (s, err, batch) {
        if (s !== this.session || this.dead) return;
        var self = this;
        var code = String((err && (err.code || err.name)) || 'unknown');
        note('refused: ' + code + (err && err.message ? ' (' + String(err.message).slice(0, 90) + ')' : ''));
        // take back the lines that were not accepted, so that they are sent again
        var i0 = this.sent.indexOf(batch[0]);
        if (i0 >= 0) {
          this.nextPos = { ci: batch[0].ci, bi: batch[0].bi, k: batch[0].k };
          this.exhausted = false;
          this.sent.length = i0;
          if (this.cur >= i0) this.cur = i0 - 1;
        }
        if (this.retryTimer) return;
        var giveUp = function (why) {
          self.dead = true;
          self.live = false;
          self.clearTimers();
          try { quiet(self.t.stop()); } catch (e) { /* already silent */ }
          engineFailed('claude', why);
        };
        var again = function (ms) {
          self.retryTimer = setTimeout(function () {
            self.retryTimer = 0;
            if (s !== self.session || self.dead) return;
            self.send(self.started ? 'add' : 'speak', opt.claudeFirst);
          }, ms);
        };
        if (code === 'not_granted') { giveUp('not_granted'); return; }
        if (code === 'busy') {
          if (this.tries.busy++ < opt.busyRetries) {
            if (this.tries.busy === 1) emit('notice', { text: 'الصوت مشغول الآن. ستبدأ القراءة بعد لحظات.' });
            again(opt.busyRetryMs);
          } else {
            this.dead = true;
            this.live = false;
            enginePaused('claude');
            emit('notice', { text: 'الصوت مشغول. اضغط «تشغيل» بعد قليل.' });
          }
          return;
        }
        if (code === 'rate_limited') {
          if (this.tries.rate < opt.rateWaitMs.length) {
            if (this.tries.rate === 0) emit('notice', { text: 'الصوت يحتاج إلى مهلة قصيرة، ثم تتابع القراءة.' });
            again(opt.rateWaitMs[this.tries.rate++]);
          } else {
            giveUp('rate_limited');
          }
          return;
        }
        if (STOP_CODES[code] || code === 'time_limit' || this.lastIdle === 'viewer_stopped' || this.lastIdle === 'time_limit' || this.paused) {
          this.dead = true;      // stopped from outside, or expired while paused: «تشغيل» starts the line again
          this.live = false;
          this.clearTimers();
          enginePaused('claude');
          return;
        }
        if (!this.started && this.shape < 2) {   // the call itself was refused: try a simpler form of it
          this.shape++;
          note('trying form ' + this.shape);
          again(opt.otherRetryMs);
          return;
        }
        if (this.tries.other++ < 1) again(opt.otherRetryMs); else giveUp(code);
      },
      curPos: function () {
        var ln = this.cur >= 0 ? this.sent[this.cur] : null;
        return ln ? { ci: ln.ci, bi: ln.bi, k: ln.k } : this.startPos;
      },
      pause: function () {
        this.paused = true;
        clearTimeout(this.watch);
        if (this.dead || !this.t) return;
        try { quiet(this.t.pause()); } catch (e) { this.dead = true; }
      },
      resume: function () {
        var self = this;
        if (this.dead || !this.t) { this.start(this.curPos()); return; }
        this.paused = false;
        var s = this.session;
        var since = Date.now();
        var restart = function () { if (s === self.session && !self.paused) self.start(self.curPos()); };
        try {
          var p = this.t.resume();
          if (p && typeof p.then === 'function') p.then(noop, restart);
        } catch (e) { restart(); return; }
        engineSpeaking('claude');
        clearTimeout(this.watch);
        this.watch = setTimeout(function () {
          if (s !== self.session || self.dead || self.paused) return;
          if (self.alive < since) restart();   // the reading had ended while it was paused
        }, opt.resumeCheckMs);
      },
      seek: function (pos) {
        // used while paused: forget the held reading, «تشغيل» will start from pos
        this.stop();
        this.startPos = { ci: pos.ci, bi: pos.bi, k: pos.k || 0 };
      },
      stop: function () {
        this.clearTimers();
        this.session++;
        this.dead = true;
        this.cur = -1;
        this.sent = [];
        if (this.live && this.t) { try { quiet(this.t.stop()); } catch (e) { /* already silent */ } }
        this.live = false;
      },
      setRate: function (r) {
        if (this.dead || !this.t || typeof this.t.setRate !== 'function') return;
        try { quiet(this.t.setRate(r)); } catch (e) { /* keeps the old pace */ }
      }
    };

    // ------------------------------------------------------------ engine 2: the device voice (speechSynthesis)
    var device = {
      gen: 0, pos: null, u: null, active: false, fast: 0, retried: false, plain: false, spokeAt: 0, cancelAt: 0,
      startTimer: 0, endTimer: 0, waitTimer: 0,

      clearTimers: function () {
        clearTimeout(this.startTimer);
        clearTimeout(this.endTimer);
        clearTimeout(this.waitTimer);
      },
      pickVoice: function () {
        if (this.plain) return null;
        var v = String(settings().voice || '');
        if (v.indexOf('device:') === 0) {
          var id = v.slice(7);
          for (var i = 0; i < dev.arabic.length; i++) if ((dev.arabic[i].voiceURI || dev.arabic[i].name) === id) return dev.arabic[i];
        }
        return dev.arabic.length ? dev.arabic[0] : null;
      },
      start: function (pos) {
        var self = this;
        var g = ++this.gen;
        var synth = root.speechSynthesis;
        this.clearTimers();
        this.pos = { ci: pos.ci, bi: pos.bi, k: pos.k || 0 };
        this.fast = 0;
        this.retried = false;
        this.active = false;
        var busy = Date.now() - this.cancelAt < opt.cancelDelayMs;
        try { busy = busy || synth.speaking || synth.pending; synth.cancel(); } catch (e) { /* nothing was playing */ }
        // Voices load late on many devices: give the list a moment, then speak with lang alone.
        var until = Date.now() + (dev.listed ? 0 : opt.voiceStartWaitMs);
        var attempt = function () {
          if (g !== self.gen) return;
          if (!dev.listed && Date.now() < until) { refreshVoices(); self.waitTimer = setTimeout(attempt, 200); return; }
          if (dev.listed && !dev.arabic.length && !dev.force) { engineFailed('device', 'no-arabic-voice'); return; }
          self.speak(g);
        };
        if (busy) this.waitTimer = setTimeout(attempt, opt.cancelDelayMs); else attempt();
      },
      speak: function (g) {
        var self = this;
        var synth = root.speechSynthesis;
        var ln = firstLine(this.pos, opt.deviceChunk);
        if (!ln) { this.active = false; playerFinished('device'); return; }
        this.pos = { ci: ln.ci, bi: ln.bi, k: ln.k };
        if (ln.k === 0 && st.engine === 'device' && recFile(ln)) {   // this block was recorded: play that
          this.active = false;
          st.pos = { ci: ln.ci, bi: ln.bi, k: 0 };
          run('rec');
          return;
        }
        var u = new root.SpeechSynthesisUtterance(ln.text);
        var v = this.pickVoice();
        if (v) {
          try { u.voice = v; } catch (e) { /* lang alone */ }
          u.lang = String(v.lang || 'ar-SA').replace('_', '-');
        } else {
          u.lang = 'ar-SA';
        }
        u.rate = rate();
        u.pitch = 1;
        u.volume = 1;
        var t0 = Date.now();
        var begun = false;
        u.onstart = function () {
          if (g !== self.gen) return;
          begun = true;
          clearTimeout(self.startTimer);
          engineSpeaking('device');
        };
        u.onend = function () {
          if (g !== self.gen) return;   // the end event of a cancelled utterance
          self.clearTimers();
          self.active = false;
          if (ln.text.length >= 12 && Date.now() - t0 < opt.fastEndMs) {
            if (++self.fast >= opt.fastEndCount) { self.gen++; engineFailed('device', 'silent'); return; }
          } else {
            self.fast = 0;
            self.retried = false;
            engineSpeaking('device');
          }
          self.pos = { ci: ln.ci, bi: ln.bi, k: ln.k + 1 };
          self.speak(g);
        };
        u.onerror = function (ev) {
          if (g !== self.gen) return;
          var code = String((ev && ev.error) || 'error');
          if (code === 'canceled' || code === 'interrupted') return;
          self.clearTimers();
          self.active = false;
          self.trouble(g, code);
        };
        this.u = u;   // keep a reference: some browsers drop the events of a collected utterance
        this.active = true;
        this.spokeAt = t0;
        announce(ln);
        try {
          if (synth.paused) synth.resume();
          synth.speak(u);
        } catch (e) {
          this.active = false;
          this.trouble(g, 'exception');
          return;
        }
        this.startTimer = setTimeout(function () {
          if (g !== self.gen || begun) return;
          self.trouble(g, 'timeout');
        }, opt.startTimeoutMs);
        this.endTimer = setTimeout(function () {
          if (g !== self.gen) return;
          // the utterance never ended: drop it and read on
          var g2 = ++self.gen;
          try { synth.cancel(); } catch (e) { /* nothing to cancel */ }
          self.pos = { ci: ln.ci, bi: ln.bi, k: ln.k + 1 };
          self.waitTimer = setTimeout(function () { self.speak(g2); }, opt.cancelDelayMs);
        }, opt.startTimeoutMs + 9000 + ln.text.length * 280 / u.rate);
      },
      trouble: function (g, code) {
        var self = this;
        var synth = root.speechSynthesis;
        this.clearTimers();
        if (code === 'not-allowed') { this.gen++; engineFailed('device', code); return; }
        var voiceProblem = code === 'language-unavailable' || code === 'voice-unavailable' || code === 'invalid-argument';
        if (voiceProblem && !this.plain && this.pickVoice()) {
          this.plain = true;   // try once more with lang="ar-SA" and no named voice
        } else if (this.retried || voiceProblem || code === 'synthesis-unavailable') {
          this.gen++;
          engineFailed('device', code);
          return;
        } else {
          this.retried = true;
        }
        var g2 = ++this.gen;
        try { synth.cancel(); } catch (e) { /* nothing to cancel */ }
        this.waitTimer = setTimeout(function () { self.speak(g2); }, 300);
      },
      pause: function () {
        // pause() and resume() are unreliable on Android: cancel, and remember the chunk
        this.gen++;
        this.clearTimers();
        this.active = false;
        this.cancelAt = Date.now();
        try { root.speechSynthesis.cancel(); } catch (e) { /* nothing to cancel */ }
      },
      resume: function () {
        var self = this;
        var g = ++this.gen;
        this.clearTimers();
        this.waitTimer = setTimeout(function () { self.speak(g); }, opt.cancelDelayMs);
      },
      seek: function (pos) {
        this.pause();
        this.pos = { ci: pos.ci, bi: pos.bi, k: pos.k || 0 };
      },
      stop: function () { if (dev.exists) this.pause(); },
      setRate: function () { if (this.active && this.pos) this.start(this.pos); },
      nudge: function () {
        // after the screen was off: if the voice fell silent in mid-chunk, say the chunk again
        var synth = root.speechSynthesis;
        if (!this.active || !this.pos) return;
        var silent = false;
        try { silent = !synth.speaking && !synth.pending; } catch (e) { silent = false; }
        if (silent && Date.now() - this.spokeAt > 1500) this.start(this.pos);
      }
    };
    var engines = { rec: rec, claude: claude, device: device };

    function refreshVoices() {
      if (!dev.exists) return;
      var list = [];
      try { list = root.speechSynthesis.getVoices() || []; } catch (e) { list = []; }
      var arabic = [];
      for (var i = 0; i < list.length; i++) if (/^ar([-_]|$)/i.test(String(list[i].lang || ''))) arabic.push(list[i]);
      var score = function (v) {
        return (/^ar[-_]SA/i.test(v.lang) ? 4 : 0) + (v.localService ? 2 : 0) + (v.default ? 1 : 0);
      };
      arabic.sort(function (a, b) { return score(b) - score(a); });
      var changed = list.length > 0 !== dev.listed || arabic.length !== dev.arabic.length;
      dev.listed = list.length > 0;
      dev.arabic = arabic;
      if (changed) emitVoices();
    }

    // ------------------------------------------------------------ what the engines report
    function engineSpeaking(name) {
      if (st.engine !== name) return;
      if (st.status === 'preparing' || st.status === 'playing') { if (st.status !== 'playing') setStatus('playing'); }
    }
    function enginePaused(name) {
      if (st.engine !== name || st.status === 'idle') return;
      setStatus('paused');
    }
    function playerFinished(name) {
      if (st.engine !== name) return;
      st.engine = null;
      st.pos = null;
      lastLine = null;
      setStatus('idle');
      emit('end', {});
    }
    function engineFailed(name, code) {
      if (st.engine !== name) return;
      note('engine ' + name + ' failed: ' + code);
      if (name === 'claude') {
        if (code === 'not_granted') tts.state = 'refused';
        if (deviceUsable()) {
          if (code !== 'not_granted') tts.coolUntil = Date.now() + (code === 'rate_limited' ? 180000 : 60000);
          emitVoices();
          emit('notice', { text: 'تعذّر صوت Claude الآن، فانتقلت القراءة إلى صوت الجهاز.' });
          run('device');
          return;
        }
        st.engine = null;
        emitVoices();
        if (code === 'not_granted') {
          setStatus('idle');
          emit('help', { reason: helpReason() });
        } else {
          setStatus('paused');
          emit('notice', { text: code === 'rate_limited' ? 'بلغ الصوت حدّ الاستخدام الآن. انتظر دقيقة، ثم اضغط «تشغيل».' : 'تعذّر تشغيل الصوت الآن (السبب: ' + code + '). اضغط «تشغيل» للمحاولة مرة أخرى.' });
        }
        return;
      }
      if (code === 'not-allowed') {
        setStatus('paused');
        emit('notice', { text: 'اضغط «تشغيل» لبدء القراءة.' });
        return;
      }
      dev.failed = true;
      emitVoices();
      if (claudeUsable()) {
        emit('notice', { text: 'تعذّر صوت الجهاز، فانتقلت القراءة إلى صوت Claude.' });
        run('claude');
        return;
      }
      st.engine = null;
      if (tts.state === 'pending') { setStatus('preparing'); begin(); return; }
      setStatus('idle');
      emit('help', { reason: code === 'no-arabic-voice' ? 'no-arabic-voice' : helpReason() });
    }

    // ------------------------------------------------------------ starting and stopping
    function stopEngines() {
      clearTimeout(waitTimer);
      rec.stop();
      claude.stop();
      device.stop();
    }
    function run(name) {
      st.engine = name;
      setStatus('preparing');
      engines[name].start(st.pos);
    }
    function begin() {
      clearTimeout(waitTimer);
      if (!st.pos) return;
      var e = pickEngine();
      if (e === 'wait') {
        // claude.use("tts") has not answered yet: say so, and wait a little (longer when nothing else can speak)
        var now = Date.now();
        if (!waitDeadline) waitDeadline = now + (deviceUsable() ? opt.ttsGraceMs : opt.ttsWaitMs);
        if (now < waitDeadline) {
          st.engine = null;
          if (st.status !== 'preparing') setStatus('preparing');
          waitTimer = setTimeout(begin, Math.min(250, waitDeadline - now));
          return;
        }
        e = deviceUsable() ? 'device' : null;
      }
      waitDeadline = 0;
      if (e) { run(e); return; }
      st.engine = null;
      setStatus('idle');
      emit('help', { reason: helpReason() });
    }
    function currentBlock() { return st.pos ? { ci: st.pos.ci, bi: st.pos.bi, k: 0 } : null; }
    function moveTo(pos) {
      if (!pos) return;
      lastLine = null;
      announce(pos);
      if (st.status === 'playing' || st.status === 'preparing') {
        if (st.engine && pickEngine() === st.engine) engines[st.engine].start(st.pos); else { stopEngines(); begin(); }
      } else if (st.status === 'paused' && st.engine) {
        engines[st.engine].seek(st.pos);
      }
    }

    // Start reading at pos with whichever engine is due. A new speak() replaces a Claude reading,
    // so that engine is only stopped when the other one takes over.
    function restart(pos) {
      clearTimeout(waitTimer);
      waitDeadline = 0;
      rec.stop();
      device.stop();
      lastLine = null;
      announce(pos);
      if (pickEngine() !== 'claude') claude.stop();
      begin();
    }

    var api = {
      // Called from the reader's tap: read from this block on.
      play: function (ci, bi) {
        var ln = firstLine({ ci: ci, bi: bi, k: 0 }, opt.deviceChunk);
        if (!ln) { emit('notice', { text: 'لا يوجد هنا نص يُقرأ.' }); return; }
        restart({ ci: ln.ci, bi: ln.bi, k: 0 });
      },
      toggle: function () {
        if (st.status === 'playing' || st.status === 'preparing') api.pause();
        else if (st.status === 'paused') api.resume();
      },
      pause: function () {
        if (st.status !== 'playing' && st.status !== 'preparing') return;
        clearTimeout(waitTimer);
        waitDeadline = 0;
        if (st.engine) engines[st.engine].pause();
        setStatus('paused');
      },
      resume: function () {
        if (st.status !== 'paused' || !st.pos) return;
        var e = st.engine;
        if (e && pickEngine() === e) {
          setStatus(e === 'claude' && !claude.dead ? 'playing' : 'preparing');
          engines[e].resume();
        } else {
          stopEngines();
          begin();
        }
      },
      stop: function () {
        stopEngines();
        waitDeadline = 0;
        st.engine = null;
        st.pos = null;
        lastLine = null;
        setStatus('idle');
      },
      next: function () {
        if (!st.pos) return;
        var ln = firstLine({ ci: st.pos.ci, bi: st.pos.bi + 1, k: 0 }, opt.deviceChunk);
        if (ln) moveTo({ ci: ln.ci, bi: ln.bi, k: 0 });
      },
      prev: function () {
        if (!st.pos) return;
        var again = (st.pos.k || 0) > 0 || (st.status === 'playing' && Date.now() - blockSince > 4000);
        moveTo((again ? null : prevBlock(st.pos)) || currentBlock());
      },
      setRate: function (r) {
        if ((st.status === 'playing' || st.status === 'preparing') && st.engine) engines[st.engine].setRate(r);
      },
      // The reader chose another voice: read the current block again with it.
      setVoice: function () {
        rec.off = !!String(settings().voice || '');   // a voice chosen by hand replaces the recording
        emitVoices();
        if (st.status === 'idle' || !st.pos) return;
        var pos = currentBlock();
        if (st.status === 'paused') { stopEngines(); st.pos = pos; st.engine = null; return; }
        restart(pos);
      },
      // A setting that changes the spoken text (skipping verses) was switched.
      refreshText: function () {
        cache = {};
        if (st.status === 'idle' || !st.pos) return;
        var pos = currentBlock();
        if (st.status === 'paused') { if (st.engine) engines[st.engine].seek(pos); return; }
        var ln = firstLine(pos, opt.deviceChunk);
        if (!ln) { playerFinished(st.engine); return; }
        moveTo({ ci: ln.ci, bi: ln.bi, k: 0 });
      },
      // «حاول مرة أخرى» in the explanation: try the device voice once more, even with no Arabic voice listed.
      retry: function () {
        dev.failed = false;
        dev.force = true;
        device.plain = false;
        tts.coolUntil = 0;
        emitVoices();
        if (lastPos) api.play(lastPos.ci, lastPos.bi);
      },
      usesClaude: function () {
        return (st.engine || pickEngine()) === 'claude';
      },
      voiceOptions: function () {
        var groups = [{ label: '', items: [{ value: '', label: rec.map ? 'الصوت المسجّل حيث وُجد' : 'الصوت الافتراضي' }] }];
        var items = [];
        var i;
        if (tts.state === 'ready') {
          for (i = 0; i < CLAUDE_VOICES.length; i++) items.push({ value: 'claude:' + CLAUDE_VOICES[i][0], label: CLAUDE_VOICES[i][1] });
          groups.push({ label: 'أصوات Claude', items: items });
        }
        if (dev.exists) {
          items = [];
          if (tts.state === 'ready' || tts.state === 'pending') items.push({ value: 'device', label: 'صوت الجهاز العربي' });
          for (i = 0; i < dev.arabic.length; i++) {
            var v = dev.arabic[i];
            items.push({ value: 'device:' + (v.voiceURI || v.name), label: v.name || ('صوت عربي ' + T.arDigits(i + 1)) });
          }
          if (items.length) groups.push({ label: 'أصوات الجهاز', items: items });
        }
        return groups;
      },
      info: function () {
        return { status: st.status, engine: st.engine, pos: st.pos, tts: tts.state, device: dev.exists, arabicVoices: dev.arabic.length };
      }
    };

    // ------------------------------------------------------------ finding the engines
    dev.exists = !!(root.speechSynthesis && typeof root.SpeechSynthesisUtterance === 'function');
    if (dev.exists) {
      refreshVoices();
      try {
        if (root.speechSynthesis.addEventListener) root.speechSynthesis.addEventListener('voiceschanged', refreshVoices);
        else root.speechSynthesis.onvoiceschanged = refreshVoices;
      } catch (e) { /* the list is polled below */ }
      var polls = 0;
      var poll = setInterval(function () {
        polls++;
        refreshVoices();
        if (dev.listed || polls * 300 >= opt.voicesWaitMs) clearInterval(poll);
      }, 300);
    }
    // claude.use() answers late (never during this first run; "no" can take a minute): the reader is
    // drawn at once, and the listening controls light up when an engine is known.
    var looks = 0;
    (function look() {
      var c = null;
      try { c = root.claude; } catch (e) { c = null; }
      if (c && typeof c.use === 'function') {
        tts.state = 'pending';
        emitVoices();
        var p;
        try { p = c.use('tts'); } catch (e2) { p = null; }
        var settle = function (t) {
          try { note('claude.use(tts): ' + (t ? Object.keys(t).join(',') : 'null')); } catch (e0) { note('claude.use(tts) answered'); }
          if (t && typeof t.speak === 'function' && typeof t.add === 'function') {
            tts.api = t;
            tts.state = 'ready';
            claude.attach(t);
          } else {
            tts.state = 'none';
          }
          emitVoices();
          if (st.status === 'preparing' && !st.engine) begin();
        };
        Promise.resolve(p).then(settle, function () { settle(null); });
        return;
      }
      if (++looks <= 3) setTimeout(look, looks * 600);
    })();
    try {
      root.document.addEventListener('visibilitychange', function () {
        if (root.document.visibilityState !== 'visible') return;
        if (st.status === 'playing' || st.status === 'preparing') lockScreen();
        if (st.status === 'playing' && st.engine === 'device') device.nudge();
      });
    } catch (e) { /* no document */ }
    emitVoices();
    rec.load();

    return api;
  }

  root.FatihaSpeech = { createPlayer: createPlayer };
})(typeof self !== 'undefined' ? self : this);
