'use strict';

// 调试版玩家资料保存在浏览器里。只迁移旧版的玩家名和外观。
const LOCAL_PROFILE_KEY = 'mc-local-player';
const LOCAL_NAME = /^[A-Za-z0-9_]{3,16}$/;
function readPlayerProfile(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null');
  } catch (e) {
    return null;
  }
}
const previousProfile = readPlayerProfile(LOCAL_PROFILE_KEY) || readPlayerProfile('tiny' + LOCAL_PROFILE_KEY) ||
  readPlayerProfile('mcjs-offline-account') || {};
const Account = {
  data: {
    name: LOCAL_NAME.test(previousProfile.name || '') ? previousProfile.name : 'Steve',
    skin: previousProfile.skin && typeof previousProfile.skin === 'object' ? previousProfile.skin : {}
  },
  get name() {
    return this.data.name;
  },
  // 旧版界面用这个字段判断当前是否已有昵称。
  get loggedIn() {
    return !!this.data.name;
  },
  async update(fields) {
    const next = { ...this.data, ...fields };
    localStorage.setItem(LOCAL_PROFILE_KEY, JSON.stringify(next));
    this.data = next;
  }
};

class LocalPlayerScreen extends FormScreen {
  constructor(game, parent) {
    super(game, '本地玩家名', parent);
    this.name = Account.name;
  }
  layout() {
    const ui = this.game.ui,
      cx = ui.w / 2;
    this.fields = {};
    this.addField('name', cx - 100, 52, 200, '3–16 位英文字母、数字或下划线', 16, nameOnly);
    this.widgets = [{
      x: cx - 100, y: 84, w: 98, h: 20,
      label: '保存', onClick: () => this.submit()
    }, {
      x: cx + 2, y: 84, w: 98, h: 20,
      label: '返回', onClick: () => this.back()
    }];
    this.focus('name');
  }
  async submit() {
    if (!LOCAL_NAME.test(this.name)) {
      this.say('请输入 3–16 位英文字母、数字或下划线', true);
      return;
    }
    try {
      await Account.update({ name: this.name });
      this.game.playerName = Account.name;
      if (this.game.player) this.game.player.name = Account.name;
      this.back();
    } catch (e) {
      this.say('无法保存玩家名，请检查浏览器的存储权限', true);
    }
  }
}

function drawCard(c, x, y, w, h, gold) {
  c.fillStyle = 'rgba(0,0,0,0.55)';
  c.fillRect(x, y, w, h);
  c.strokeStyle = gold ? '#E8B830' : '#555555';
  c.lineWidth = 1;
  c.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  if (gold) {
    c.fillStyle = 'rgba(232,184,48,0.10)';
    c.fillRect(x + 1, y + 1, w - 2, h - 2);
  }
}
// little pixel icons: check, lock, star
const ICON_PIX = {
  lock: ['..####..', '.#....#.', '.#....#.', '########', '###..###', '###..###', '########', '########']
};
function drawIcon(c, name, x, y, s, col) {
  const p = ICON_PIX[name];
  if (!p) return;
  c.fillStyle = col;
  for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) if (p[j][i] === '#') c.fillRect(x + i * s, y + j * s, s, s);
}
