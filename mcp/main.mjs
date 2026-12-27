// Maddie's MCP server over stdio. Built into dist/maddie-mcp.mjs by `pnpm build:mcp`.
// Usage: node maddie-mcp.mjs [songs folder]   (or set MADDIE_SONGS_DIR; default: the current folder)
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { LIVE_PORT, LiveLink } from './src/live.ts';
import { createMcpServer, handleLine, SERVER_INFO } from './src/server.ts';
import { startLiveServer } from './ws.mjs';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(`Maddie MCP server ${SERVER_INFO.version}\n\nUsage: node maddie-mcp.mjs [songs folder] [--no-live] [--allow-origin <url>]\n\nReads and writes .maddie songs in that folder (or MADDIE_SONGS_DIR, or the current folder).\nSpeaks MCP over stdin and stdout. See mcp/README.md in the maddie repo.\n\nLive link: Maddie in a browser can link to ws://127.0.0.1:${LIVE_PORT} (Project menu, "Live link to AI"),\nso the tools can edit the song open there. --no-live turns it off. --allow-origin lets another site link.\n`);
  process.exit(0);
}
if (args.includes('--version')) {
  process.stdout.write(`${SERVER_INFO.version}\n`);
  process.exit(0);
}

const optionValue = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const allowOrigins = args.flatMap((arg, index) => (arg === '--allow-origin' && args[index + 1] ? [args[index + 1]] : []));
const positional = args.filter((arg, index) => !arg.startsWith('-') && !['--allow-origin', '--live-port'].includes(args[index - 1]));
const folder = resolve(positional[0] ?? process.env.MADDIE_SONGS_DIR ?? process.cwd());
const isLiveOn = !args.includes('--no-live') && process.env.MADDIE_LIVE !== 'off';
const livePort = Number(optionValue('--live-port') ?? process.env.MADDIE_LIVE_PORT ?? LIVE_PORT);
await mkdir(folder, { recursive: true });
const log = (message) => process.stderr.write(`[maddie-mcp] ${message}\n`);

/** Files inside `folder`. Paths were already checked by the tools (no absolute paths, no ".."). */
const store = {
  location: folder,
  async list() {
    const entries = await readdir(folder, { withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile() && /\.(maddie|mid|midi)$/i.test(entry.name));
    const listed = await Promise.all(files.map(async ({ name }) => ({ file: name, modified: (await stat(join(folder, name))).mtimeMs })));
    return listed.sort((a, b) => a.file.localeCompare(b.file, undefined, { numeric: true }));
  },
  async read(file) {
    return new Uint8Array(await readFile(join(folder, file)));
  },
  async write(file, data) {
    const path = join(folder, file);
    await mkdir(dirname(path), { recursive: true });
    // Write then rename, so a song is never left half written.
    const temp = `${path}.${process.pid}.tmp`;
    await writeFile(temp, data);
    await rename(temp, path);
  },
  async exists(file) {
    try {
      return (await stat(join(folder, file))).isFile();
    } catch {
      return false;
    }
  },
};

const live = new LiveLink(8000, SERVER_INFO.version);
if (isLiveOn) {
  startLiveServer({
    port: livePort,
    origins: allowOrigins,
    log,
    onConnect: (connection, origin) => {
      live.attach(connection);
      log(`Maddie linked${origin ? ` from ${origin}` : ''}`);
    },
    onMessage: (connection, text) => live.receive(connection, text),
    onClose: (connection) => live.detach(connection),
  });
}

const server = createMcpServer({ store, live, log });
log(`songs folder: ${folder}`);

// Newline-delimited JSON-RPC on stdin. Messages are answered one at a time, in order.
let buffer = '';
let queue = Promise.resolve();
const send = (response) => {
  if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
};
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    queue = queue.then(() => handleLine(server, line)).then(send, (error) => log(`failed: ${error?.stack ?? error}`));
  }
});
// The AI app closed the server: stop, and let go of the live link port.
process.stdin.on('end', () => {
  queue.then(() => process.exit(0));
});
