# Maddie

A browser-based MIDI editor, built on [Zest](https://github.com/tasteee/zest) design system.

Live demo: https://tasteee.github.io/maddie/ · [User guide](docs/guide/README.md) · Design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [MCP server](mcp/README.md): let Claude and other AI apps write songs in Maddie

Maddie is desktop-first: it's built for a mouse and keyboard on a laptop or desktop browser. A phone layout is planned for v2.

## Highlights

* ⭐ **Dedicated Chord Tracks:** Keep chords grouped as smart, editable blocks instead of raw notes—swap inversions, voicings, patterns, and speeds in place, or render to MIDI anytime.
* ⭐ **1,060 Chord Patterns + Live Staging:** Preview rhythmic phrases non-destructively while your song plays (`Space` inside the Pattern Picker), adjust speed (`½×`, `1×`, `2×`), and star favorites.
* ⭐ **Next-Chord & Borrowed-Chord Suggestions:** Contextual recommendations that fit your current chord, with out-of-key borrowed chords visually distinguished.
* ⭐ **17 Built-In Sampled Instruments:** Start composing immediately in the browser across Keys, Bass, Leads, Pads, and Mallets & plucks—no DAW required.
* ⭐ **Retrospective MIDI Capture (`Shift+R`):** Forgot to hit record? Rescue up to the last 10 minutes / 1,000 notes played outside recording right at your marker.
* ⭐ **Music-Moving Song Sections:** Bar-aligned sections where reordering, duplicating, inserting, or deleting a section automatically moves all its music across every track.
* ⭐ **Ableton Live–Inspired MIDI Workflow:** Fast keyboard-first editing, ghost notes, automatic overlap cleanup, velocity ramps, and freehand velocity painting.
* ⭐ **Saved Locally, Synced When You Sign In:** Projects save in your browser as you work. Sign in with Google to back them up and open them on any computer.

---

### Feature List

**Tracks & Organization**

* Multi-track MIDI support
* Add track menu (Standard MIDI track or dedicated Chord track)
* Duplicate track & Delete track (retains last remaining track)
* Drag-and-drop track reordering
* Keyboard active-track switching (`Tab` / `Shift+Tab` in grid; `←` / `→` on tabs)
* Rename tracks & Assign track colors
* Mute track & Multi-track mute
* Solo track & Multi-track solo
* Silent track playback warning badge
* Per-track gain control (`0–100%`)
* Per-track built-in instrument routing (override global output)
* Per-track external MIDI port & channel selection (Channels 1–16)
* Visual ghost notes across tracks (*Show other tracks* toggle)
* ⭐ Song arrangement sections (add, rename, 5 color swatches, resize edges, split at bar/half, remove label only)
* ⭐ Multi-select song sections (`Shift+click` range, `Ctrl/⌘+click` toggle)
* ⭐ Section-linked editing: insert empty section, drag/reorder, duplicate (`Ctrl/⌘+D`), or delete sections *with their music* across all tracks
* Select all music inside section(s) on current track or across all tracks

**Piano Roll & Editing**

* Ableton Live–inspired MIDI editing workflow
* Horizontal zoom in/out (timeline) & Vertical zoom in/out (piano note row height)
* Zoom to fit active track notes
* Middle-mouse 2D canvas panning
* Grid snapping, grid density, triplet/dotted modes, & Auto grid division
* Temporary grid snap bypass (hold `Alt` once a drag is under way, or `Alt+drag` to resize or from empty space)
* Piano roll fold to **Scale**, **Project Notes**, or **Track Notes**
* Double-click note creation (inherits last length/velocity) & double-click deletion
* Marquee box selection with live pitch-sweep audition
* Audition pitch & select all notes of a pitch from the vertical piano keyboard
* Select all (`Ctrl/⌘+A`), Deselect (`Esc`), & Cancel active drag/edit (`Esc`)
* Axis-locked dragging (`Shift+drag`), drag-to-duplicate (`Ctrl/⌘+drag`), & resize start/end edges
* Automatic same-pitch overlap resolution
* Cut, Copy, Paste (at insert marker), & Duplicate notes (`Ctrl/⌘+X/C/V/D`)
* Grid-aligned (`←`/`→`), sub-grid (`Ctrl/⌘+←`/`→`), and ultra-fine (`Ctrl/⌘+Shift+←`/`→`, down to `1/64`) note nudging
* Transpose selection by step (`↑`/`↓`) or octave (`Shift+↑`/`↓`) respecting scale lock and fold rows
* Stretch / halve / double selection timing (`×½` and `×2`; `Alt+Shift+←`/`→`)
* Legato (`N+L` or the Notes bar button)
* Strum tool (`Down`/`Up`, `0–100%` amount)
* Mute / unmute individual notes (`0` or the Notes bar button)
* Per-note velocity editor with freehand velocity painting
* Right-click vertical drag on notes to adjust velocity
* Ableton-style velocity: `Alt/⌥+drag` a note up or down to change its velocity, `Alt/⌥+click` a note to use its velocity for new notes; the Notes bar shows the velocity new notes get
* Velocity lane: pressing a stem selects and plays its note, releasing a drag plays the new velocity, and the up/down cursor shows only over stems
* Direct numeric velocity entry (`80` or range `50-70`) & keyboard nudge (`Alt+↑`/`↓`)
* Velocity ramp tool (linear crescendo/decrescendo or chord pitch ramp)
* Quantize controls: strength slider (`0–100%`), independent target grid, and quick quantize (`Q`)
* Humanize controls
* Undo / Redo

**Chords & Composition**

* ⭐ **148 chord types / 1,776 chords** across 12 roots (dynamically filtered to key when set), with 10 combinable filters (`Triads`, `Power`, `Sus`, `6ths`, `7ths`, `9ths`, `11ths`, `13ths`, `Add`, `No 3`/`No 5`)
* Automatic chord detection on standard MIDI tracks
* Project Chords view with one-click locate/jump to chord
* ⭐ Next-chord suggestions & borrowed (out-of-key) chord suggestions
* ⭐ **1,060 Patterns** with 16-step rhythm strip previews, category filters, *"In this project"* list, and persistent favorites
* Live non-destructive pattern staging during playback (`Space` in Pattern Picker)
* Pre-placement chord crafting card (Octave `1–6`, Inversion, 11 Voicings, Pattern, Speed `½×`/`1×`/`2×`)
* Hold/mouse-down chord preview & drag to place
* Drop chord onto existing block to replace, onto seam to insert/shift, or auto-fit smaller gaps
* Drop chord onto standard MIDI track as plain notes (with confirmation dialog)
* Rearrange & resize chord blocks like standard MIDI notes
* In-place chord editing on Chord Tracks: inversion, 11 voicings, pattern, speed (via Pattern Picker), and octave (drag or `Shift+↑`/`↓`)
* Mute chord blocks (`0` key on Chord Tracks)
* *"Use in Chords panel"* action (copy selected block back to crafting card)
* Multi-chord batch editing & copy/paste chord settings (All, Pattern, Voicing & inversion, or Velocity & dynamics)
* Cut, Copy, Paste, Duplicate (`Ctrl/⌘+X/C/V/D`), nudge, & swap adjacent chords (`←`/`→`)
* Render chord track to standard editable MIDI notes
* Chord velocity ramp (per-chord or continuous across multiple chords), persistent pitch-ordered velocity ranges, beat accents (`Downbeats`, `Offbeats`, `Backbeats`), seeded chord velocity humanize, & reset dynamics

**Key, Scale & Transport**

* **38 scales** across 12 roots with scale search filter & Clear key (*No key*) mode
* Manual **Detect from notes** key detection (evaluates 12 common scales)
* Scale highlighting (*Highlight key*) & editing scale lock (*Lock to key*)
* Tempo / BPM control (`20–300 BPM`; plays back imported tempo maps)
* Play / Stop from insert marker (`Space`), resume from stopped position (`Shift+Space`), jump without moving marker (`Shift+click` ruler), play from selection (`Ctrl/⌘+Space`), play from section, & rewind to bar 1 (`Enter`/double-stop)
* Separate insert/return marker (`←`/`→` when unselected)
* Ruler **Loop region** & loop selection (`Ctrl/⌘+L`)
* Follow playhead toggle
* Dual readout: Bars.Beats.Sixteenths & elapsed time (`M:SS.d`)
* Metronome, metronome volume, & visual beat pulse on Output icon
* Real-time MIDI & QWERTY recording (`R`, with loop overdubbing)
* ⭐ Retrospective MIDI capture (`Shift+R` / Capture button)

**I/O & File Management**

* Create/rename projects & in-browser project library (IndexedDB auto-save with a localStorage fallback, search, cross-tab sync)
* Export / import `.maddie` project files (full project state)
* Local project folder integration (File System Access API: link/browse/save `.maddie` files directly to disk)
* MIDI import, drag-and-drop import, & multi-file batch import (appends tracks)
* MIDI export (full project & individual track; excludes muted notes/chords, ignores track Mute/Solo). Each track gets its own channel (channel 10 is left for drums) and a General MIDI program for its sound, sections become markers, and the key is kept exactly (plus a key signature DAWs can read), so songs land cleanly in Ableton and other DAWs and come back into Maddie with their sections and key
* Hardware MIDI input selector (`All devices` or specific port)
* QWERTY keyboard input (`Octave 0–7`, set in the Input menu) usable simultaneously with hardware MIDI
* *Play in key* input scale lock (toggled inside Input popover when Computer keyboard is on)
* **17 built-in sampled instruments** (5 categories, on-demand download progress bar)
* Global external MIDI output port selector
* Master output volume (`0–100%`, sends MIDI `CC 7` to external hardware) & Master mute (`Shift+M`)

**Interface**

* 3-option theme selector: **System**, **Light** (default), & **Dark**
* Experimental per-panel dark-theme overrides (Chords panel, crafting card, Suggestions rail)
* Collapsible Chords panel (`/+C`), Suggestions rail (`/+S` with count badge), & Velocity lane (`/+V`)
* Toggle command palette (`T`) & Panels command palette (`/`)
* Quick mnemonic menus for Grid (`G`) & Fold (`F`)
* Vertical drag-to-zoom on ruler & piano keyboard + custom scrollbars with `−`/`+` zoom buttons
* Live piano-key illumination during playback/input
* Toast notifications & `prefers-reduced-motion` support


## Cloud sync

Signing in is optional. Without it, projects stay in the browser's own storage (IndexedDB), and **Export project…** saves a `.maddie` backup. With Google sign-in, a small Cloudflare Worker (`worker/`) stores each project in a D1 database and keeps your browsers in sync; if two copies differ, Maddie asks which to keep.

## Run it

```sh
pnpm install   # installs Zest from GitHub and builds it
pnpm dev       # app at localhost:5173
pnpm build     # static site in dist/
pnpm typecheck
pnpm test
```
