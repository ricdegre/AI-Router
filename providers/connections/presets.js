// Ready-made starting points for the Add connection dialog. Every field can be changed
// in the dashboard after a preset is chosen; nothing here is special-cased in code.
// cost: LOCAL (runs on your machine), FREE, SUBSCRIPTION_INCLUDED (flat-rate plan) or
// METERED (charged per use; models whose reported price is zero use a free channel).
// structured_output: json_schema, json_object or none (the prompt always describes the
// JSON shape, so none still works on servers without schema support).
// Presets marked "check" were written from the services' documentation and have not been
// run on a real account yet.

const local = (id, name, baseUrl, notes) => ({ id, name, group: 'Local server', kind: 'api', dialect: 'openai', base_url: baseUrl, auth: 'none', location: 'local', cost: 'LOCAL', structured_output: 'json_schema', notes });
const cloud = (id, name, dialect, baseUrl, extra = {}) => ({ id, name, group: 'Cloud API (key)', kind: 'api', dialect, base_url: baseUrl, auth: 'api-key', location: 'cloud', cost: 'METERED', structured_output: 'json_schema', ...extra });
const signIn = (id, name, dialect, baseUrl, extra) => ({ id, name, group: 'Sign in (OAuth or installed tool)', kind: 'api', dialect, base_url: baseUrl, location: 'cloud', cost: 'METERED', structured_output: 'json_schema', ...extra });
const enterprise = (id, name, dialect, baseUrl, extra) => ({ id, name, group: 'Enterprise cloud', kind: 'api', dialect, base_url: baseUrl, location: 'cloud', cost: 'METERED', structured_output: 'none', ...extra });
const agent = (id, name, extra) => ({ id, name, group: 'Command-line agent', kind: 'cli', location: 'cloud', cost: 'SUBSCRIPTION_INCLUDED', prompt_via: 'stdin', output: 'text', manual_models: ['default'], timeout_minutes: 10, ...extra });

export const CONNECTION_PRESETS = Object.freeze([
  local('lmstudio', 'LM Studio', 'http://127.0.0.1:1234/v1/', 'Start the server in LM Studio (Developer tab).'),
  local('llamacpp', 'llama.cpp server', 'http://127.0.0.1:8080/v1/', 'Run llama-server with the model you want.'),
  local('vllm', 'vLLM', 'http://127.0.0.1:8000/v1/', 'Run vllm serve <model>.'),
  local('jan', 'Jan', 'http://127.0.0.1:1337/v1/', 'Turn on the Local API Server in Jan settings.'),
  local('localai', 'LocalAI', 'http://127.0.0.1:8080/v1/', 'Any OpenAI-compatible server on this PC or your network also works.'),
  cloud('openrouter', 'OpenRouter', 'openai', 'https://openrouter.ai/api/v1/', { key_info_path: 'key', headers: { 'X-Title': 'AI Router' }, notes: 'Hundreds of models; free models use the free channel.' }),
  cloud('openai-api', 'OpenAI API', 'openai', 'https://api.openai.com/v1/', { notes: 'Pay-per-use API key, not the ChatGPT subscription.' }),
  cloud('anthropic-api', 'Anthropic API', 'anthropic', 'https://api.anthropic.com/v1/', { notes: 'Pay-per-use API key, not the Claude subscription.' }),
  cloud('gemini-api', 'Gemini API', 'gemini', 'https://generativelanguage.googleapis.com/v1beta/', { notes: 'Google AI Studio key.' }),
  cloud('deepseek', 'DeepSeek', 'openai', 'https://api.deepseek.com/v1/', { structured_output: 'json_object' }),
  cloud('groq', 'Groq', 'openai', 'https://api.groq.com/openai/v1/', { structured_output: 'json_object' }),
  cloud('mistral', 'Mistral', 'openai', 'https://api.mistral.ai/v1/'),
  cloud('xai', 'xAI (Grok)', 'openai', 'https://api.x.ai/v1/'),
  cloud('together', 'Together AI', 'openai', 'https://api.together.xyz/v1/', { structured_output: 'json_object' }),
  cloud('fireworks', 'Fireworks AI', 'openai', 'https://api.fireworks.ai/inference/v1/'),
  cloud('cerebras', 'Cerebras', 'openai', 'https://api.cerebras.ai/v1/'),
  cloud('huggingface', 'Hugging Face', 'openai', 'https://router.huggingface.co/v1/', { structured_output: 'none' }),
  signIn('openrouter-signin', 'OpenRouter (sign in)', 'openai', 'https://openrouter.ai/api/v1/', {
    auth: 'oauth', key_info_path: 'key', headers: { 'X-Title': 'AI Router' },
    oauth: { authorize_url: 'https://openrouter.ai/auth', token_url: 'https://openrouter.ai/api/v1/auth/keys', token_format: 'json', token_field: 'key', redirect_param: 'callback_url' },
    notes: 'Sign in on the OpenRouter page instead of pasting a key. OpenRouter creates a key for AI Router.'
  }),
  signIn('github-models', 'GitHub Models', 'openai', 'https://models.github.ai/inference/', {
    auth: 'command-token', cost: 'FREE', models_path: '../catalog/models', structured_output: 'none',
    token_command: { executable: 'gh', args: ['auth', 'token'], cache_minutes: 60 },
    notes: 'Uses the GitHub CLI sign-in (gh auth login). Free with daily limits. Check: not run on a real account yet.'
  }),
  enterprise('vertex-gemini', 'Google Vertex AI (Gemini)', 'gemini', 'https://us-central1-aiplatform.googleapis.com/v1/projects/your-project/locations/us-central1/publishers/google/', {
    auth: 'command-token', manual_models: ['gemini-2.5-flash'],
    token_command: { executable: 'gcloud', args: ['auth', 'print-access-token'], cache_minutes: 30 },
    notes: 'Change your-project and the region in the URL, and type the models your project uses. Sign in first with gcloud auth login. Check: not run on a real account yet.'
  }),
  enterprise('azure-openai', 'Azure OpenAI (key)', 'openai', 'https://your-resource.openai.azure.com/openai/v1/', {
    auth: 'api-key', key_header: 'api-key', manual_models: ['your-deployment'],
    notes: 'Change your-resource in the URL and type your deployment names as models. Check: not run on a real account yet.'
  }),
  enterprise('azure-openai-entra', 'Azure OpenAI (Microsoft sign-in)', 'openai', 'https://your-resource.openai.azure.com/openai/v1/', {
    auth: 'command-token', manual_models: ['your-deployment'],
    token_command: { executable: 'az', args: ['account', 'get-access-token', '--resource', 'https://cognitiveservices.azure.com', '--query', 'accessToken', '-o', 'tsv'], cache_minutes: 30 },
    notes: 'Uses the Azure CLI sign-in (az login). Change your-resource and the deployment names. Check: not run on a real account yet.'
  }),
  enterprise('bedrock-key', 'AWS Bedrock (API key)', 'bedrock', 'https://bedrock-runtime.us-east-1.amazonaws.com/', {
    auth: 'api-key', notes: 'Bedrock API key. Change the region in the URL if needed. Models that need an inference profile go in the model list by their profile ID. Check: not run on a real account yet.'
  }),
  enterprise('bedrock-iam', 'AWS Bedrock (access keys)', 'bedrock', 'https://bedrock-runtime.us-east-1.amazonaws.com/', {
    auth: 'aws-sigv4', aws_region: 'us-east-1', notes: 'IAM access key ID and secret, entered with Connect. Check: not run on a real account yet.'
  }),
  agent('gemini-cli', 'Gemini CLI', {
    executable: 'gemini', args: ['--output-format', 'json', '-m', '{model}'], output: 'json', output_field: 'response',
    login_hint: 'Run gemini once in a terminal and sign in.', notes: 'Prompt goes through stdin. Type model names, or keep default. Check: flags not run on this PC yet.'
  }),
  agent('qwen-code', 'Qwen Code', {
    executable: 'qwen', args: ['-m', '{model}'], cost: 'FREE',
    login_hint: 'Run qwen once in a terminal and sign in.', notes: 'Prompt goes through stdin. Check: flags not run on this PC yet.'
  }),
  { id: 'custom', name: 'Other API (OpenAI-compatible)', group: 'Other', kind: 'api', dialect: 'openai', base_url: '', auth: 'api-key', location: 'cloud', cost: 'METERED', structured_output: 'none', notes: 'Most services and local servers speak the OpenAI format.' },
  { id: 'custom-oauth', name: 'Other API with OAuth sign-in', group: 'Other', kind: 'api', dialect: 'openai', base_url: '', auth: 'oauth', location: 'cloud', cost: 'METERED', structured_output: 'none', oauth: { authorize_url: '', token_url: '', token_format: 'form', client_id: '', scope: '' }, notes: 'Register an app with the service and paste its sign-in URL, token URL and client ID. The redirect address is shown after saving.' },
  { id: 'custom-device', name: 'Other API with device code', group: 'Other', kind: 'api', dialect: 'openai', base_url: '', auth: 'device-code', location: 'cloud', cost: 'METERED', structured_output: 'none', device: { device_url: '', token_url: '', client_id: '', scope: '' }, notes: 'For services that show a short code to type on their page.' },
  { id: 'custom-cli', name: 'Other command-line agent', group: 'Other', kind: 'cli', executable: '', args: ['{model}'], prompt_via: 'stdin', output: 'text', location: 'cloud', cost: 'SUBSCRIPTION_INCLUDED', manual_models: ['default'], timeout_minutes: 10, notes: 'Any agent that prints its answer: GitHub Copilot CLI, OpenCode, Aider... Use {model}, {prompt} or {prompt_file} in the arguments.' }
]);
