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

4. In Maddie, choose the same folder: Project menu → **Local project folder…** → **Choose folder…** Songs the AI makes show up there. Open one again after the AI changes it to see the change.

## Try it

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

- Every tool saves the file right away, and there's no undo. Keep a copy of a song you care about.
- If the same song is open in Maddie and you save it there, that save replaces the AI's changes, and the other way round. Open the song again in Maddie after the AI changes it.
- Chord Tracks are read only here. The AI writes chords as notes on MIDI tracks with `add_chords`.

## How it's built

- `src/server.ts`: the MCP protocol (JSON-RPC 2.0) with no dependencies, plus an in-memory song store for tests.
- `src/tools.ts`: the tools. Each one opens a song in a headless Maddie `Editor`, runs core commands, and saves.
- `src/music.ts`: bars and beats, note names and chord symbols.
- `src/songs.ts`: reading and checking `.maddie` files.
- `main.mjs`: the stdio transport and the songs folder on disk.
- `smoke.mjs`: starts the built server and runs a short song through it, like an MCP client. CI runs it.

Unit tests are in `test/mcp.test.ts`.
