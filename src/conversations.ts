import { current } from './auth';
import {
  assert,
  bodyText,
  dotConnectionEnabled,
  dotDeliveryEnabled,
  dotOnboarding,
  local,
  only,
  parseMentionIds,
  random,
  uuid,
} from './core';
import type { Env } from './core';
import type { Delivery, Message, Room, Store } from './store';

function active(db: Store, env: Env, bot: string) {
  if (!dotDeliveryEnabled(env)) return;
  const g = db.grant(bot),
    s = db.subscription(bot);
  return g && current(g, env) && s && s.generation === g.generation && s.expires > Date.now()
    ? s
    : undefined;
}
export function createRoom(db: Store, env: Env, p: Record<string, unknown>) {
  only(p, ['id', 'title', 'members']);
  const { id, members } = p,
    title = bodyText(p.title, 48);
  assert(
    uuid(id) &&
      !/[\n\r]/.test(title) &&
      Array.isArray(members) &&
      members.length > 0 &&
      members.length <= env.BOTS.length &&
      members.every((id) => env.BOTS.some((b) => b.id === id)) &&
      new Set(members).size === members.length,
    'invalid_room',
  );
  const serialized = JSON.stringify([...members].sort());
  const room = db.room(id);
  if (room) {
    assert(room.members === serialized && room.title === title, 'id_conflict', 409);
    return { id };
  }
  db.limit('rooms', 12);
  assert(
    db.one<{ n: number }>("SELECT count(*) AS n FROM rooms WHERE kind='group'")!.n < 100,
    'group_limit',
    409,
  );
  db.exec('INSERT INTO rooms VALUES (?,?,?,?,?)', id, title, 'group', serialized, Date.now());
  return { id };
}

export async function post(db: Store, env: Env, p: Record<string, unknown>) {
  only(p, ['id', 'room', 'text', 'targets']);
  const { id, room, targets } = p,
    text = bodyText(p.text);
  assert(uuid(id) && typeof room === 'string' && Array.isArray(targets), 'invalid_message');
  return db.scheduled(() => {
    const r = db.room(room);
    assert(r, 'room_not_found', 404);
    const members = JSON.parse(r.members) as string[];
    const mentions = parseMentionIds(text);
    assert(
      mentions.every((b) => members.includes(b)),
      'unknown_mention',
    );
    const expected = r.kind === 'direct' ? members : mentions;
    // The composer highlights these recipients; reject mismatches instead of
    // silently increasing the audience when the UI and parser disagree.
    assert(JSON.stringify(expected) === JSON.stringify(targets), 'recipient_mismatch');
    const existing = db.message(id);
    if (existing) {
      assert(
        existing.room === room && existing.text === text && existing.author === 'owner',
        'id_conflict',
        409,
      );
      return { id, duplicate: true };
    }
    db.limit('messages', 60);
    const now = Date.now();
    db.exec(
      "INSERT INTO messages (id,room,author,text,created) VALUES (?,?,'owner',?,?)",
      id,
      room,
      text,
      now,
    );
    for (const bot of expected) {
      const sub = active(db, env, bot);
      db.exec(
        'INSERT INTO deliveries (id,mid,bot,instance,status,next_at) VALUES (?,?,?,?,?,?)',
        'evt_' + random(),
        id,
        bot,
        sub?.instance ?? null,
        sub ? 'waiting' : 'offline',
        sub ? now : null,
      );
    }
    return { id, duplicate: false };
  });
}
export function state(db: Store, env: Env, url: URL) {
  const bots = env.BOTS.map((b) => {
    const sub = active(db, env, b.id);
    const enabled = b.kind === 'dot';
    return {
      ...b,
      enabled,
      connection: !enabled
        ? 'unsupported'
        : sub
          ? 'subscribed'
          : current(db.grant(b.id), env)
            ? 'authorized'
            : 'offline',
      expires: sub?.expires ?? null,
    };
  });
  const rooms = db.all<Room>('SELECT * FROM rooms ORDER BY created DESC,id').map((r) => ({
    id: r.id,
    kind: r.kind,
    title: r.title,
    members: JSON.parse(r.members) as string[],
  }));
  const room = url.searchParams.get('room') || rooms[0]?.id;
  assert(room && rooms.some((r) => r.id === room), 'room_not_found', 404);
  const before = Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER);
  assert(Number.isSafeInteger(before) && before > 0);
  const messages = db.all<Message>(
    'SELECT * FROM messages WHERE room=? AND seq<? ORDER BY seq DESC LIMIT 51',
    room,
    before,
  );
  const more = messages.length > 50;
  if (more) messages.pop();
  const deliveries = messages.length
    ? db.all<Delivery>(
        'SELECT id,mid,bot,status,attempts,accepted_at,reply_id,detail,next_at FROM deliveries WHERE mid IN (' +
          messages.map(() => '?').join(',') +
          ') ORDER BY bot',
        ...messages.map((m) => m.id),
      )
    : [];
  return {
    room,
    rooms,
    bots,
    more,
    local: local(env),
    dotConnectionEnabled: dotConnectionEnabled(env),
    dotOnboarding: dotOnboarding(env),
    serverTime: Date.now(),
    simulator: local(env) && env.REDIRECT_URI ? new URL(env.REDIRECT_URI).origin : null,
    messages: messages
      .reverse()
      .map((m) => ({ ...m, deliveries: deliveries.filter((d) => d.mid === m.id) })),
  };
}
