(function () {
  if (window.__MC_IMPORT__) return;
  window.__MC_IMPORT__ = true;

  function guessId(name) {
    var s = String(name || '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
    s = s.replace(/^[^a-z]+/, '');
    return s || 'mymod';
  }

  function parsePack(zip, fallbackId) {
    var dec = new TextDecoder('utf-8');
    var out = { id: fallbackId, name: fallbackId, dataJs: '', codeJs: '', textures: {} };
    for (var path in zip) {
      var u8 = zip[path];
      if (/(^|\/)mod\.json$/i.test(path)) {
        try {
          var j = JSON.parse(dec.decode(u8));
          if (j.id) out.id = guessId(j.id);
          if (j.name) out.name = j.name;
        } catch (e) {}
      } else if (/(^|\/)data\.js$/i.test(path)) {
        out.dataJs = dec.decode(u8);
      } else if (/(^|\/)code\.js$/i.test(path)) {
        out.codeJs = dec.decode(u8);
      } else if (/\.png$/i.test(path)) {
        var bin = '', i;
        for (i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
        out.textures[path.split('/').pop()] = 'data:image/png;base64,' + btoa(bin);
      }
    }
    return out;
  }

  function save(mod) {
    var list = Mods.userModsList().filter(function (m) { return m.id !== mod.id; });
    list.push(mod);
    try {
      localStorage.setItem(Mods.USER_KEY, JSON.stringify(list));
    } catch (e) {
      alert('保存失败：模组太大（贴图超过约 4MB）。减少贴图后再试。');
      return;
    }
    alert('已导入「' + mod.name + '」。在世界的「模组管理」中勾选并保存，即可在该世界启用。');
  }

  window.__MC_IMPORT = function () {
    var inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = ['.mc', '.tiny' + 'mc', '.zip', '.js'].join(',');
    inp.onchange = function () {
      var f = inp.files && inp.files[0];
      if (!f) return;
      var rd = new FileReader();
      if (/\.js$/i.test(f.name)) {
        rd.onload = function () {
          var nm = f.name.replace(/\.js$/i, '');
          save({ id: guessId(nm), name: nm, dataJs: '', codeJs: String(rd.result), textures: {} });
        };
        rd.readAsText(f);
      } else {
        rd.onload = function () {
          try {
            var zip = fflate.unzipSync(new Uint8Array(rd.result));
            var mod = parsePack(zip, guessId(f.name.replace(/\.[^.]+$/, '')));
            if (!mod.dataJs && !mod.codeJs) throw new Error('包里没有 data.js 或 code.js');
            save(mod);
          } catch (e) {
            alert('导入失败：' + (e && e.message || e));
          }
        };
        rd.readAsArrayBuffer(f);
      }
    };
    inp.click();
  };

  function hook() {
    if (typeof ModsScreen === 'undefined' || !ModsScreen.prototype || !ModsScreen.prototype.layout) {
      return setTimeout(hook, 300);
    }
    var lay = ModsScreen.prototype.layout;
    ModsScreen.prototype.layout = function () {
      var r = lay.call(this);
      var self = this;
      try {
        var u = self.game.ui, cx = u.w / 2;
        // 列表的拖拽命中区会吞掉落在区域内的按钮点击：把列表高度收窄，给底部两个按钮留出区域外的条带
        if (self.area && self.area.h != null) self.area.h = Math.max(60, self.area.h - 42);
        var has = false;
        for (var i = 0; i < self.widgets.length; i++) if (self.widgets[i].__MC) has = true;
        if (!has) {
          self.widgets.push({
            x: cx - 110, y: u.h - 68, w: 220, h: 20, glowBlue: true, __MC: true,
            label: '模组商店',
            tip: ['玩家们上传的模组：浏览、安装、上传自己的模组'],
            onClick: function () { self.game.ui.open(new (window.ModStoreScreen || ModStoreScreen)(self.game, self)); }
          });
          self.widgets.push({
            x: cx - 110, y: u.h - 48, w: 220, h: 20, glowBlue: true, __MC: true,
            label: '导入模组包',
            onClick: function () { window.__MC_IMPORT(); }
          });
        }
      } catch (e) {}
      return r;
    };
  }
  if (typeof ModsScreen !== 'undefined' && ModsScreen.prototype && ModsScreen.prototype.layout) hook();
  else if (typeof window !== 'undefined') window.addEventListener('load', function () { hook(); });
})();

// ===========================================================================
// 模组商店 + 我的模组（启用 / 禁用 / 卸载）
//   - 商店在自建服务器：GET /api/mods 列表，GET /api/mods/<id>/download 下载，POST /api/mods 上传
// ===========================================================================
(function () {
  if (window.__MC_STORE__) return;
  window.__MC_STORE__ = true;

  function writeList(list) {
    try { localStorage.setItem(Mods.USER_KEY, JSON.stringify(list)); return true; }
    catch (e) { alert('保存失败：本地存储空间不足（模组贴图太大了）'); return false; }
  }
  function writeOff(list) { try { localStorage.setItem(Mods.USER_OFF_KEY, JSON.stringify(list)); } catch (e) {} }
  function isOff(id) { return Mods.userModsOff().includes(id); }
  function hasMod(id) { return Mods.isUserMod(id); }

  function storeBase() {
    try { if (typeof RoomService !== 'undefined' && RoomService.base && RoomService.base()) return RoomService.base(); } catch (e) {}
    return String((window.NET_CONFIG && NET_CONFIG.rooms) || '').replace(/\/+$/, '');
  }
  function storeApi(path, body) {
    var base = storeBase();
    if (!base) return Promise.reject(new Error('还没有配置服务器地址'));
    var opts = { method: body ? 'POST' : 'GET' };
    if (body) {
      var b = {};
      for (var k in body) b[k] = body[k];
      try { if (typeof Account !== 'undefined' && Account.token) b._t = Account.token; } catch (e) {}
      opts.body = JSON.stringify(b);
    }
    return fetch(base + path, opts).then(function (r) {
      return r.text().then(function (t) {
        var j = null;
        try { j = JSON.parse(t); } catch (e) {}
        if (!j) j = { error: 'HTTP ' + r.status };
        if (!r.ok || j.error) throw new Error(j.error || ('HTTP ' + r.status));
        return j;
      });
    }, function () { throw new Error('连不上服务器，检查一下网络'); });
  }

  function guessId(name) {
    var s = String(name || '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
    s = s.replace(/^[^a-z]+/, '');
    return s || 'mymod';
  }
  function parseModPack(zip, fallbackId) {
    var dec = new TextDecoder('utf-8');
    var out = { id: fallbackId, name: fallbackId, dataJs: '', codeJs: '', textures: {} };
    for (var path in zip) {
      var u8 = zip[path];
      if (/(^|\/)mod\.json$/i.test(path)) {
        try {
          var j = JSON.parse(dec.decode(u8));
          if (j.id) out.id = guessId(j.id);
          if (j.name) out.name = j.name;
          if (j.desc) out.desc = j.desc;
          if (j.version) out.version = j.version;
          if (j.author) out.author = j.author;
        } catch (e) {}
      } else if (/(^|\/)data\.js$/i.test(path)) {
        out.dataJs = dec.decode(u8);
      } else if (/(^|\/)code\.js$/i.test(path)) {
        out.codeJs = dec.decode(u8);
      } else if (/\.png$/i.test(path)) {
        var bin = '', i;
        for (i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
        out.textures[path.split('/').pop()] = 'data:image/png;base64,' + btoa(bin);
      }
    }
    return out;
  }

  // ---- 模组商店 ----
  class ModStoreScreen extends ModListScreen {
    constructor(game, parent) {
      super(game, '模组商店');
      this.parent = parent;
      this.list = null;
      this.note = '正在读取商店…';
      this.noteColor = '#A0A0A0';
      this.busy = null;
      this.load();
    }
    load() {
      var self = this;
      return storeApi('/api/mods').then(function (r) {
        self.list = r.mods || [];
        self.note = '';
        self.t0 = performance.now();
        if (self.game.ui.screen === self) self.layout();
      }, function (e) {
        self.list = [];
        self.note = '商店连不上：' + (e && e.message || e);
        self.noteColor = '#FF5555';
        if (self.game.ui.screen === self) self.layout();
      });
    }
    layout() {
      var u = this.game.ui, cx = u.w / 2, W = Math.min(u.w - 28, 340);
      this.area = { x: Math.floor(cx - W / 2), y: 34, w: W, h: u.h - 34 - 52 };
      this.textW = W - 45 - 62;
      this.rows = (this.list || []).map(function (m) { return { m: m, h: 44 }; });
      this.place();
      var self = this, bw = Math.min(96, Math.floor((W - 12) / 4)), x0 = Math.floor(cx - (bw * 4 + 12) / 2);
      this.widgets = [{
        x: x0, y: u.h - 30, w: bw, h: 20, label: '上传模组…',
        onClick: function () { self.game.ui.open(new ModUploadScreen(self.game, self)); }
      }, {
        x: x0 + bw + 4, y: u.h - 30, w: bw, h: 20, label: '我的模组',
        onClick: function () { self.game.ui.open(new MyModsScreen(self.game, self)); }
      }, {
        x: x0 + 2 * (bw + 4), y: u.h - 30, w: bw, h: 20, label: '刷新页面', gold: true,
        onClick: function () { self.reload(); }
      }, {
        x: x0 + 3 * (bw + 4), y: u.h - 30, w: bw, h: 20, label: '返回',
        onClick: function () { self.back(); }
      }];
    }
    reload() {
      try { sessionStorage.setItem('tmc-resume-mod', 'store'); } catch (e2) {}
      try { localStorage.setItem('tmc-resume-mod-ls', JSON.stringify({ v: 'store', t: Date.now() })); } catch (e2) {}
      (typeof tmcReloadPage === 'function' ? tmcReloadPage() : location.reload());
    }
    back() { this.game.ui.open(this.parent || new TitleScreen(this.game)); }
    onEsc() { this.back(); }
    action(r, y) {
      var m = r.m, a = this.area, got = hasMod(m.id), busy = this.busy === m.id;
      return {
        x: a.x + a.w - 56, y: y + Math.floor((r.h - 18) / 2), w: 50, h: 18,
        enabled: !this.busy, glowBlue: !got && !busy,
        label: busy ? '…' : got ? '卸载' : '安装',
        act: got ? () => this.uninstall(m) : () => this.install(m)
      };
    }
    uninstall(m) {
      writeList(Mods.userModsList().filter(function (x) { return x && x.id !== m.id; }));
      writeOff(Mods.userModsOff().filter(function (id) { return id !== m.id; }));
      this.note = '已卸载「' + (m.name || m.id) + '」。下次进入世界时生效';
      this.noteColor = '#FFD24A';
      this.layout();
    }
    install(m) {
      if (this.busy) return;
      var self = this;
      this.busy = m.id;
      this.note = '正在下载安装「' + (m.name || m.id) + '」…';
      this.noteColor = '#A0A0A0';
      this.layout();
      storeApi('/api/mods/' + encodeURIComponent(m.id) + '/download').then(function (r) {
        if (!r.mod || !r.mod.id) throw new Error('商店返回的数据不对');
        var mod = r.mod;
        var list = Mods.userModsList().filter(function (x) { return x && x.id !== mod.id; });
        list.push(mod);
        if (!writeList(list)) throw new Error('本地存储空间不足');
        writeOff(Mods.userModsOff().filter(function (id) { return id !== mod.id; }));
        self.busy = null;
        self.note = '已安装「' + (mod.name || mod.id) + '」。请在世界的「模组管理」中勾选启用';
        self.noteColor = '#80FF80';
        self.layout();
      }).catch(function (e) {
        self.busy = null;
        self.note = '安装失败：' + (e && e.message || e);
        self.noteColor = '#FF5555';
        self.layout();
      });
    }
    clickRow(r, mx, ry) {
      var b = this.action(r, 0);
      if (b && b.enabled && mx >= b.x && mx < b.x + b.w && ry >= b.y - 1 && ry < b.y + b.h + 1) {
        Sound.init(); Sound.click();
        b.act();
      }
    }
    drawRow(ui, r, y) {
      var c = ui.ctx, a = this.area, m = r.m, hov = this.hover(ui, r, y), x = a.x, W = a.w;
      c.fillStyle = hov ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.42)';
      c.fillRect(x, y, W, r.h);
      c.fillStyle = hov ? 'rgba(255,255,255,0.5)' : 'rgba(255,255,255,0.13)';
      modFrame(c, x, y, W, r.h);
      drawModIcon(ui, { id: m.id, name: m.name }, x + 6, y + Math.floor((r.h - 34) / 2), 32);
      var tx = x + 45, tw = this.textW;
      drawModName(c, { name: m.name || m.id, en: m.author ? 'by ' + m.author : '' }, tx, y + 6, tw);
      Font.draw(c, fitText(m.desc || '（没有简介）', tw), tx, y + 18, '#C8C8C8');
      var meta = (m.version ? 'v' + m.version + ' · ' : '') + (m.downloads || 0) + ' 次下载' + (m.size ? ' · ' + modMB(m.size) : '');
      Font.draw(c, fitText(meta, tw), tx, y + 30, '#7F7F7F');
      ui.button(this.action(r, y));
    }
    drawExtra(ui) {
      var c = ui.ctx, cx = ui.w / 2;
      Font.center(c, fitText('安装模组后，可在世界的「模组管理」里选择', ui.w - 16), cx, 22, '#A0A0A0');
      this.drawList(ui);
      if (this.list && !this.list.length && !this.note) Font.center(c, '商店里还没有模组，点「上传模组…」来发第一个吧', cx, this.area.y + 20, '#A0A0A0');
      if (this.note) Font.center(c, fitText(this.note, ui.w - 16), cx, ui.h - 42, this.noteColor);
    }
  }

  // ---- 我的模组：已安装的玩家模组 → 启用 / 禁用 / 卸载 ----
  class MyModsScreen extends ModListScreen {
    constructor(game, parent) {
      super(game, '我的模组');
      this.parent = parent;
      this.list = Mods.userModsList();
      this.note = '';
      this.noteColor = '#A0A0A0';
      this.layout();
    }
    layout() {
      var u = this.game.ui, cx = u.w / 2, W = Math.min(u.w - 28, 340);
      this.area = { x: Math.floor(cx - W / 2), y: 34, w: W, h: u.h - 34 - 52 };
      this.textW = W - 45 - 112;
      this.rows = (this.list || []).map(function (m) { return { m: m, h: 44 }; });
      this.place();
      var self = this, bw = Math.min(100, Math.floor((W - 8) / 3)), x0 = Math.floor(cx - (bw * 3 + 8) / 2);
      this.widgets = [{
        x: x0, y: u.h - 30, w: bw, h: 20, label: '刷新页面',
        onClick: function () {
          try { sessionStorage.setItem('tmc-resume-mod', 'mine'); } catch (e2) {}
          try { localStorage.setItem('tmc-resume-mod-ls', JSON.stringify({ v: 'mine', t: Date.now() })); } catch (e2) {}
          (typeof tmcReloadPage === 'function' ? tmcReloadPage() : location.reload());
        }
      }, {
        x: x0 + bw + 4, y: u.h - 30, w: bw, h: 20, label: '模组商店',
        onClick: function () { self.game.ui.open(new ModStoreScreen(self.game, self)); }
      }, {
        x: x0 + 2 * bw + 8, y: u.h - 30, w: bw, h: 20, label: '返回',
        onClick: function () { self.back(); }
      }];
    }
    back() { this.game.ui.open(this.parent || new TitleScreen(this.game)); }
    onEsc() { this.back(); }
    btns(r, y) {
      var a = this.area, self = this, off = isOff(r.m.id), by = y + Math.floor((r.h - 18) / 2);
      return {
        toggle: { x: a.x + a.w - 106, y: by, w: 50, h: 18, label: off ? '启用' : '禁用', gold: off, act: function () { self.toggle(r.m); } },
        del: { x: a.x + a.w - 52, y: by, w: 46, h: 18, label: '卸载', act: function () { self.uninstall(r.m); } }
      };
    }
    toggle(m) {
      var off = Mods.userModsOff();
      if (off.indexOf(m.id) >= 0) off = off.filter(function (id) { return id !== m.id; });
      else off.push(m.id);
      writeOff(off);
      this.note = (off.indexOf(m.id) >= 0 ? '已禁用「' : '已启用「') + (m.name || m.id) + '」。下次进入世界时生效';
      this.noteColor = '#FFD24A';
      this.layout();
    }
    uninstall(m) {
      writeList(Mods.userModsList().filter(function (x) { return x && x.id !== m.id; }));
      writeOff(Mods.userModsOff().filter(function (id) { return id !== m.id; }));
      this.list = Mods.userModsList();
      this.note = '已卸载「' + (m.name || m.id) + '」。下次进入世界时生效';
      this.noteColor = '#FFD24A';
      this.layout();
    }
    clickRow(r, mx, ry) {
      var bs = this.btns(r, 0), arr = [bs.toggle, bs.del];
      for (var i = 0; i < arr.length; i++) {
        var b = arr[i];
        if (mx >= b.x && mx < b.x + b.w && ry >= b.y - 1 && ry < b.y + b.h + 1) {
          Sound.init(); Sound.click();
          b.act();
          return;
        }
      }
    }
    drawRow(ui, r, y) {
      var c = ui.ctx, a = this.area, m = r.m, hov = this.hover(ui, r, y), x = a.x, W = a.w, off = isOff(m.id);
      c.fillStyle = hov ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.42)';
      c.fillRect(x, y, W, r.h);
      c.fillStyle = hov ? 'rgba(255,255,255,0.5)' : 'rgba(255,255,255,0.13)';
      modFrame(c, x, y, W, r.h);
      if (off) c.globalAlpha *= 0.55;
      drawModIcon(ui, { id: m.id, name: m.name }, x + 6, y + Math.floor((r.h - 34) / 2), 32);
      var tx = x + 45, tw = this.textW;
      drawModName(c, { name: m.name || m.id, id: m.id }, tx, y + 6, tw);
      Font.draw(c, fitText('ID: ' + m.id, tw), tx, y + 18, '#8C8C8C');
      Font.draw(c, off ? '已禁用' : '已启用', tx, y + 30, off ? '#FF9090' : '#7FD87F');
      if (off) c.globalAlpha /= 0.55;
      var bs = this.btns(r, y);
      ui.button(bs.toggle);
      ui.button(bs.del);
    }
    drawExtra(ui) {
      var c = ui.ctx, cx = ui.w / 2;
      Font.center(c, fitText('可禁用或卸载已安装的模组，下次进入世界时生效', ui.w - 16), cx, 22, '#A0A0A0');
      this.drawList(ui);
      if (this.list && !this.list.length) Font.center(c, '还没有安装玩家模组：去「模组商店」逛逛，或在「模组」界面点「导入模组包」', cx, this.area.y + 20, '#A0A0A0');
      if (this.note) Font.center(c, fitText(this.note, ui.w - 16), cx, ui.h - 42, this.noteColor);
    }
  }

  // ---- 上传模组到商店 ----
  class ModUploadScreen extends FormScreen {
    constructor(game, parent) {
      super(game, '上传模组到商店', parent);
      this.titleY = 14;
      this.mod = null;
      this.fileName = '';
      this.name = '';
      this.id = '';
      this.version = '1.0';
      this.author = (typeof Account !== 'undefined' && Account.name) || '';
      this.desc = '';
      this.busy = false;
      this.note = '';
      this.noteColor = '#A0A0A0';
      this.layout();
    }
    layout() {
      var u = this.game.ui, cx = u.w / 2, W = Math.min(240, u.w - 24), x = Math.floor(cx - W / 2);
      this.fields = {};
      var self = this;
      // 紧凑排布：游戏界面只有约 240 高（按缩放算），要保证 5 个输入框 + 3 个按钮都在屏幕内
      var rowH = u.h < 300 ? 26 : 30;
      var y = 26;
      this.addField('name', x, y, W, '模组名称（必填）', 30); y += rowH;
      this.addField('id', x, y, W, '模组 ID（小写字母开头，a-z 0-9 _）', 32, function (v) { return v.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32); }); y += rowH;
      this.addField('version', x, y, W, '版本（如 1.0）', 12); y += rowH;
      this.addField('author', x, y, W, '作者', 16); y += rowH;
      this.addField('desc', x, y, W, '简介', 100); y += rowH + 2;
      var bh = u.h < 300 ? 18 : 20, gap = u.h < 300 ? 3 : 5;
      this.widgets = [
        { x: x, y: y, w: W, h: bh, label: this.mod ? '已选：' + fitText(this.fileName, W - 16) + '（换一个）' : '选择模组文件（.mc / .zip / .js）', onClick: function () { self.pick(); } },
        { x: x, y: y + bh + gap, w: W, h: bh, gold: true, label: this.busy ? '正在上传…' : '上传到模组商店', onClick: function () { self.submit(); } },
        { x: x, y: y + (bh + gap) * 2, w: W, h: bh, label: '返回', onClick: function () { self.back(); } }
      ];
      this.fileY = y;
    }
    pick() {
      var self = this;
      var inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = '.mc,.zip,.js';
      inp.onchange = function () {
        var f = inp.files && inp.files[0];
        if (!f) return;
        var rd = new FileReader();
        if (/\.js$/i.test(f.name)) {
          rd.onload = function () {
            var nm = f.name.replace(/\.js$/i, '');
            self.mod = { id: guessId(nm), name: nm, dataJs: '', codeJs: String(rd.result), textures: {} };
            self.fileName = f.name;
            self.afterPick();
          };
          rd.readAsText(f);
        } else {
          rd.onload = function () {
            try {
              var zip = fflate.unzipSync(new Uint8Array(rd.result));
              var mod = parseModPack(zip, guessId(f.name.replace(/\.[^.]+$/, '')));
              if (!mod.dataJs && !mod.codeJs) throw new Error('包里没有 data.js 或 code.js');
              self.mod = mod;
              self.fileName = f.name;
              self.afterPick();
            } catch (e) {
              self.say('读取失败：' + (e && e.message || e), true);
            }
          };
          rd.readAsArrayBuffer(f);
        }
      };
      inp.click();
    }
    afterPick() {
      var m = this.mod || {};
      if (!this.name) this.name = m.name || '';
      if (!this.id) this.id = m.id || '';
      if (m.version) this.version = m.version;
      if (m.desc && !this.desc) this.desc = m.desc;
      this.say('已读取 ' + this.fileName + '，填好信息后点「上传到模组商店」');
      this.layout();
    }
    submit() {
      if (this.busy) return;
      if (!this.mod) return this.say('先选择一个模组文件（.mc / .zip / .js）', true);
      var name = String(this.name || '').trim();
      if (!name) return this.say('请填写模组名称', true);
      var id = String(this.id || '').toLowerCase().replace(/[^a-z0-9_]/g, '');
      if (!/^[a-z][a-z0-9_]{1,31}$/.test(id)) return this.say('模组 ID 要小写字母开头，只能有 a-z 0-9 _（2-32 位）', true);
      var self = this;
      this.busy = true;
      this.say('正在上传…');
      this.layout();
      storeApi('/api/mods', {
        id: id, name: name, desc: String(this.desc || ''), version: String(this.version || '1.0'),
        author: String(this.author || ''), dataJs: this.mod.dataJs || '', codeJs: this.mod.codeJs || '',
        textures: this.mod.textures || {}
      }).then(function (r) {
        self.busy = false;
        self.say('上传成功！模组已发布到商店');
        if (self.game && self.game.ui && self.parent) {
          try { self.game.ui.open(new ModStoreScreen(self.game, self.parent)); } catch (e) {}
        }
      }).catch(function (e) {
        self.busy = false;
        self.say('上传失败：' + (e && e.message || e), true);
        self.layout();
      });
    }
    drawExtra(ui) {
      // 提示文字画在最底下一行（drawFields 自己的 note 位置会压到按钮，先藏起来）
      var note = this.note, col = this.noteColor;
      this.note = '';
      this.drawFields(ui);
      this.note = note; this.noteColor = col;
      if (note) Font.center(ui.ctx, fitText(note, ui.w - 16), ui.w / 2, ui.h - 11, col);
    }
    back() { this.game.ui.hideInput && this.game.ui.hideInput(); this.game.ui.open(this.parent || new ModsScreen(this.game, null)); }
    onEsc() { this.back(); }
  }

  window.ModStoreScreen = ModStoreScreen;
  window.MyModsScreen = MyModsScreen;
  window.ModUploadScreen = ModUploadScreen;
  window.__MC_STORE_API__ = storeApi;
})();
// ===========================================================================
// 内嵌在包装页（/mc/）时主动把键盘焦点抢回游戏窗口，避免按键落到外层 iframe 父页面
(function () {
  function steal() {
    try { window.focus(); } catch (e) {}
  }
  window.addEventListener('load', steal);
  window.addEventListener('mousedown', steal, true);
  window.addEventListener('touchstart', steal, true);
  window.addEventListener('pointerdown', steal, true);
  setTimeout(steal, 300);
  setTimeout(steal, 1200);
})();


// 创建房间的存档选择界面：只保留「用这个存档开房间 / 创建新的世界 / 取消」，避免其它扩展按钮盖住取消
(function () {
  if (window.__tmcHostPickerClean || typeof WorldListScreen === 'undefined' || !WorldListScreen.prototype) return;
  window.__tmcHostPickerClean = true;
  var wl = WorldListScreen.prototype.layout;
  WorldListScreen.prototype.layout = function () {
    var r = wl.call(this);
    if (this.hostMode) {
      try {
        var keep = [];
        for (var i = 0; i < (this.widgets || []).length; i++) {
          var w = this.widgets[i];
          if (!w) continue;
          var l = typeof w.label === 'function' ? w.label() : w.label;
          if (l === '用这个存档开房间' || l === '创建新的世界' || l === '取消') keep.push(w);
        }
        this.widgets = keep;
      } catch (e) {}
    }
    return r;
  };
  if (WorldListScreen.prototype.drawExtra) {
    var wdraw = WorldListScreen.prototype.drawExtra;
    WorldListScreen.prototype.drawExtra = function (ui) {
      var r = wdraw.call(this, ui);
      if (this.hostMode && this.worlds && !this.worlds.length) {
        try { Font.center(ui.ctx, '还没有单人存档：点下面「创建新的世界」直接开一个房间', ui.w / 2, (this.listTop + this.listBottom) / 2, '#A0A0A0'); } catch (e) {}
      }
      return r;
    };
  }
})();
