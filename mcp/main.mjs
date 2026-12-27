// Maddie's MCP server over stdio. Built into dist/maddie-mcp.mjs by `pnpm build:mcp`.
// Usage: node maddie-mcp.mjs [songs folder]   (or set MADDIE_SONGS_DIR; default: the current folder)
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { createMcpServer, handleLine, SERVER_INFO } from './src/server.ts';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(`Maddie MCP server ${SERVER_INFO.version}\n\nUsage: node maddie-mcp.mjs [songs folder]\n\nReads and writes .maddie songs in that folder (or MADDIE_SONGS_DIR, or the current folder).\nSpeaks MCP over stdin and stdout. See mcp/README.md in the maddie repo.\n`);
  process.exit(0);
}
if (args.includes('--version')) {
  process.stdout.write(`${SERVER_INFO.version}\n`);
  process.exit(0);
}

const folder = resolve(args.find((arg) => !arg.startsWith('-')) ?? process.env.MADDIE_SONGS_DIR ?? process.cwd());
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

const server = createMcpServer({ store, log });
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
process.stdin.on('end', () => {
  queue.then(() => process.exit(0));
});
