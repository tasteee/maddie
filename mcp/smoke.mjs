// Starts the built MCP server and runs a short song through it over stdio, like an MCP client would.
// Usage: node mcp/smoke.mjs [command to start the server...]   Default: node mcp/dist/maddie-mcp.mjs
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

const command = process.argv.slice(2);
const [bin, ...binArgs] = command.length ? command : [process.execPath, 'mcp/dist/maddie-mcp.mjs'];
const folder = await mkdtemp(join(tmpdir(), 'maddie-mcp-'));
const child = spawn(bin, [...binArgs, folder], { stdio: ['pipe', 'pipe', 'inherit'] });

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
  console.log(`Smoke test passed: ${result.tools.length} tools, ${files.join(', ')}`);
} finally {
  child.stdin.end();
  await rm(folder, { recursive: true, force: true });
}
