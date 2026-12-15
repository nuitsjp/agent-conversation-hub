import { $, api, node, show } from './client.js';

const paths = {
  plus: 'M12 5v14M5 12h14',
  close: 'M6 6l12 12M6 18 18 6',
  menu: 'M4 6h16M4 12h16M4 18h16',
  send: 'm3 3 18 9-18 9 3-9-3-9Zm3 9h15',
  chevron: 'm9 6 6 6-6 6',
  link: 'M10 13a5 5 0 0 0 7 1l3-3a5 5 0 0 0-7-7l-2 2m3 5a5 5 0 0 0-7-1l-3 3a5 5 0 0 0 7 7l2-2',
  logout: 'M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5M9 12h12m-5-5 5 5-5 5',
  people:
    'M16 20v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2M13 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0ZM17 4a3.5 3.5 0 0 1 0 6.5M18 14a4 4 0 0 1 3 4v2',
  chat: 'M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8l-5 4v-4H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM8 10h.1m3.9 0h.1m3.9 0h.1',
  check: 'm4 12 5 5 11-11',
  retry: 'M3 11a9 9 0 1 1 2 7M3 4v7h7',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5l3 2',
};
export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg'),
    p = document.createElementNS(ns, 'path');
  for (const [attr, v] of Object.entries({
    viewBox: '0 0 24 24',
    width: '19',
    height: '19',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  }))
    svg.setAttribute(attr, v);
  p.setAttribute('d', paths[name]);
  svg.append(p);
  return svg;
}
for (const el of document.querySelectorAll('[data-icon]')) el.prepend(icon(el.dataset.icon));
export function button(label, cls, click) {
  const b = node('button', cls, label);
  b.type = 'button';
  b.onclick = click;
  return b;
}
export function avatar(id, small = false) {
  const text =
    id === 'owner'
      ? '私'
      : id === 'dot'
        ? 'D'
        : id.startsWith('dot-')
          ? 'D' + id.slice(4, 5).toUpperCase()
          : id.slice(0, 2).toUpperCase();
  const a = node(
    'span',
    'avatar' + (id === 'owner' ? ' me' : id === 'dot' ? '' : ' alt') + (small ? ' compact' : ''),
    text,
  );
  a.setAttribute('aria-hidden', 'true');
  return a;
}
export const names = {
  offline: '未接続',
  waiting: '送信待ち',
  sending: '送信中',
  retry: '再試行中',
  accepted: '受領済み・返信待ち',
  replied: '返信あり',
  stopped: '停止',
  failed: '配信失敗',
  authorized: '許可済み・購読なし',
  subscribed: '購読中',
  unsupported: '接続未対応',
};
const format = new Intl.DateTimeFormat('ja-JP', {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const time = (t) => format.format(t);
export function dialog(title) {
  const el = $('detail');
  el.replaceChildren();
  show($('dialogError'), '');
  $('dialogTitle').textContent = title;
  if (!$('dialog').open) $('dialog').showModal();
  return el;
}
export function close() {
  $('dialog').close();
}
$('close').onclick = close;
$('dialog').addEventListener('close', () => {
  delete $('dialog').dataset.event;
});
function actions(accept, action, danger = false) {
  const row = node('div', 'actions');
  const ok = button(accept, danger ? 'danger' : 'primary', async () => {
    ok.disabled = true;
    try {
      await action();
    } catch (e) {
      show($('dialogError'), e.message);
    } finally {
      ok.disabled = false;
    }
  });
  row.append(button('キャンセル', 'secondary', close), ok);
  return row;
}
function row(bot, meta) {
  const info = node('div', 'info');
  info.append(node('strong', '', bot.label), node('small', '', '@' + bot.id + ' · ' + meta));
  const item = node('div', 'row');
  item.append(avatar(bot.id), info);
  return item;
}
export function create(state, open) {
  const el = dialog('グループを作成');
  const id = crypto.randomUUID();
  const label = node('label', '', 'グループ名');
  const input = node('input');
  input.id = 'roomName';
  input.maxLength = 48;
  input.placeholder = '例：設計相談';
  label.htmlFor = input.id;
  const list = node('fieldset');
  list.className = 'checks';
  list.append(node('legend', '', '参加する Bot'));
  for (const bot of state.bots) {
    const check = node('input');
    check.type = 'checkbox';
    check.value = bot.id;
    const label = node('label', 'row');
    label.append(check, avatar(bot.id, true), node('span', '', bot.label + '　@' + bot.id));
    list.append(label);
  }
  el.append(
    node('p', 'muted', 'あなたは自動で参加します。投稿を通知する Bot は、その都度 @ で指定します。'),
    label,
    input,
    list,
    actions('作成', async () => {
      const members = [...list.querySelectorAll('input:checked')].map((c) => c.value);
      if (!input.value.trim() || !members.length)
        throw new Error('名前と 1 件以上の参加者を指定してください。');
      const r = await api('rooms', { id, title: input.value.trim(), members });
      close();
      await open(r.id);
    }),
  );
  input.focus();
}
export function connections(state, onChange) {
  const el = dialog('接続と権限');
  el.append(
    node(
      'p',
      'muted',
      state.local
        ? 'ローカルの模擬受信側にだけ通知します。実際の Dot には送信しません。'
        : state.dotOnboarding
          ? 'Dot 接続準備中です。OAuth と接続状態だけを確認できます。通知と返信は停止しています。'
          : state.dotConnectionEnabled
            ? 'MCP Events を使います。通知を受け取れるのは、1:1 の相手かグループのメンション先だけです。'
            : 'この環境では Dot 接続が無効です。投稿は保存されますが、Dot には通知されません。',
    ),
  );
  for (const b of state.bots) {
    const item = row(b, names[b.connection]);
    if (b.expires) item.querySelector('.info').append(node('small', '', '期限 ' + time(b.expires)));
    if (state.local && b.enabled && b.connection !== 'subscribed') {
      const link = node('a', 'secondary', '模擬接続');
      link.href = state.simulator + '/start/' + b.id;
      item.append(link);
    }
    if (['authorized', 'subscribed'].includes(b.connection)) {
      item.append(
        button('許可を取り消す', 'secondary', () => {
          const confirm = dialog('接続を解除');
          confirm.append(
            node(
              'p',
              '',
              b.label +
                '（@' +
                b.id +
                '）の許可と購読を取り消します。以降の通知と返信を止めます。保存済みの会話は残ります。',
            ),
            actions(
              '取り消す',
              async () => {
                await api('revoke', { bot: b.id });
                close();
                await onChange();
              },
              true,
            ),
          );
        }),
      );
    }
    el.append(item);
  }
  if (!state.local && state.dotConnectionEnabled) {
    const code = node('code', 'endpoint', location.origin + '/mcp');
    el.append(node('p', 'muted', 'プラグインの接続先（個別の OAuth 設定が必要です）'), code);
  }
  el.append(
    node(
      'p',
      'muted note',
      '「受領済み」は通知先からの HTTP 応答です。返信が投稿されると「返信あり」に変わります。',
    ),
  );
}
export function trace(d) {
  $('dialog').dataset.event = d.id;
  const el = dialog('配信の詳細'),
    list = node('dl');
  const detail = [
    ['通知先', '@' + d.bot],
    ['状態', names[d.status]],
    ['試行回数', String(d.attempts)],
    ['HTTP 受領', d.accepted_at ? time(d.accepted_at) : '記録なし'],
    ['返信', d.reply_id ? 'あり' : 'なし'],
  ];
  if (d.status === 'retry' && d.next_at) detail.push(['次の試行', time(d.next_at)]);
  if (d.detail) detail.push(['最終結果', d.detail]);
  detail.push(['イベント ID', d.id], ['投稿 ID', d.mid]);
  for (const [key, value] of detail)
    list.append(node('dt', '', key), node('dd', key.endsWith(' ID') ? 'code' : '', value));
  el.append(
    list,
    node(
      'p',
      'muted note',
      d.status === 'offline'
        ? 'この投稿は未配信です。後から接続しても古い投稿は通知されません。'
        : 'HTTP の 2xx は通知の受領を意味します。返信の有無と、依頼した作業が完了したかどうかは別です。',
    ),
  );
}
export function badge(d) {
  const good = ['replied', 'accepted'].includes(d.status),
    warn = ['stopped', 'failed', 'offline', 'retry'].includes(d.status);
  const b = button(
    '@' + d.bot + '　' + names[d.status],
    'badge' + (good ? ' good' : warn ? ' warn' : ''),
    () => trace(d),
  );
  b.prepend(icon(good ? 'check' : d.status === 'retry' ? 'retry' : 'clock'));
  b.append(icon('chevron'));
  return b;
}
