import type { ServerResponse } from 'node:http';
import type { FastifyBaseLogger } from 'fastify';
import pg from 'pg';
import { withTenant } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { BATCH, readEvents } from './log.ts';

type Subscriber = {
  branchId: string;
  restaurantId: string;
  /** A guest's phone: only events of this visit. Null: staff, all events. */
  visitId: string | null;
  /** Last event this client has been sent. */
  seq: number;
  stream: ServerResponse;
  stillAllowed: () => Promise<boolean>;
};

const PING_MS = 20_000;
const SWEEP_MS = 5_000;

/**
 * Sends new events to connected browsers. PostgreSQL's NOTIFY only says "look now"; the
 * events are always read from the log, so a lost, repeated or late notification is harmless.
 */
export class EventHub {
  #deps: Deps;
  #log: FastifyBaseLogger;
  #branches = new Map<string, Set<Subscriber>>();
  #busy = new Map<string, 'running' | 'again'>();
  #listener: pg.Client | null = null;
  #timers: NodeJS.Timeout[] = [];
  #waiters = new Map<string, Set<() => void>>();
  #stopped = false;

  constructor(deps: Deps, log: FastifyBaseLogger) {
    this.#deps = deps;
    this.#log = log;
  }

  async start() {
    await this.#listen();
    this.#timers.push(
      setInterval(() => this.#ping(), PING_MS),
      setInterval(() => {
        for (const branchId of this.#branches.keys()) void this.poke(branchId);
      }, SWEEP_MS),
    );
  }

  async stop() {
    this.#stopped = true;
    for (const timer of this.#timers) clearInterval(timer);
    for (const subscribers of this.#branches.values()) {
      for (const { stream } of subscribers) stream.end();
    }
    for (const branchId of [...this.#waiters.keys()]) this.#wake(branchId);
    await this.#listener?.end().catch(() => {});
  }

  add(subscriber: Subscriber) {
    const { branchId, stream } = subscriber;
    const subscribers = this.#branches.get(branchId) ?? new Set();
    this.#branches.set(branchId, subscribers.add(subscriber));
    stream.on('close', () => {
      subscribers.delete(subscriber);
      if (!subscribers.size && this.#branches.get(branchId) === subscribers) this.#branches.delete(branchId);
    });
    stream.write(`retry: 2000\nid: ${subscriber.seq}\nevent: hello\ndata: {"seq":${subscriber.seq}}\n\n`);
    void this.poke(branchId);
  }

  /**
   * Resolves at the branch's next event, or after `ms`. For a print agent waiting for work:
   * it looks in the database again either way, so a missed wake-up only costs time.
   */
  wait(branchId: string, ms: number) {
    return new Promise<void>((resolve) => {
      const waiters = this.#waiters.get(branchId) ?? new Set();
      this.#waiters.set(branchId, waiters);
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        if (!waiters.size && this.#waiters.get(branchId) === waiters) this.#waiters.delete(branchId);
        resolve();
      };
      const timer = setTimeout(done, ms);
      waiters.add(done);
    });
  }

  #wake(branchId: string) {
    for (const done of [...(this.#waiters.get(branchId) ?? [])]) done();
  }

  /** Delivers whatever is new. Calls during a delivery are merged into one more round. */
  async poke(branchId: string) {
    if (!this.#branches.has(branchId)) return;
    if (this.#busy.has(branchId)) {
      this.#busy.set(branchId, 'again');
      return;
    }
    try {
      do {
        this.#busy.set(branchId, 'running');
        await this.#deliver(branchId);
      } while (this.#busy.get(branchId) === 'again');
    } catch (error) {
      this.#log.error(error, 'Could not deliver events; the next sweep retries');
    } finally {
      this.#busy.delete(branchId);
    }
  }

  async #deliver(branchId: string) {
    const groups = Map.groupBy(this.#branches.get(branchId) ?? [], (s) => s.seq);
    for (const [after, subscribers] of groups) {
      const restaurantId = subscribers[0]?.restaurantId;
      if (!restaurantId) continue;
      const batch = await withTenant(this.#deps.db, restaurantId, (tx) => readEvents(tx, branchId, after));
      const lines = batch.events.map(({ table_session_id, ...event }) => ({
        visitId: table_session_id,
        // Joined into another visit, or the phone ordered into a new one: its stream ends, and
        // it reconnects to the visit it belongs to now.
        moves:
          (event.type === 'session.merged' && event.entity_id !== table_session_id) || event.type === 'guest.moved',
        text: `id: ${event.seq}\nevent: change\ndata: ${JSON.stringify(event)}\n\n`,
      }));
      const reset = `id: ${batch.last_seq}\nevent: reset\ndata: {"seq":${batch.last_seq}}\n\n`;
      const all = lines.map((line) => line.text).join('');
      for (const subscriber of subscribers) {
        const { visitId } = subscriber;
        const own = visitId ? lines.filter((line) => line.visitId === visitId) : null;
        const message = batch.reset ? reset : (own?.map((line) => line.text).join('') ?? all);
        if (message) subscriber.stream.write(message);
        subscriber.seq = batch.last_seq;
        if (own?.some((line) => line.moves)) subscriber.stream.end();
      }
      if (batch.events.length === BATCH) this.#busy.set(branchId, 'again');
    }
  }

  #ping() {
    for (const subscribers of this.#branches.values()) {
      for (const subscriber of subscribers) {
        subscriber.stillAllowed().then(
          (allowed) => {
            if (allowed) subscriber.stream.write('event: ping\ndata: {}\n\n');
            else subscriber.stream.end();
          },
          // The database is unreachable: send nothing, so the screen shows "Reconnecting".
          (error) => this.#log.warn(error, 'Could not check a live connection'),
        );
      }
    }
  }

  async #listen() {
    const client = new pg.Client({ connectionString: this.#deps.config.LISTEN_DATABASE_URL, keepAlive: true });
    let replaced = false;
    const reconnect = () => {
      if (replaced || this.#stopped) return;
      replaced = true;
      client.end().catch(() => {});
      setTimeout(() => void this.#listen(), 1_000);
    };
    client.on('error', reconnect);
    client.on('end', reconnect);
    client.on('notification', ({ payload }) => {
      const branchId = payload?.split(':')[0];
      if (!branchId) return;
      this.#wake(branchId);
      void this.poke(branchId);
    });
    try {
      await client.connect();
      await client.query('listen branch_events');
      this.#listener = client;
    } catch (error) {
      // The 5-second sweep keeps screens up to date while this is being repaired.
      this.#log.error(error, 'Could not listen for events');
      reconnect();
    }
  }
}
