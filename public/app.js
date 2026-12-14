import { $, api, node, show, login } from './client.js';
import { avatar, button, create, connections, badge, close, trace } from './widgets.js';

let state,
  room,
  view = [],
  requestId = 0,
  inFlight = 0,
  deferredRefresh = false,
  expirationTimer,
  socket,
  retryTimer,
  syncTimer,
  toastTimer,
  backoff = 500,
  sending = false;
const drafts = new Map(),
  pending = new Map();
const esc = encodeURIComponent;
const nav = (open) => {
  $('app').classList.toggle('open', open);
  $('menu').setAttribute('aria-expanded', String(open));
  if (open) $('newRoom').focus();
};
function toast(text) {
  show($('toast'), text);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => show($('toast'), ''), 5200);
}
function clear() {
  requestId++;
  deferredRefresh = false;
  clearTimeout(expirationTimer);
  clearTimeout(syncTimer);
  clearTimeout(retryTimer);
  const old = socket;
  socket = undefined;
  old?.close();
  state = room = undefined;
  view = [];
  drafts.clear();
  pending.clear();
  for (const id of [
    'messages',
    'detail',
    'groups',
    'directs',
    'avatars',
    'mentions',
    'notice',
    'title',
    'subtitle',
    'recipients',
    'emptyTitle',
    'emptySub',
  ])
    $(id).replaceChildren();
  $('text').value = '';
  $('login').hidden = false;
  $('app').hidden = true;
  nav(false);
  close();
  $('key').focus();
}
function problem(e) {
  if (e.status === 401) clear();
  else toast(e.message);
}
const current = () => state.rooms.find((r) => r.id === room);
const lookup = (id) => state.bots.find((b) => b.id === id);
const label = (id) => (id === 'owner' ? 'あなた' : (lookup(id)?.label ?? '@' + id));
const online = (id) => lookup(id)?.connection === 'subscribed';
const mentions = (text) =>
  [
    ...new Set(
      [...text.matchAll(/(?:^|[^a-zA-Z0-9_+.-])@([a-zA-Z][a-zA-Z0-9_-]*)/g)].map((m) =>
        m[1].toLowerCase(),
      ),
    ),
  ].sort();
const recipients = () => (current().kind === 'direct' ? current().members : mentions($('text').value));

function composer() {
  const text = $('text');
  text.style.height = 'auto';
  text.style.height = Math.min(text.scrollHeight + 4, window.innerHeight * 0.25) + 'px';
  const bad = mentions(text.value).find((id) => !current().members.includes(id));
  const sendTo = recipients();
  const names = sendTo.map((id) => '@' + id + (online(id) ? '' : '（未接続）')).join('、');
  $('recipients').textContent = bad
    ? '参加者ではありません：@' + bad
    : names
      ? '通知先　' + names
      : '通知なし・会話に保存';
  $('recipients').classList.toggle('invalid', !!bad);
  $('send').disabled = sending || !text.value.trim() || !!bad;
  for (const c of $('mentions').children) c.classList.toggle('chosen', sendTo.includes(c.dataset.id));
}
function rails() {
  $('groups').replaceChildren();
  $('directs').replaceChildren();
  $('mode').hidden = !state.local;
  for (const r of state.rooms) {
    const direct = r.kind === 'direct',
      id = r.members[0];
    const b = button('', 'room-link', () => open(r.id));
    b.setAttribute('aria-current', String(room === r.id));
    b.title = r.title;
    b.append(direct ? avatar(id, true) : node('span', 'hash', '#'), node('span', 'label', r.title));
    if (direct) b.append(node('span', online(id) ? 'dot on' : 'dot'));
    $(direct ? 'directs' : 'groups').append(b);
  }
  if (!$('groups').childElementCount)
    $('groups').append(button('＋　グループを作成', 'rail-link', () => $('newRoom').click()));
}
function header() {
  const r = current(),
    dm = r.kind === 'direct',
    id = r.members[0];
  $('title').textContent = (dm ? '' : '# ') + r.title;
  $('subtitle').textContent = dm
    ? '1:1　·　@' + id + '　·　メンション不要'
    : 'あなた、' + r.members.map(label).join('、');
  $('avatars').replaceChildren(...['owner', ...r.members].slice(0, 4).map((id) => avatar(id, true)));
  const offline = r.members.filter((id) => !online(id)),
    notice = $('notice');
  notice.replaceChildren();
  notice.hidden = !state.local && !offline.length;
  notice.classList.toggle('sim', !offline.length);
  if (offline.length) {
    notice.append(
      document.createTextNode(
        offline.map((id) => '@' + id).join('、') +
          ' は未接続です。投稿は保存されますが、未接続の相手には通知されません。',
      ),
      button('接続を確認', '', settings),
    );
  } else if (state.local)
    notice.textContent = 'ローカルの模擬応答を使用中です。実際の Bot には送信しません。';
  $('emptyTitle').textContent = dm ? r.title + ' と会話を始める' : '最初のメッセージを送る';
  $('emptySub').textContent = dm
    ? '1:1 の会話なので、宛先の指定は不要です。'
    : '通知する相手は @ で選択します。指定しなければ投稿の保存のみです。';
  $('emptyConnect').hidden = !offline.length;
  $('text').placeholder = dm ? r.title + ' にメッセージを送る' : '# ' + r.title + ' にメッセージを送る';
  $('mentions').replaceChildren();
  if (!dm) {
    $('mentions').append(node('span', '', '宛先を追加'));
    for (const id of r.members) {
      const chip = button('@' + id, 'chip', () => {
        const t = $('text');
        if (!mentions(t.value).includes(id))
          t.value += (t.value && !/\s$/.test(t.value) ? ' ' : '') + '@' + id + ' ';
        t.focus();
        t.setSelectionRange(t.value.length, t.value.length);
        composer();
      });
      chip.dataset.id = id;
      $('mentions').append(chip);
    }
  }
}
const fmt = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('ja-JP', {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
  weekday: 'short',
});
function timeline() {
  const root = document.createDocumentFragment();
  let prev = '';
  const texts = new Map(view.map((m) => [m.id, m.text]));
  for (const m of view) {
    const date = day.format(m.created);
    if (date !== prev) {
      root.append(node('div', 'date', date));
      prev = date;
    }
    const item = node('article', 'message'),
      content = node('div', 'content'),
      head = node('div', 'who');
    const when = node('time', '', fmt.format(m.created));
    when.dateTime = new Date(m.created).toISOString();
    head.append(node('strong', '', label(m.author)));
    if (m.author !== 'owner')
      head.append(node('small', '', '@' + m.author + (state.local ? '　模擬応答' : '')));
    head.append(when);
    content.append(head);
    if (m.parent)
      content.append(node('div', 'parent', '↳ ' + (texts.get(m.parent) ?? '以前のメッセージへの返信')));
    const copy = node('div', 'copy');
    for (const part of m.text.split(/(@[a-zA-Z][a-zA-Z0-9_-]*)/g)) {
      copy.append(
        part.startsWith('@') && m.deliveries.some((d) => d.bot === part.slice(1).toLowerCase())
          ? node('mark', '', part)
          : document.createTextNode(part),
      );
    }
    content.append(copy);
    const delivery = node('div', 'delivery');
    if (m.author === 'owner') {
      if (m.deliveries.length) for (const d of m.deliveries) delivery.append(badge(d));
      else delivery.append(node('small', '', '通知なし'));
      content.append(delivery);
    }
    item.append(avatar(m.author), content);
    root.append(item);
  }
  $('messages').replaceChildren(root);
  $('empty').hidden = view.length > 0;
}
async function load(next = room, { older = false, bottom = false } = {}) {
  const rid = ++requestId;
  const path = 'state' + (next ? '?room=' + esc(next) : '') + (older ? '&before=' + view[0].seq : '');
  // Never let a socket invalidation cancel navigation or a request for older messages.
  inFlight++;
  let s;
  try {
    s = await api(path);
  } finally {
    inFlight--;
    if (!inFlight && deferredRefresh) {
      deferredRefresh = false;
      sync();
    }
  }
  if (rid !== requestId) return;
  const sameRoom = room === s.room,
    history = $('history');
  const nearEnd = history.scrollHeight - history.scrollTop - history.clientHeight < 80;
  const oldHeight = history.scrollHeight,
    oldTop = history.scrollTop;
  if (!sameRoom) {
    if (room) drafts.set(room, $('text').value);
    $('text').value = drafts.get(s.room) || '';
  }
  const oldFirst = view[0]?.seq;
  const newFirst = s.messages[0]?.seq;
  const retained =
    sameRoom &&
    s.messages.length &&
    view.length &&
    s.messages.at(-1).seq >= oldFirst - 1 &&
    newFirst <= view.at(-1).seq + 1;
  if (older) view = [...s.messages, ...view];
  else if (retained) view = [...view.filter((m) => m.seq < newFirst), ...s.messages];
  else view = s.messages;
  if (older || !retained || oldFirst >= newFirst) $('older').hidden = !s.more;
  state = s;
  room = s.room;
  clearTimeout(expirationTimer);
  const expiry = Math.min(...s.bots.filter((b) => b.expires).map((b) => b.expires));
  if (Number.isFinite(expiry))
    expirationTimer = setTimeout(sync, Math.max(1000, expiry - s.serverTime + 100));
  $('login').hidden = true;
  $('app').hidden = false;
  rails();
  header();
  timeline();
  composer();
  if ($('dialog').open && $('dialog').dataset.event) {
    const fresh = view.flatMap((m) => m.deliveries).find((d) => d.id === $('dialog').dataset.event);
    if (fresh) trace(fresh);
  }
  if (older) history.scrollTop = oldTop + history.scrollHeight - oldHeight;
  else if (!sameRoom || bottom || nearEnd) history.scrollTop = history.scrollHeight;
  if (location.hash === '#connections') {
    window.history.replaceState(null, '', '/');
    settings();
  }
}
async function open(id) {
  nav(false);
  try {
    await load(id, { bottom: true });
  } catch (e) {
    problem(e);
  }
}
function settings() {
  nav(false);
  connections(state, () => load());
}
function sync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    if (inFlight) {
      deferredRefresh = true;
      return;
    }
    if (state) load().catch(problem);
  }, 65);
}
function connect() {
  if (!state || socket) return;
  const ws = new WebSocket(
    (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/stream',
  );
  socket = ws;
  ws.onopen = () => {
    if (socket !== ws) return;
    backoff = 500;
    $('live').className = 'on';
    $('live').textContent = '同期中';
    sync();
  };
  ws.onmessage = () => {
    if (socket === ws) sync();
  };
  ws.onclose = (e) => {
    if (socket !== ws) return;
    socket = undefined;
    if (e.code === 4001) return clear();
    $('live').className = '';
    $('live').textContent = '再接続中';
    retryTimer = setTimeout(
      () => {
        if (state)
          load()
            .then(connect)
            .catch((e) => {
              problem(e);
              connect();
            });
      },
      backoff + Math.random() * 200,
    );
    backoff = Math.min(backoff * 2, 30000);
  };
}
async function init() {
  await load();
  connect();
}
$('menu').onclick = () => nav(true);
$('backdrop').onclick = () => nav(false);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') nav(false);
});
$('newRoom').onclick = () => {
  nav(false);
  create(state, open);
};
$('connect').onclick = $('members').onclick = $('emptyConnect').onclick = settings;
$('older').onclick = () => load(room, { older: true }).catch(problem);
$('logout').onclick = async () => {
  try {
    await api('logout', {});
    clear();
  } catch (e) {
    problem(e);
  }
};
$('text').oninput = composer;
$('text').onkeydown = (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
};
$('composer').onsubmit = async (e) => {
  e.preventDefault();
  if ($('send').disabled || sending) return;
  const target = room,
    original = $('text').value;
  const existing = pending.get(target),
    payload =
      existing && existing.text === original
        ? existing
        : { room: target, id: crypto.randomUUID(), targets: recipients(), text: original };
  pending.set(target, payload);
  sending = true;
  composer();
  try {
    await api('messages', payload);
    pending.delete(target);
    if (room === target && $('text').value === original) $('text').value = '';
    if (drafts.get(target) === original) drafts.delete(target);
    if (state) await load(room, { bottom: room === target });
  } catch (e) {
    problem(e);
  } finally {
    sending = false;
    if (state) {
      composer();
      if (room === target) $('text').focus();
    }
  }
};
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state) sync();
});
window.addEventListener('pageshow', (e) => {
  if (e.persisted) {
    clear();
    init().catch(problem);
  }
});
login(init, $('loginError'));
init().catch((e) => {
  clear();
  if (e.status !== 401) show($('loginError'), e.message);
});
