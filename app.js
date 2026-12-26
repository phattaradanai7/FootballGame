'use strict';

const app = document.getElementById('app');
const socket = io({ reconnection: true, reconnectionAttempts: Infinity, autoConnect: false });
let authToken = localStorage.getItem('ifc-auth-token') || '';
let currentUser = null;
let playerId = '';
let authReady = false;
let authMode = 'login';
let playerName = '';
let roomCode = '';
let state = null;
let privateRole = null;
let myVote = null;
let hiddenRole = true;
let serverOffset = 0;
let reconnectAttempted = false;
let toastTimeout;

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const accountStorageKey = (key) => `${key}:${currentUser?.id || 'anonymous'}`;
function notify(message) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => toast.classList.remove('show'), 3200);
}
function emit(event, data) {
  if (!socket.connected) return notify('ขาดการเชื่อมต่อ กำลังพยายามเชื่อมต่อใหม่…');
  socket.emit(event, data);
}
function beginReconnect() {
  if (roomCode) {
    reconnectAttempted = true;
    emit('room:reconnect', { code: roomCode });
  } else render();
}
socket.on('connect', () => {
  if (reconnectAttempted) notify('เชื่อมต่อเซิร์ฟเวอร์แล้ว');
  beginReconnect();
});
socket.on('disconnect', () => {
  if (state || roomCode) notify('การเชื่อมต่อหลุด กำลังเชื่อมต่อใหม่…');
  render();
});
socket.on('connect_error', (error) => {
  if (String(error.message).includes('เข้าสู่ระบบ')) {
    clearAuthSession();
    notify('เซสชันหมดอายุ กรุณาเข้าสู่ระบบอีกครั้ง');
  } else notify('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ กำลังลองใหม่…');
});
socket.on('room:state', (nextState) => {
  state = nextState;
  roomCode = nextState.code;
  serverOffset = Number(nextState.serverNow || Date.now()) - Date.now();
  localStorage.setItem(accountStorageKey('ifc-room-code'), roomCode);
  if (nextState.phase !== 'play') hiddenRole = true;
  render();
});
socket.on('game:role', (role) => { privateRole = role; hiddenRole = true; render(); });
socket.on('vote:private', ({ target } = {}) => { myVote = target || null; render(); });
socket.on('app:error', (message) => {
  notify(message);
  if (String(message).includes('ไม่พบห้องเดิม')) {
    roomCode = '';
    state = null;
    privateRole = null;
    myVote = null;
    localStorage.removeItem(accountStorageKey('ifc-room-code'));
    render();
  }
});
socket.on('session:replaced', () => notify('บัญชีนี้เชื่อมต่อจากอุปกรณ์อื่นแล้ว หน้านี้จะไม่ควบคุมห้องต่อ'));
socket.on('session:left', () => {
  roomCode = '';
  state = null;
  privateRole = null;
  myVote = null;
  localStorage.removeItem(accountStorageKey('ifc-room-code'));
  render();
});

function header() {
  return `<div class="brandline"><div class="brand"><span class="brand-mark">⚽</span><span>IMPOSTER FC</span></div>${currentUser ? `<div class="header-actions"><span class="account-name">${escapeHtml(currentUser.username)}</span><button class="btn secondary small logout-button" data-action="logout">ออกจากระบบ</button><span class="online ${socket.connected ? '' : 'offline'}">${socket.connected ? 'เชื่อมต่อแล้ว' : 'กำลังเชื่อมต่อ…'}</span></div>` : ''}</div>`;
}
function authPage() {
  const registering = authMode === 'register';
  return `${header()}<section class="auth-card card"><div class="eyebrow">IMPOSTER FC · บัญชีผู้เล่น</div><h1>${registering ? 'สมัครสมาชิก' : 'ยินดีต้อนรับกลับ'}</h1><p class="muted">${registering ? 'สร้างบัญชีเพื่อเข้าเล่นและใช้ชื่อบัญชีของคุณบนทุกอุปกรณ์' : 'เข้าสู่ระบบเพื่อกลับไปเล่น Imposter FC'}</p><form id="auth-form" novalidate>
    <label class="field-label" for="auth-username">ชื่อผู้ใช้</label><input id="auth-username" name="username" type="text" required minlength="3" maxlength="18" autocomplete="username" autocapitalize="none" placeholder="ชื่อผู้ใช้">
    <label class="field-label auth-password-label" for="auth-password">รหัสผ่าน</label><input id="auth-password" name="password" type="password" required minlength="8" maxlength="72" autocomplete="${registering ? 'new-password' : 'current-password'}" placeholder="อย่างน้อย 8 ตัวอักษร">
    ${registering ? '<label class="field-label auth-password-label" for="auth-confirm">ยืนยันรหัสผ่าน</label><input id="auth-confirm" name="confirmPassword" type="password" required minlength="8" maxlength="72" autocomplete="new-password" placeholder="กรอกรหัสผ่านอีกครั้ง">' : ''}
    <p class="error auth-error" id="auth-error" role="alert"></p><button class="btn" type="submit">${registering ? 'สร้างบัญชี' : 'เข้าสู่ระบบ'}</button></form>
    <p class="auth-switch">${registering ? 'มีบัญชีอยู่แล้ว?' : 'ยังไม่มีบัญชี?'} <button class="text-button" type="button" data-action="auth-toggle">${registering ? 'เข้าสู่ระบบ' : 'สมัครสมาชิก'}</button></p></section><p class="footer-note">ข้อมูลบัญชีของคุณจัดเก็บอย่างปลอดภัยใน MySQL</p>`;
}
function loadingPage() {
  return `${header()}<section class="auth-card card center"><div class="brand-mark loading-mark">⚽</div><p class="muted">กำลังตรวจสอบบัญชีของคุณ…</p></section>`;
}
function home() {
  return `${header()}<section class="hero"><div class="eyebrow">ฟุตบอล · เพื่อน · ไหวพริบ</div><h1>ใครคือ<br><span>ตัวปลอม?</span></h1><p>ทุกคนเห็นชื่อนักเตะคนเดียวกัน… ยกเว้น Imposter ใบ้กันผ่าน Discord แล้วจับให้ได้ว่าใครกำลังเนียน!</p></section>
    <section class="card"><label class="field-label" for="name">ชื่อเล่นของคุณ</label><input id="name" maxlength="18" autocomplete="nickname" placeholder="เช่น กัปตันทีม" value="${escapeHtml(playerName)}"><button class="btn" data-action="create">＋ สร้างห้องใหม่</button><div class="divider">หรือเข้าห้องของเพื่อน</div><div class="join-row"><div><label class="field-label" for="code">รหัสห้อง 5 ตัว</label><input id="code" maxlength="5" autocomplete="off" placeholder="ABCDE" style="text-transform:uppercase;letter-spacing:.12em"></div><button class="btn secondary" data-action="join">เข้าห้อง</button></div><p class="error" id="home-error"></p></section>
    <p class="footer-note">เล่นพร้อมกันได้สูงสุด 20 คน · แนะนำให้คุยและใบ้คำกันใน Discord</p>`;
}
function topRoom() {
  return `<div class="room-head"><div><div class="room-label">ห้องของคุณ</div><div class="room-code">${escapeHtml(state.code)}</div></div><div class="row"><span class="status-pill ${socket.connected ? '' : 'offline'}">${socket.connected ? 'ออนไลน์' : 'หลุดการเชื่อมต่อ'}</span><button class="btn secondary small" data-action="copy">คัดลอกรหัส</button></div></div>`;
}
function playerChips() {
  return `<div class="player-list">${state.players.map((player) => `<span class="player-chip ${player.id === playerId ? 'me' : ''} ${player.isHost ? 'host' : ''} ${player.online ? '' : 'is-offline'}">${player.isHost ? '👑 ' : ''}${escapeHtml(player.name)}${player.id === playerId ? ' (คุณ)' : ''}${player.online ? '' : ' · ออฟไลน์'}</span>`).join('')}</div>`;
}
function lobby() {
  const settings = state.settings;
  const isHost = state.hostId === playerId;
  const disabled = isHost ? '' : 'disabled';
  const maxImposters = Math.max(1, Math.floor((state.players.length - 1) / 2));
  const select = (key, value, options) => `<select data-setting="${key}" ${disabled}>${options.map(([optionValue, label]) => `<option value="${optionValue}" ${String(value) === String(optionValue) ? 'selected' : ''}>${label}</option>`).join('')}</select>`;
  return `${topRoom()}<section class="card"><div class="center muted">แชร์รหัสนี้ให้เพื่อนเพื่อเข้าร่วมห้อง</div><div class="code-display">${escapeHtml(state.code)}</div><div class="center"><button class="btn secondary small" data-action="copy">คัดลอกรหัสห้อง</button></div></section>
    <section class="card"><div class="row" style="margin-bottom:12px"><h2>ผู้เล่น</h2><span class="muted">${state.players.length}/20 คน · ${state.players.filter((p) => p.online).length} ออนไลน์</span></div>${playerChips()}</section>
    <section class="card"><h2>ตั้งค่าเกม ${isHost ? '' : '<span class="inline-hint">(Host เป็นคนปรับ)</span>'}</h2><div class="settings-grid">
      <div class="setting"><label class="field-label">จำนวน Imposter</label>${select('imposters', Math.min(settings.imposters, maxImposters), Array.from({ length: maxImposters }, (_, i) => [i + 1, `${i + 1} คน`]))}</div>
      <div class="setting"><label class="field-label">หมวดนักเตะ</label>${select('category', settings.category, [['all','สุ่มทั้งหมด'],['L','ตำนานโลก'],['M','ยุคปัจจุบัน'],['P','พรีเมียร์ลีก'],['custom','เฉพาะที่เพิ่มเอง']])}</div>
      <div class="setting"><label class="field-label">เวลาต่อเทิร์น</label>${select('turnSeconds', settings.turnSeconds, [[30,'30 วินาที'],[45,'45 วินาที'],[60,'60 วินาที']])}</div>
      <div class="setting"><label class="field-label">รอบการใบ้</label>${select('rounds', settings.rounds, [[1,'1 รอบ'],[2,'2 รอบ'],[3,'3 รอบ']])}</div>
      <label class="setting full checkline"><span>แสดงตำแหน่งและทีมชาติให้ Crew</span><input type="checkbox" data-setting="showHints" ${settings.showHints ? 'checked' : ''} ${disabled}></label>
      <div class="setting full"><label class="field-label" for="custom-names">รายชื่อนักเตะเพิ่มเอง <span class="inline-hint">คั่นด้วยจุลภาคหรือขึ้นบรรทัดใหม่</span></label><textarea id="custom-names" rows="3" maxlength="4000" data-setting="customNames" ${disabled} placeholder="เช่น Son Heung-min, Ronaldinho">${escapeHtml(settings.customNames)}</textarea></div>
    </div><p class="muted">คลังเริ่มต้นมีนักเตะกว่า 50 คน รายชื่อที่เพิ่มเองจะถูกรวมกับหมวดที่เลือก (ยกเว้นเลือกเฉพาะที่เพิ่มเอง)</p></section>
    ${isHost ? `<button class="btn" data-action="start" ${state.players.length < 3 ? 'disabled' : ''}>${state.players.length < 3 ? 'รอผู้เล่นอย่างน้อย 3 คน' : 'เริ่มเกม →'}</button>` : '<p class="center muted">รอ Host เริ่มเกม…</p>'}<button class="btn secondary" data-action="leave">ออกจากห้อง</button>`;
}
function roleCard() {
  if (hiddenRole || !privateRole) return `<section class="role-card hidden"><div class="role-caption">บทบาทของคุณถูกซ่อนแล้ว</div><div class="role-name">● ● ●</div><div class="role-caption">กดแสดงบทบาทเมื่อพร้อม</div></section>`;
  if (privateRole.type === 'imposter') return `<section class="role-card imposter"><div class="role-caption">บทบาทลับของคุณ</div><div class="role-name">IMPOSTER</div><div>คุณไม่รู้ว่าเป็นนักเตะคนไหน ฟังคำใบ้แล้วเนียนไปกับเพื่อนให้ได้</div></section>`;
  return `<section class="role-card"><div class="role-caption">นักเตะของคุณ · บทบาท Crew</div><div class="role-name">${escapeHtml(privateRole.name)}</div>${privateRole.info?.length ? `<div class="role-info">${privateRole.info.map((info) => `<span>${escapeHtml(info)}</span>`).join('')}</div>` : ''}</section>`;
}
function play() {
  const game = state.game;
  const currentId = game.order[game.turnIndex % game.order.length];
  const nextId = game.turnIndex + 1 >= game.order.length * state.settings.rounds ? null : game.order[(game.turnIndex + 1) % game.order.length];
  const current = state.players.find((player) => player.id === currentId);
  const isHost = state.hostId === playerId;
  const myTurn = currentId === playerId;
  const cards = game.order.map((id, index) => {
    const complete = index < game.turnIndex % game.order.length || game.turnIndex >= game.order.length;
    return `<div class="turn-item ${id === currentId ? 'current' : complete ? 'completed' : ''}"><span class="turn-number">${index + 1}</span>${escapeHtml(state.players.find((p) => p.id === id)?.name || 'ผู้เล่น')}${id === currentId ? '<span style="margin-left:auto">กำลังใบ้</span>' : ''}</div>`;
  }).join('');
  return `${topRoom()}${roleCard()}<button class="btn secondary" data-action="toggle-role">${hiddenRole ? '👁 แสดงบทบาทของฉัน' : '🙈 ซ่อนบทบาท (กันคนข้าง ๆ แอบดู)'}</button>
    <section class="card timer-card"><div class="round-label">รอบที่ ${Math.min(state.settings.rounds, Math.floor(game.turnIndex / game.order.length) + 1)} / ${state.settings.rounds}</div><div class="turn-name">${myTurn ? 'ถึงตาคุณใบ้!' : `ตาของ ${escapeHtml(current?.name || 'ผู้เล่น')}`}</div><div class="time-number" id="timer">${state.settings.turnSeconds}</div><div class="progress"><i id="timer-bar"></i></div><div class="next-player">${nextId ? `คนถัดไป: ${escapeHtml(state.players.find((p) => p.id === nextId)?.name || 'ผู้เล่น')}` : 'จบเทิร์นนี้แล้วไปโหวตกันเลย'}</div>${myTurn || isHost ? `<button class="btn ${myTurn ? '' : 'secondary'}" data-action="next-turn">${myTurn ? 'พูดจบแล้ว · ส่งเทิร์นต่อ' : 'ข้ามเทิร์น (Host)'}</button>` : ''}</section>
    <section class="card"><h2>ลำดับการใบ้</h2><div class="turn-list">${cards}</div></section>`;
}
function vote() {
  const onlineCount = state.players.filter((player) => player.online).length;
  return `${topRoom()}<section class="card"><h2>ใครคือ Imposter? 🕵️</h2><p class="muted">เลือกผู้เล่นที่สงสัย เปลี่ยนโหวตได้จนกว่าจะครบหรือ Host ปิดโหวต</p><p class="inline-hint">โหวตจากผู้เล่นออนไลน์แล้ว ${state.game.votedIds.length}/${onlineCount} คน · ผู้เล่นออฟไลน์ไม่ถูกนับ</p><div class="votes">${state.players.filter((player) => player.id !== playerId).map((player) => `<button class="vote-button ${myVote === player.id ? 'selected' : ''}" data-action="vote" data-target="${escapeHtml(player.id)}"><span>${escapeHtml(player.name)}${player.isHost ? ' 👑' : ''}${player.online ? '' : ' · ออฟไลน์'}</span><span class="vote-status">${myVote === player.id ? 'เลือกอยู่ ✓' : state.game.votedIds.includes(player.id) ? 'ลงคะแนนแล้ว' : 'เลือกคนนี้'}</span></button>`).join('')}</div><p class="muted">${myVote ? 'ส่งโหวตแล้ว — แตะคนอื่นเพื่อเปลี่ยนได้' : 'คุณยังไม่ได้โหวต'}</p>${state.hostId === playerId ? '<button class="btn secondary" data-action="close-vote">ปิดโหวตและดูผล</button>' : ''}</section>`;
}
function result() {
  const resultData = state.game.result;
  const votes = resultData.votes || {};
  const counts = {};
  Object.values(votes).forEach((target) => { counts[target] = (counts[target] || 0) + 1; });
  const title = resultData.winner === 'crew' ? 'Crew จับ Imposter ได้!' : 'Imposter รอดไปได้!';
  const sortedPlayers = [...state.players].sort((a, b) => (counts[b.id] || 0) - (counts[a.id] || 0));
  return `${topRoom()}<section class="card"><div class="result-title ${resultData.winner}">${title}</div><p class="center muted">Crew ชนะเมื่อ Imposter ทุกคนอยู่ในกลุ่มผู้เล่นที่ได้คะแนนโหวตสูงสุด (กรณีคะแนนเสมอให้นับทุกคนที่เสมอกัน)</p><p class="center" style="margin-top:12px">Imposter คือ <strong style="color:var(--red)">${resultData.imposterIds.map((id) => escapeHtml(state.players.find((p) => p.id === id)?.name || 'ผู้เล่น')).join(', ')}</strong></p></section>
    <section class="role-card"><div class="role-caption">นักเตะประจำรอบ</div><div class="role-name">${escapeHtml(resultData.word)}</div>${resultData.info?.length ? `<div class="role-info">${resultData.info.map((item) => `<span>${escapeHtml(item)}</span>`).join('')}</div>` : ''}</section>
    <section class="card"><h2>ผลโหวต</h2>${sortedPlayers.map((player) => `<div class="result-player ${resultData.imposterIds.includes(player.id) ? 'imposter' : ''}"><div class="row"><span>${escapeHtml(player.name)} ${resultData.imposterIds.includes(player.id) ? '🕵️' : ''}</span><span>${counts[player.id] || 0} โหวต</span></div><div class="vote-meter"><i style="width:${Math.min(100, (counts[player.id] || 0) / Math.max(1, state.players.length) * 100)}%"></i></div></div>`).join('')}<p class="muted" style="margin-top:14px">ใครโหวตใคร: ${state.players.map((player) => `${escapeHtml(player.name)} → ${votes[player.id] ? escapeHtml(state.players.find((p) => p.id === votes[player.id])?.name || 'ผู้เล่น') : 'ยังไม่โหวต'}`).join(' · ')}</p></section>
    ${state.hostId === playerId ? '<button class="btn" data-action="again">เล่นรอบใหม่</button><button class="btn secondary" data-action="lobby">กลับ Lobby</button>' : '<p class="center muted">รอ Host เริ่มรอบใหม่หรือกลับ Lobby…</p>'}<button class="btn secondary" data-action="leave">ออกจากห้อง</button>`;
}
function render() {
  if (!authReady) { app.innerHTML = loadingPage(); return; }
  if (!currentUser) { app.innerHTML = authPage(); return; }
  if (!state) { app.innerHTML = home(); return; }
  const screens = { lobby, play, vote, result };
  app.innerHTML = `${header()}${screens[state.phase] ? screens[state.phase]() : ''}`;
  updateTimer();
}
function clearAuthSession() {
  authToken = '';
  currentUser = null;
  playerId = '';
  authReady = true;
  localStorage.removeItem('ifc-auth-token');
  roomCode = '';
  state = null;
  privateRole = null;
  myVote = null;
  socket.disconnect();
  render();
}
async function restoreAuthSession() {
  if (authToken) {
    try {
      const response = await fetch('/api/me', { headers: { Authorization: `Bearer ${authToken}` } });
      if (!response.ok) throw new Error('invalid session');
      const data = await response.json();
      currentUser = data.user;
      playerId = String(currentUser.id);
      playerName = localStorage.getItem(accountStorageKey('ifc-player-name')) || currentUser.username;
      roomCode = localStorage.getItem(accountStorageKey('ifc-room-code')) || '';
      socket.auth = { token: authToken };
      socket.connect();
    } catch {
      localStorage.removeItem('ifc-auth-token');
      authToken = '';
    }
  }
  authReady = true;
  render();
}
function setAuthenticatedSession(data) {
  authToken = data.token;
  currentUser = data.user;
  playerId = String(currentUser.id);
  localStorage.setItem('ifc-auth-token', authToken);
  playerName = localStorage.getItem(accountStorageKey('ifc-player-name')) || currentUser.username;
  roomCode = localStorage.getItem(accountStorageKey('ifc-room-code')) || '';
  socket.auth = { token: authToken };
  authReady = true;
  socket.connect();
  render();
}
function updateTimer() {
  if (!state || state.phase !== 'play' || !state.game || !Number.isFinite(state.game.turnEndAt)) return;
  const remainingMs = state.game.turnEndAt - (Date.now() + serverOffset);
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const timer = document.getElementById('timer');
  const bar = document.getElementById('timer-bar');
  if (timer) { timer.textContent = seconds; timer.classList.toggle('warning', seconds <= 5); }
  if (bar) bar.style.width = `${Math.max(0, Math.min(100, remainingMs / (state.settings.turnSeconds * 10)))}%`;
}
setInterval(updateTimer, 200);
function saveName() {
  const input = document.getElementById('name');
  const value = input?.value.trim() || '';
  if (!value) {
    const error = document.getElementById('home-error');
    if (error) error.textContent = 'กรอกชื่อเล่นก่อนนะ';
    return null;
  }
  playerName = Array.from(value).slice(0, 18).join('');
  localStorage.setItem(accountStorageKey('ifc-player-name'), playerName);
  return playerName;
}
async function copyCode() {
  if (!state?.code) return;
  try { await navigator.clipboard.writeText(state.code); notify('คัดลอกรหัสห้องแล้ว'); }
  catch (_) { notify(`รหัสห้อง: ${state.code}`); }
}
app.addEventListener('click', (event) => {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const action = button.dataset.action;
  if (action === 'auth-toggle') {
    authMode = authMode === 'login' ? 'register' : 'login';
    render();
  } else if (action === 'logout') {
    clearAuthSession();
    notify('ออกจากระบบแล้ว');
  } else if (action === 'create') {
    const name = saveName();
    if (name) emit('room:create', { name });
  } else if (action === 'join') {
    const name = saveName();
    const code = document.getElementById('code')?.value.trim().toUpperCase() || '';
    if (!name) return;
    if (!/^[A-HJ-NP-Z2-9]{5}$/.test(code)) return notify('กรอกรหัสห้อง 5 ตัวอักษรให้ถูกต้อง');
    emit('room:join', { name, code });
  } else if (action === 'copy') copyCode();
  else if (action === 'start') emit('game:start');
  else if (action === 'toggle-role') { hiddenRole = !hiddenRole; render(); }
  else if (action === 'next-turn') emit('turn:next', { turnIndex: state.game.turnIndex });
  else if (action === 'vote') emit('vote:cast', { targetId: button.dataset.target });
  else if (action === 'close-vote') emit('vote:close');
  else if (action === 'again') emit('game:again');
  else if (action === 'lobby') emit('game:lobby');
  else if (action === 'leave' && confirm('ออกจากห้องนี้หรือไม่?')) emit('room:leave');
});
app.addEventListener('submit', async (event) => {
  if (event.target.id !== 'auth-form') return;
  event.preventDefault();
  const form = event.target;
  const username = form.elements.username.value.trim();
  const password = form.elements.password.value;
  const error = document.getElementById('auth-error');
  const submit = form.querySelector('button[type="submit"]');
  if (authMode === 'register' && password !== form.elements.confirmPassword.value) {
    error.textContent = 'รหัสผ่านทั้งสองช่องไม่ตรงกัน';
    return;
  }
  submit.disabled = true;
  submit.textContent = 'กำลังดำเนินการ…';
  try {
    const response = await fetch(`/api/${authMode}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'ไม่สามารถดำเนินการได้ กรุณาลองใหม่');
    setAuthenticatedSession(data);
    notify(authMode === 'register' ? 'สมัครสมาชิกสำเร็จ' : 'เข้าสู่ระบบสำเร็จ');
  } catch (requestError) {
    error.textContent = requestError.message || 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ กรุณาลองใหม่';
    submit.disabled = false;
    submit.textContent = authMode === 'register' ? 'สร้างบัญชี' : 'เข้าสู่ระบบ';
  }
});
app.addEventListener('change', (event) => {
  const input = event.target;
  const setting = input.dataset.setting;
  if (!setting || state?.hostId !== playerId) return;
  let value = input.type === 'checkbox' ? input.checked : input.value;
  if (['imposters', 'turnSeconds', 'rounds'].includes(setting)) value = Number(value);
  emit('settings:update', { [setting]: value });
});
app.addEventListener('input', (event) => {
  if (event.target.id === 'code') event.target.value = event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
});
render();
restoreAuthSession();
