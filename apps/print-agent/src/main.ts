#!/usr/bin/env node
// The print agent, for the computer in the restaurant that shares a network with the printers.
//
//   pos-print-agent enrol https://api.example.in ABCD-1234   once, with a code from Settings → Printers
//   pos-print-agent run                                       keeps printing until stopped
//
// The key it gets at enrolment is kept in a file only this Windows user can read.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Agent, enrol } from './agent.ts';

const configFile =
  process.env.POS_AGENT_CONFIG ??
  join(process.env.APPDATA ?? join(homedir(), '.config'), 'pos-print-agent', 'agent.json');

type Saved = { api: string; secret: string };

async function main([command, ...args]: string[]) {
  if (command === 'enrol') {
    const [api, code] = args;
    if (!api || !code) return usage();
    const base = api.replace(/\/+$/, '').replace(/\/v1$/, '');
    const secret = await enrol(base, code.trim());
    await mkdir(dirname(configFile), { recursive: true });
    await writeFile(configFile, JSON.stringify({ api: base, secret } satisfies Saved), { mode: 0o600 });
    console.log(`Connected. Start printing with: pos-print-agent run`);
    return;
  }
  if (command === 'run') {
    const saved = JSON.parse(await readFile(configFile, 'utf8').catch(() => 'null')) as Saved | null;
    if (!saved) {
      console.error('Not enrolled yet. Run: pos-print-agent enrol <address> <code>');
      process.exitCode = 1;
      return;
    }
    const agent = new Agent({ ...saved, log: (message) => console.log(`${new Date().toISOString()} ${message}`) });
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        console.log('Stopping after the current ticket.');
        void agent.stop();
      });
    }
    console.log(`Printing for ${saved.api}.`);
    await agent.start();
    return;
  }
  usage();
}

function usage() {
  console.error('Usage:\n  pos-print-agent enrol <address> <code>\n  pos-print-agent run');
  process.exitCode = 1;
}

await main(process.argv.slice(2));
