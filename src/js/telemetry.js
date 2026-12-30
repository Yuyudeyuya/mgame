'use strict';

// 本地性能采样和多标签页存档保护。
const TELEMETRY_V = 1;
const GAME_BUILD = '2026.11.13s';
const Telemetry = {
  g: null,
  sid: Math.random().toString(36).slice(2, 10),
  seq: 0,
  t0: performance.now(),
  hist: new Uint16Array(201),
  frames: 0,
  sum: {
    cpu: 0,
    chunk: 0,
    render: 0,
    gpu: 0,
    gpuN: 0
  },
  minuteAt: 0,
  playMs: 0,
  afkMs: 0,
  points: [],
  stalls: [],
  errors: new Map(),
  counts: {},
  events: [],
  rtt: [],
  lastFlush: performance.now(),
  pings: new Map(),
  pingSeq: 0,
  lastPing: 0,
  prevState: null,
  loadStart: 0,
  // this browser's anonymous id (a random number kept in the page's storage), and whether it is new here
  install() {
    if (this._id) return this._id;
    let id = null,
      fresh = false;
    try {
      id = localStorage.getItem('mcjs-tid');
      if (!id) {
        id = [...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, '0')).join('');
        localStorage.setItem('mcjs-tid', id);
        fresh = true;
      }
    } catch (e) {
      id = 'nostore-' + this.sid;
    }
    this._fresh = fresh;
    return this._id = id;
  },
  device() {
    const g = this.g,
      ua = navigator.userAgent;
    const browser = /Edg\//.test(ua) ? 'edge' : /OPR\//.test(ua) ? 'opera' : /Firefox\//.test(ua) ? 'firefox' : /Chrome\//.test(ua) ? 'chrome' : /Safari\//.test(ua) ? 'safari' : 'other';
    const os = /Android/.test(ua) ? 'android' : /iPhone|iPad|iPod/.test(ua) ? 'ios' : /Windows/.test(ua) ? 'windows' : /Mac OS/.test(ua) ? 'mac' : /Linux/.test(ua) ? 'linux' : 'other';
    let gpu = '';
    try {
      gpu = PerfMon.gpuName(g.renderer.gl);
    } catch (e) {}
    return {
      gpu: String(gpu).slice(0, 120),
      cores: navigator.hardwareConcurrency || 0,
      mem: navigator.deviceMemory || 0,
      sw: screen.width,
      sh: screen.height,
      dpr: Math.round((window.devicePixelRatio || 1) * 100) / 100,
      hz: g.pacer ? Math.round(1000 / g.pacer.refresh) : 0,
      browser,
      bver: (ua.match(/(?:Chrome|Firefox|Version)\/(\d+)/) || [])[1] || '',
      os,
      touch: typeof TouchDevice !== 'undefined' ? TouchDevice.kind : '',
      bili: /BiliApp|bili-/i.test(ua),
      lang: navigator.language || ''
    };
  },
  count(k, n = 1) {
    if (Object.keys(this.counts).length < 300 || this.counts[k] !== undefined) this.counts[k] = (this.counts[k] || 0) + n;
  },
  event(type, data) {
    if (this.events.length < 200) this.events.push({
      t: Math.round((performance.now() - this.t0) / 1000),
      type,
      ...data
    });
  },
  error(where, msg, stack) {
    // (just the message and the first file:line - no page address, nothing typed by the player)
    const at = String(stack || '').split('\n').map(s => s.trim()).find(s => /\.js:\d+/.test(s)) || '';
    const loc = (at.match(/([\w.-]+\.js):(\d+)/) || []).slice(1, 3).join(':');
    const k = (where ? where + ': ' : '') + String(msg || '').replace(/https?:\/\/\S+/g, '<url>').slice(0, 200) + (loc ? ' @' + loc : '');
    const e = this.errors.get(k);
    if (e) e.n++;else if (this.errors.size < 50) this.errors.set(k, {
      n: 1,
      first: Math.round((performance.now() - this.t0) / 1000)
    });
  },
  // every frame (perf.js PerfMon.frame): a few additions while playing
  frame(dt, cpu, chunk, render) {
    const g = this.g;
    if (!g) return;
    if (g.state !== this.prevState) this.stateChanged(this.prevState, g.state);
    if (document.hidden) {
      this.away = true;
      return;
    }
    // the first frame back from a hidden tab carries the whole time away (a 36 s "stall" in the first real data);
    // a frame of more than 10 s is a suspended page, not a stall either
    if (this.away || dt > 10000) {
      this.away = false;
      return;
    }
    if (g.state !== 'play' || g.ui.screen && g.ui.screen.pauses) return;
    // (nor a frame held to 30 / 10 by the inactivity limit, or the one after: perf.js FramePacer.cappedFrame. Its time
    // still counts as played - the session's play time meant that before the limit came)
    if (g.pacer && g.pacer.cappedFrame) {
      this.afkMs += dt;
      return;
    }
    this.hist[Math.min(200, dt | 0)]++;
    this.frames++;
    this.playMs += dt;
    this.sum.cpu += cpu;
    this.sum.chunk += chunk;
    this.sum.render += render;
    if (PerfMon.gpuOn && PerfMon.lastGpu != null) {
      this.sum.gpu += PerfMon.lastGpu;
      this.sum.gpuN++;
    }
    if (dt > 100 && this.stalls.length < 100) this.stalls.push({
      t: Math.round((performance.now() - this.t0) / 1000),
      ms: Math.round(dt),
      cpu: Math.round(cpu),
      chunk: Math.round(chunk),
      ents: g.entities ? g.entities.length : 0,
      dim: g.dim,
      net: !!g.net,
      screen: g.ui.screen ? g.ui.screen.constructor.name : ''
    });
    if (this.playMs - this.minuteAt >= 60000) {
      this.minuteAt = this.playMs;
      this.point();
    }
  },
  stateChanged(from, to) {
    const now = performance.now();
    this.prevState = to;
    Crumbs.mark('s:' + to);
    if (to === 'title' && !this.titleAt) {
      this.titleAt = now;
      this.event('title', {
        ms: Math.round(now)
      });
    }
    if (to === 'loading' || to === 'switching') this.loadStart = now;
    if (to === 'play' && this.loadStart) {
      this.event('enter', {
        ms: Math.round(now - this.loadStart),
        net: !!this.g.net,
        dim: this.g.dim
      });
      this.loadStart = 0;
    }
  },
  // one minute of play: the frame time distribution and what the game was doing
  point() {
    const g = this.g,
      h = this.hist,
      n = this.frames;
    if (!n) return;
    const pct = q => {
      let k = Math.ceil(n * q),
        i = 0;
      for (; i < 201; i++) {
        k -= h[i];
        if (k <= 0) break;
      }
      return i;
    };
    const mem = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;
    const s = g.settings;
    this.points.push({
      m: Math.round(this.playMs / 60000),
      fps: Math.round(n / (this.playMs - (this.lastPointMs || 0)) * 1000 * 10) / 10,
      p50: pct(0.5),
      p95: pct(0.95),
      p99: pct(0.99),
      cpu: +(this.sum.cpu / n).toFixed(2),
      chunk: +(this.sum.chunk / n).toFixed(2),
      render: +(this.sum.render / n).toFixed(2),
      gpu: this.sum.gpuN ? +(this.sum.gpu / this.sum.gpuN).toFixed(2) : null,
      mem,
      ents: g.entities ? g.entities.length : 0,
      chunks: g.world && g.world.chunks ? g.world.chunks.size : 0,
      rd: s.renderDist,
      dyn: typeof DynRes !== 'undefined' ? DynRes.scale : 1,
      res: s.resScale,
      preset: s.preset || '',
      shaders: s.shaders || 0,
      maxFps: s.maxFps || 0,
      vsync: s.vsync !== false,
      lim: g.pacer ? g.pacer.playLimit : 0,
      // (the limit in effect: maxFps 0 is 60 on a 90/120 Hz phone, -1 跟随屏幕; 0 = the screen's rate)
      mode: g.net ? 'room' : 'single',
      dim: g.dim,
      gm: g.mode
    });
    this.lastPointMs = this.playMs;
    h.fill(0);
    this.frames = 0;
    this.sum = {
      cpu: 0,
      chunk: 0,
      render: 0,
      gpu: 0,
      gpuN: 0
    };
    if (this.points.length > 60) this.points.shift();
  },
  packet(final) {
    const net = this.rtt.length ? {
      rtt: this.rttSummary()
    } : null;
    const p = {
      v: TELEMETRY_V,
      kind: 'session',
      id: this.install(),
      sid: this.sid,
      seq: this.seq++,
      build: GAME_BUILD,
      final: !!final,
      fresh: !!this._fresh,
      dur: Math.round((performance.now() - this.t0) / 1000),
      play: Math.round((this.playMs + this.afkMs) / 1000),
      dev: this.seq === 1 ? this.device() : undefined,
      points: this.points,
      stalls: this.stalls,
      errors: [...this.errors].map(([k, e]) => ({
        k,
        ...e
      })),
      counts: this.counts,
      events: this.events,
      net
    };
    this.points = [];
    this.stalls = [];
    this.errors = new Map();
    this.counts = {};
    this.events = [];
    this.rtt = [];
    return p;
  },
  rttSummary() {
    const s = [...this.rtt].sort((a, b) => a - b);
    return {
      n: s.length,
      p50: s[s.length >> 1],
      p95: s[Math.floor(s.length * 0.95)],
      max: s[s.length - 1]
    };
  },
  hasData() {
    return this.points.length || this.stalls.length || this.errors.size || this.events.length || Object.keys(this.counts).length || this.rtt.length;
  },
  // a second's upkeep: pings on a server, the five-minute packet
  tick() {
    const g = this.g,
      now = performance.now();
    if (g && g.net && now - this.lastPing > 10000 && g.net.ws && g.net.ws.readyState === 1) {
      this.lastPing = now;
      const i = ++this.pingSeq;
      this.pings.set(i, now);
      g.net.send({
        t: 'ping',
        i
      });
      if (this.pings.size > 20) this.pings.delete(this.pings.keys().next().value);
    }
  },
  init(g) {
    this.g = g;
    this.prevState = g.state;
    setInterval(() => {
      try {
        this.tick();
      } catch (e) {}
    }, 1000);
    addEventListener('error', e => this.error('page', e.message, e.error && e.error.stack || (e.filename ? `${e.filename}:${e.lineno}` : '')));
    addEventListener('unhandledrejection', e => this.error('promise', e.reason && e.reason.message || String(e.reason), e.reason && e.reason.stack));
    try {
      g.renderer.canvas.addEventListener('webglcontextlost', () => {
        this.event('contextlost', {});
        Crumbs.mark('ctx');
      });
    } catch (e) {}
    this.install();
    if (this._fresh) this.event('firstrun', {});
    try {
      Crumbs.init(g);
    } catch (e) {}
    try {
      Instances.init(g);
    } catch (e) {}
    // (the title screen was already up when this started: the time it took from opening the page)
    if (g.state === 'title' && !this.titleAt) {
      this.titleAt = performance.now();
      this.event('title', {
        ms: Math.round(this.titleAt)
      });
    }
  }
};

// ---- the hooks ----
(() => {
  const _init = Game.prototype.init;
  Game.prototype.init = async function (...a) {
    const r = await _init.apply(this, a);
    try {
      Telemetry.init(this);
    } catch (e) {}
    return r;
  };
  const _frame = PerfMon.frame;
  PerfMon.frame = function (dt, cpu, chunk, g) {
    const r = _frame.call(this, dt, cpu, chunk, g);
    try {
      Telemetry.frame(dt, cpu, chunk, this.renderMs || 0);
    } catch (e) {}
    return r;
  };
  // the renderer's side of a frame (render.js): nothing is drawn while the WebGL context is lost (its notice is up and a
  // tap reloads); inFrame - a canvas resize asked for between frames waits for the next one (it showed a black frame)
  const _render = Game.prototype.render;
  Game.prototype.render = function (a, now) {
    const r = this.renderer;
    if (r && r.lost) {
      if (r.lostFrame) r.lostFrame(this);
      return;
    }
    if (r) r.inFrame = true;
    try {
      return _render.call(this, a, now);
    } finally {
      if (r) r.inFrame = false;
    }
  };
  const _err = Game.prototype.reportError;
  Game.prototype.reportError = function (where, e, quiet) {
    Telemetry.error(where, e && e.message || e, e && e.stack);
    return _err.call(this, where, e, quiet);
  };
  const _open = UI.prototype.open;
  UI.prototype.open = function (screen) {
    if (screen && screen.constructor) {
      Telemetry.count('screen:' + screen.constructor.name);
      Crumbs.mark('o:' + screen.constructor.name.replace(/Screen$/, ''));
    }
    return _open.call(this, screen);
  };
  const _death = Game.prototype.onPlayerDeath;
  Game.prototype.onPlayerDeath = function (src) {
    Telemetry.count('death:' + (src && src.type || 'other'));
    return _death.call(this, src);
  };
  const _load = Game.prototype.loadWorld;
  Game.prototype.loadWorld = function (...a) {
    Telemetry.count('world:load');
    return _load.apply(this, a);
  };
  const _create = Game.prototype.createWorld;
  Game.prototype.createWorld = function (...a) {
    Telemetry.count('world:create:' + (a[2] || ''));
    return _create.apply(this, a);
  };
  if (typeof cmdExec === 'function') {
    const _cmd = cmdExec;
    // (a command block's commands aren't counted: a repeating one would run 20 a second)
    cmdExec = function (g, text, src) {
      if (!src) Telemetry.count('cmd:' + String(text).slice(1).split(/\s+/)[0].replace(/^minecraft:/, '').slice(0, 20));
      return _cmd(g, text, src);
    };
  }
  if (typeof NetClient !== 'undefined') {
    const _om = NetClient.prototype.onMessage;
    NetClient.prototype.onMessage = function (m) {
      if (m && m.t === 'pong') {
        const t = Telemetry.pings.get(m.i);
        if (t) {
          Telemetry.pings.delete(m.i);
          if (Telemetry.rtt.length < 500) Telemetry.rtt.push(Math.round(performance.now() - t));
        }
        return;
      }
      if (m && m.t === 'notice' && !this.roomWaitAt) this.roomWaitAt = performance.now();
      if (m && m.t === 'room') {
        Telemetry.event('room', {
          wait: this.roomWaitAt ? Math.round(performance.now() - this.roomWaitAt) : 0
        });
        Telemetry.count('net:room');
      }
      return _om.call(this, m);
    };
    const _fail = NetClient.prototype.fail;
    NetClient.prototype.fail = function (reason) {
      Telemetry.count('net:fail');
      Telemetry.event('netfail', {
        why: String(reason || '').slice(0, 80)
      });
      return _fail.call(this, reason);
    };
  }
  // (the last things done, for Crumbs: the window's size, the on-screen keyboard's field, errors)
  const _rs = Game.prototype.resize;
  Game.prototype.resize = function (...a) {
    try {
      Crumbs.mark('rs:' + innerWidth + 'x' + innerHeight);
    } catch (e) {}
    return _rs.apply(this, a);
  };
  const _si = UI.prototype.showInput,
    _hi = UI.prototype.hideInput;
  UI.prototype.showInput = function (...a) {
    try {
      if (this.input.style.display !== 'block') Crumbs.mark('kb+');
    } catch (e) {}
    return _si.apply(this, a);
  };
  UI.prototype.hideInput = function (...a) {
    try {
      if (this.input.style.display === 'block') Crumbs.mark('kb-');
    } catch (e) {}
    return _hi.apply(this, a);
  };
  const _err2 = Game.prototype.reportError;
  Game.prototype.reportError = function (where, e, quiet) {
    try {
      Crumbs.mark('e:' + String(where || '').slice(0, 14));
    } catch (x) {}
    return _err2.call(this, where, e, quiet);
  };
})();

// ---- the last moments of a page that died (11-07: a page killed on Apple devices sends nothing, and the reopened one
// can't say what it was doing - one in five iPhone sessions in the Bilibili app since the 11-06 version). Every 2 s and
// at each mark, a few words about this page go into the page's storage (what state and screen, the canvases' sizes,
// the last 10 things done); leaving the page properly marks it ended. The next page to start sends any that never
// ended, as a 'died' event: how long it lived, whether it was hidden (killed in the background) or on screen. Nothing
// about the player - the same kind of facts as the rest of the statistics ----
const Crumbs = {
  KEY: 'mcjs-crumbs',
  marks: [],
  g: null,
  lastW: 0,
  mark(k) {
    this.marks.push(Math.round((performance.now() - Telemetry.t0) / 1000) + ':' + k);
    if (this.marks.length > 10) this.marks.shift();
    if (this.g && performance.now() - this.lastW > 200) this.save();
  },
  read() {
    try {
      const o = JSON.parse(localStorage.getItem(this.KEY) || '{}');
      return o && typeof o === 'object' ? o : {};
    } catch (e) {
      return {};
    }
  },
  save(end) {
    const g = this.g;
    if (!g) return;
    this.lastW = performance.now();
    try {
      const r = g.renderer,
        u = g.ui,
        sc = u && u.screen,
        inp = u && u.input;
      const rec = {
        at: Date.now(),
        up: Math.round((performance.now() - Telemetry.t0) / 1000),
        v: GAME_BUILD,
        st: g.state,
        sc: sc ? sc.constructor.name : '',
        hid: !!document.hidden,
        gl: r ? r.canvas.width + 'x' + r.canvas.height : '',
        ui: u && u.canvas ? u.canvas.width + 'x' + u.canvas.height : '',
        rs: r ? r.resScale : 0,
        sec: r && r.sections ? r.sections.size : 0,
        mb: r && r.arena ? Math.round(r.arena.total / 1048576) : 0,
        ent: g.entities ? g.entities.length : 0,
        net: !!g.net,
        kb: !!(inp && document.activeElement === inp),
        lost: !!(r && r.lost),
        old: !!Instances.stale,
        mk: this.marks.join(' '),
        end: end ? 1 : 0
      };
      const all = this.read();
      all[Telemetry.sid] = rec;
      const ids = Object.keys(all);
      if (ids.length > 4) for (const k of ids.sort((a, b) => all[a].at - all[b].at).slice(0, ids.length - 4)) delete all[k];
      localStorage.setItem(this.KEY, JSON.stringify(all));
    } catch (e) {}
  },
  init(g) {
    this.g = g;
    // (the pages before this one that never ended: each sent once, then forgotten. One written in the last 5 s may be
    // a page still open - a second one: Instances - and is left)
    const all = this.read(),
      now = Date.now();
    for (const [sid, r] of Object.entries(all)) {
      if (sid === Telemetry.sid || !r || typeof r !== 'object') continue;
      if (!r.end && now - r.at < 5000) continue;
      if (!r.end && now - r.at < 6 * 3600e3) Telemetry.event('died', {
        ago: Math.round((now - r.at) / 1000),
        up: r.up,
        v: r.v,
        st: r.st,
        sc: r.sc,
        hid: r.hid,
        gl: r.gl,
        ui: r.ui,
        rs: r.rs,
        sec: r.sec,
        mb: r.mb,
        ent: r.ent,
        net: r.net,
        kb: r.kb,
        lost: r.lost,
        old: r.old,
        mk: String(r.mk || '').slice(0, 260)
      });
      delete all[sid];
    }
    try {
      localStorage.setItem(this.KEY, JSON.stringify(all));
    } catch (e) {}
    setInterval(() => this.save(), 2000);
    addEventListener('pagehide', () => this.save(true));
    // (back from the background: not ended after all - a page hidden and shown again fires no pagehide on some phones)
    document.addEventListener('visibilitychange', () => {
      this.mark(document.hidden ? 'hid' : 'vis');
    });
    document.addEventListener('fullscreenchange', () => this.mark('fs'));
    document.addEventListener('webkitfullscreenchange', () => this.mark('fs'));
    this.save();
  }
};

// ---- one game page at a time: only the newest tab may keep writing one save.
// sessions started while the old one was still sending - and the old one, gone back to, would save its older world over
// the new page's). A page on screen says so (at start, and each time it comes back on screen); a page that hears of a
// newer one saves once if it is on screen (two tabs on a computer), then writes nothing more - the saves are refused -
// pauses, and shows a notice whose button reloads it (and so makes it the newest). A page opened out of sight (a preload)
// says nothing until it is shown ----
const Instances = {
  stale: false,
  leaving: false,
  at: 0,
  ch: null,
  g: null,
  key() {
    return 'mcjs-inst:' + location.pathname;
  },
  init(g) {
    this.g = g;
    try {
      this.ch = new BroadcastChannel(this.key());
      this.ch.onmessage = e => this.heard(e.data);
    } catch (e) {}
    addEventListener('storage', e => {
      if (e.key === this.key() && e.newValue) {
        try {
          this.heard(JSON.parse(e.newValue));
        } catch (x) {}
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.shown();
    });
    // (the saves: refused once stale - wrapped here, after every file has wrapped them its own way: cloudsave.js, p2p.js)
    if (typeof DB !== 'undefined') for (const k of ['putChunks', 'putWorld']) {
      const f = DB[k];
      if (typeof f !== 'function') continue;
      DB[k] = function (...a) {
        return Instances.stale ? Promise.resolve() : f.apply(this, a);
      };
    }
    if (!document.hidden) this.announce();
  },
  announce() {
    this.at = Date.now();
    const m = {
      t: 'hello',
      id: Telemetry.sid,
      at: this.at
    };
    try {
      localStorage.setItem(this.key(), JSON.stringify(m));
    } catch (e) {}
    try {
      if (this.ch) this.ch.postMessage(m);
    } catch (e) {}
  },
  // on screen again: a newer page said hello meanwhile (its message may not have reached this one, asleep behind it)
  shown() {
    if (this.stale || this.leaving) return;
    let m = null;
    try {
      m = JSON.parse(localStorage.getItem(this.key()) || 'null');
    } catch (e) {}
    if (m && m.id !== Telemetry.sid && m.at > this.at && this.at) {
      this.goStale();
      return;
    }
    this.announce();
  },
  heard(m) {
    if (!m || m.t !== 'hello' || m.id === Telemetry.sid || this.stale || this.leaving) return;
    if (this.at && (m.at > this.at || m.at === this.at && m.id > Telemetry.sid)) this.goStale();
  },
  async goStale() {
    if (this.stale || this.leaving) return;
    this.leaving = true;
    const g = this.g;
    try {
      Crumbs.mark('old');
      Telemetry.count('inst_old');
      Telemetry.event('inst_old', {
        st: g.state,
        hid: !!document.hidden
      });
    } catch (e) {}
    // (on screen - two tabs: what it has is the newest, saved; out of sight it was saved when it was hidden: main.js)
    try {
      if (g.state === 'play' && !g.net && !document.hidden && g.saveWorld) await Promise.race([g.saveWorld(true), new Promise(r => setTimeout(r, 3000))]);
    } catch (e) {}
    this.stale = true;
    try {
      if (g.state === 'play' && !g.net && g.ui && !(g.ui.screen && g.ui.screen.pauses) && typeof PauseScreen !== 'undefined') g.ui.open(new PauseScreen(g));
    } catch (e) {}
    try {
      if (g.net && g.net.close) g.net.close();
    } catch (e) {}
    try {
      if (g.releasePointer) g.releasePointer();
    } catch (e) {}
    try {
      if (Sound.sleep) Sound.sleep('old');
    } catch (e) {}
    try {
      this.notice();
    } catch (e) {}
  },
  notice() {
    if (this.el || typeof document === 'undefined') return;
    const d = this.el = document.createElement('div');
    d.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;z-index:60;box-sizing:border-box;padding:24px;display:flex;flex-direction:column;align-items:center;justify-content:center;background:rgba(0,0,0,0.9);color:#fff;font:15px "Microsoft YaHei",sans-serif;text-align:center';
    const line = (text, css) => {
      const e = document.createElement('div');
      e.textContent = text;
      if (css) e.style.cssText = css;
      d.appendChild(e);
      return e;
    };
    line('游戏在另一个页面里打开了', 'font-size:22px;font-weight:bold;margin-bottom:6px');
    line('这个页面已经停下，不会再存档，免得覆盖另一个页面的进度');
    const btn = line('点这里在这个页面继续（会重新载入）', 'margin-top:14px;padding:10px 28px;border:2px solid #fff;background:rgba(255,255,255,0.12)');
    let going = false;
    d.addEventListener('pointerup', e => {
      e.preventDefault();
      e.stopPropagation();
      if (going) return;
      going = true;
      btn.textContent = '正在重新载入…';
      try {
        Telemetry.count('inst_reload');
      } catch (x) {}
      // (not 'play': the page's "leave?" prompt asks only then - nothing here is left to save)
      try {
        this.g.state = 'boot';
      } catch (x) {}
      (typeof tmcReloadPage === 'function' ? tmcReloadPage() : location.reload());
    });
    for (const k of ['touchstart', 'touchmove', 'touchend', 'pointerdown', 'mousedown', 'wheel', 'keydown']) d.addEventListener(k, e => e.stopPropagation(), {
      passive: true
    });
    (document.getElementById('stage') || document.body).appendChild(d);
  }
};
