// Starts the built MCP server and runs a short song through it over stdio, like an MCP client would.
// Usage: node mcp/smoke.mjs [command to start the server...]   Default: node mcp/dist/maddie-mcp.mjs
import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

const command = process.argv.slice(2);
const [bin, ...binArgs] = command.length ? command : [process.execPath, 'mcp/dist/maddie-mcp.mjs'];
const folder = await mkdtemp(join(tmpdir(), 'maddie-mcp-'));
const livePort = 47_000 + Math.floor(Math.random() * 1000);
const child = spawn(bin, [...binArgs, folder], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, MADDIE_LIVE_PORT: String(livePort) } });

const waiting = new Map();
let buffer = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const message = JSON.parse(buffer.slice(0, newline));
    buffer = buffer.slice(newline + 1);
    waiting.get(message.id)?.(message);
  }
});

let nextId = 1;
const request = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  const timer = setTimeout(() => reject(new Error(`No answer to ${method}`)), 10_000);
  waiting.set(id, (message) => { clearTimeout(timer); resolve(message); });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
});
const call = async (name, args) => {
  const { result, error } = await request('tools/call', { name, arguments: args });
  if (error || result.isError) throw new Error(`${name}: ${error?.message ?? result.content[0].text}`);
  return JSON.parse(result.content[0].text);
};
const check = (condition, message) => {
  if (!condition) throw new Error(`Smoke test failed: ${message}`);
};

try {
  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
  check(init.result.serverInfo.name === 'maddie', 'initialize names the server');
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const { result } = await request('tools/list', {});
  check(result.tools.length >= 10, 'tools/list lists the tools');

  await call('create_song', { file: 'smoke', bpm: 124, key: 'E harmonic minor', tracks: ['Keys', 'Bass'], sections: [{ name: 'Verse', bars: 4 }] });
  await call('add_chords', { file: 'smoke', track: 'Keys', chords: [{ chord: 'Em', bar: 1 }, { chord: 'Cmaj7', bar: 2 }, { chord: 'Am', bar: 3 }, { chord: 'B7', bar: 4 }] });
  await call('add_notes', { file: 'smoke', track: 'Bass', notes: [{ pitch: 'E2', bar: 1, beats: 4 }, { pitch: 'C2', bar: 2, beats: 4 }] });
  const song = await call('get_song', { file: 'smoke' });
  check(song.bars === 4 && song.tracks[0].notes === 14 && song.tracks[1].notes === 2, `song has the notes (${JSON.stringify(song)})`);
  const notes = await call('get_notes', { file: 'smoke', track: 'Keys', fromBar: 4, toBar: 4 });
  check(notes.tracks[0].notes.some((note) => note.pitch.includes('♯')), 'B7 is written with a sharp');
  await call('export_midi', { file: 'smoke' });
  const files = await readdir(folder);
  check(files.includes('smoke.maddie') && files.includes('smoke.mid'), `files on disk (${files})`);

  // The live link: act as the Maddie app, linked over a real WebSocket.
  const refused = await new Promise((resolve) => {
    const probe = httpRequest({ host: '127.0.0.1', port: livePort, headers: { connection: 'Upgrade', upgrade: 'websocket', origin: 'https://example.com', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } });
    probe.on('response', (response) => resolve(response.statusCode));
    probe.on('upgrade', () => resolve(101));
    probe.on('error', (error) => resolve(error.message));
    probe.end();
  });
  check(refused === 403, `a page from another site is refused (${refused})`);
  let open = { format: 'maddie', version: 1, name: 'Open song', doc: { version: 1, ppq: 960, tempo: [{ tick: 0, bpm: 90 }], timeSignature: [{ tick: 0, numerator: 4, denominator: 4 }], key: null, sections: [], tracks: [{ id: 'track-1', notes: [] }] } };
  let revision = 0;
  let app;
  for (let attempt = 0; attempt < 30 && !app; attempt++) {
    app = await new Promise((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${livePort}`);
      socket.onopen = () => resolve(socket);
      socket.onerror = () => resolve(undefined);
    });
    if (!app) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  check(app, 'the app links over the WebSocket');
  app.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.type === 'get') app.send(JSON.stringify({ id: message.id, type: 'song', revision, project: open }));
    if (message.type === 'apply') {
      open = { ...open, name: message.project.name, doc: message.project.doc };
      app.send(JSON.stringify({ id: message.id, type: 'applied', revision: ++revision }));
    }
  };
  app.send(JSON.stringify({ type: 'hello', app: 'maddie', protocol: 1 }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  await call('add_notes', { file: 'live', track: 1, notes: [{ pitch: 'C♯4', bar: 1 }, { pitch: 'F♯4', bar: 1, beat: 3 }] });
  check(open.doc.tracks[0].notes.length === 2 && revision === 1, `the open song got the notes (${JSON.stringify(open.doc.tracks[0].notes)})`);
  // A big song crosses the WebSocket's 16-bit and 64-bit frame sizes.
  const many = Array.from({ length: 1200 }, (_, index) => ({ pitch: 40 + (index % 40), bar: 2 + Math.floor(index / 16), beat: 1 + (index % 4), beats: 0.25 }));
  await call('add_notes', { file: 'live', track: 1, notes: many });
  check(open.doc.tracks[0].notes.length === 1202, `a big edit arrives whole (${open.doc.tracks[0].notes.length})`);
  const liveSong = await call('get_song', { file: 'live' });
  check(liveSong.name === 'Open song' && liveSong.bpm === 90, 'the open song reads back');
  app.close();
  console.log(`Smoke test passed: ${result.tools.length} tools, ${files.join(', ')}, live link`);
} finally {
  child.stdin.end();
  await rm(folder, { recursive: true, force: true });
}
