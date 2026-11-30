import { describe, expect, it, vi } from 'vitest';
import { WebAuth, type KeyValueStore } from './web';

const memStore = (): KeyValueStore & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
};
const ok = { token: 'jwt', expiresIn: 600, user: { id: '42', username: 'alice' } };

function make(href: string, storage = memStore()) {
  const fetchFn = vi.fn(async () => new Response(JSON.stringify(ok), { status: 200 }));
  const redirect = vi.fn();
  const replaceUrl = vi.fn();
  const auth = new WebAuth({ clientId: 'CID', apiBase: 'https://gw', fetch: fetchFn, storage, href, replaceUrl, redirect });
  return { auth, fetchFn, redirect, replaceUrl, storage };
}

describe('WebAuth', () => {
  it('login redirects to Discord with identify scope, state and a PKCE challenge', async () => {
    const { auth, redirect, storage } = make('https://app.example/play?x=1');
    await auth.login();
    const url = new URL(redirect.mock.calls[0]![0] as string);
    expect(url.origin + url.pathname).toBe('https://discord.com/oauth2/authorize');
    expect(url.searchParams.get('client_id')).toBe('CID');
    expect(url.searchParams.get('scope')).toBe('identify');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example/play');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe(storage.getItem('oauth.state'));
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
  });

  it('restore without a code means logged out', async () => {
    const { auth } = make('https://app.example/');
    expect(await auth.restore()).toBeNull();
  });

  it('completes the callback, cleans the URL and keeps the session for this tab only', async () => {
    const storage = memStore();
    storage.setItem('oauth.state', 'S');
    storage.setItem('oauth.verifier', 'V');
    const { auth, fetchFn, replaceUrl } = make('https://app.example/play?code=abc&state=S&keep=1', storage);
    const s = await auth.restore();
    expect(s?.user.username).toBe('alice');
    const body = JSON.parse((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).toEqual({ code: 'abc', redirectUri: 'https://app.example/play', codeVerifier: 'V' });
    expect(replaceUrl).toHaveBeenCalledWith('/play?keep=1');
    expect([...storage.data.keys()]).toEqual(['auth.session']); // state + verifier are single-use
    expect(await auth.token()).toBe('jwt');
  });

  it('rejects a callback whose state we did not issue (CSRF)', async () => {
    const storage = memStore();
    storage.setItem('oauth.state', 'GOOD');
    storage.setItem('oauth.verifier', 'V');
    const { auth, fetchFn } = make('https://app.example/?code=abc&state=EVIL', storage);
    await expect(auth.restore()).rejects.toMatchObject({ kind: 'state_mismatch' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects a callback when no login was started', async () => {
    const { auth, fetchFn } = make('https://app.example/?code=abc&state=S');
    await expect(auth.restore()).rejects.toMatchObject({ kind: 'state_mismatch' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('reports a cancelled login and clears the single-use state so it cannot be replayed', async () => {
    const storage = memStore();
    storage.setItem('oauth.state', 'S');
    storage.setItem('oauth.verifier', 'V');
    storage.setItem('oauth.return', '?debug');
    const { auth } = make('https://app.example/?error=access_denied', storage);
    await expect(auth.restore()).rejects.toMatchObject({ kind: 'login_required' });
    expect(storage.data.size).toBe(0);
    // A callback forged with the old state must now be refused.
    const replay = make('https://app.example/?code=abc&state=S', storage);
    await expect(replay.auth.restore()).rejects.toMatchObject({ kind: 'state_mismatch' });
    expect(replay.fetchFn).not.toHaveBeenCalled();
  });

  it('keeps the original query and hash across the login round trip', async () => {
    const storage = memStore();
    const first = make('https://app.example/play?debug=1&frame=x#spot', storage);
    await first.auth.login();
    expect(storage.getItem('oauth.return')).toBe('?debug=1&frame=x#spot');
    const state = storage.getItem('oauth.state')!;
    const back = make(`https://app.example/play?code=abc&state=${state}`, storage);
    await back.auth.restore();
    expect(back.replaceUrl).toHaveBeenCalledWith('/play?debug=1&frame=x#spot');
    expect([...storage.data.keys()]).toEqual(['auth.session']); // nothing of the round trip is left
  });

  it('does not save OAuth parameters as the return location', async () => {
    const storage = memStore();
    const { auth } = make('https://app.example/play?code=old&state=old&debug', storage);
    await auth.login();
    expect(storage.getItem('oauth.return')).toBe('?debug');
  });

  it('login rejects (instead of hanging) when storage is unavailable', async () => {
    const storage = memStore();
    storage.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    const { auth, redirect } = make('https://app.example/', storage);
    await expect(auth.login()).rejects.toThrow('QuotaExceededError');
    expect(redirect).not.toHaveBeenCalled();
  });

  it('a reload in the same tab restores a fresh session without going back to Discord', async () => {
    const storage = memStore();
    storage.setItem('oauth.state', 'S');
    storage.setItem('oauth.verifier', 'V');
    await make('https://app.example/?code=abc&state=S', storage).auth.restore();
    const reloaded = make('https://app.example/', storage); // new page, same tab storage
    const s = await reloaded.auth.restore();
    expect(s?.user).toEqual({ id: '42', username: 'alice' });
    expect(await reloaded.auth.token()).toBe('jwt');
    expect(reloaded.fetchFn).not.toHaveBeenCalled();
    expect(reloaded.redirect).not.toHaveBeenCalled();
  });

  it('drops a stored session that has expired or does not have the shape of one', async () => {
    for (const raw of [
      JSON.stringify({ token: 't', expiresAt: Date.now() - 1, user: { id: '1', username: 'u' } }),
      JSON.stringify({ token: 't', expiresAt: Date.now() + 600_000, user: { id: 1 } }),
      JSON.stringify({ token: 't', expiresAt: Date.now() + 600_000, user: { id: '1', username: 'u' }, firebaseToken: 7 }),
      '{not json',
      'null',
    ]) {
      const storage = memStore();
      storage.setItem('auth.session', raw);
      const { auth } = make('https://app.example/', storage);
      expect(await auth.restore()).toBeNull();
      expect(storage.getItem('auth.session')).toBeNull();
    }
  });

  it('logout and an expired token() both clear the stored session', async () => {
    const storage = memStore();
    const fresh = { token: 't', expiresAt: Date.now() + 600_000, user: { id: '1', username: 'u' }, firebaseToken: 'fb' };
    storage.setItem('auth.session', JSON.stringify(fresh));
    const { auth } = make('https://app.example/', storage);
    expect(await auth.restore()).toEqual(fresh);
    auth.logout();
    expect(storage.getItem('auth.session')).toBeNull();

    storage.setItem('auth.session', JSON.stringify(fresh));
    await auth.restore();
    auth.session = { ...fresh, expiresAt: Date.now() + 10_000 }; // inside the safety margin
    await expect(auth.token()).rejects.toMatchObject({ kind: 'login_required' });
    expect(storage.getItem('auth.session')).toBeNull();
  });

  it('still logs in when the session cannot be stored', async () => {
    const storage = memStore();
    storage.setItem('oauth.state', 'S');
    storage.setItem('oauth.verifier', 'V');
    const set = storage.setItem;
    storage.setItem = (k, v) => (k === 'auth.session' ? (() => { throw new Error('QuotaExceededError'); })() : set(k, v));
    const { auth } = make('https://app.example/?code=abc&state=S', storage);
    expect((await auth.restore())?.user.username).toBe('alice');
    expect(await auth.token()).toBe('jwt');
  });

  it('token() requires a fresh session', async () => {
    const { auth } = make('https://app.example/');
    await expect(auth.token()).rejects.toMatchObject({ kind: 'login_required' });
    auth.session = { token: 't', expiresAt: Date.now() + 10_000, user: { id: '1', username: 'u' } }; // inside the safety margin
    await expect(auth.token()).rejects.toMatchObject({ kind: 'login_required' });
  });
});
