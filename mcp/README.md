# Maddie MCP server

Lets an AI app that speaks the [Model Context Protocol](https://modelcontextprotocol.io), like Claude Desktop or Claude Code, read and write your Maddie songs. Ask it to start a song, write a chord progression, add a bassline, quantize a part or export MIDI for Ableton, and it edits the `.maddie` files in one folder on your computer. Open those files in Maddie to hear them.

It uses Maddie's own core (the same commands the app runs), and checks every file it saves the way Maddie checks a file you open, so the app can always open what it writes.

## Set it up

You need [Node.js](https://nodejs.org) 20 or newer.

1. Get the server. It's one file with nothing to install:

   ```sh
   curl -L -o ~/maddie-mcp.mjs https://tasteee.github.io/maddie/mcp/maddie-mcp.mjs
   ```

   Or build it from this repo: `pnpm install && pnpm build:mcp` makes `mcp/dist/maddie-mcp.mjs`.

2. Pick a songs folder, like `~/Music/maddie`. The server only reads and writes files in that folder, and makes it if it's missing.

3. Add the server to your AI app.

   **Claude Code:**

   ```sh
   claude mcp add maddie -- node ~/maddie-mcp.mjs ~/Music/maddie
   ```

   **Claude Desktop:** open Settings → Developer → Edit Config, and add this to `claude_desktop_config.json` (use full paths, `~` doesn't work here), then restart Claude:

   ```json
   {
     "mcpServers": {
       "maddie": {
         "command": "node",
         "args": ["/Users/you/maddie-mcp.mjs", "/Users/you/Music/maddie"]
       }
     }
   }
   ```

   Any other MCP app: run `node maddie-mcp.mjs <songs folder>` as a stdio server. `MADDIE_SONGS_DIR` works in place of the folder argument.

4. In Maddie, turn on the live link: Project menu → **Live link to AI**. When it says **Linked**, the AI can edit the song you have open, and you see each change right away. Chrome may ask to let the site connect to apps on this device: choose **Allow**.

   To also work on song files, choose the same songs folder in Maddie: Project menu → **Local project folder…** → **Choose folder…** Open a song again after the AI changes its file.

## The live link

The server also listens on `ws://127.0.0.1:4747`, on your own computer only. When you turn on **Live link to AI** in Maddie, the open tab connects to it, and the tools can use `file: "live"` for the song you have open:

- Each tool call is one undo step in Maddie, named after the tool ("AI: Add chords"). Ctrl+Z takes it back.
- If you edit the song while the AI is working, the AI's edit is made again on top of yours, so nothing you did is lost.
- Only one Maddie tab links at a time. Opening the link in another tab moves it there.
- Only pages from Maddie's own site (and `localhost`, for development) may link. `--allow-origin <url>` lets another site link, and `--no-live` turns the live link off.
- The link works in Chrome, Edge and Firefox. Safari doesn't let a website connect to a server on your computer this way.
- If two AI apps run the server at once, the second one waits for the port and links once the first one closes.

## Try it

- With the live link on: "Add a bassline to the song I have open that follows the chord roots."
- "Make a song called night drive at 124 BPM in E harmonic minor, with Keys, Bass and Drums tracks, and an 8-bar verse."
- "Write a dark pop progression on Keys for the verse, two bars per chord."
- "Add a bassline that follows the chord roots in eighth notes."
- "Humanize the keys a little and export the song to MIDI."

## Tools

| Tool | What it does |
| --- | --- |
| `list_songs` | Songs and MIDI files in the folder |
| `create_song` | A new song, with tempo, key, time signature, tracks and sections |
| `get_song` | Overview: tempo, key, length, sections, tracks |
| `get_notes` | Notes with ids, by track and bar range |
| `set_song` | Title, tempo, key, time signature |
| `set_sections` | Section labels (Intro, Verse, Chorus…) |
| `add_track` · `update_track` · `remove_track` | Tracks: name, mute, solo, volume |
| `add_notes` | Notes by bar, beat and length in beats |
| `add_chords` | Chord symbols (`Am7`, `F♯maj7`, `C/E`) written as notes |
| `update_notes` | Change single notes by id |
| `transform_notes` | Transpose (semitones or scale steps), move, quantize, velocity set/scale/ramp, humanize, strum, legato |
| `delete_notes` | By ids, bars, pitch, or the whole track |
| `copy_bars` | Repeat a range of bars |
| `chords_in_key` | The chords that fit a key, by degree |
| `export_midi` · `import_midi` | `.mid` files in the folder, for a DAW |

How it counts:

- Bars and beats start at 1. Beat 2.5 is the "and" of beat 2. Lengths are in beats (in 4/4, 1 beat is a quarter note).
- C4 is middle C (MIDI 60). Note names are always written with sharps (C♯, D♯, F♯, G♯, A♯). Flats are understood when the AI writes them.
- Velocity is 1–127.

Things to know:

- Every tool saves a song file right away, and files have no undo. Keep a copy of a song you care about, or use the live link, where every edit can be undone.
- For song files (not `live`): if the same song is open in Maddie and you save it there, that save replaces the AI's changes, and the other way round. Use the live link to work on the open song.
- Chord Tracks are read only here. The AI writes chords as notes on MIDI tracks with `add_chords`.

## How it's built

- `src/server.ts`: the MCP protocol (JSON-RPC 2.0) with no dependencies, plus an in-memory song store for tests.
- `src/live.ts`: the live link's messages, and the song open in the app. `ws.mjs`: a small WebSocket server on 127.0.0.1. The app's side is `src/app/live-link.ts`, which applies each edit with the core's `replaceSong` command.
- `src/tools.ts`: the tools. Each one opens a song in a headless Maddie `Editor`, runs core commands, and saves.
- `src/music.ts`: bars and beats, note names and chord symbols.
- `src/songs.ts`: reading and checking `.maddie` files.
- `main.mjs`: the stdio transport and the songs folder on disk.
- `smoke.mjs`: starts the built server and runs a short song through it, like an MCP client. CI runs it.

Unit tests are in `test/mcp.test.ts`, `test/live-link.test.ts` and `test/replace-song.test.ts`.
