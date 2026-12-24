import { test as base, expect, type Locator, type Page } from '@playwright/test';
import { SESSION_STORAGE_KEY } from '../../src/app/maddie-cloud';
import { PROJECT_STORAGE_KEY } from '../../src/app/projects';
import { LIBRARY_DB_NAME, LIBRARY_META_STORE, LIBRARY_PROJECTS_STORE } from '../../src/app/project-store';
import type { MaddieProject } from '../../src/app/project-file';
import {
  DEFAULT_TEST_TOKEN,
  makeLocalShelf,
  MockCloudApi,
} from './mock-api';

export interface SeedStorageOptions {
  /** Session token to seed into `maddie.session.v1`. Pass `true` for the default test token. */
  session?: string | boolean;
  /** Local projects to seed into `maddie.projects.v1`. */
  localProjects?: readonly { id: string; file: MaddieProject }[];
  /** Active project id for `maddie.projects.v1` (defaults to the first entry). */
  activeId?: string;
  /** Any additional raw localStorage entries to seed on first load. */
  extra?: Record<string, string>;
}

export class MaddiePage {
  readonly projectMenu: Locator;
  readonly menuTrigger: Locator;
  readonly saveStatus: Locator;
  readonly editor: Locator;

  constructor(readonly page: Page) {
    this.editor = page.locator('maddie-editor');
    this.projectMenu = page.locator('maddie-project-menu');
    this.menuTrigger = this.projectMenu.locator('z-button[slot="trigger"]');
    this.saveStatus = this.projectMenu.locator('p.save-status');
  }

  /**
   * Seeds initial localStorage keys before the first page load ONLY.
   * Guarded via sessionStorage so subsequent `page.reload()` calls preserve
   * real persisted state (sign-out, 401 session clear, declined uploads, etc.).
   */
  async seedInitialStorage(options: SeedStorageOptions): Promise<void> {
    const entries: Record<string, string> = { ...(options.extra ?? {}) };
    if (options.session === true) {
      entries[SESSION_STORAGE_KEY] = DEFAULT_TEST_TOKEN;
    } else if (typeof options.session === 'string') {
      entries[SESSION_STORAGE_KEY] = options.session;
    }
    if (options.localProjects && options.localProjects.length > 0) {
      entries[PROJECT_STORAGE_KEY] = makeLocalShelf(options.localProjects, options.activeId);
    }

    await this.page.addInitScript((seed: Record<string, string>) => {
      if (sessionStorage.getItem('__maddie_e2e_seeded__')) return;
      sessionStorage.setItem('__maddie_e2e_seeded__', '1');
      for (const [key, value] of Object.entries(seed)) {
        localStorage.setItem(key, value);
      }
    }, entries);
  }

  async goto(path = '/'): Promise<void> {
    await this.page.goto(path);
    await expect(this.editor).toBeVisible();
    await expect(this.menuTrigger).toBeVisible();
  }

  async openProjectMenu(): Promise<void> {
    const isOpen = await this.projectMenu.locator('z-popover').evaluate(
      (el) => Boolean((el as HTMLElement & { isOpen?: boolean }).isOpen),
    );
    if (!isOpen) {
      await this.menuTrigger.click();
    }
    await expect(this.saveStatus).toBeVisible();
  }

  async closeProjectMenu(): Promise<void> {
    const isOpen = await this.projectMenu.locator('z-popover').evaluate(
      (el) => Boolean((el as HTMLElement & { isOpen?: boolean }).isOpen),
    );
    if (isOpen) {
      await this.page.keyboard.press('Escape');
    }
  }

  projectNameInput(): Locator {
    return this.projectMenu.getByRole('textbox', { name: 'Project name' });
  }

  async renameCurrentProject(newName: string): Promise<void> {
    await this.openProjectMenu();
    const input = this.projectNameInput();
    await input.fill(newName);
    await input.press('Enter');
    await expect(this.menuTrigger).toContainText(newName);
  }

  async createNewProject(): Promise<void> {
    await this.openProjectMenu();
    await this.projectMenu.getByRole('button', { name: 'New project' }).click();
  }

  /**
   * Performs a deterministic content edit (adds a new MIDI track) that mutates
   * `doc.tracks` and triggers local save + cloud autosave PUT.
   */
  async addMidiTrack(): Promise<void> {
    await this.closeProjectMenu();
    const addTrackBtn = this.page.getByRole('button', { name: 'Add track' });
    await addTrackBtn.click();
    await this.page.getByRole('menuitem', { name: 'MIDI track' }).click();
  }

  async readLocalStorage(key: string): Promise<string | null> {
    return this.page.evaluate((k) => localStorage.getItem(k), key);
  }

  /**
   * The saved project library as JSON in the old `maddie.projects.v1` shape. Read from IndexedDB,
   * where the app keeps it, or from localStorage when the browser has no IndexedDB.
   */
  async readProjectLibrary(): Promise<string | null> {
    return this.page.evaluate(async ({ name, projectsStore, metaStore, legacyKey }) => {
      const databases = await indexedDB.databases?.() ?? [];
      if (!databases.some((db) => db.name === name)) return localStorage.getItem(legacyKey);
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const read = <T>(store: string, all: (s: IDBObjectStore) => IDBRequest<T>) => new Promise<T>((resolve, reject) => {
        const request = all(db.transaction(store, 'readonly').objectStore(store));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const ids = (await read(projectsStore, (s) => s.getAllKeys())).map(String);
      const files = await read(projectsStore, (s) => s.getAll());
      const metaKeys = (await read(metaStore, (s) => s.getAllKeys())).map(String);
      const metaValues = await read(metaStore, (s) => s.getAll());
      db.close();
      const meta = new Map(metaKeys.map((key, index) => [key, metaValues[index]]));
      if (!ids.length && !meta.has('activeId')) return null;
      const order = (meta.get('order') as string[] | undefined) ?? ids;
      const byId = new Map(ids.map((id, index) => [id, files[index]]));
      const projects = [...order.filter((id) => byId.has(id)), ...ids.filter((id) => !order.includes(id))]
        .map((id) => ({ id, file: byId.get(id) }));
      return JSON.stringify({ activeId: meta.get('activeId'), projects });
    }, { name: LIBRARY_DB_NAME, projectsStore: LIBRARY_PROJECTS_STORE, metaStore: LIBRARY_META_STORE, legacyKey: PROJECT_STORAGE_KEY });
  }
}

export const test = base.extend<{
  mockApi: MockCloudApi;
  maddie: MaddiePage;
}>({
  mockApi: async ({ page }, use) => {
    const api = new MockCloudApi();
    await api.attach(page);
    await use(api);
    expect(api.escapedRequests, 'Unexpected real API or Google OAuth requests escaped the mock').toEqual([]);
  },
  maddie: async ({ page }, use) => {
    await use(new MaddiePage(page));
  },
});

export { expect };
