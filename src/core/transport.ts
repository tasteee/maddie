import type { Editor } from './editor';
import { barsInRange, beatLength, secondsToTicks, ticksToSeconds } from './music/timeline';
import type { Tick } from './types';

export type TransportState = 'stopped' | 'playing' | 'paused';

export interface LoopRegion {
  enabled: boolean;
  start: Tick;
  end: Tick;
}

export interface Metronome {
  enabled: boolean;
  /** 0–1. */
  volume: number;
}

export const DEFAULT_METRONOME_VOLUME = 0.5;
export const DEFAULT_METRONOME: Readonly<Metronome> = { enabled: true, volume: DEFAULT_METRONOME_VOLUME };

export interface ClickEvent {
  /** AudioContext time. */
  time: number;
  /** First beat of the bar. */
  accent: boolean;
  volume: number;
}

interface Anchor {
  /** AudioContext time. */
  time: number;
  tick: Tick;
}

const LOOKAHEAD_MS = 25;
const HORIZON_S = 0.12;

/**
 * The clock. Lookahead scheduler on the AudioContext clock:
 * a timer wakes every 25ms and schedules notes for the next ~120ms.
 */
export class Transport {
  state: TransportState = 'stopped';
  loop: LoopRegion = { enabled: false, start: 0, end: 0 };
  metronome: Metronome = { ...DEFAULT_METRONOME };
  private clickListeners = new Set<(e: ClickEvent) => void>();
  private stoppedAt: Tick = 0;
  private returnTo: Tick = 0;
  private lastStop: Tick | null = null;
  private anchors: Anchor[] = [];
  private scheduledUntil = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ctx: AudioContext | null = null;
  private sectionPlayback?: { end: Tick; ignoreLoop: boolean };
  private startGate: (() => Promise<unknown> | void) | null = null;
  /** The play request waiting on the start gate (sounds still loading), if any. */
  private pendingStart: object | null = null;

  constructor(private editor: Editor) {}

  /**
   * Called each time playback is about to start. Return a promise to hold the start until it
   * settles (for example, until the tracks' sounds have loaded), or nothing to start right away.
   * Stop, or a second play/pause press, cancels a held start.
   */
  setStartGate(gate: (() => Promise<unknown> | void) | null) {
    this.startGate = gate;
  }

  /** Play was pressed and is waiting on the start gate. */
  get isStarting() {
    return this.pendingStart !== null;
  }

  /** Drops a play request that is still waiting on the start gate. Returns whether there was one. */
  cancelStart(): boolean {
    if (!this.pendingStart) return false;
    this.pendingStart = null;
    // A take that was waiting to start ends with it, as a stop would end it.
    this.editor.recorder.finish(this.stoppedAt);
    this.emit();
    return true;
  }

  get audioContext(): AudioContext {
    if (!this.ctx) this.ctx = this.editor.audioContext ?? new AudioContext();
    return this.ctx;
  }

  /** Use a specific AudioContext (share the clock with your instrument). */
  setAudioContext(ctx: AudioContext | null) {
    this.ctx = ctx;
  }

  /** Current tick. Accurate per frame while playing. */
  get position(): Tick {
    if (this.state !== 'playing' || !this.ctx) return this.stoppedAt;
    return this.tickAt(this.ctx.currentTime - (this.ctx.outputLatency || 0));
  }

  get playing() {
    return this.state === 'playing';
  }

  play(from?: Tick) {
    return this.startPlayback(from, true);
  }

  /** Continue from the last stop while keeping the insert marker in place. */
  resume() {
    return this.startPlayback(this.lastStop ?? this.marker, false);
  }

  /** Start or jump playback while keeping the insert marker in place. */
  jump(tick: Tick) {
    const target = this.startInsideLoop(Math.max(0, tick));
    if (this.playing) return this.seek(target, { marker: false });
    return this.startPlayback(target, false);
  }

  /** @internal The previous stop position belongs to the current document. */
  clearResumePosition() {
    this.lastStop = null;
  }

  private async startPlayback(from: Tick | undefined, moveMarker: boolean, sectionEnd?: Tick) {
    if (this.state === 'playing') return;
    const ctx = this.audioContext;
    if (ctx.state !== 'running') await ctx.resume().catch(() => {});
    if (this.playing) return;
    const wait = this.startGate?.();
    if (wait) {
      // The newest request wins: a stop or another press while waiting cancels this one.
      const request = {};
      this.pendingStart = request;
      this.emit();
      await wait.catch(() => {});
      if (this.pendingStart !== request) return;
      this.pendingStart = null;
      if (this.playing) return;
    }
    const requested = from ?? this.stoppedAt;
    if (moveMarker && this.state === 'stopped') this.returnTo = requested;
    const loopStart = this.startInsideLoop(requested);
    const start = sectionEnd === undefined ? loopStart : requested;
    this.sectionPlayback = sectionEnd === undefined ? undefined : { end: sectionEnd, ignoreLoop: start !== loopStart };
    const time = ctx.currentTime + 0.05;
    this.anchors = [{ time, tick: start }];
    this.scheduledUntil = time;
    this.state = 'playing';
    this.chaseNotes(start, time);
    this.schedule();
    // The first pass can already stop (starting past the end): don't leave a timer running.
    const didStopAlready = this.state !== 'playing';
    if (didStopAlready) return;
    this.timer = setInterval(() => this.schedule(), LOOKAHEAD_MS);
    this.emit();
  }

  pause() {
    if (this.cancelStart()) return;
    if (this.state !== 'playing') return;
    this.stoppedAt = this.position;
    this.lastStop = this.stoppedAt;
    this.halt('paused');
  }

  /**
   * Stop and return to the marker (where play started, or where you last clicked).
   * A second stop rewinds to the start.
   */
  stop() {
    if (this.cancelStart()) return;
    if (this.state === 'stopped') {
      this.stoppedAt = 0;
      this.returnTo = 0;
      this.clearResumePosition();
    } else {
      this.lastStop = this.position;
      this.stoppedAt = this.returnTo;
      this.halt('stopped');
      return;
    }
    this.emit();
  }

  /** Play from the first selected section or the marker. Stop returns to the marker. */
  toggle() {
    if (this.cancelStart()) return;
    if (this.playing) return this.stop();
    const { sections } = this.editor;
    const section = sections.selected.size && sections.ranges().find(({ section }) => sections.selected.has(section.id));
    return section ? this.startPlayback(section.start, false, section.end) : this.startPlayback(this.marker, false);
  }

  /** Where play starts from. */
  get marker(): Tick {
    return this.returnTo;
  }

  setMetronome(metronome: Partial<Metronome>) {
    this.metronome = { ...this.metronome, ...metronome, volume: Math.max(0, Math.min(1, metronome.volume ?? this.metronome.volume)) };
    this.emit();
  }

  /**
   * Jump to `tick`. While playing, playback carries on from there.
   * `marker: false` (playing only) leaves the marker where play started, so stop still returns to it.
   */
  seek(tick: Tick, { marker = true }: { marker?: boolean } = {}) {
    tick = Math.max(0, tick);
    if (this.state === 'playing') {
      this.editor.allOutputsOff();
      const time = this.audioContext.currentTime + 0.02;
      this.anchors = [{ time, tick }];
      this.scheduledUntil = time;
      if (marker) this.returnTo = tick;
      this.chaseNotes(tick, time);
    } else {
      this.stoppedAt = tick;
      this.returnTo = tick;
    }
    this.emit();
  }

  /**
   * Set where play starts and where stop returns. Stopped: the playhead moves there.
   * Playing: playback carries on untouched; the next stop returns to the new marker.
   */
  setMarker(tick: Tick) {
    tick = Math.max(0, tick);
    if (this.state !== 'playing') return this.seek(tick);
    this.returnTo = tick;
    this.emit();
  }

  /** With the loop on, play never starts outside it: a start outside jumps to the loop start. */
  private startInsideLoop(tick: Tick): Tick {
    const isLoopOn = this.loop.enabled && this.loop.end > this.loop.start;
    if (!isLoopOn) return tick;
    const isInside = tick >= this.loop.start && tick < this.loop.end;
    if (isInside) return tick;
    return this.loop.start;
  }

  setLoop(loop: Partial<LoopRegion>) {
    this.loop = { ...this.loop, ...loop };
    if (this.loop.end <= this.loop.start) this.loop.enabled = false;
    this.emit();
  }

  /** Tick at an AudioContext time. */
  tickAt(time: number): Tick {
    let anchor = this.anchors[0];
    for (const a of this.anchors) if (a.time <= time) anchor = a;
    if (!anchor) return this.stoppedAt;
    const { tempo, ppq } = this.editor.meta;
    const base = ticksToSeconds(anchor.tick, tempo, ppq);
    return Math.max(anchor.tick, secondsToTicks(base + (time - anchor.time), tempo, ppq));
  }

  private halt(state: TransportState) {
    this.editor.recorder.finish(this.position);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.anchors = [];
    this.state = state;
    this.sectionPlayback = undefined;
    this.editor.allOutputsOff();
    this.emit();
  }

  private emit() {
    this.editor.emitTransport();
  }

  /**
   * Chase MIDI notes: sound the notes that started before `tick` and still sound there, for what
   * remains of them. Play, a jump and every loop pass start this way, so a note nudged just
   * before a section or loop start (humanize, a late take) is never lost.
   */
  private chaseNotes(tick: Tick, time: number) {
    const { tempo, ppq } = this.editor.meta;
    for (const { note, trackId } of this.editor.notesAllTracks(tick, tick + 1, { audibleOnly: true, preview: true })) {
      if (note.muted || note.start >= tick) continue;
      const noteEnd = note.start + note.duration;
      const end = this.loop.enabled && !this.sectionPlayback?.ignoreLoop ? Math.min(noteEnd, this.loop.end) : noteEnd;
      if (end > tick) {
        const duration = ticksToSeconds(end, tempo, ppq) - ticksToSeconds(tick, tempo, ppq);
        this.editor.dispatchNote(note, time, duration, trackId);
      }
    }
  }

  private schedule() {
    const ctx = this.audioContext;
    const until = ctx.currentTime + HORIZON_S;
    const { tempo, ppq } = this.editor.meta;
    const secs = (t: Tick) => ticksToSeconds(t, tempo, ppq);
    const { loop, sectionPlayback } = this;
    const loopEnabled = loop.enabled && !sectionPlayback?.ignoreLoop;

    while (this.scheduledUntil < until) {
      const anchor = this.anchors[this.anchors.length - 1];
      const fromTick = this.tickAtAnchor(anchor, this.scheduledUntil);
      let toTick = this.tickAtAnchor(anchor, until);
      let wrapped = false;
      if (loopEnabled && fromTick < loop.end && toTick >= loop.end) {
        toTick = loop.end;
        wrapped = true;
      }

      if (this.metronome.enabled) {
        const { timeSignature } = this.editor.meta;
        for (const bar of barsInRange(Math.max(0, fromTick - ppq * 16), toTick, timeSignature, ppq)) {
          const beat = beatLength(bar.sig, ppq);
          for (let b = 0; b < bar.sig.numerator; b++) {
            const t = bar.tick + b * beat;
            if (t < fromTick || t >= toTick) continue;
            this.click({ time: anchor.time + secs(t) - secs(anchor.tick), accent: b === 0, volume: this.metronome.volume });
          }
        }
      }

      // Every track that plays: soloed if anything is soloed (solo wins over mute), otherwise not muted.
      for (const entry of this.editor.notesStartingAudible(fromTick, toTick)) {
        const note = entry.note;
        if (note.muted) continue;
        const time = anchor.time + secs(note.start) - secs(anchor.tick);
        const end = loopEnabled ? Math.min(note.start + note.duration, loop.end) : note.start + note.duration;
        const duration = secs(end) - secs(note.start);
        this.editor.dispatchNote(note, time, duration, entry.trackId);
      }

      if (!wrapped) {
        this.scheduledUntil = until;
        break;
      }
      const wrapTime = anchor.time + secs(loop.end) - secs(anchor.tick);
      this.anchors.push({ time: wrapTime, tick: loop.start });
      if (this.anchors.length > 8) this.anchors.splice(0, this.anchors.length - 8);
      this.scheduledUntil = wrapTime;
      // Each pass hears notes that start before the loop and still sound at its start, as Play does.
      this.chaseNotes(loop.start, wrapTime);
    }

    const contentEnd = Math.max(this.editor.contentEnd(), sectionPlayback?.end ?? 0);
    const end = contentEnd > 0 ? contentEnd : ppq * 8;
    const shouldStop = !loopEnabled && !this.editor.recorder.recording && this.position >= end;
    if (shouldStop) this.stop();
  }

  /** Called for every scheduled metronome click, slightly ahead of `e.time`. Fires even at volume 0, so a UI can pulse. */
  onClick(listener: (e: ClickEvent) => void): () => void {
    this.clickListeners.add(listener);
    return () => this.clickListeners.delete(listener);
  }

  /** Metronome click. Uses `output.click` if provided, otherwise a short built-in blip. */
  private click(e: ClickEvent) {
    this.clickListeners.forEach((l) => l(e));
    if (e.volume <= 0) return;
    const out = this.editor.output;
    if (out?.click) return out.click(e);
    const ctx = this.audioContext;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = e.accent ? 1760 : 1320;
    const peak = 0.5 * e.volume * e.volume;
    gain.gain.setValueAtTime(0, e.time);
    gain.gain.linearRampToValueAtTime(peak, e.time + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0001, e.time + 0.06);
    osc.connect(gain).connect(ctx.destination);
    osc.start(e.time);
    osc.stop(e.time + 0.07);
  }

  private tickAtAnchor(anchor: Anchor, time: number): Tick {
    // Exact at the anchor: the seconds → ticks round trip can land a hair past it,
    // which would skip notes starting right on the play marker or loop start.
    if (time <= anchor.time) return anchor.tick;
    const { tempo, ppq } = this.editor.meta;
    return secondsToTicks(ticksToSeconds(anchor.tick, tempo, ppq) + (time - anchor.time), tempo, ppq);
  }
}
