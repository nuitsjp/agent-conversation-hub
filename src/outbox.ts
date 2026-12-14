import { current } from './auth';
import { dotConnectionEnabled, EVENT } from './core';
import type { Env, Vault } from './core';
import type { Store, Delivery } from './store';
import { deliver } from './transport';
import type { Secrets } from './transport';

const backoff = [2000, 10000, 60000, 300000];
const lease = 30000;
export class Outbox {
  constructor(
    private db: Store,
    private env: Env,
    private vault: Vault,
    private notify: () => void,
  ) {}
  private active(d: Delivery) {
    if (!dotConnectionEnabled(this.env)) return;
    const s = this.db.subscription(d.bot),
      g = this.db.grant(d.bot);
    return g &&
      current(g, this.env) &&
      s &&
      s.instance === d.instance &&
      s.expires > Date.now() &&
      s.generation === g.generation
      ? s
      : undefined;
  }
  async drain() {
    const db = this.db;
    // Leases survive an evicted isolate. An alarm is already durable before
    // making the first network call. Three deliveries mean at most six simultaneous DNS requests.
    const claimed = await db.scheduled(() => {
      const rows = db.all<Delivery>(
        'SELECT * FROM deliveries WHERE next_at<=? ORDER BY next_at LIMIT 3',
        Date.now(),
      );
      const jobs: Delivery[] = [];
      for (const d of rows) {
        if (!this.active(d) || d.attempts >= backoff.length + 1) {
          const status = d.attempts >= backoff.length + 1 ? 'failed' : 'stopped';
          db.exec(
            'UPDATE deliveries SET next_at=NULL,status=?,detail=? WHERE id=?',
            status,
            status === 'failed' ? 'exhausted' : 'inactive',
            d.id,
          );
          continue;
        }
        d.attempts++;
        db.exec(
          "UPDATE deliveries SET status='sending',attempts=?,next_at=? WHERE id=?",
          d.attempts,
          Date.now() + lease,
          d.id,
        );
        jobs.push(d);
      }
      return jobs;
    });
    this.notify();
    await Promise.all(claimed.map((j) => this.run(j)));
  }
  private async run(d: Delivery) {
    const db = this.db,
      sub = this.active(d);
    if (!sub) return;
    let status = 0;
    try {
      const m = db.message(d.mid)!;
      const secrets = await this.vault.open<Secrets>(sub.id + ':' + sub.generation, sub.vault);
      const event = {
        eventId: d.id,
        name: EVENT,
        timestamp: new Date(m.created).toISOString(),
        cursor: null,
        data: { event_id: d.id, room_id: m.room, message_id: m.id, target_id: d.bot, text: m.text },
      };
      const result = await deliver(
        this.env,
        sub.id,
        secrets,
        d.id,
        event,
        false,
        () => this.active(d)?.revision === sub.revision && db.delivery(d.id)?.status === 'sending',
      );
      status = result.status;
    } catch {
      /* Never persist response bodies, URLs, credentials or transport exceptions. */
    }
    await db.scheduled(() => {
      const latest = db.delivery(d.id);
      if (!latest || latest.attempts !== d.attempts || !['sending', 'replied'].includes(latest.status))
        return;
      if (status >= 200 && status < 300) {
        db.exec(
          "UPDATE deliveries SET next_at=NULL,accepted_at=?,status=CASE WHEN reply_id IS NOT NULL THEN 'replied' ELSE 'accepted' END,detail=NULL WHERE id=?",
          Date.now(),
          d.id,
        );
        return;
      }
      if (latest.reply_id) return;
      const transient = status === 0 || status === 408 || status === 429 || status >= 500;
      const delay = backoff[d.attempts - 1];
      const retry = transient && !!delay && !!this.active(d);
      db.exec(
        'UPDATE deliveries SET next_at=?,status=?,detail=? WHERE id=?',
        retry ? Date.now() + delay : null,
        retry ? 'retry' : 'failed',
        status ? 'HTTP ' + status : 'transport',
        d.id,
      );
      if (status === 410 && db.subscription(d.bot)?.revision === sub.revision) db.stop(d.bot, 'gone');
    });
    this.notify();
  }
}
