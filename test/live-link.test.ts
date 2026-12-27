import { describe, expect, it, vi } from 'vitest';
import { createEditor, type Editor } from '../src/core';
import { LiveLink, LIVE_LINK_STORAGE_KEY, type LiveSocketT } from '../src/app/live-link';
import type { MaddieProject } from '../src/app/project-file';
import { LiveLink as ServerLink } from '../mcp/src/live';
import { createMcpServer, createMemoryStore } from '../mcp/src/server';

/** A socket that delivers to the MCP server's side of the link, as the WebSocket would. */
function linkedPair(editor: Editor, name = 'Night drive') {
  const server = new ServerLink(1000);
  const projects = {
    current: { name },
    snapshot: (): MaddieProject => ({ format: 'maddie', version: 1, name: projects.current.name, doc: editor.doc }),
    save: (next: string) => { projects.current.name = next; },
  };
  let socket!: LiveSocketT;
  const serverSide = {
    send: (text: string) => queueMicrotask(() => socket.onmessage?.({ data: text })),
    close: (code = 1000) => queueMicrotask(() => socket.onclose?.({ code })),
  };
  const createSocket = () => {
    socket = {
      readyState: 1,
      send: (text) => queueMicrotask(() => server.receive(serverSide, text)),
      close: () => server.detach(serverSide),
      onopen: null, onclose: null, onmessage: null, onerror: null,
    };
    queueMicrotask(() => {
      server.attach(serverSide);
      socket.onopen?.();
    });
    return socket;
  };
  const storage = new Map<string, string>();
  const notes: string[] = [];
  const app = new LiveLink(editor, projects, {
    createSocket,
    notify: (message) => notes.push(message),
    storage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value); } },
  });
  const mcp = createMcpServer({ store: createMemoryStore(), live: server });
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const { result } = response as { result: { isError?: boolean; content: { text: string }[] } };
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  return { app, server, projects, storage, notes, call, socket: () => socket };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('live link', () => {
  it('stays off until turned on, and remembers the choice', async () => {
    const editor = createEditor();
    const { app, server, storage } = linkedPair(editor);
    expect(app.status).toBe('off');
    app.setEnabled(true);
    await tick();
    expect(app.status).toBe('linked');
    expect(server.isLinked).toBe(true);
    expect(storage.get(LIVE_LINK_STORAGE_KEY)).toBe('on');
    app.setEnabled(false);
    expect(app.status).toBe('off');
    expect(server.isLinked).toBe(false);
  });

  it('lets the tools edit the open song, one undo step per edit', async () => {
    const editor = createEditor({ doc: { tempo: [{ tick: 0, bpm: 100 }] } });
    const { app, call, notes, projects } = linkedPair(editor);
    app.setEnabled(true);
    await tick();
    const listed = await call('list_songs', {});
    expect(listed.live).toMatchObject({ file: 'live', name: 'Night drive', bpm: 100 });
    await call('add_chords', { file: 'live', track: 1, chords: [{ chord: 'Am', bar: 1 }, { chord: 'F', bar: 2 }] });
    expect(editor.notes().length).toBe(6);
    expect(notes.at(-1)).toMatch(/AI: Add chords/);
    await call('set_song', { file: 'live', bpm: 124, name: 'Night drive 2' });
    expect(editor.doc.tempo[0].bpm).toBe(124);
    expect(projects.current.name).toBe('Night drive 2');
    editor.undo();
    expect(editor.doc.tempo[0].bpm).toBe(100);
    expect(editor.notes().length).toBe(6);
    editor.undo();
    expect(editor.notes().length).toBe(0);
  });

  it('redoes an edit on top of a change the person made meanwhile', async () => {
    const editor = createEditor();
    const { app, server, call } = linkedPair(editor);
    app.setEnabled(true);
    await tick();
    const getSong = server.getSong.bind(server);
    let reads = 0;
    vi.spyOn(server, 'getSong').mockImplementation(async () => {
      const song = await getSong();
      // The person adds a note right after the first read.
      if (++reads === 1) editor.commands.add([{ pitch: 48, start: 0, duration: 960, velocity: 0.5 }]);
      return song;
    });
    await call('add_notes', { file: 'live', track: 1, notes: [{ pitch: 'C4', bar: 1 }] });
    expect(reads).toBe(2);
    expect(editor.notes().map((note) => note.pitch).sort()).toEqual([48, 60]);
  });

  it('says how to turn the link on when the app is not linked', async () => {
    const editor = createEditor();
    const { call } = linkedPair(editor);
    await expect(call('get_song', { file: 'live' })).rejects.toThrow(/Live link to AI/);
  });

  it('refuses a broken song and keeps the open one', async () => {
    const editor = createEditor();
    const { app, server } = linkedPair(editor);
    app.setEnabled(true);
    await tick();
    const { project, revision } = await server.getSong();
    await expect(server.applySong({ name: project.name, doc: { ...project.doc, tracks: [] } }, revision, 'Break it')).rejects.toThrow(/didn't take/);
    expect(editor.doc.tracks.length).toBe(1);
  });

  it('stops when another tab takes the link', async () => {
    const editor = createEditor();
    const { app, notes, socket } = linkedPair(editor);
    app.setEnabled(true);
    await tick();
    socket().onclose?.({ code: 4001 });
    expect(app.status).toBe('elsewhere');
    expect(notes.at(-1)).toMatch(/another Maddie tab/);
  });
});
