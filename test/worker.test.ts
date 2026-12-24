import { describe, expect, it } from 'vitest';
// @ts-expect-error The Worker is plain JavaScript.
import worker from '../worker/worker.js';

const API = 'https://api.test';
const HOME = 'https://tasteee-maddie.pages.dev/';
const env = { GOOGLE_CLIENT_ID: 'client', SESSION_SECRET: 'test-only-signing-value' };
const get = (path: string, headers?: Record<string, string>): Promise<Response> =>
  worker.fetch(new Request(API + path, { headers }), env);

const startSignIn = async (returnTo: string) => {
  const response = await get('/auth/google?return_to=' + encodeURIComponent(returnTo));
  return new URL(response.headers.get('Location')!).searchParams.get('state')!;
};
const cancel = (state: string) => get('/auth/callback?error=access_denied&state=' + encodeURIComponent(state));

describe('Maddie API sign-in', () => {
  it.each([
    'https://tasteee.github.io/maddie/',
    'https://abc123.tasteee-maddie.pages.dev/',
    'http://localhost:5173/',
  ])('sends a canceled sign-in back to %s', async (returnTo) => {
    const response = await cancel(await startSignIn(returnTo));
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(returnTo);
  });

  it.each([
    'https://maddie.pages.dev/',
    'https://anything.maddie.pages.dev/',
    'https://evil-tasteee-maddie.pages.dev/',
    'https://tasteee-maddie.pages.dev.example.com/',
    'http://abc123.tasteee-maddie.pages.dev/',
  ])('never returns to %s', async (returnTo) => {
    const response = await cancel(await startSignIn(returnTo));
    expect(response.headers.get('Location')).toBe(HOME);
    const { origin } = new URL(returnTo);
    expect((await get('/health', { Origin: origin })).headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('sends a canceled sign-in home when the state is missing or forged', async () => {
    expect((await get('/auth/callback?error=access_denied')).headers.get('Location')).toBe(HOME);
    expect((await cancel('a.b.c')).headers.get('Location')).toBe(HOME);
  });

  it('still rejects a code with a forged state', async () => {
    expect((await get('/auth/callback?code=x&state=a.b.c')).status).toBe(400);
  });
});
