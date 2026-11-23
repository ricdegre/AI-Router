import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ProviderAdapter, ProviderError } from '../core/protocol.js';
import { parseStructuredResponse } from '../core/structured-response.js';
import { CliWorker } from '../core/cli-worker.js';
import { connectionDescriptor, describeConnectionModel, manualModelFacts } from './api-connection-provider.js';

// A command-line agent (Gemini CLI, Qwen Code, Aider, or any other) saved as a connection.
// The agent signs in with its own login. It runs in an empty per-profile folder, never in
// the project, and AI Router reads only its printed answer: the answer is a proposal that
// the Action Mediator checks and applies, like any other model's.
const ARGUMENT_PROMPT_LIMIT = 7_000;

function readField(value, field) {
  return String(field).split('.').reduce((current, key) => (current == null ? current : current[key]), value);
}

export function parseCliOutput(stdout, connection) {
  const textOutput = String(stdout ?? '').trim();
  if (connection.output !== 'json') return textOutput;
  const lines = textOutput.split(/\r?\n/).filter((line) => line.trim().startsWith('{'));
  for (const candidate of [textOutput, ...lines.reverse()]) {
    try { const value = readField(JSON.parse(candidate), connection.output_field); if (typeof value === 'string') return value; } catch {}
  }
  throw new ProviderError(`${connection.name} did not print JSON with the field "${connection.output_field}".`, 'PROVIDER_MALFORMED_RESPONSE', { providerId: connection.id, failureCategory: 'malformed_output' });
}

// "{model}" is replaced by the model name. With the model "default", the argument that holds
// {model} and the flag right before it are left out, so the agent uses its own default.
export function cliArguments(connection, { model, prompt, promptFile }) {
  const args = [];
  for (let index = 0; index < connection.args.length; index += 1) {
    const arg = connection.args[index];
    if (model === 'default' && arg.includes('{model}')) { if (args.length && args.at(-1).startsWith('-') && connection.args[index - 1] === args.at(-1)) args.pop(); continue; }
    args.push(arg.replaceAll('{model}', model).replaceAll('{prompt_file}', promptFile ?? '').replaceAll('{prompt}', prompt ?? ''));
  }
  return args;
}

export class CliConnectionProvider extends ProviderAdapter {
  constructor(connection, options = {}) {
    super(connectionDescriptor({ ...connection, vision: false }));
    this.connection = connection;
    this.worker = options.worker ?? new CliWorker({ providerId: connection.id, executable: connection.executable, dataRoot: options.dataRoot ?? '.' });
    this.platform = options.platform ?? process.platform;
  }

  modelFacts() { return this.connection.manual_models.map(manualModelFacts); }
  async discoverModels() { return this.modelFacts().map((facts) => describeConnectionModel(this.connection, this.descriptor, facts)); }

  async health() {
    const diagnostics = await this.worker.diagnostics();
    return diagnostics.found ? { status: 'healthy', reachable: true, model_count: this.connection.manual_models.length } : { status: 'unavailable', reachable: false, error_code: 'PROVIDER_CLI_NOT_INSTALLED' };
  }

  async connect() {
    const health = await this.health();
    if (health.status !== 'healthy') throw new ProviderError(`${this.connection.executable} is not installed or not on PATH.`, 'PROVIDER_CLI_NOT_INSTALLED', { providerId: this.descriptor.id, failureCategory: 'provider_unavailable' });
    return { status: 'connected', model_count: this.connection.manual_models.length, ...(this.connection.login_hint ? { user_action: this.connection.login_hint } : {}) };
  }

  async disconnect() { return { status: 'disconnected' }; }

  async run(profileId, model, prompt, timeoutMs) {
    const delivery = this.connection.prompt_via;
    if (delivery === 'argument' && this.platform === 'win32' && prompt.length > ARGUMENT_PROMPT_LIMIT) {
      throw new ProviderError(`The prompt is too long to pass as an argument on Windows. Use stdin or a prompt file for ${this.connection.name}.`, 'CLI_PROMPT_TOO_LONG', { providerId: this.descriptor.id, failureCategory: 'context_too_large' });
    }
    let promptFile = null;
    if (delivery === 'file') {
      const folder = this.worker.workspace(profileId, 'agent'); await mkdir(folder, { recursive: true });
      promptFile = path.join(folder, `prompt-${randomUUID()}.txt`); await writeFile(promptFile, prompt, 'utf8');
    }
    const overall = timeoutMs ?? this.connection.timeout_minutes * 60_000;
    try {
      const result = await this.worker.runStreaming(profileId, cliArguments(this.connection, { model, prompt, promptFile }), {
        purpose: 'agent', ...(delivery === 'stdin' ? { stdin: prompt } : {}),
        timeouts: { startup_ms: 60_000, first_token_ms: overall, inactivity_ms: overall, overall_ms: overall }
      });
      return parseCliOutput(result.stdout, this.connection);
    } finally { if (promptFile) await rm(promptFile, { force: true }); }
  }

  async testChat({ profile_id, model, message, timeout_ms }) {
    const started = performance.now();
    const output = await this.run(profile_id ?? 'shared', model, message, timeout_ms ?? 120_000);
    return { status: 'connected', response: output, model, latency_ms: Math.round(performance.now() - started), usage_delta: null };
  }

  async execute(request) {
    const profileId = request.profile_id ?? request.profile?.profile_id ?? 'shared';
    const output = await this.run(profileId, request.model, request.structured_prompt ?? request.prompt ?? request.objective ?? '', request.timeout_ms);
    return { request_id: request.request_id ?? randomUUID(), status: 'completed', model: request.model, output, done: true, metrics: null };
  }

  async executeStructured(request) {
    const raw = await this.execute(request);
    const parsed = parseStructuredResponse(raw.output, { allowTextFallback: request.allow_text_fallback ?? false });
    return { ...raw, structured: parsed.response, structured_valid: parsed.valid };
  }
}
