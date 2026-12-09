// Sends bytes to a network printer on port 9100, the "raw" port almost every one has.
import net from 'node:net';

export class PrinterError extends Error {}

const CONNECT_MS = 5_000;
/** How long to wait for an answer to "do you have paper?". Many printers never answer. */
const STATUS_MS = 400;
const WRITE_MS = 15_000;

/** DLE EOT 4: the paper sensor. Bits 5 and 6 set mean the roll is empty. */
const PAPER_STATUS = Buffer.from([0x10, 0x04, 0x04]);

export function parseAddress(address: string) {
  const [host = '', port = '9100'] = address.split(':');
  return { host, port: Number(port) };
}

export async function print(address: string, data: Buffer): Promise<void> {
  const { host, port } = parseAddress(address);
  const socket = await connect(host, port);
  try {
    const status = await ask(socket, PAPER_STATUS, STATUS_MS);
    if (status !== null && (status & 0x60) === 0x60) throw new PrinterError('Out of paper');
    await write(socket, data);
  } finally {
    socket.destroy();
  }
}

function connect(host: string, port: number) {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.connect({ host, port });
    const fail = (message: string) => {
      socket.destroy();
      reject(new PrinterError(message));
    };
    socket.setTimeout(CONNECT_MS, () => fail('The printer did not answer. Is it on and connected?'));
    socket.once('error', (error: NodeJS.ErrnoException) =>
      fail(
        error.code === 'ECONNREFUSED' || error.code === 'EHOSTUNREACH' || error.code === 'ENETUNREACH'
          ? 'Could not reach the printer. Is it on and connected?'
          : `Printer connection failed (${error.code ?? error.message})`,
      ),
    );
    socket.once('connect', () => {
      socket.setTimeout(0);
      socket.removeAllListeners('error');
      resolve(socket);
    });
  });
}

/** Sends a status request and returns the first byte of the answer, or null without one. */
function ask(socket: net.Socket, request: Buffer, ms: number) {
  return new Promise<number | null>((resolve) => {
    const done = (value: number | null) => {
      clearTimeout(timer);
      socket.off('data', onData);
      resolve(value);
    };
    const onData = (chunk: Buffer) => done(chunk[0] ?? null);
    const timer = setTimeout(() => done(null), ms);
    socket.on('data', onData);
    socket.write(request);
  });
}

function write(socket: net.Socket, data: Buffer) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new PrinterError('The printer stopped taking data')), WRITE_MS);
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(new PrinterError(`The printer connection broke (${error.message})`));
    });
    socket.end(data, () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
