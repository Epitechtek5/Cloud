import { exchangeCode } from './exchange';
import { challengeS256, randomString } from './pkce';
import { AuthError, isFresh, type AuthProvider, type Session } from './types';

/**
 * sessionStorage-like: the `state` and PKCE verifier of a login in progress, and the session itself (#173), so
 * that a reload in the same tab keeps it until the JWT expires. Closing the tab clears it; nothing goes to
 * `localStorage`, a cookie or the URL.
 */
export interface KeyValueStore {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

export interface WebAuthDeps {
  clientId: string;
  apiBase: string;
  fetch: typeof fetch;
  storage: KeyValueStore;
  /** Current page URL (the redirect target; also where the OAuth callback lands). */
  href: string;
  /** Replaces the URL without reloading (strips ?code&state after the callback). */
  replaceUrl(url: string): void;
  redirect(url: string): void;
}

const K_STATE = 'oauth.state';
const K_VERIFIER = 'oauth.verifier';
const K_RETURN = 'oauth.return';
const K_SESSION = 'auth.session';
const OAUTH_PARAMS = ['code', 'state', 'error', 'error_description'];

/** Drops the OAuth parameters but keeps every other one verbatim (URLSearchParams would turn `?debug` into `?debug=`). */
const stripOAuth = (search: string): string => {
  const kept = search.replace(/^\?/, '').split('&').filter((p) => p && !OAUTH_PARAMS.includes(p.split('=')[0]!));
  return kept.length ? `?${kept.join('&')}` : '';
};
const AUTHORIZE = 'https://discord.com/oauth2/authorize';

/** A stored session, kept only if it has the shape of one (the storage is readable and writable by the page). */
function parseSession(raw: string | null): Session | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as Partial<Session> | null;
    if (
      typeof s?.token !== 'string' ||
      typeof s.expiresAt !== 'number' ||
      typeof s.user?.id !== 'string' ||
      typeof s.user.username !== 'string' ||
      (s.firebaseToken !== undefined && typeof s.firebaseToken !== 'string')
    )
      return null;
    return { user: { id: s.user.id, username: s.user.username }, token: s.token, expiresAt: s.expiresAt, firebaseToken: s.firebaseToken };
  } catch {
    return null;
  }
}

/** Authorization-code + PKCE flow, scope `identify` only. The session is kept in sessionStorage (this tab only). */
export class WebAuth implements AuthProvider {
  session: Session | null = null;

  constructor(private d: WebAuthDeps) {}

  private get redirectUri(): string {
    const u = new URL(this.d.href);
    return u.origin + u.pathname;
  }

  async login(): Promise<void> {
    const state = randomString();
    const verifier = randomString(48);
    this.d.storage.setItem(K_STATE, state);
    this.d.storage.setItem(K_VERIFIER, verifier);
    // The redirect_uri carries no query (it must match the registered URI), so remember where
    // the user was (?debug, deep links, #hash) and put it back after the callback.
    const here = new URL(this.d.href);
    this.d.storage.setItem(K_RETURN, stripOAuth(here.search) + here.hash);
    const q = new URLSearchParams({
      client_id: this.d.clientId,
      response_type: 'code',
      scope: 'identify',
      redirect_uri: this.redirectUri,
      state,
      code_challenge: await challengeS256(verifier),
      code_challenge_method: 'S256',
    });
    this.d.redirect(`${AUTHORIZE}?${q}`);
  }

  async restore(): Promise<Session | null> {
    const url = new URL(this.d.href);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (url.searchParams.has('error')) {
      // state and verifier are single-use: drop them even when the login was refused.
      this.d.storage.removeItem(K_STATE);
      this.d.storage.removeItem(K_VERIFIER);
      this.clearCallback(url);
      throw new AuthError('Discord login was cancelled.', 'login_required');
    }
    if (!code) {
      if (isFresh(this.session)) return this.session;
      // A reload in the same tab: the session survives until the JWT expires.
      const stored = parseSession(this.d.storage.getItem(K_SESSION));
      if (isFresh(stored)) return (this.session = stored);
      this.d.storage.removeItem(K_SESSION);
      return null;
    }

    const expected = this.d.storage.getItem(K_STATE);
    const verifier = this.d.storage.getItem(K_VERIFIER);
    this.d.storage.removeItem(K_STATE);
    this.d.storage.removeItem(K_VERIFIER);
    this.clearCallback(url);
    // Reject callbacks we did not initiate (CSRF / login injection).
    if (!expected || !state || state !== expected || !verifier) {
      throw new AuthError('Login state mismatch, please try again.', 'state_mismatch');
    }
    const { session } = await exchangeCode(this.d.fetch, this.d.apiBase, { code, redirectUri: this.redirectUri, codeVerifier: verifier });
    this.session = session;
    try {
      this.d.storage.setItem(K_SESSION, JSON.stringify(session));
    } catch {
      // Storage full or disabled: the session still works in memory, a reload asks for a new login.
    }
    return session;
  }

  async token(): Promise<string> {
    if (!isFresh(this.session)) {
      this.d.storage.removeItem(K_SESSION);
      throw new AuthError('Session expired, please log in again.', 'login_required');
    }
    return this.session.token;
  }

  logout(): void {
    this.session = null;
    this.d.storage.removeItem(K_SESSION);
  }

  private clearCallback(url: URL): void {
    const saved = this.d.storage.getItem(K_RETURN);
    this.d.storage.removeItem(K_RETURN);
    // Only a query/fragment is ever restored (same-origin history.replaceState).
    const rest = saved !== null && /^[?#]|^$/.test(saved) ? saved : stripOAuth(url.search) + url.hash;
    this.d.replaceUrl(url.pathname + rest);
  }
}
