import { readFileSync } from 'node:fs';
import path from 'node:path';
import { resolveWithin } from './paths.js';
import { updateJsonAtomic } from './json-store.js';
import { AiRouterError } from './errors.js';
import { DIALECT_IDS } from '../providers/connections/dialects.js';

// Saved model connections (accounts/connections.json). Each one becomes a provider:
// kind "api" (an HTTP API in one of the dialects) or kind "cli" (a command-line agent).
// Only non-secret settings live here; keys and tokens stay in the per-profile vault.
export const CONNECTION_SCHEMA_VERSION = 1;
export const CONNECTION_KINDS = Object.freeze(['api', 'cli']);
export const CONNECTION_AUTH = Object.freeze(['none', 'api-key', 'oauth', 'device-code', 'command-token', 'aws-sigv4']);
export const CONNECTION_COSTS = Object.freeze(['LOCAL', 'FREE', 'SUBSCRIPTION_INCLUDED', 'METERED']);
export const CONNECTION_STRUCTURED_OUTPUT = Object.freeze(['json_schema', 'json_object', 'none']);
export const CLI_PROMPT_DELIVERY = Object.freeze(['stdin', 'file', 'argument']);
const STRENGTHS = ['basic', 'standard', 'strong'];
const SENSITIVE = /(password|secret|api.?key|credential|token|authorization|cookie)/i;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;

function invalid(message) { return new AiRouterError(message, 'INVALID_CONNECTION'); }
function text(value, label, max = 120) {
  if (typeof value !== 'string' || !value.trim()) throw invalid(`${label} is required.`);
  return value.trim().slice(0, max);
}
function optionalText(value, label, max = 200) { return value == null || value === '' ? null : text(value, label, max); }
function httpUrl(value, label) {
  let url;
  try { url = new URL(text(value, label, 500)); } catch (error) { if (error instanceof AiRouterError) throw error; throw invalid(`${label} is not a valid address.`); }
  if (!['http:', 'https:'].includes(url.protocol)) throw invalid(`${label} must start with http:// or https://.`);
  if (url.username || url.password) throw invalid(`${label} cannot contain a user name or password.`);
  return url;
}
function list(value, label, pattern, max = 100) {
  if (value == null || value === '') return [];
  if (!Array.isArray(value)) throw invalid(`${label} must be a list.`);
  return value.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, max).map((item) => {
    if (!pattern.test(item)) throw invalid(`${label} has an invalid entry: ${item.slice(0, 40)}`);
    return item;
  });
}
const MODEL_ID = /^[^\s]{1,160}$/;
const ARGUMENT = /^[^\r\n\0]{1,500}$/;
function executable(value) {
  const name = text(value, 'Executable', 300);
  if (/[\r\n\0"]/.test(name) || !(/^[A-Za-z0-9._-]+$/.test(name) || path.isAbsolute(name))) throw invalid('Executable must be a program name (for example gemini) or a full path.');
  return name;
}
function common(input, kind) {
  const id = text(input.id, 'Connection ID', 64);
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id)) throw invalid('Connection ID may use lowercase letters, numbers, dots, dashes and underscores.');
  const location = input.location === 'local' ? 'local' : 'cloud';
  if (!CONNECTION_COSTS.includes(input.cost)) throw invalid(`Cost must be one of: ${CONNECTION_COSTS.join(', ')}.`);
  if (location === 'cloud' && input.cost === 'LOCAL') throw invalid('A cloud connection cannot use the LOCAL cost.');
  const strength = input.strength_class ?? 'standard';
  if (!STRENGTHS.includes(strength)) throw invalid('Strength must be basic, standard or strong.');
  const manualModels = list(input.manual_models, 'Model list', MODEL_ID);
  return {
    id, kind, name: text(input.name, 'Name'), preset: typeof input.preset === 'string' ? input.preset.slice(0, 64) : 'custom',
    location, cost: input.cost, strength_class: strength, vision: input.vision === true ? true : input.vision === false ? false : null,
    ...(manualModels.length ? { manual_models: manualModels } : {})
  };
}

function validateApi(input, base) {
  if (!DIALECT_IDS.includes(input.dialect)) throw invalid(`API format must be one of: ${DIALECT_IDS.join(', ')}.`);
  const url = httpUrl(input.base_url, 'Base URL');
  if (url.search) throw invalid('Base URL cannot contain a query. Put keys in Connect.');
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
  if (!CONNECTION_AUTH.includes(input.auth)) throw invalid(`Authentication must be one of: ${CONNECTION_AUTH.join(', ')}.`);
  const structured = input.structured_output ?? 'none';
  if (!CONNECTION_STRUCTURED_OUTPUT.includes(structured)) throw invalid('Structured output must be json_schema, json_object or none.');
  const headers = {};
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    if (!HEADER_NAME.test(name) || typeof value !== 'string' || value.length > 200 || /[\r\n]/.test(value)) throw invalid(`Header '${name}' is invalid.`);
    if (SENSITIVE.test(name)) throw invalid(`Header '${name}' looks like a credential. Put keys in Connect, never in headers.`);
    headers[name] = value;
  }
  const relative = (value, label) => {
    const result = optionalText(value, label, 200); if (!result) return null;
    if (/^[a-z]+:/i.test(result) || result.startsWith('//')) throw invalid(`${label} must be relative to the base URL.`);
    if (new URL(result, url).origin !== url.origin) throw invalid(`${label} must stay on the same server as the base URL.`);
    return result;
  };
  const keyInfoPath = relative(input.key_info_path, 'Usage path');
  const modelsPath = relative(input.models_path, 'Models path');
  const keyHeader = optionalText(input.key_header, 'Key header', 64);
  if (keyHeader && !HEADER_NAME.test(keyHeader)) throw invalid('Key header must be a header name such as api-key.');
  const result = { ...base, dialect: input.dialect, base_url: url.href, auth: input.auth, structured_output: structured,
    ...(keyInfoPath ? { key_info_path: keyInfoPath } : {}), ...(modelsPath ? { models_path: modelsPath } : {}), ...(keyHeader ? { key_header: keyHeader } : {}),
    ...(Object.keys(headers).length ? { headers } : {}) };
  if (input.auth === 'oauth') {
    const oauth = input.oauth ?? {};
    const format = oauth.token_format === 'json' ? 'json' : 'form';
    result.oauth = { authorize_url: httpUrl(oauth.authorize_url, 'Sign-in URL').href, token_url: httpUrl(oauth.token_url, 'Token URL').href, token_format: format,
      token_field: optionalText(oauth.token_field, 'Token field', 40) ?? 'access_token', redirect_param: oauth.redirect_param === 'callback_url' ? 'callback_url' : 'redirect_uri',
      ...(optionalText(oauth.client_id, 'Client ID') ? { client_id: oauth.client_id.trim() } : {}), ...(optionalText(oauth.scope, 'Scope', 300) ? { scope: oauth.scope.trim() } : {}) };
    if (format === 'form' && !result.oauth.client_id) throw invalid('Standard OAuth needs a client ID. Register an app with the service and paste its client ID.');
  }
  if (input.auth === 'device-code') {
    const device = input.device ?? {};
    result.device = { device_url: httpUrl(device.device_url, 'Device sign-in URL').href, token_url: httpUrl(device.token_url, 'Token URL').href, client_id: text(device.client_id, 'Client ID'),
      ...(optionalText(device.scope, 'Scope', 300) ? { scope: device.scope.trim() } : {}) };
  }
  if (input.auth === 'command-token') {
    const command = input.token_command ?? {};
    const minutes = Number(command.cache_minutes ?? 30);
    result.token_command = { executable: executable(command.executable), args: list(command.args, 'Token command arguments', ARGUMENT, 30), cache_minutes: Number.isFinite(minutes) ? Math.min(Math.max(Math.round(minutes), 1), 720) : 30 };
  }
  if (input.auth === 'aws-sigv4' || input.dialect === 'bedrock') {
    const region = optionalText(input.aws_region, 'AWS region', 40) ?? url.hostname.match(/^bedrock(?:-runtime)?\.([a-z0-9-]+)\.amazonaws\.com$/)?.[1] ?? null;
    if (input.auth === 'aws-sigv4' && !region) throw invalid('AWS region is required (for example us-east-1).');
    if (region && !/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(region)) throw invalid('AWS region is invalid.');
    if (region) result.aws_region = region;
  }
  return result;
}

function validateCli(input, base) {
  const delivery = input.prompt_via ?? 'stdin';
  if (!CLI_PROMPT_DELIVERY.includes(delivery)) throw invalid('Prompt delivery must be stdin, file or argument.');
  const args = list(input.args, 'Arguments', ARGUMENT, 40);
  if (delivery === 'file' && !args.some((arg) => arg.includes('{prompt_file}'))) throw invalid('Add {prompt_file} to the arguments where the prompt file goes.');
  if (delivery === 'argument' && !args.some((arg) => arg.includes('{prompt}'))) throw invalid('Add {prompt} to the arguments where the prompt goes.');
  if (!base.manual_models?.length) throw invalid('Type at least one model name the command accepts (or "default").');
  const output = input.output === 'json' ? 'json' : 'text';
  const minutes = Number(input.timeout_minutes ?? 10);
  return { ...base, auth: 'cli-login', executable: executable(input.executable), args, prompt_via: delivery, output,
    ...(output === 'json' ? { output_field: text(input.output_field ?? 'response', 'Output field', 80) } : {}),
    timeout_minutes: Number.isFinite(minutes) ? Math.min(Math.max(Math.round(minutes), 1), 30) : 10,
    ...(optionalText(input.login_hint, 'Sign-in hint', 200) ? { login_hint: input.login_hint.trim() } : {}) };
}

export function validateConnection(input, { reservedIds = [] } = {}) {
  if (!input || typeof input !== 'object') throw invalid('Connection is required.');
  const kind = input.kind ?? 'api';
  if (!CONNECTION_KINDS.includes(kind)) throw invalid('Connection type must be api or cli.');
  const base = common(input, kind);
  if (reservedIds.includes(base.id)) throw invalid(`'${base.id}' is a built-in provider. Choose another connection ID.`);
  return kind === 'cli' ? validateCli(input, base) : validateApi(input, base);
}

export class ConnectionStore {
  constructor(dataRoot) { this.filePath = resolveWithin(path.resolve(dataRoot), 'accounts', 'connections.json'); }

  loadSync() {
    let state;
    try { state = JSON.parse(readFileSync(this.filePath, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw new AiRouterError('Saved connections file is corrupt.', 'CONNECTION_STORE_CORRUPT'); }
    return (state.connections ?? []).map((connection) => validateConnection(connection));
  }

  async save(connection, options = {}) {
    const valid = validateConnection(connection, options);
    let created = true;
    await updateJsonAtomic(this.filePath, { version: CONNECTION_SCHEMA_VERSION, connections: [] }, (state) => {
      const connections = (state.connections ?? []).filter((item) => { if (item.id === valid.id) { created = false; return false; } return true; });
      return { version: CONNECTION_SCHEMA_VERSION, connections: [...connections, valid] };
    });
    return { connection: valid, created };
  }

  async remove(id) {
    let removed = false;
    await updateJsonAtomic(this.filePath, { version: CONNECTION_SCHEMA_VERSION, connections: [] }, (state) => {
      const connections = (state.connections ?? []).filter((item) => { if (item.id === id) { removed = true; return false; } return true; });
      return { version: CONNECTION_SCHEMA_VERSION, connections };
    });
    if (!removed) throw new AiRouterError(`Unknown connection '${id}'.`, 'CONNECTION_NOT_FOUND');
    return { removed: true, id };
  }
}
