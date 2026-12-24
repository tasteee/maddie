import { SESSION_STORAGE_KEY } from '../src/app/maddie-cloud';
import { PROJECT_STORAGE_KEY } from '../src/app/projects';
import { test, expect, MaddiePage } from './fixtures/maddie';
import {
  DEFAULT_TEST_TOKEN,
  DEFAULT_TEST_USER,
  makeProject,
  type MockCloudApi,
} from './fixtures/mock-api';

async function setupConflict(
  maddie: MaddiePage,
  mockApi: MockCloudApi,
): Promise<{ cloudId: string }> {
  const seeded = mockApi.seedProject(makeProject('Shared Tune', { pitches: [60, 64, 67], bpm: 120 }), {
    id: 'cloud-shared-1',
    revision: 1,
  });
  await maddie.seedInitialStorage({ session: true });

  const downloadReq = mockApi.waitForNextRequest(
    (req) => req.method === 'GET' && req.path === `/projects/${seeded.id}` && req.status === 200,
  );
  await maddie.goto('/');
  await downloadReq;
  await expect(maddie.menuTrigger).toContainText('Shared Tune');

  await maddie.openProjectMenu();
  await expect(maddie.saveStatus).toContainText('Saved to cloud');
  await maddie.closeProjectMenu();

  // Simulate another device editing the cloud copy and bumping revision 1 -> 2.
  mockApi.simulateRemoteEdit(seeded.id, (file) => {
    file.doc.tempo = [{ tick: 0, bpm: 144 }];
    file.doc.tracks[0].notes.push({
      id: 'remote-n',
      pitch: 72,
      start: 1440,
      duration: 480,
      velocity: 0.85,
    });
    return file;
  });

  // Make a local content edit and wait for the debounced autosave PUT to return 409.
  const conflictPut = mockApi.waitForNextRequest(
    (req) => req.method === 'PUT' && req.path === `/projects/${seeded.id}` && req.status === 409,
  );
  await maddie.addMidiTrack();
  await expect(maddie.page.getByRole('tab', { name: 'Track 2' })).toBeVisible();
  await conflictPut;

  // Conflict dialog appears with all three resolution choices and neither copy overwritten.
  await expect(maddie.projectMenu.getByText('Resolve sync conflict')).toBeVisible();
  await expect(maddie.projectMenu.getByRole('button', { name: 'Keep mine' })).toBeVisible();
  await expect(maddie.projectMenu.getByRole('button', { name: 'Load cloud version' })).toBeVisible();
  await expect(
    maddie.projectMenu.getByRole('button', { name: 'Save mine as "Shared Tune (2)"' }),
  ).toBeVisible();

  const cloudCopy = mockApi.getProject(seeded.id)!;
  expect(cloudCopy.revision).toBe(2);
  expect(cloudCopy.data.doc.tracks).toHaveLength(1);
  expect(cloudCopy.data.doc.tempo[0].bpm).toBe(144);

  return { cloudId: seeded.id };
}

test.describe('Cloud sign-in and project sync', () => {
  test('1. Signed out: editor works locally with zero API requests', async ({ maddie, mockApi, page }) => {
    await maddie.goto('/');

    await maddie.openProjectMenu();
    await expect(maddie.saveStatus).toContainText('Saved in this browser');
    await expect(maddie.projectMenu.getByRole('button', { name: /Sign in with Google/ })).toBeVisible();

    await maddie.createNewProject();
    await maddie.renameCurrentProject('Local Draft');
    await maddie.addMidiTrack();
    await expect(page.getByRole('tab', { name: 'Track 2' })).toBeVisible();

    await page.reload();
    await expect(maddie.menuTrigger).toContainText('Local Draft');
    await expect(page.getByRole('tab', { name: 'Track 2' })).toBeVisible();

    await maddie.openProjectMenu();
    await expect(maddie.saveStatus).toContainText('Saved in this browser');
    expect(mockApi.requests).toHaveLength(0);
  });

  test('2. Session capture: #session fragment is stripped and account header + sync status appear', async ({
    maddie,
    mockApi,
    page,
  }) => {
    mockApi.seedProject(makeProject('Welcome Beat', { pitches: [60, 67] }), {
      id: 'cloud-welcome',
      revision: 1,
    });

    const syncDone = mockApi.waitForNextRequest(
      (req) => req.method === 'GET' && req.path === '/projects/cloud-welcome' && req.status === 200,
    );
    await maddie.goto(`/#session=${DEFAULT_TEST_TOKEN}`);
    await syncDone;

    await expect.poll(() => new URL(page.url()).hash).toBe('');
    expect(await maddie.readLocalStorage(SESSION_STORAGE_KEY)).toBe(DEFAULT_TEST_TOKEN);

    await expect(maddie.menuTrigger).toContainText('Welcome Beat');
    await maddie.openProjectMenu();
    await expect(maddie.projectMenu.getByText(DEFAULT_TEST_USER.name!)).toBeVisible();
    await expect(maddie.projectMenu.getByText(DEFAULT_TEST_USER.email!)).toBeVisible();
    await expect(maddie.saveStatus).toContainText('Saved to cloud');
  });

  test('3. Cloud-only download: replaces blank placeholder without showing upload dialog', async ({
    maddie,
    mockApi,
  }) => {
    const seeded = mockApi.seedProject(makeProject('Cloud Sketch', { pitches: [60, 64, 67] }), {
      id: 'cloud-only-1',
      revision: 2,
    });
    await maddie.seedInitialStorage({ session: true });

    const downloadReq = mockApi.waitForNextRequest(
      (req) => req.method === 'GET' && req.path === `/projects/${seeded.id}` && req.status === 200,
    );
    await maddie.goto('/');
    await downloadReq;

    await expect(maddie.menuTrigger).toContainText('Cloud Sketch');
    await expect(maddie.projectMenu.getByText('Upload local projects to cloud?')).toBeHidden();

    await maddie.openProjectMenu();
    await expect(maddie.saveStatus).toContainText('Saved to cloud');

    // Pristine placeholder should have been replaced cleanly.
    await maddie.projectMenu.getByRole('button', { name: /Open project/ }).click();
    const projectList = maddie.projectMenu.locator('.project-list');
    await expect(projectList.locator('.project-row', { hasText: 'Cloud Sketch' })).toBeVisible();
    await expect(projectList.locator('.project-row', { hasText: 'Untitled Project' })).toHaveCount(0);
  });

  test('4. Local-only upload accept: Upload all sends project to cloud and marks Saved to cloud', async ({
    maddie,
    mockApi,
  }) => {
    const localProject = makeProject('Local Idea', { pitches: [60, 62, 64] });
    await maddie.seedInitialStorage({
      session: true,
      localProjects: [{ id: 'local-1', file: localProject }],
    });

    await maddie.goto('/');

    const uploadDialog = maddie.projectMenu.locator('z-dialog');
    await expect(uploadDialog.getByRole('heading', { name: 'Upload local projects to cloud?' })).toBeVisible();
    await expect(uploadDialog.getByText('Local Idea')).toBeVisible();

    const uploadReq = mockApi.waitForNextRequest(
      (req) => req.method === 'PUT' && req.path.startsWith('/projects/') && req.status === 201,
    );
    await uploadDialog.getByRole('button', { name: /Upload all/ }).click();
    await uploadReq;

    await expect(uploadDialog).toHaveCount(0);
    const uploaded = mockApi.findByName('Local Idea');
    expect(uploaded).toBeDefined();
    expect(uploaded!.data.doc.tracks[0].notes.map((n) => n.pitch)).toEqual([60, 62, 64]);

    await maddie.openProjectMenu();
    await expect(maddie.saveStatus).toContainText('Saved to cloud');
  });

  test('5. Local-only upload decline persists across reloads and keeps inline Upload button', async ({
    maddie,
    mockApi,
    page,
  }) => {
    const localProject = makeProject('Stay Local', { pitches: [65, 69] });
    await maddie.seedInitialStorage({
      session: true,
      localProjects: [{ id: 'local-decline-1', file: localProject }],
    });

    await maddie.goto('/');

    await expect(maddie.projectMenu.getByText('Upload local projects to cloud?')).toBeVisible();
    await maddie.projectMenu.getByRole('button', { name: 'Keep in this browser' }).click();
    await expect(maddie.projectMenu.getByText('Upload local projects to cloud?')).toBeHidden();
    expect(mockApi.listProjects()).toHaveLength(0);

    // Reload twice; the upload dialog must never reappear and inline Upload must stay available.
    for (let reload = 0; reload < 2; reload += 1) {
      const listReq = mockApi.waitForNextRequest(
        (req) => req.method === 'GET' && req.path === '/projects' && req.status === 200,
      );
      await page.reload();
      await listReq;

      await expect(maddie.menuTrigger).toContainText('Stay Local');
      await expect(maddie.projectMenu.getByText('Upload local projects to cloud?')).toBeHidden();

      await maddie.openProjectMenu();
      await expect(maddie.saveStatus).toContainText('Saved in this browser only');
      await expect(maddie.saveStatus.getByRole('button', { name: 'Upload' })).toBeVisible();
      await maddie.closeProjectMenu();
    }

    expect(mockApi.listProjects()).toHaveLength(0);
  });

  test('6. New project auto-upload: create while signed in, rename, and persist across reload', async ({
    maddie,
    mockApi,
    page,
  }) => {
    const existing = mockApi.seedProject(makeProject('Starter Cloud', { pitches: [60] }), {
      id: 'cloud-starter-1',
      revision: 1,
    });
    await maddie.seedInitialStorage({ session: true });

    const initialDownload = mockApi.waitForNextRequest(
      (req) => req.method === 'GET' && req.path === `/projects/${existing.id}` && req.status === 200,
    );
    await maddie.goto('/');
    await initialDownload;
    await expect(maddie.menuTrigger).toContainText('Starter Cloud');

    const createPut = mockApi.waitForNextRequest(
      (req) => req.method === 'PUT' && req.path.startsWith('/projects/') && req.status === 201,
    );
    await maddie.createNewProject();
    await createPut;

    const renamePatch = mockApi.waitForNextRequest(
      (req) => req.method === 'PATCH' && req.path.startsWith('/projects/') && req.status === 200,
    );
    await maddie.renameCurrentProject('Fresh Track');
    await renamePatch;

    await maddie.openProjectMenu();
    await expect(maddie.saveStatus).toContainText('Saved to cloud');
    expect(mockApi.findByName('Fresh Track')).toBeDefined();

    const reloadList = mockApi.waitForNextRequest(
      (req) => req.method === 'GET' && req.path === '/projects' && req.status === 200,
    );
    await page.reload();
    await reloadList;

    await expect(maddie.menuTrigger).toContainText('Fresh Track');
    await maddie.openProjectMenu();
    await expect(maddie.saveStatus).toContainText('Saved to cloud');
    await expect(maddie.projectMenu.getByText(DEFAULT_TEST_USER.email!)).toBeVisible();
  });

  test('7. Rename propagation: sends PATCH without bumping revision and persists after reload', async ({
    maddie,
    mockApi,
    page,
  }) => {
    const seeded = mockApi.seedProject(makeProject('Original Name', { pitches: [60] }), {
      id: 'cloud-rename-1',
      revision: 3,
    });
    await maddie.seedInitialStorage({ session: true });

    const downloadReq = mockApi.waitForNextRequest(
      (req) => req.method === 'GET' && req.path === `/projects/${seeded.id}` && req.status === 200,
    );
    await maddie.goto('/');
    await downloadReq;
    await expect(maddie.menuTrigger).toContainText('Original Name');

    mockApi.resetRequests();
    const patchReq = mockApi.waitForNextRequest(
      (req) => req.method === 'PATCH' && req.path === `/projects/${seeded.id}` && req.status === 200,
    );
    await maddie.renameCurrentProject('Renamed Song');
    const req = await patchReq;

    expect(req.body).toEqual({ name: 'Renamed Song' });
    const stored = mockApi.getProject(seeded.id)!;
    expect(stored.name).toBe('Renamed Song');
    expect(stored.revision).toBe(3);
    expect(mockApi.requests.filter((r) => r.method === 'PUT')).toHaveLength(0);

    const reloadList = mockApi.waitForNextRequest(
      (req) => req.method === 'GET' && req.path === '/projects' && req.status === 200,
    );
    await page.reload();
    await reloadList;

    await expect(maddie.menuTrigger).toContainText('Renamed Song');
    await maddie.openProjectMenu();
    await expect(maddie.saveStatus).toContainText('Saved to cloud');
  });

  test('8. Delete propagation: warns about browser + cloud deletion and removes project after reload', async ({
    maddie,
    mockApi,
    page,
  }) => {
    const seeded = mockApi.seedProject(makeProject('Delete Me', { pitches: [64, 67] }), {
      id: 'cloud-delete-1',
      revision: 1,
    });
    await maddie.seedInitialStorage({ session: true });

    const downloadReq = mockApi.waitForNextRequest(
      (req) => req.method === 'GET' && req.path === `/projects/${seeded.id}` && req.status === 200,
    );
    await maddie.goto('/');
    await downloadReq;
    await expect(maddie.menuTrigger).toContainText('Delete Me');

    await maddie.openProjectMenu();
    await maddie.projectMenu.getByRole('button', { name: /Delete project/ }).click();

    const deleteDialog = maddie.projectMenu.getByRole('alertdialog');
    await expect(deleteDialog).toBeVisible();
    await expect(
      deleteDialog.getByText(/from this browser and from your Google cloud account/),
    ).toBeVisible();

    const deleteReq = mockApi.waitForNextRequest(
      (req) => req.method === 'DELETE' && req.path === `/projects/${seeded.id}` && req.status === 200,
    );
    await deleteDialog.getByRole('button', { name: /^(Delete|Confirm)$/ }).click();
    await deleteReq;

    expect(mockApi.getProject(seeded.id)).toBeUndefined();

    const reloadList = mockApi.waitForNextRequest(
      (req) => req.method === 'GET' && req.path === '/projects' && req.status === 200,
    );
    await page.reload();
    await reloadList;

    await expect(maddie.menuTrigger).toContainText('Untitled Project');
    await expect(maddie.menuTrigger).not.toContainText('Delete Me');
  });

  test('9a. Conflict — Keep mine: overwrites cloud with local version using latest baseRevision', async ({
    maddie,
    mockApi,
  }) => {
    const { cloudId } = await setupConflict(maddie, mockApi);

    const resolvePut = mockApi.waitForNextRequest(
      (req) => req.method === 'PUT' && req.path === `/projects/${cloudId}` && req.status === 200,
    );
    await maddie.projectMenu.getByRole('button', { name: 'Keep mine' }).click();
    const putReq = await resolvePut;

    expect((putReq.body as { baseRevision?: number }).baseRevision).toBe(2);
    await expect(maddie.projectMenu.getByText('Resolve sync conflict')).toBeHidden();

    const cloudCopy = mockApi.getProject(cloudId)!;
    expect(cloudCopy.revision).toBe(3);
    expect(cloudCopy.data.doc.tracks).toHaveLength(2);

    await maddie.openProjectMenu();
    await expect(maddie.saveStatus).toContainText('Saved to cloud');
  });

  test('9b. Conflict — Load cloud version: replaces local with cloud version without bumping revision', async ({
    maddie,
    mockApi,
    page,
  }) => {
    const { cloudId } = await setupConflict(maddie, mockApi);

    await maddie.projectMenu.getByRole('button', { name: 'Load cloud version' }).click();
    await expect(maddie.projectMenu.getByText('Resolve sync conflict')).toBeHidden();

    // Local editor reverted to the 1-track cloud version.
    await expect(page.getByRole('tab', { name: 'Track 2' })).toHaveCount(0);
    const cloudCopy = mockApi.getProject(cloudId)!;
    expect(cloudCopy.revision).toBe(2);
    expect(cloudCopy.data.doc.tracks).toHaveLength(1);

    await maddie.openProjectMenu();
    await expect(maddie.saveStatus).toContainText('Saved to cloud');
  });

  test('9c. Conflict — Save mine as copy: preserves cloud copy and uploads local as separate project', async ({
    maddie,
    mockApi,
  }) => {
    const { cloudId } = await setupConflict(maddie, mockApi);

    const copyPut = mockApi.waitForNextRequest(
      (req) => req.method === 'PUT' && req.path !== `/projects/${cloudId}` && req.status === 201,
    );
    await maddie.projectMenu.getByRole('button', { name: 'Save mine as "Shared Tune (2)"' }).click();
    await copyPut;

    await expect(maddie.projectMenu.getByText('Resolve sync conflict')).toBeHidden();
    await expect(maddie.menuTrigger).toContainText('Shared Tune (2)');

    // Original cloud project stays untouched at rev 2; local copy is uploaded as a new project.
    const original = mockApi.getProject(cloudId)!;
    expect(original.revision).toBe(2);
    expect(original.data.doc.tracks).toHaveLength(1);

    const copy = mockApi.findByName('Shared Tune (2)');
    expect(copy).toBeDefined();
    expect(copy!.revision).toBe(1);
    expect(copy!.data.doc.tracks).toHaveLength(2);

    await maddie.openProjectMenu();
    await expect(maddie.saveStatus).toContainText('Saved to cloud');
  });

  test('10. Offline/failure: aborted PUT shows Retry with local work intact, Retry recovers to Saved to cloud', async ({
    maddie,
    mockApi,
    page,
  }) => {
    const seeded = mockApi.seedProject(makeProject('Offline Song', { pitches: [60, 64] }), {
      id: 'cloud-offline-1',
      revision: 1,
    });
    await maddie.seedInitialStorage({ session: true });

    const downloadReq = mockApi.waitForNextRequest(
      (req) => req.method === 'GET' && req.path === `/projects/${seeded.id}` && req.status === 200,
    );
    await maddie.goto('/');
    await downloadReq;
    await expect(maddie.menuTrigger).toContainText('Offline Song');

    // Simulate network failure on PUT requests.
    mockApi.setAbortMethods(['PUT']);
    const abortedPut = mockApi.waitForNextRequest(
      (req) => req.method === 'PUT' && req.path === `/projects/${seeded.id}` && Boolean(req.aborted),
    );
    await maddie.addMidiTrack();
    await abortedPut;

    // Local work remains intact and menu shows sync failure with Retry.
    await expect(page.getByRole('tab', { name: 'Track 2' })).toBeVisible();
    await maddie.openProjectMenu();
    await expect(maddie.saveStatus).toContainText(/Cloud sync failed|Offline/);
    const retryBtn = maddie.saveStatus.getByRole('button', { name: 'Retry' });
    await expect(retryBtn).toBeVisible();

    // Restore network and retry.
    mockApi.setAbortMethods([]);
    const retryPut = mockApi.waitForNextRequest(
      (req) => req.method === 'PUT' && req.path === `/projects/${seeded.id}` && req.status === 200,
    );
    await retryBtn.click();
    await retryPut;

    await expect(maddie.saveStatus).toContainText('Saved to cloud');
    expect(mockApi.getProject(seeded.id)!.data.doc.tracks).toHaveLength(2);
  });

  test('11. Session expired: 401 clears session, prompts to sign in again, keeps local projects untouched', async ({
    maddie,
    mockApi,
  }) => {
    const localProject = makeProject('Preserved Song', { pitches: [60, 67] });
    await maddie.seedInitialStorage({
      session: true,
      localProjects: [{ id: 'local-keep-1', file: localProject }],
    });
    mockApi.setForceUnauthorized(true);

    const unauthorizedReq = mockApi.waitForNextRequest(
      (req) => req.method === 'GET' && req.path === '/me' && req.status === 401,
    );
    await maddie.goto('/');
    await unauthorizedReq;

    await expect.poll(() => maddie.readLocalStorage(SESSION_STORAGE_KEY)).toBeNull();
    await expect(maddie.menuTrigger).toContainText('Preserved Song');

    await maddie.openProjectMenu();
    await expect(maddie.saveStatus).toContainText('Session expired');
    await expect(maddie.projectMenu.getByRole('button', { name: /Sign in with Google/ })).toBeVisible();
    await expect(
      maddie.projectMenu.getByText('Your session expired. Sign in again to resume cloud sync.'),
    ).toBeVisible();

    // Local project storage remains untouched.
    const rawShelf = await maddie.readLocalStorage(PROJECT_STORAGE_KEY);
    expect(rawShelf).not.toBeNull();
    const shelf = JSON.parse(rawShelf!) as { projects: { id: string; file: { name: string } }[] };
    expect(shelf.projects.some((p) => p.id === 'local-keep-1' && p.file.name === 'Preserved Song')).toBe(true);
  });

  test('12. Sign out: returns to signed-out state, keeps local projects, edits make zero API requests', async ({
    maddie,
    mockApi,
    page,
  }) => {
    const seeded = mockApi.seedProject(makeProject('Stay On Device', { pitches: [62, 65, 69] }), {
      id: 'cloud-signout-1',
      revision: 1,
    });
    await maddie.seedInitialStorage({ session: true });

    const downloadReq = mockApi.waitForNextRequest(
      (req) => req.method === 'GET' && req.path === `/projects/${seeded.id}` && req.status === 200,
    );
    await maddie.goto('/');
    await downloadReq;
    await expect(maddie.menuTrigger).toContainText('Stay On Device');

    await maddie.openProjectMenu();
    await maddie.projectMenu.getByRole('button', { name: /Sign out/ }).click();

    await expect.poll(() => maddie.readLocalStorage(SESSION_STORAGE_KEY)).toBeNull();
    mockApi.resetRequests();

    await maddie.openProjectMenu();
    await expect(maddie.saveStatus).toContainText('Saved in this browser');
    await expect(maddie.projectMenu.getByRole('button', { name: /Sign in with Google/ })).toBeVisible();
    await expect(maddie.projectMenu.getByText(DEFAULT_TEST_USER.email!)).toHaveCount(0);

    // Local project remains and can still be edited with zero API calls.
    await maddie.renameCurrentProject('Edited Signed Out');
    await maddie.addMidiTrack();
    await expect(page.getByRole('tab', { name: 'Track 2' })).toBeVisible();

    await page.reload();
    await expect(maddie.menuTrigger).toContainText('Edited Signed Out');
    await expect(page.getByRole('tab', { name: 'Track 2' })).toBeVisible();
    expect(mockApi.requests).toHaveLength(0);
  });
});

test('Two tabs on one project show each other’s edits and keep them all', async ({ maddie, page, context }) => {
  await maddie.goto('/');
  const second = new MaddiePage(await context.newPage());
  await second.goto('/');

  await maddie.addMidiTrack();
  await expect(second.page.getByRole('tab', { name: 'Track 2' })).toBeVisible();

  await second.addMidiTrack();
  await expect(page.getByRole('tab', { name: 'Track 3' })).toBeVisible();

  await page.close();
  await second.page.reload();
  await expect(second.page.getByRole('tab', { name: 'Track 3' })).toBeVisible();
  await second.openProjectMenu();
  await expect(second.menuTrigger).toContainText('Untitled Project');
  const shelf = JSON.parse((await second.readLocalStorage(PROJECT_STORAGE_KEY))!) as { projects: unknown[] };
  expect(shelf.projects).toHaveLength(1);
});
