import { createHash, createHmac, randomBytes } from 'node:crypto';
import { ProviderError } from '../core/protocol.js';

// Credential helpers for connections: OAuth with PKCE, OAuth device code, tokens printed
// by an installed command (gcloud, az, gh...) and AWS Signature Version 4.

export const base64url = (buffer) => Buffer.from(buffer).toString('base64url');
export function pkcePair() {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: base64url(createHash('sha256').update(verifier).digest()) };
}

function authError(message, code, providerId) { return new ProviderError(message, code, { providerId, failureCategory: 'authentication' }); }

async function postToken(fetchImpl, url, fields, format, providerId) {
  const body = format === 'json' ? JSON.stringify(fields) : new URLSearchParams(Object.entries(fields).filter(([, value]) => value != null && value !== '')).toString();
  const response = await fetchImpl(url, { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': format === 'json' ? 'application/json' : 'application/x-www-form-urlencoded' }, body });
  let value = null; try { value = await response.json(); } catch {}
  if (!response.ok && !value?.error) throw authError(`Sign-in failed with HTTP ${response.status}.`, 'CONNECTION_SIGN_IN_FAILED', providerId);
  return value ?? {};
}

export function tokenRecord(result, tokenField = 'access_token', now = Date.now()) {
  const token = result?.[tokenField];
  if (typeof token !== 'string' || !token) return null;
  const expires = Number(result.expires_in);
  return { access_token: token, ...(typeof result.refresh_token === 'string' ? { refresh_token: result.refresh_token } : {}), ...(Number.isFinite(expires) && expires > 0 ? { expires_at: now + expires * 1000 } : {}) };
}

export class OAuthFlows {
  constructor({ fetch: fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) { this.fetch = fetchImpl; this.now = now; this.pending = new Map(); }

  // Authorization code with PKCE. The state is also part of the callback path, because some
  // services (OpenRouter) return only the code to the exact callback URL they were given.
  start(connection, profileId, callbackBase) {
    const oauth = connection.oauth;
    const state = base64url(randomBytes(18)); const { verifier, challenge } = pkcePair();
    const redirectUri = `${callbackBase}/oauth/callback/${state}`;
    const url = new URL(oauth.authorize_url);
    url.searchParams.set(oauth.redirect_param ?? 'redirect_uri', redirectUri);
    url.searchParams.set('code_challenge', challenge); url.searchParams.set('code_challenge_method', 'S256');
    if (oauth.client_id) { url.searchParams.set('client_id', oauth.client_id); url.searchParams.set('response_type', 'code'); url.searchParams.set('state', state); }
    if (oauth.scope) url.searchParams.set('scope', oauth.scope);
    this.pending.set(state, { kind: 'pkce', connectionId: connection.id, profileId, verifier, redirectUri, createdAt: this.now(), status: 'pending' });
    this.prune();
    return { state, auth_url: url.href };
  }

  async complete(connection, state, code) {
    const entry = this.pending.get(state);
    if (!entry || entry.kind !== 'pkce' || entry.connectionId !== connection.id) throw authError('This sign-in link is unknown or expired. Start Connect again.', 'CONNECTION_SIGN_IN_EXPIRED', connection.id);
    if (typeof code !== 'string' || !code) { entry.status = 'failed'; throw authError('The service did not return a sign-in code.', 'CONNECTION_SIGN_IN_FAILED', connection.id); }
    const oauth = connection.oauth;
    const fields = oauth.token_format === 'json'
      ? { code, code_verifier: entry.verifier, code_challenge_method: 'S256' }
      : { grant_type: 'authorization_code', code, redirect_uri: entry.redirectUri, client_id: oauth.client_id, code_verifier: entry.verifier };
    const record = tokenRecord(await postToken(this.fetch, oauth.token_url, fields, oauth.token_format, connection.id), oauth.token_field, this.now());
    if (!record) { entry.status = 'failed'; throw authError('The service did not return a token.', 'CONNECTION_SIGN_IN_FAILED', connection.id); }
    entry.status = 'completed';
    return { profileId: entry.profileId, record };
  }

  // Device code (RFC 8628): the user types a short code on the service's page.
  async startDevice(connection, profileId) {
    const device = connection.device;
    const result = await postToken(this.fetch, device.device_url, { client_id: device.client_id, scope: device.scope }, 'form', connection.id);
    if (typeof result.device_code !== 'string' || typeof result.user_code !== 'string') throw authError('The service did not start a device sign-in.', 'CONNECTION_SIGN_IN_FAILED', connection.id);
    const state = base64url(randomBytes(18));
    this.pending.set(state, { kind: 'device', connectionId: connection.id, profileId, deviceCode: result.device_code, interval: Math.max(5, Number(result.interval) || 5) * 1000, nextPoll: this.now(), expiresAt: this.now() + (Number(result.expires_in) || 900) * 1000, createdAt: this.now(), status: 'pending' });
    this.prune();
    return { state, user_code: result.user_code, verification_uri: result.verification_uri_complete ?? result.verification_uri ?? result.verification_url };
  }

  async pollDevice(connection, profileId) {
    const entry = [...this.pending.values()].find((item) => item.kind === 'device' && item.connectionId === connection.id && item.profileId === profileId && item.status === 'pending');
    if (!entry) return { status: 'not-started' };
    if (this.now() > entry.expiresAt) { entry.status = 'failed'; return { status: 'expired' }; }
    if (this.now() < entry.nextPoll) return { status: 'pending' };
    entry.nextPoll = this.now() + entry.interval;
    const device = connection.device;
    const result = await postToken(this.fetch, device.token_url, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: entry.deviceCode, client_id: device.client_id }, 'form', connection.id);
    if (result.error === 'authorization_pending') return { status: 'pending' };
    if (result.error === 'slow_down') { entry.interval += 5000; return { status: 'pending' }; }
    const record = tokenRecord(result, 'access_token', this.now());
    if (!record) { entry.status = 'failed'; throw authError(`Sign-in was not completed (${String(result.error ?? 'no token').slice(0, 60)}).`, 'CONNECTION_SIGN_IN_FAILED', connection.id); }
    entry.status = 'completed';
    return { status: 'connected', record };
  }

  async refresh(connection, record) {
    const settings = connection.oauth ?? connection.device;
    if (!record.refresh_token || !settings?.token_url) return null;
    const result = await postToken(this.fetch, settings.token_url, { grant_type: 'refresh_token', refresh_token: record.refresh_token, client_id: settings.client_id }, 'form', connection.id);
    const next = tokenRecord(result, connection.oauth?.token_field ?? 'access_token', this.now());
    return next ? { refresh_token: record.refresh_token, ...next } : null;
  }

  status(connectionId, profileId) {
    const entries = [...this.pending.values()].filter((item) => item.connectionId === connectionId && item.profileId === profileId);
    return entries.at(-1)?.status ?? 'not-started';
  }

  prune() { const limit = this.now() - 15 * 60_000; for (const [state, entry] of this.pending) if (entry.createdAt < limit) this.pending.delete(state); }
}

// AWS Signature Version 4 for Bedrock with access keys.
const sha256hex = (value) => createHash('sha256').update(value).digest('hex');
const hmac = (key, value) => createHmac('sha256', key).update(value).digest();
const rfc3986 = (value) => encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

export function signAwsRequest({ method, url, headers = {}, body = '', credentials, region, service, date = new Date() }) {
  const target = new URL(url);
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const all = { ...Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), String(value).trim()])), host: target.host, 'x-amz-date': amzDate };
  if (credentials.session_token) all['x-amz-security-token'] = credentials.session_token;
  const names = Object.keys(all).sort();
  const canonicalUri = target.pathname.split('/').map((segment) => rfc3986(segment)).join('/') || '/';
  const canonicalQuery = [...target.searchParams.entries()].map(([key, value]) => [rfc3986(key), rfc3986(value)]).sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1)).map(([key, value]) => `${key}=${value}`).join('&');
  const canonical = [method, canonicalUri, canonicalQuery, names.map((name) => `${name}:${all[name]}\n`).join(''), names.join(';'), sha256hex(body)].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${credentials.secret_access_key}`, day), region), service), 'aws4_request');
  const signature = createHmac('sha256', key).update(stringToSign).digest('hex');
  const signed = { ...headers, 'x-amz-date': amzDate, ...(credentials.session_token ? { 'x-amz-security-token': credentials.session_token } : {}) };
  signed.Authorization = `AWS4-HMAC-SHA256 Credential=${credentials.access_key_id}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return signed;
}

export function parseAwsCredentials(value, providerId) {
  let parsed; try { parsed = typeof value === 'string' ? JSON.parse(value) : value; } catch { parsed = null; }
  const id = parsed?.access_key_id?.trim?.(); const secret = parsed?.secret_access_key?.trim?.(); const session = parsed?.session_token?.trim?.() || null;
  if (!id || !secret || /\s/.test(id) || /\s/.test(secret)) throw authError('Enter the AWS access key ID and secret access key.', 'CONNECTION_CREDENTIAL_INVALID', providerId);
  return { access_key_id: id, secret_access_key: secret, ...(session ? { session_token: session } : {}) };
}
