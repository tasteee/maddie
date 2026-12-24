/// <reference types="vite/client" />
import { SplendidGrandPiano, Soundfont, ElectricPiano, type LoadProgress } from 'smplr';
import { toMidiVelocity, type Output } from '../core';
import '@tasteee/zest/ink.css';
import '@tasteee/zest/fonts.css';
import '../elements';
import { Engine } from '../engine/engine';
import { OutputRouter } from '../engine/output-router';
import './project-menu';
import './drop-zone';
import type { MaddieProjectMenu } from './project-menu';
import { CLOUD_INDEX_STORAGE_KEY } from './cloud-reconcile';
import { CloudSync } from './cloud-sync';
import { loadDemoSong } from './demo-song';
import { MaddieCloudClient } from './maddie-cloud';
import { PROJECT_STORAGE_KEY, Projects } from './projects';
import { LibraryStorage, openProjectStorage } from './project-store';

const editorEl = document.querySelector('maddie-editor')!;
const editor = editorEl.editor;
// An empty project offers the demo song (see <maddie-empty-hint>).
editorEl.loadDemo = (target) => {
  if (loadDemoSong(target)) Engine.for(target).centerOnNotes({ resetTime: true, animate: true });
};

// ── Sound: Maddie only dispatches notes. smplr makes the sound. ───────
const audioContext = new AudioContext();
editorEl.audioContext = audioContext;

type Player = {
  start(o: { note: number; velocity: number; time?: number; duration?: number }): (time?: number) => void;
  stop(): void;
  output: { volume: number };
};

// Wraps any smplr instrument as an Output. Notes before `isReady()` are dropped (samples still loading).
const makeOutput = (player: Player, isReady: () => boolean = () => true): Output => {
  // Live notes (computer keyboard) have no duration: keep their stop functions for note-off.
  const held = new Map<number, (time?: number) => void>();
  const resume = () => audioContext.state !== 'running' && audioContext.resume();
  return {
    noteOn: (e) => {
      if (!isReady()) return;
      const stop = player.start({ note: e.pitch, velocity: toMidiVelocity(e.velocity), time: e.time || undefined, duration: e.duration });
      if (e.duration === undefined) {
        resume();
        held.get(e.pitch)?.();
        held.set(e.pitch, stop);
      }
    },
    noteOff: (e) => {
      if (e.duration !== undefined) return; // scheduled notes release on their own
      held.get(e.pitch)?.();
      held.delete(e.pitch);
    },
    allNotesOff: () => {
      held.clear();
      player.stop();
    },
    setVolume: (v) => (player.output.volume = Math.round(v * 127)),
    audition: (e) => {
      if (!isReady()) return;
      resume();
      player.start({ note: e.pitch, velocity: toMidiVelocity(e.velocity), duration: e.duration });
    },
  };
};

type SoundLoad = {
  label: string;
  state: 'loading' | 'ready' | 'error';
  progress?: LoadProgress;
  /** Notes sound (the piano plays once some samples are in). */
  canPlay?: () => boolean;
  /** Settles once the sound is ready or failed to load. */
  settled?: Promise<void>;
};
type SampledPlayer = Player & { ready: Promise<void>; loadProgress: LoadProgress };

const router = OutputRouter.for(editor);
const soundLoads = new Map<string, SoundLoad>();
const loading = document.querySelector<HTMLElement>('#instrument-loading')!;
const loadingLabel = loading.querySelector<HTMLElement>('#instrument-loading-label')!;
const loadingPercent = loading.querySelector<HTMLElement>('#instrument-loading-percent')!;
const progressBar = loading.querySelector<HTMLProgressElement>('progress')!;

// The default sound, then any sound a track uses on its own.
function getWatchedSoundIds(): string[] {
  const trackSoundIds = editor.trackList.flatMap((track) => (track.route?.kind === 'sound' ? [track.route.soundId] : []));
  return [router.source, ...trackSoundIds];
}

function updateSoundIndicator() {
  const watchedLoads = getWatchedSoundIds().map((id) => soundLoads.get(id));
  const sound = watchedLoads.find((load) => load && load.state !== 'ready') ?? watchedLoads[0];
  const visible = !!sound && sound.state !== 'ready';
  loading.hidden = !visible;
  if (!visible || !sound) return;
  const failed = sound.state === 'error';
  const label = failed ? 'Could not load ' + sound.label : 'Loading ' + sound.label;
  if (loadingLabel.textContent !== label) loadingLabel.textContent = label;
  progressBar.hidden = failed;
  if (!failed && sound.progress && sound.progress.total > 0) {
    const { loaded, total } = sound.progress;
    const percent = Math.min(100, Math.floor(100 * loaded / total));
    progressBar.max = 100;
    progressBar.value = percent;
    loadingPercent.textContent = percent + '%';
  } else {
    progressBar.removeAttribute('value');
    loadingPercent.textContent = '';
  }
}

router.onChange(updateSoundIndicator);

// Notes sent before a sound loads are dropped, so a track would play silently. Play waits instead.
function getLoadingSounds(): SoundLoad[] {
  const ids = new Set<string>();
  for (const track of editor.trackList) {
    const route = track.route;
    if (!editor.isTrackAudible(track.id) || route?.kind === 'midi') continue;
    ids.add(route?.kind === 'sound' ? route.soundId : router.source);
  }
  return [...ids].flatMap((id) => {
    const load = soundLoads.get(id);
    return load && load.state === 'loading' && !load.canPlay?.() ? [load] : [];
  });
}

editor.transport.setStartGate(() => {
  const waiting = getLoadingSounds();
  if (!waiting.length) return;
  Engine.for(editor).toast('Loading sounds… Play starts when they’re ready');
  return Promise.all(waiting.map((load) => waitUntilPlayable(load)));
});

// Ready, failed, or (the piano) has enough samples to start.
function waitUntilPlayable(load: SoundLoad): Promise<void> {
  return new Promise((resolve) => {
    void load.settled?.then(() => resolve());
    const check = setInterval(() => {
      if (load.state !== 'loading' || load.canPlay?.()) {
        clearInterval(check);
        resolve();
      }
    }, 100);
    void load.settled?.finally(() => clearInterval(check));
  });
}

// Create each instrument on first use and show progress only for the active sound.
function instrumentSound(id: string, label: string, create: (onLoadProgress: (progress: LoadProgress) => void) => SampledPlayer, playPartial = false) {
  let output: Output | undefined;
  return {
    id,
    label,
    get output() {
      if (output) return output;
      const load: SoundLoad = { label, state: 'loading' };
      soundLoads.set(id, load);
      const player = create((progress) => {
        load.progress = progress;
        updateSoundIndicator();
      });
      load.progress = player.loadProgress;
      load.settled = player.ready.then(() => {
        load.state = 'ready';
        updateSoundIndicator();
      }, (error: unknown) => {
        load.state = 'error';
        updateSoundIndicator();
        console.error('Could not load sound', error);
      });
      load.canPlay = () => load.state === 'ready' || (playPartial && (load.progress?.loaded ?? 0) > 0);
      return output = makeOutput(player, load.canPlay);
    },
  };
}

// General MIDI sounds from smplr's Soundfont (MusyngKite kit). Each is fetched on first use.
const GM_SOUNDS: [id: string, label: string, instrument: string][] = [
  ['gm-nylon-guitar', 'Nylon Guitar', 'acoustic_guitar_nylon'],
  ['gm-steel-guitar', 'Steel Guitar', 'acoustic_guitar_steel'],
  ['gm-clean-guitar', 'Electric Guitar (Clean)', 'electric_guitar_clean'],
  ['gm-bass', 'Acoustic Bass', 'acoustic_bass'],
  ['gm-violin', 'Violin', 'violin'],
  ['gm-cello', 'Cello', 'cello'],
  ['gm-strings', 'String Ensemble', 'string_ensemble_1'],
  ['gm-harp', 'Harp', 'orchestral_harp'],
  ['gm-flute', 'Flute', 'flute'],
  ['gm-trumpet', 'Trumpet', 'trumpet'],
  ['gm-sax', 'Alto Sax', 'alto_sax'],
  ['gm-organ', 'Church Organ', 'church_organ'],
  ['gm-harpsichord', 'Harpsichord', 'harpsichord'],
  ['gm-marimba', 'Marimba', 'marimba'],
];

editorEl.sounds = [
  instrumentSound('piano', 'Grand Piano', (onLoadProgress) => SplendidGrandPiano(audioContext, { volume: 100, onLoadProgress }), true),
  instrumentSound('ep-pianet', 'Pianet T', (onLoadProgress) => ElectricPiano(audioContext, { instrument: 'PianetT', volume: 100, onLoadProgress })),
  instrumentSound('ep-wurlitzer', 'Wurlitzer EP200', (onLoadProgress) => ElectricPiano(audioContext, { instrument: 'WurlitzerEP200', volume: 100, onLoadProgress })),
  ...GM_SOUNDS.map(([id, label, instrument]) => instrumentSound(id, label,
    (onLoadProgress) => Soundfont(audioContext, { instrument, kit: 'MusyngKite', volume: 100, onLoadProgress }))),
];

let storage: Storage | null = null;
try { storage = localStorage; } catch {}

// The project library opens from IndexedDB, which takes a moment. Sounds load meanwhile.
void start();

async function start() {
  const library = await openProjectStorage(storage);
  const projects = new Projects(editor, library);
  const cloudClient = new MaddieCloudClient({ storage });
  const cloudSync = new CloudSync(projects, cloudClient, { storage });
  if (library instanceof LibraryStorage) library.onRemoteChange(() => projects.refreshLibrary());

  const projectMenu = document.querySelector<MaddieProjectMenu>('maddie-project-menu')!;
  projectMenu.editor = editor;
  projectMenu.projects = projects;
  projectMenu.cloud = cloudSync;

  const dropZone = document.querySelector('maddie-drop-zone')!;
  dropZone.editor = editor;
  dropZone.projects = projects;

  const flushAll = () => {
    projects.flush();
    cloudSync.flushPending({ keepalive: true });
  };

  window.addEventListener('pagehide', flushAll);
  window.addEventListener('beforeunload', flushAll);
  window.addEventListener('online', () => cloudSync.handleOnline());
  window.addEventListener('storage', (event) => {
    // Only when the library is still in localStorage (no IndexedDB). Otherwise tabs share writes directly.
    if (event.key === PROJECT_STORAGE_KEY && !(library instanceof LibraryStorage)) projects.refreshLibrary();
    if (event.key === CLOUD_INDEX_STORAGE_KEY) cloudSync.refreshIndex();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushAll();
  });

  void cloudSync.init();
}
