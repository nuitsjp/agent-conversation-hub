export const $ = (id) => document.getElementById(id);
export function node(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}
export function show(el, text) {
  el.hidden = !text;
  el.textContent = text || '';
}
const errors = {
  unauthorized: 'アクセスキーが違うか、セッションが切れました。',
  not_configured: 'サーバーの初期設定が必要です。',
  rate_limited: '操作回数が上限に達しました。しばらく待ってください。',
  invalid_room: 'グループ名と参加者を確認してください。',
  group_limit: '作成できるグループは 100 件までです。',
  unknown_mention: '参加者にいない宛先があります。',
  recipient_mismatch: '通知先を確認して再送してください。',
  invalid_text: 'メッセージ本文を確認してください。',
  room_not_found: '会話が見つかりません。',
  invalid_redirect_uri: '許可されていない戻り先です。',
  invalid_request: '接続リクエストを確認してください。',
};
export async function api(path, body) {
  let res;
  try {
    res = await fetch(
      '/api/' + path,
      body
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : { cache: 'no-store' },
    );
  } catch {
    throw new Error('接続できませんでした。通信状況を確認してください。');
  }
  if (res.status === 204) return;
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    throw Object.assign(
      new Error(errors[data.error] || '処理に失敗しました。もう一度お試しください。'),
      { status: res.status, code: data.error },
    );
  return data;
}
export function login(onLogin, error) {
  $('loginForm').onsubmit = async (e) => {
    e.preventDefault();
    const button = e.target.querySelector('button');
    button.disabled = true;
    try {
      await api('login', { key: $('key').value.trim() });
      $('key').value = '';
      show(error, '');
      await onLogin();
    } catch (e) {
      show(error, e.message);
    } finally {
      button.disabled = false;
    }
  };
}
