import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir } from 'node:fs/promises';
import { SecretStore } from '../core/dpapi-vault.js';
import { ApiConnectionProvider, OAUTH_SECRET_NAME, AWS_SECRET_NAME, CONNECTION_SECRET_NAME } from '../providers/connections/api-connection-provider.js';
import { CliConnectionProvider, cliArguments, parseCliOutput } from '../providers/connections/cli-connection-provider.js';
import { OAuthFlows, signAwsRequest } from '../providers/connections/auth.js';
import { CONNECTION_PRESETS } from '../providers/connections/presets.js';
import { validateConnection } from '../core/connection-store.js';
import { launchCommand } from '../providers/core/cli-worker.js';
import { createRuntimeServices } from '../core/runtime-services.js';
import { ControlApi } from '../interfaces/control/control-api.js';
import { ControlSettingsStore } from '../core/control-settings-store.js';
import { temporaryDirectory } from './helpers.js';

class TestProtector {
  async protect(value) { return Buffer.from(`protected:${value}`).toString('base64'); }
  async unprotect(value) { return Buffer.from(value, 'base64').toString('utf8').replace(/^protected:/, ''); }
}
const preset = (id, overrides = {}) => validateConnection({ ...CONNECTION_PRESETS.find((item) => item.id === id), ...overrides });
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
async function vault(t, name) { return new SecretStore(await temporaryDirectory(t, name), { protector: new TestProtector() }); }

test('every preset, including sign-in, enterprise and command-line ones, is a valid connection', () => {
  const checked = CONNECTION_PRESETS.filter((item) => item.base_url || item.executable).map((item) => validateConnection(item));
  assert.ok(checked.some((item) => item.auth === 'oauth') && checked.some((item) => item.auth === 'command-token') && checked.some((item) => item.auth === 'aws-sigv4') && checked.some((item) => item.kind === 'cli'));
  assert.ok(CONNECTION_PRESETS.some((item) => item.auth === 'device-code'));
});

test('OpenRouter sign-in uses PKCE with the state in the callback path and stores the returned key', async (t) => {
  const secrets = await vault(t, 'oauth-openrouter-'); let exchange; const seen = [];
  const fetch = async (url, options) => {
    if (String(url) === 'https://openrouter.ai/api/v1/auth/keys') { exchange = JSON.parse(options.body); return json({ key: 'sk-or-from-oauth' }); }
    seen.push(options.headers.Authorization); return json({ data: [{ id: 'm:free', pricing: { prompt: '0', completion: '0' } }] });
  };
  const flows = new OAuthFlows({ fetch });
  const provider = new ApiConnectionProvider(preset('openrouter-signin'), { secretStore: secrets, fetch, oauthFlows: flows });
  await assert.rejects(() => provider.connect({ profile_id: 'or' }), { code: 'CONNECTION_CALLBACK_UNAVAILABLE' });
  const started = await provider.connect({ profile_id: 'or', callback_base: 'http://127.0.0.1:43127' });
  assert.equal(started.status, 'auth-pending');
  const url = new URL(started.auth_url); const callback = new URL(url.searchParams.get('callback_url'));
  assert.equal(url.origin + url.pathname, 'https://openrouter.ai/auth'); assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.match(callback.pathname, /^\/oauth\/callback\/[A-Za-z0-9_-]{16,}$/); assert.equal(url.searchParams.has('client_id'), false);
  assert.deepEqual(await provider.connectionStatus({ profile_id: 'or' }), { status: 'auth-pending' });
  const state = callback.pathname.split('/').at(-1);
  await provider.completeOAuth(state, 'code-123');
  assert.equal(exchange.code, 'code-123'); assert.equal(exchange.code_challenge_method, 'S256'); assert.ok(exchange.code_verifier.length >= 43);
  assert.equal(JSON.parse(await secrets.get('or', OAUTH_SECRET_NAME)).access_token, 'sk-or-from-oauth');
  assert.deepEqual(await provider.connectionStatus({ profile_id: 'or' }), { status: 'connected', model_count: 1 });
  assert.equal(seen.at(-1), 'Bearer sk-or-from-oauth');
  await assert.rejects(() => provider.completeOAuth(state + 'x', 'code'), { code: 'CONNECTION_SIGN_IN_EXPIRED' });
  await provider.disconnect({ profile_id: 'or' }); assert.equal(await secrets.has('or', OAUTH_SECRET_NAME), false);
});

test('standard OAuth sends client ID and state, and refreshes an expired token', async (t) => {
  const secrets = await vault(t, 'oauth-standard-'); let clock = 1_000_000; const tokenCalls = [];
  const fetch = async (url, options) => {
    if (String(url) === 'https://auth.example/token') { const body = new URLSearchParams(options.body); tokenCalls.push(Object.fromEntries(body)); return json(body.get('grant_type') === 'refresh_token' ? { access_token: 'second', expires_in: 3600 } : { access_token: 'first', refresh_token: 'refresh-1', expires_in: 120 }); }
    return json({ data: [{ id: 'model', authorization: options.headers.Authorization }] });
  };
  const connection = validateConnection({ id: 'example', name: 'Example', kind: 'api', dialect: 'openai', base_url: 'https://api.example/v1/', auth: 'oauth', location: 'cloud', cost: 'METERED', oauth: { authorize_url: 'https://auth.example/authorize', token_url: 'https://auth.example/token', client_id: 'client-1', scope: 'models' } });
  const flows = new OAuthFlows({ fetch, now: () => clock });
  const provider = new ApiConnectionProvider(connection, { secretStore: secrets, fetch, oauthFlows: flows, now: () => clock });
  const url = new URL((await provider.connect({ profile_id: 'pp', callback_base: 'http://127.0.0.1:1' })).auth_url);
  assert.equal(url.searchParams.get('client_id'), 'client-1'); assert.equal(url.searchParams.get('response_type'), 'code'); assert.equal(url.searchParams.get('scope'), 'models');
  await provider.completeOAuth(url.searchParams.get('state'), 'abc');
  assert.equal(tokenCalls[0].grant_type, 'authorization_code'); assert.equal(tokenCalls[0].redirect_uri, url.searchParams.get('redirect_uri'));
  clock += 10 * 60_000;
  await provider.discoverModels({ profile_id: 'pp' });
  assert.equal(tokenCalls[1].grant_type, 'refresh_token'); assert.equal(tokenCalls[1].refresh_token, 'refresh-1');
  assert.equal(JSON.parse(await secrets.get('pp', OAUTH_SECRET_NAME)).access_token, 'second');
  assert.throws(() => validateConnection({ ...connection, oauth: { ...connection.oauth, client_id: '' } }), /client ID/);
});

test('device code sign-in shows a code, waits while pending and stores the token', async (t) => {
  const secrets = await vault(t, 'oauth-device-'); let clock = 0; let polls = 0;
  const fetch = async (url) => {
    if (String(url).endsWith('/device')) return json({ device_code: 'dev-1', user_code: 'ABCD-1234', verification_uri: 'https://auth.example/activate', interval: 5, expires_in: 600 });
    if (String(url).endsWith('/token')) { polls += 1; return json(polls === 1 ? { error: 'authorization_pending' } : { access_token: 'device-token' }); }
    return json({ data: [{ id: 'model' }] });
  };
  const connection = validateConnection({ id: 'dev', name: 'Device', kind: 'api', dialect: 'openai', base_url: 'https://api.example/v1/', auth: 'device-code', location: 'cloud', cost: 'FREE', device: { device_url: 'https://auth.example/device', token_url: 'https://auth.example/token', client_id: 'client' } });
  const provider = new ApiConnectionProvider(connection, { secretStore: secrets, fetch, oauthFlows: new OAuthFlows({ fetch, now: () => clock }) });
  const started = await provider.connect({ profile_id: 'dd' });
  assert.equal(started.user_code, 'ABCD-1234'); assert.equal(started.verification_uri, 'https://auth.example/activate');
  assert.equal((await provider.connectionStatus({ profile_id: 'dd' })).status, 'auth-pending');
  assert.equal((await provider.connectionStatus({ profile_id: 'dd' })).status, 'auth-pending'); assert.equal(polls, 1, 'waits for the interval');
  clock += 6000;
  assert.deepEqual(await provider.connectionStatus({ profile_id: 'dd' }), { status: 'connected', model_count: 1 });
  assert.equal(JSON.parse(await secrets.get('dd', OAUTH_SECRET_NAME)).access_token, 'device-token');
});

test('a token printed by an installed tool is used as a bearer token and cached', async (t) => {
  const secrets = await vault(t, 'command-token-'); const runs = []; const headers = [];
  const tokenWorker = { run: async (profileId, args) => { runs.push(args); return { stdout: 'ya29.token-value\r\n' }; } };
  const provider = new ApiConnectionProvider(preset('vertex-gemini'), { secretStore: secrets, tokenWorker, fetch: async (url, options) => { headers.push(options.headers); return json({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] }); } });
  assert.deepEqual((await provider.connect({ profile_id: 'v' })), { status: 'connected', model_count: 1 });
  assert.deepEqual(runs, [['auth', 'print-access-token']]);
  await provider.testChat({ profile_id: 'v', model: 'gemini-2.5-flash', message: 'Hi', max_output_tokens: 8 });
  await provider.testChat({ profile_id: 'v', model: 'gemini-2.5-flash', message: 'Hi', max_output_tokens: 8 });
  assert.equal(runs.length, 1); assert.ok(headers.every((item) => item.Authorization === 'Bearer ya29.token-value' && !('x-goog-api-key' in item)));
  const silent = new ApiConnectionProvider(preset('vertex-gemini'), { secretStore: secrets, tokenWorker: { run: async () => ({ stdout: '' }) } });
  assert.equal((await silent.health({})).error_code, 'CONNECTION_TOKEN_COMMAND_FAILED');
});

test('Azure keys go in the api-key header and typed models need no discovery', async (t) => {
  const secrets = await vault(t, 'azure-'); let called = 0; let sent;
  const provider = new ApiConnectionProvider(preset('azure-openai', { base_url: 'https://contoso.openai.azure.com/openai/v1/', manual_models: ['gpt-prod'] }), { secretStore: secrets, fetch: async (url, options) => { called += 1; sent = options.headers; return json({ choices: [{ message: { content: 'ok' } }] }); } });
  assert.equal((await provider.connect({ profile_id: 'az', credential: 'azure-key' })).model_count, 1); assert.equal(called, 0);
  assert.deepEqual((await provider.discoverModels({ profile_id: 'az' })).map((model) => model.model_id), ['gpt-prod']);
  await provider.testChat({ profile_id: 'az', model: 'gpt-prod', message: 'Hi' });
  assert.equal(sent['api-key'], 'azure-key'); assert.equal('Authorization' in sent, false);
  assert.equal(await secrets.get('az', CONNECTION_SECRET_NAME), 'azure-key');
});

test('GitHub Models reads its catalog from a path next to the inference URL', async (t) => {
  const urls = [];
  const provider = new ApiConnectionProvider(preset('github-models'), { secretStore: await vault(t, 'github-'), tokenWorker: { run: async () => ({ stdout: 'gho_token' }) }, fetch: async (url) => { urls.push(String(url)); return json([{ id: 'openai/gpt-4.1', name: 'GPT-4.1' }]); } });
  const models = await provider.discoverModels({});
  assert.equal(urls[0], 'https://models.github.ai/catalog/models'); assert.equal(models[0].model_id, 'openai/gpt-4.1'); assert.equal(models[0].cost_category, 'FREE');
  assert.throws(() => validateConnection({ ...preset('github-models'), models_path: 'https://evil.example/models' }), /relative/);
  assert.throws(() => validateConnection({ ...preset('github-models'), models_path: '//evil.example/models' }), /relative/);
});

test('AWS signing matches the published test vector and Bedrock requests are signed', async (t) => {
  const vector = signAwsRequest({ method: 'GET', url: 'https://example.amazonaws.com/', credentials: { access_key_id: 'AKIDEXAMPLE', secret_access_key: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }, region: 'us-east-1', service: 'service', date: new Date('2015-08-30T12:36:00Z') });
  assert.match(vector.Authorization, /Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31$/);
  const secrets = await vault(t, 'bedrock-'); const calls = [];
  const provider = new ApiConnectionProvider(preset('bedrock-iam'), { secretStore: secrets, fetch: async (url, options) => {
    calls.push({ url: String(url), headers: options.headers, body: options.body && JSON.parse(options.body) });
    return String(url).includes('foundation-models') ? json({ modelSummaries: [{ modelId: 'amazon.nova-lite-v1:0', modelName: 'Nova Lite', providerName: 'Amazon', inputModalities: ['TEXT', 'IMAGE'], inferenceTypesSupported: ['ON_DEMAND'] }, { modelId: 'profile-only', inferenceTypesSupported: ['INFERENCE_PROFILE'] }] }) : json({ output: { message: { content: [{ text: 'hello' }] } }, usage: { inputTokens: 3 } });
  } });
  await assert.rejects(() => provider.connect({ profile_id: 'aws', credential: '{"access_key_id":"AKID"}' }), { code: 'CONNECTION_CREDENTIAL_INVALID' });
  assert.equal((await provider.connect({ profile_id: 'aws', credential: JSON.stringify({ access_key_id: 'AKIDTEST', secret_access_key: 'secret/value' }) })).model_count, 1);
  assert.equal(calls[0].url, 'https://bedrock.us-east-1.amazonaws.com/foundation-models?byOutputModality=TEXT');
  assert.match(calls[0].headers.Authorization, /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/us-east-1\/bedrock\/aws4_request, SignedHeaders=host;x-amz-date, Signature=[0-9a-f]{64}$/);
  assert.equal(JSON.parse(await secrets.get('aws', AWS_SECRET_NAME)).secret_access_key, 'secret/value');
  const reply = await provider.execute({ profile_id: 'aws', model: 'amazon.nova-lite-v1:0', messages: [{ role: 'system', content: 'Short.' }, { role: 'user', content: 'Hi' }] });
  assert.equal(calls[1].url, 'https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.nova-lite-v1%3A0/converse');
  assert.deepEqual(calls[1].body, { messages: [{ role: 'user', content: [{ text: 'Hi' }] }], system: [{ text: 'Short.' }] });
  assert.match(calls[1].headers.Authorization, /SignedHeaders=content-type;host;x-amz-date/); assert.equal(reply.output, 'hello');
  const keyed = new ApiConnectionProvider(preset('bedrock-key'), { secretStore: secrets, fetch: async (url, options) => { calls.push({ headers: options.headers }); return json({ modelSummaries: [] }); } });
  await keyed.connect({ profile_id: 'aws-key', credential: 'bedrock-api-key' }); assert.equal(calls.at(-1).headers.Authorization, 'Bearer bedrock-api-key');
});

test('command-line agents get the prompt by stdin or file, read JSON answers and drop {model} for default', async (t) => {
  const root = await temporaryDirectory(t, 'cli-agent-'); const runs = [];
  const worker = { diagnostics: async () => ({ found: true }), workspace: (profile, purpose) => path.join(root, profile, purpose),
    runStreaming: async (profileId, args, options) => { runs.push({ args, stdin: options.stdin, files: await readdir(path.join(root, profileId, 'agent')).catch(() => []) }); return { stdout: 'Loaded config\n{"response":"{\\"status\\":\\"ok\\"}","stats":{}}\n' }; } };
  const gemini = new CliConnectionProvider(preset('gemini-cli', { manual_models: ['default', 'gemini-pro'] }), { worker });
  assert.equal(gemini.descriptor.capabilities.includes('vision'), false); assert.deepEqual(gemini.authenticationModes(), ['cli-login']);
  assert.deepEqual((await gemini.discoverModels()).map((model) => [model.model_id, model.cost_category]), [['default', 'SUBSCRIPTION_INCLUDED'], ['gemini-pro', 'SUBSCRIPTION_INCLUDED']]);
  assert.equal((await gemini.execute({ profile_id: 'g', model: 'default', structured_prompt: 'PROMPT' })).output, '{"status":"ok"}');
  assert.deepEqual(runs[0].args, ['--output-format', 'json']); assert.equal(runs[0].stdin, 'PROMPT');
  await gemini.execute({ profile_id: 'g', model: 'gemini-pro', prompt: 'x' }); assert.deepEqual(runs[1].args, ['--output-format', 'json', '-m', 'gemini-pro']);
  assert.equal((await gemini.connect()).user_action, 'Run gemini once in a terminal and sign in.');
  const file = new CliConnectionProvider(validateConnection({ id: 'aider-like', name: 'Agent', kind: 'cli', executable: 'agent', args: ['--message-file', '{prompt_file}', '--model', '{model}'], prompt_via: 'file', location: 'cloud', cost: 'FREE', manual_models: ['m1'] }), { worker });
  await file.execute({ profile_id: 'f', model: 'm1', prompt: 'FILE PROMPT' });
  assert.equal(runs[2].args[0], '--message-file'); assert.match(runs[2].args[1], /prompt-.*\.txt$/); assert.equal(runs[2].stdin, undefined); assert.equal(runs[2].files.length, 1);
  assert.deepEqual(await readdir(path.join(root, 'f', 'agent')), [], 'the prompt file is removed');
  const argument = new CliConnectionProvider(validateConnection({ id: 'arg-agent', name: 'Arg', kind: 'cli', executable: 'agent', args: ['-p', '{prompt}'], prompt_via: 'argument', location: 'cloud', cost: 'FREE', manual_models: ['default'] }), { worker, platform: 'win32' });
  await assert.rejects(() => argument.execute({ profile_id: 'a', model: 'default', prompt: 'x'.repeat(8000) }), { code: 'CLI_PROMPT_TOO_LONG' });
  const missing = new CliConnectionProvider(preset('qwen-code'), { worker: { diagnostics: async () => ({ found: false }) } });
  await assert.rejects(() => missing.connect(), { code: 'PROVIDER_CLI_NOT_INSTALLED' });
  assert.throws(() => parseCliOutput('no json here', preset('gemini-cli')), { code: 'PROVIDER_MALFORMED_RESPONSE' });
  assert.deepEqual(cliArguments(preset('gemini-cli'), { model: 'x' }), ['--output-format', 'json', '-m', 'x']);
});

test('command-line connection settings are checked', () => {
  const base = { id: 'agent', name: 'Agent', kind: 'cli', executable: 'agent', args: ['{model}'], location: 'cloud', cost: 'FREE', manual_models: ['default'] };
  assert.equal(validateConnection(base).auth, 'cli-login');
  for (const [change, pattern] of [[{ manual_models: [] }, /at least one model/], [{ prompt_via: 'file' }, /prompt_file/], [{ prompt_via: 'argument' }, /\{prompt\}/], [{ executable: 'rm -rf' }, /program name/], [{ executable: 'a"b' }, /program name/]]) {
    assert.throws(() => validateConnection({ ...base, ...change }), pattern);
  }
});

test('Windows batch shims start through node, other batch files only with safe arguments', async () => {
  const shim = await launchCommand('C:\\npm\\gemini.cmd', ['-m', 'a b'], { platform: 'win32', read: async () => '@"%_prog%"  "%dp0%\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*' });
  assert.equal(shim.command, process.execPath); assert.deepEqual(shim.args, ['C:\\npm\\node_modules\\@google\\gemini-cli\\dist\\index.js', '-m', 'a b']);
  const batch = await launchCommand('C:\\tools\\az.cmd', ['account', 'get-access-token'], { platform: 'win32', read: async () => 'python -m azure.cli %*', comspec: 'cmd.exe' });
  assert.deepEqual(batch, { command: 'cmd.exe', args: ['/d', '/s', '/c', '"C:\\tools\\az.cmd account get-access-token"'], verbatim: true });
  await assert.rejects(() => launchCommand('C:\\tools\\az.cmd', ['a&calc'], { platform: 'win32', read: async () => '' }), { code: 'CLI_BATCH_ARGUMENT_UNSAFE' });
  assert.deepEqual(await launchCommand('/usr/bin/gemini', ['x'], { platform: 'linux' }), { command: '/usr/bin/gemini', args: ['x'], verbatim: false });
});

test('the control panel finishes an OAuth sign-in from its callback page', async (t) => {
  const root = await temporaryDirectory(t, 'oauth-control-'); const dataRoot = path.join(root, 'runtime');
  const fetch = async (url) => (String(url).endsWith('/auth/keys') ? json({ key: 'sk-or-cb' }) : json({ data: [{ id: 'm' }] }));
  const services = createRuntimeServices({ dataRoot, sourceRoot: root, projectRoots: [] }, { registerOllama: false, registerCloudProviders: false, registerConnections: true, secretStore: new SecretStore(dataRoot, { protector: new TestProtector() }), connectionFetch: fetch });
  const api = new ControlApi({ config: { dataRoot, sourceRoot: root, projectRoots: [] }, services, version: 'test', settingsStore: new ControlSettingsStore(dataRoot) });
  api.callbackBase = 'http://127.0.0.1:43127';
  await api.handlePost('/api/connections', CONNECTION_PRESETS.find((item) => item.id === 'openrouter-signin'));
  await services.profileRegistry.register({ profile_id: 'or', provider_id: 'openrouter-signin', display_name: 'OR', auth_mode: 'oauth', location: 'cloud', cost_category: 'FREE', status: 'unconfigured', enabled: false, selected_model_id: 'm', models: [{ model_id: 'm', provider_id: 'openrouter-signin' }] });
  const started = await api.handlePost('/api/profiles/or/connect', {});
  assert.equal(started.status, 'auth-pending'); assert.ok(started.auth_url.startsWith('https://openrouter.ai/auth?'));
  const state = new URL(new URL(started.auth_url).searchParams.get('callback_url')).pathname.split('/').at(-1);
  assert.equal((await api.oauthCallback('unknown-state-value', new URLSearchParams())).ok, false);
  assert.equal((await api.oauthCallback(state, new URLSearchParams('code=abc'))).ok, true);
  const status = await api.handlePost('/api/profiles/or/auth-status', {});
  assert.equal(status.status, 'connected'); assert.equal(status.profile.status, 'ready');
});
