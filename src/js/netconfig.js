'use strict';

// Pages 构建可以注入后端地址。调试时可以用 ?rooms= 临时指定地址。
window.NET_CONFIG = {
  rooms: /* MC_BACKEND_URL */ '',
  p2p: '',
  // The public game backend intentionally does not relay world data. Custom ?rooms servers may differ.
  p2pDirectOnly: true,
  share: ''
};

function gameServerUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    const httpAllowed = url.protocol === 'http:' && location.protocol === 'http:';
    if (url.protocol !== 'https:' && !httpAllowed) return '';
    if (url.username || url.password || url.search || url.hash) return '';
    return url.href.replace(/\/+$/, '');
  } catch {
    return '';
  }
}
