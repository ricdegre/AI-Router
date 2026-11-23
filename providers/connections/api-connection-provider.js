import { randomUUID } from 'node:crypto';
import { ProviderAdapter, ProviderError, safeProviderError } from '../core/protocol.js';
import { createModelDescriptor } from '../core/model-descriptor.js';
import { parseStructuredResponse, STRUCTURED_RESPONSE_JSON_SCHEMA } from '../core/structured-response.js';
import { resolveProviderTimeout, validateProviderTimeouts } from '../../core/provider-timeout-policy.js';
import { readVerifiedImage } from '../core/image-payload.js';
import { CliWorker } from '../core/cli-worker.js';
import { DIALECTS } from './dialects.js';
import { OAuthFlows, parseAwsCredentials, signAwsRequest } from './auth.js';

// One provider per saved API connection (accounts/connections.json). The connection's
// fields, edited in the dashboard, decide the dialect, address, sign-in method and cost;
// there is no per-service code.
export const CONNECTION_SECRET_NAME = 'api-key';
export const OAUTH_SECRET_NAME = 'oauth-token';
export const AWS_SECRET_NAME = 'aws-credentials';

function price(value) { const number = Number(value); return Number.isFinite(number) ? number : null; }
function normalizeCredential(value) {
  if (typeof value !== 'string') throw new ProviderError('An API key is required for this connection.', 'CONNECTION_CREDENTIAL_REQUIRED', { failureCategory: 'authentication' });
  const credential = value.trim().replace(/^Bearer\s+/i, '').trim();
  if (!credential || /\s/.test(credential)) throw new ProviderError('The API key format is invalid.', 'CONNECTION_CREDENTIAL_INVALID', { failureCategory: 'authentication' });
  return credential;
}

export function connectionChannels(connection) {
  const id = connection.id;
  if (connection.cost === 'LOCAL') return [{ id: `${id}-local`, name: `${connection.name} (local)`, cost_category: 'LOCAL', metered: false }];
  if (connection.cost === 'FREE') return [{ id: `${id}-free`, name: `${connection.name} (free)`, cost_category: 'FREE', metered: false }];
  if (connection.cost === 'SUBSCRIPTION_INCLUDED') return [{ id: `${id}-subscription`, name: `${connection.name} (plan)`, cost_category: 'SUBSCRIPTION_INCLUDED', metered: false }];
  return [
    { id: `${id}-free`, name: `${connection.name} (free models)`, cost_category: 'FREE', metered: false },
    { id: `${id}-metered`, name: `${connection.name} (pay per use)`, cost_category: 'METERED_LOW', metered: true }
  ];
}

export function connectionDescriptor(connection, extraCapabilities = []) {
  const local = connection.location === 'local';
  return {
    id: connection.id, name: connection.name, type: local ? 'local' : 'cloud', strength_class: connection.strength_class ?? 'standard',
    capabilities: ['chat', 'coding', 'long_context', ...(connection.vision === false ? [] : ['vision']), ...(local ? ['local'] : []),
      ...(connection.cost === 'METERED' ? ['metered_api'] : []), ...(connection.cost === 'SUBSCRIPTION_INCLUDED' ? ['subscription'] : []), ...extraCapabilities],
    authentication_modes: [connection.auth],
    execution_channels: connectionChannels(connection).map((channel) => ({ ...channel, input_modalities: connection.vision === false ? ['text'] : ['text', 'image'] })),
    inference_controls: [], connection: { ...connection }
  };
}

export function manualModelFacts(id) {
  return { id, display_name: id, family: null, context_size: null, tool_support: null, structured_output_support: null, reasoning_support: null, vision: null, embedding: false, pricing: null };
}

export function describeConnectionModel(connection, providerDescriptor, facts) {
  const channels = providerDescriptor.execution_channels;
  let free = ['LOCAL', 'FREE'].includes(connection.cost);
  let channel = channels[0].id;
  if (connection.cost === 'METERED') {
    const values = Object.values(facts.pricing ?? {}).map(price);
    free = values.length > 0 && values.every((value) => value === 0);
    channel = free ? channels[0].id : channels[1].id;
  }
  const vision = connection.vision === false ? false : connection.vision === true ? true : facts.vision;
  const descriptor = createModelDescriptor({ providerId: providerDescriptor.id, modelId: facts.id, discovered: {
    display_name: facts.display_name, family: facts.family, local: connection.location === 'local', context_size: facts.context_size,
    tool_support: facts.tool_support, structured_output_support: facts.structured_output_support, vision, embedding: facts.embedding,
    coding_suitability: null, reasoning_support: facts.reasoning_support, loaded: null, parameter_size: null, execution_channel: channel
  }, heuristics: { coding_suitability: /code|coder|devstral|codestral/i.test(`${facts.id} ${facts.display_name ?? ''}`) ? 'likely' : 'unknown' } });
  const pricing = facts.pricing ? { prompt: price(facts.pricing.prompt), completion: price(facts.pricing.completion) } : null;
  return { ...descriptor, is_free: free, pricing, cost_category: free ? (connection.cost === 'LOCAL' ? 'LOCAL' : 'FREE') : connection.cost, provider_default_supported: false };
}

export class ApiConnectionProvider extends ProviderAdapter {
  constructor(connection, options = {}) {
    super(connectionDescriptor(connection));
    this.connection = connection;
    this.dialect = DIALECTS[connection.dialect];
    this.baseUrl = new URL(connection.base_url);
    this.fetch = options.fetch ?? globalThis.fetch;
    this.secretStore = options.secretStore;
    this.oauth = options.oauthFlows ?? new OAuthFlows({ fetch: this.fetch });
    this.timeoutPolicy = validateProviderTimeouts(options.timeoutPolicy ?? {});
    this.tokenWorker = options.tokenWorker ?? (connection.auth === 'command-token' ? new CliWorker({ providerId: connection.id, executable: connection.token_command.executable, dataRoot: options.dataRoot ?? '.' }) : null);
    this.tokenCache = null;
    this.now = options.now ?? (() => Date.now());
  }

  imageTransport() { return { implemented: this.connection.vision !== false, mechanism: `${this.connection.dialect}-inline-image` }; }

  profileRequired() { return ['api-key', 'oauth', 'device-code', 'aws-sigv4'].includes(this.connection.auth); }

  missing(profileId) {
    if (!profileId) throw new ProviderError('Connect a profile before using this connection.', 'PROFILE_CREDENTIAL_MISSING', { providerId: this.descriptor.id, failureCategory: 'authentication' });
  }

  async commandToken() {
    if (this.tokenCache && this.tokenCache.expiresAt > this.now()) return this.tokenCache.value;
    const command = this.connection.token_command;
    const result = await this.tokenWorker.run('shared', command.args, { purpose: 'token', timeoutMs: 30_000 });
    const token = String(result.stdout ?? '').trim().split(/\r?\n/)[0]?.trim();
    if (!token || /\s/.test(token)) throw new ProviderError(`${command.executable} did not print a token. Sign in to it first in a terminal.`, 'CONNECTION_TOKEN_COMMAND_FAILED', { providerId: this.descriptor.id, failureCategory: 'authentication' });
    this.tokenCache = { value: token, expiresAt: this.now() + command.cache_minutes * 60_000 };
    return token;
  }

  async oauthToken(profileId) {
    this.missing(profileId);
    let record = JSON.parse(await this.secretStore.get(profileId, OAUTH_SECRET_NAME));
    if (record.expires_at && record.expires_at - 60_000 < this.now()) {
      const next = await this.oauth.refresh(this.connection, record);
      if (!next) throw new ProviderError('The sign-in expired. Click Reconnect on the profile.', 'CONNECTION_SIGN_IN_EXPIRED', { providerId: this.descriptor.id, failureCategory: 'authentication' });
      record = next; await this.secretStore.set(profileId, OAUTH_SECRET_NAME, JSON.stringify(record));
    }
    return record.access_token;
  }

  // Returns the headers that prove identity for one request. `credential` is a key or AWS
  // credential being validated during Connect, before it is stored.
  async authenticate({ profileId, credential, method, url, headers, body }) {
    const auth = this.connection.auth;
    const asHeader = (token, fallback) => (this.connection.key_header ? { [this.connection.key_header]: token } : fallback);
    if (auth === 'none') return headers;
    if (auth === 'api-key') {
      if (credential == null) this.missing(profileId);
      const key = normalizeCredential(credential ?? await this.secretStore.get(profileId, CONNECTION_SECRET_NAME));
      return { ...headers, ...asHeader(key, this.dialect.authHeaders(key)) };
    }
    if (auth === 'aws-sigv4') {
      if (credential == null) this.missing(profileId);
      const credentials = parseAwsCredentials(credential ?? await this.secretStore.get(profileId, AWS_SECRET_NAME), this.descriptor.id);
      return signAwsRequest({ method, url, headers, body: body ?? '', credentials, region: this.connection.aws_region, service: this.dialect.signingService ?? 'bedrock' });
    }
    const token = auth === 'command-token' ? await this.commandToken() : await this.oauthToken(profileId);
    return { ...headers, ...asHeader(token, { Authorization: `Bearer ${token}` }) };
  }

  async request(pathname, { profile_id, credential, method = 'GET', body, timeout_ms, operation = 'connection_test' } = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeout_ms ?? resolveProviderTimeout(operation, { provider: this.timeoutPolicy }));
    const providerId = this.descriptor.id;
    try {
      const url = new URL(pathname, this.baseUrl);
      const payload = body ? JSON.stringify(body) : undefined;
      const base = { ...(this.connection.headers ?? {}), ...(this.connection.auth === 'none' ? this.dialect.authHeaders(null) : {}), ...(payload ? { 'Content-Type': 'application/json' } : {}) };
      const headers = await this.authenticate({ profileId: profile_id, credential, method, url: url.href, headers: base, body: payload });
      const response = await this.fetch(url, { method, signal: controller.signal, headers, body: payload });
      if (!response.ok) {
        const status = response.status;
        const code = status === 401 ? 'CONNECTION_AUTH_FAILED' : status === 403 ? 'CONNECTION_FORBIDDEN' : status === 402 ? 'CONNECTION_CREDITS_REQUIRED' : status === 429 ? 'CONNECTION_RATE_LIMITED' : status >= 500 ? 'CONNECTION_UNAVAILABLE' : 'CONNECTION_REQUEST_FAILED';
        const failureCategory = status === 401 || status === 403 ? 'authentication' : status === 429 ? 'rate_limited' : status >= 500 ? 'provider_unavailable' : 'execution_failure';
        const retryable = status === 429 || status >= 500;
        if (status === 401 && this.connection.auth === 'command-token') this.tokenCache = null;
        throw new ProviderError(`${this.connection.name} returned HTTP ${status}.`, code, { providerId, retryable, failureCategory, details: { provider_id: providerId, http_status: status, category: failureCategory, retryable } });
      }
      try { return await response.json(); }
      catch (error) { throw new SyntaxError(`Connection JSON parse failed: ${error?.name ?? 'error'}`); }
    } catch (error) { throw safeProviderError(error, providerId); }
    finally { clearTimeout(timeout); }
  }

  modelDescriptor(facts) { return describeConnectionModel(this.connection, this.descriptor, facts); }

  modelsPath() {
    if (this.connection.models_path) return this.connection.models_path;
    return typeof this.dialect.modelsPath === 'function' ? this.dialect.modelsPath(this.baseUrl) : this.dialect.modelsPath;
  }

  // Raw model facts: from the connection's typed list, or discovered from the service.
  async listModels(options = {}) {
    if (this.connection.manual_models?.length) {
      if (options.verify) await this.authenticate({ profileId: options.profile_id, credential: options.credential, method: 'GET', url: this.baseUrl.href, headers: {}, body: '' });
      return this.connection.manual_models.map(manualModelFacts);
    }
    const result = await this.request(this.modelsPath(), options);
    const list = this.dialect.modelList(result);
    if (!list) throw new ProviderError(`${this.connection.name} returned malformed model metadata.`, 'PROVIDER_MALFORMED_RESPONSE', { providerId: this.descriptor.id, retryable: false, failureCategory: 'malformed_output' });
    return list.map((model) => this.dialect.modelFacts(model));
  }

  async discoverModels(options = {}) { return (await this.listModels(options)).map((facts) => this.modelDescriptor(facts)); }

  async connect({ profile_id, credential, callback_base }) {
    const auth = this.connection.auth;
    if (auth === 'none' || auth === 'command-token') {
      const models = await this.listModels({ profile_id, verify: true, operation: 'connection_test' });
      return { status: 'connected', model_count: models.length };
    }
    if (auth === 'oauth') {
      if (!callback_base) throw new ProviderError('The control panel address is needed to finish sign-in.', 'CONNECTION_CALLBACK_UNAVAILABLE', { providerId: this.descriptor.id });
      const started = this.oauth.start(this.connection, profile_id, callback_base);
      return { status: 'auth-pending', auth_url: started.auth_url, user_action: `Continue in the ${this.connection.name} page, then come back here.` };
    }
    if (auth === 'device-code') {
      const started = await this.oauth.startDevice(this.connection, profile_id);
      return { status: 'auth-pending', user_code: started.user_code, verification_uri: started.verification_uri, user_action: `Open the page and enter the code ${started.user_code}.` };
    }
    if (auth === 'aws-sigv4') {
      const credentials = parseAwsCredentials(credential, this.descriptor.id);
      const models = await this.listModels({ profile_id, credential: JSON.stringify(credentials), verify: true });
      await this.secretStore.set(profile_id, AWS_SECRET_NAME, JSON.stringify(credentials));
      return { status: 'connected', model_count: models.length, key_validated: !this.connection.manual_models?.length };
    }
    const normalized = normalizeCredential(credential);
    if (this.connection.key_info_path) await this.request(this.connection.key_info_path, { credential: normalized, profile_id });
    const models = await this.listModels({ credential: normalized, profile_id, verify: true });
    await this.secretStore.set(profile_id, CONNECTION_SECRET_NAME, normalized);
    return { status: 'connected', model_count: models.length, key_validated: !this.connection.manual_models?.length };
  }

  // Called by the control panel's /oauth/callback page.
  async completeOAuth(state, code) {
    const { profileId, record } = await this.oauth.complete(this.connection, state, code);
    await this.secretStore.set(profileId, OAUTH_SECRET_NAME, JSON.stringify(record));
    return { profile_id: profileId };
  }

  async connectionStatus({ profile_id }) {
    if (this.connection.auth === 'device-code') {
      const polled = await this.oauth.pollDevice(this.connection, profile_id);
      if (polled.status === 'expired') throw new ProviderError('The code expired. Click Connect again.', 'CONNECTION_SIGN_IN_EXPIRED', { providerId: this.descriptor.id, failureCategory: 'authentication' });
      if (polled.status !== 'connected') return { status: 'auth-pending' };
      await this.secretStore.set(profile_id, OAUTH_SECRET_NAME, JSON.stringify(polled.record));
    } else if (this.connection.auth === 'oauth') {
      const status = this.oauth.status(this.connection.id, profile_id);
      if (status === 'failed') throw new ProviderError('Sign-in did not finish. Click Connect again.', 'CONNECTION_SIGN_IN_FAILED', { providerId: this.descriptor.id, failureCategory: 'authentication' });
      if (status !== 'completed') return { status: 'auth-pending' };
    } else return { status: 'connected' };
    const models = await this.listModels({ profile_id });
    return { status: 'connected', model_count: models.length };
  }

  async disconnect({ profile_id }) {
    for (const name of [CONNECTION_SECRET_NAME, OAUTH_SECRET_NAME, AWS_SECRET_NAME]) await this.secretStore?.remove(profile_id, name).catch(() => {});
    this.tokenCache = null;
    return { status: 'disconnected' };
  }

  async health(options = {}) {
    if (this.profileRequired() && !options.profile_id) return { status: 'unknown', reachable: null, reason: 'profile-required' };
    try { const models = await this.listModels({ profile_id: options.profile_id, timeout_ms: options.timeout_ms, verify: true }); return { status: 'healthy', reachable: true, model_count: models.length }; }
    catch (error) { return { status: 'unavailable', reachable: false, error_code: error.code }; }
  }

  async keyInfo(profileId) {
    if (!this.connection.key_info_path) return null;
    const result = await this.request(this.connection.key_info_path, { profile_id: profileId });
    return result?.data ?? result ?? {};
  }

  async usage({ profile_id } = {}) {
    const data = await this.keyInfo(profile_id); if (!data) return { available: false };
    const values = Object.fromEntries(Object.entries(data).filter(([field, value]) => /usage/.test(field) && Number.isFinite(value)));
    return { available: Object.keys(values).length > 0, ...values };
  }

  async limits({ profile_id } = {}) {
    const data = await this.keyInfo(profile_id); if (!data) return { available: false };
    const values = Object.fromEntries(Object.entries(data).filter(([field, value]) => /limit|expires|free/.test(field) && value !== null && value !== undefined));
    return { available: Object.keys(values).length > 0, ...values };
  }

  async assertFreeChannel(profileId, modelId, channelId) {
    if (this.connection.cost !== 'METERED' || channelId !== this.descriptor.execution_channels[0].id) return;
    const model = (await this.discoverModels({ profile_id: profileId })).find((item) => item.model_id === modelId);
    if (!model?.is_free) throw new ProviderError('The selected model is not currently verified free.', 'CONNECTION_FREE_MODEL_UNAVAILABLE', { providerId: this.descriptor.id, failureCategory: 'execution_failure' });
  }

  async chat({ profile_id, model, messages, max_tokens, schema, timeout_ms, operation }) {
    const { path, body } = this.dialect.chatRequest({ model, messages, maxTokens: max_tokens, schema, structuredOutput: this.connection.structured_output ?? 'none' });
    const result = await this.request(path, { profile_id, method: 'POST', body, timeout_ms, operation });
    return this.dialect.chatResponse(result, model);
  }

  async testChat({ profile_id, model, message, max_output_tokens, timeout_ms, inference }) {
    await this.assertFreeChannel(profile_id, model, inference?.execution_channel);
    const started = performance.now();
    const result = await this.chat({ profile_id, model, messages: [{ role: 'user', content: message }], max_tokens: max_output_tokens, timeout_ms, operation: 'test_chat' });
    return { status: 'connected', response: result.output, model: result.model, latency_ms: Math.round(performance.now() - started), usage_delta: result.usage };
  }

  async execute(request) {
    const profileId = request.profile_id ?? request.profile?.profile_id;
    await this.assertFreeChannel(profileId, request.model, request.inference?.execution_channel);
    const prompt = request.structured_prompt ?? request.prompt ?? request.objective ?? '';
    let messages = request.messages ?? [{ role: 'user', content: prompt }];
    if (request.attachments?.length) {
      const content = [this.dialect.textPart(prompt)];
      for (const attachment of request.attachments) content.push(this.dialect.imagePart(attachment.mime_type, (await readVerifiedImage(attachment, this.descriptor.id)).toString('base64')));
      messages = [{ role: 'user', content }];
    }
    const result = await this.chat({ profile_id: profileId, model: request.model, messages, schema: request.format, timeout_ms: request.timeout_ms, operation: 'inference' });
    return { request_id: request.request_id ?? randomUUID(), status: 'completed', model: result.model, output: result.output, done: true, metrics: result.usage };
  }

  async executeStructured(request) {
    const raw = await this.execute({ ...request, format: request.format ?? STRUCTURED_RESPONSE_JSON_SCHEMA });
    const parsed = parseStructuredResponse(raw.output, { allowTextFallback: request.allow_text_fallback ?? false });
    return { ...raw, structured: parsed.response, structured_valid: parsed.valid };
  }
}
