import { assert } from './core';
type Row = Record<string, SqlStorageValue>;

const ddl = [
  'CREATE TABLE IF NOT EXISTS sessions (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS codes (digest TEXT PRIMARY KEY, bot TEXT NOT NULL, client TEXT NOT NULL, challenge TEXT NOT NULL, redirect TEXT NOT NULL, resource TEXT NOT NULL, expires INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS grants (bot TEXT PRIMARY KEY, generation TEXT NOT NULL, resource TEXT NOT NULL, scope TEXT NOT NULL, access_hash TEXT NOT NULL UNIQUE, access_until INTEGER NOT NULL, refresh_hash TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS spent (digest TEXT PRIMARY KEY, bot TEXT NOT NULL, generation TEXT NOT NULL, expires INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS subscriptions (bot TEXT PRIMARY KEY, id TEXT NOT NULL, generation TEXT NOT NULL, instance TEXT NOT NULL, vault TEXT NOT NULL, verified INTEGER NOT NULL, expires INTEGER NOT NULL, revision TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS dot_observations (bot TEXT PRIMARY KEY, generation TEXT NOT NULL, origin TEXT, observed_at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL, members TEXT NOT NULL, created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, room TEXT NOT NULL REFERENCES rooms(id), author TEXT NOT NULL, text TEXT NOT NULL, parent TEXT, created INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS messages_room_seq ON messages(room,seq DESC)',
  'CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, mid TEXT NOT NULL REFERENCES messages(id), bot TEXT NOT NULL, instance TEXT, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER, accepted_at INTEGER, reply_id TEXT, detail TEXT, UNIQUE(mid,bot))',
  'CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries(next_at) WHERE next_at IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS deliveries_active ON deliveries(bot) WHERE next_at IS NOT NULL',
];

export type Room = {
  id: string;
  title: string;
  kind: 'direct' | 'group';
  members: string;
  created: number;
};
export type Message = {
  seq: number;
  id: string;
  room: string;
  author: string;
  text: string;
  parent: string | null;
  created: number;
};
export type Grant = {
  bot: string;
  generation: string;
  resource: string;
  scope: string;
  access_hash: string;
  access_until: number;
  refresh_hash: string;
  expires: number;
};
export type Subscription = {
  bot: string;
  id: string;
  generation: string;
  instance: string;
  vault: string;
  verified: number;
  expires: number;
  revision: string;
};
export type Delivery = {
  id: string;
  mid: string;
  bot: string;
  instance: string | null;
  status: string;
  attempts: number;
  next_at: number | null;
  accepted_at: number | null;
  reply_id: string | null;
  detail: string | null;
};

export class Store {
  constructor(readonly storage: DurableObjectStorage) {
    storage.transactionSync(() => {
      for (const s of ddl) this.exec(s);
    });
  }
  exec(query: string, ...args: SqlStorageValue[]) {
    this.storage.sql.exec(query, ...args);
  }
  all<T extends Row = Row>(query: string, ...args: SqlStorageValue[]) {
    return this.storage.sql.exec<T>(query, ...args).toArray();
  }
  one<T extends Row = Row>(query: string, ...args: SqlStorageValue[]) {
    return this.all<T>(query, ...args)[0] as T | undefined;
  }
  room(id: string) {
    return this.one<Room>('SELECT * FROM rooms WHERE id=?', id);
  }
  message(id: string) {
    return this.one<Message>('SELECT * FROM messages WHERE id=?', id);
  }
  delivery(id: string) {
    return this.one<Delivery>('SELECT * FROM deliveries WHERE id=?', id);
  }
  grant(bot: string) {
    return this.one<Grant>('SELECT * FROM grants WHERE bot=?', bot);
  }
  subscription(bot: string) {
    return this.one<Subscription>('SELECT * FROM subscriptions WHERE bot=?', bot);
  }
  stop(bot: string, why: string) {
    this.exec('DELETE FROM subscriptions WHERE bot=?', bot);
    this.exec(
      "UPDATE deliveries SET status='stopped',next_at=NULL,detail=? WHERE bot=? AND next_at IS NOT NULL",
      why,
      bot,
    );
  }
  revoke(bot: string) {
    this.stop(bot, 'revoked');
    for (const t of ['grants', 'codes', 'spent', 'dot_observations'])
      this.exec('DELETE FROM ' + t + ' WHERE bot=?', bot);
  }
  cleanup() {
    for (const t of ['sessions', 'codes', 'spent'])
      this.exec('DELETE FROM ' + t + ' WHERE expires<=?', Date.now());
  }
  // All queries and the alarm are in the same SQLite-backed storage transaction.
  // A failure before commit leaves neither a partial message nor an unarmed outbox.
  async scheduled<T>(change: () => T): Promise<T> {
    return this.storage.transaction(async (tx) => {
      const result = change();
      const next = this.one<{ next_at: number }>(
        'SELECT next_at FROM deliveries WHERE next_at IS NOT NULL ORDER BY next_at LIMIT 1',
      );
      const armed = await tx.getAlarm();
      if (next && (armed == null || armed > next.next_at)) await tx.setAlarm(next.next_at);
      if (!next && armed !== null) await tx.deleteAlarm();
      return result;
    });
  }
  // Time-window guard for expensive operations. In-memory only: not a billing cap.
  private buckets = new Map<string, { start: number; count: number }>();
  limit(name: string, n: number) {
    const now = Date.now();
    let bucket = this.buckets.get(name);
    if (!bucket || now - bucket.start >= 60000) {
      bucket = { start: now, count: 0 };
      this.buckets.set(name, bucket);
    }
    assert(++bucket.count <= n, 'rate_limited', 429);
  }
}
