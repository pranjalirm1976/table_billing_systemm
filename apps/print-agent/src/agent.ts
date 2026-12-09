// Asks the API for work, prints it, says how it went. Runs until stopped.
import type { AgentJob } from '@pos/contracts';
import { render } from './escpos.ts';
import { PrinterError, print as sendToPrinter } from './printer.ts';

export type AgentOptions = {
  /** Like https://api.example.in, without /v1. */
  api: string;
  /** The device secret the API gave at enrolment. */
  secret: string;
  /** Seconds the API may hold a request open while nothing is waiting. */
  wait?: number;
  log?: (message: string) => void;
  print?: (address: string, data: Buffer) => Promise<void>;
};

const COOKIE = 'pos_device';

export class Agent {
  #options: Required<AgentOptions>;
  #stopped = false;
  #request: AbortController | null = null;
  #loop: Promise<void> | null = null;

  constructor(options: AgentOptions) {
    this.#options = { wait: 25, log: console.log, print: sendToPrinter, ...options };
  }

  start() {
    this.#loop ??= this.#run();
    return this.#loop;
  }

  /** Finishes the job in hand, then stops. */
  async stop() {
    this.#stopped = true;
    this.#request?.abort();
    await this.#loop;
  }

  async #run() {
    let pause = 1_000;
    while (!this.#stopped) {
      try {
        const jobs = await this.#take();
        pause = 1_000;
        await this.printAll(jobs);
      } catch (error) {
        if (this.#stopped) break;
        if (error instanceof AgentRefused) {
          this.#options.log(error.message);
          if (error.status === 401) {
            this.#options.log('This agent was removed or never enrolled. Enrol it again with a new code.');
          }
        } else this.#options.log(`No connection to the restaurant system: ${(error as Error).message}`);
        await sleep(pause);
        pause = Math.min(pause * 2, 30_000);
      }
    }
  }

  async #take(): Promise<AgentJob[]> {
    this.#request = new AbortController();
    const response = await fetch(`${this.#options.api}/v1/print-agent/jobs?wait=${this.#options.wait}`, {
      headers: { cookie: `${COOKIE}=${this.#options.secret}` },
      signal: AbortSignal.any([this.#request.signal, AbortSignal.timeout((this.#options.wait + 15) * 1000)]),
    });
    if (!response.ok) throw new AgentRefused(response.status, await response.text());
    return ((await response.json()) as { jobs: AgentJob[] }).jobs;
  }

  /**
   * Each printer in turn gets its jobs in order; printers work side by side. When a printer
   * fails, the rest of its jobs in this batch fail with the same reason at once, instead of
   * each waiting for it again.
   */
  async printAll(jobs: AgentJob[]) {
    const byPrinter = Map.groupBy(jobs, (job) => job.address);
    await Promise.all(
      [...byPrinter.entries()].map(async ([address, own]) => {
        let broken: string | null = null;
        for (const job of own) {
          if (!broken) broken = await this.#printOne(job);
          await this.#report(job.id, broken ? { ok: false, error: broken } : { ok: true });
        }
        if (broken) this.#options.log(`${address}: ${broken}`);
      }),
    );
  }

  /** Null when printed, else why not. A printer that was busy for a moment gets a second try. */
  async #printOne(job: AgentJob): Promise<string | null> {
    const data = render(job.lines, job.paper_mm, job.duplicate);
    for (let attempt = 1; ; attempt++) {
      try {
        await this.#options.print(job.address, data);
        return null;
      } catch (error) {
        const message = error instanceof PrinterError ? error.message : `Printing failed: ${(error as Error).message}`;
        if (attempt === 2 || message === 'Out of paper') return message.slice(0, 200);
        await sleep(1_000);
      }
    }
  }

  /** Tries for a while: an answer that never arrives makes the job print again, as a duplicate. */
  async #report(id: string, result: { ok: boolean; error?: string }) {
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        const response = await fetch(`${this.#options.api}/v1/print-agent/jobs/${id}/result`, {
          method: 'POST',
          headers: {
            cookie: `${COOKIE}=${this.#options.secret}`,
            'content-type': 'application/json',
            'idempotency-key': crypto.randomUUID(),
          },
          body: JSON.stringify(result),
          signal: AbortSignal.timeout(10_000),
        });
        if (response.ok || response.status === 404) return;
        if (response.status < 500 && response.status !== 429) {
          this.#options.log(`The result for a job was refused: ${response.status}`);
          return;
        }
      } catch {
        // No connection: try again in a moment.
      }
      await sleep(attempt * 1_000);
    }
  }
}

export class AgentRefused extends Error {
  status: number;
  constructor(status: number, body: string) {
    super(`The restaurant system refused this agent (${status}): ${body.slice(0, 200)}`);
    this.status = status;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Exchanges a code from the restaurant's settings for this agent's own secret. */
export async function enrol(api: string, code: string): Promise<string> {
  const response = await fetch(`${api}/v1/devices/enrol`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  if (!response.ok) throw new AgentRefused(response.status, await response.text());
  const secret = response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0] ?? '')
    .find((pair) => pair.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
  if (!secret) throw new Error('The restaurant system did not send a device key.');
  return secret;
}
