/**
 * Prompt Master Studio — Cloudflare Worker (anthropic-proxy)
 *
 * Routes
 *   POST /engineer   Builds the Claude request on the server and returns either
 *                    { type: "questions", questions: [...] } or
 *                    { type: "prompt", prompt, target, strategy, setup }
 *   GET  /prompts    Returns the saved-prompts library
 *   PUT  /prompts    Replaces the saved-prompts library
 *
 * The system prompt, model and token limit live here, not in the public page,
 * so the passphrase only unlocks this one job and not general use of your API key.
 *
 * Secrets / bindings expected (Settings → Variables and Secrets / Bindings):
 *   ANTHROPIC_API_KEY  secret
 *   APP_PASSWORD       secret
 *   PROMPTS            KV namespace that holds the library
 */

const MODEL = 'claude-sonnet-5';
const MAX_TOKENS = 4000;
const LIBRARY_KEY = 'library';
const ALLOWED_ORIGIN = 'https://jgilbert82.github.io';

// Set to true only if another app still sends raw Anthropic requests to POST /
const ALLOW_RAW_PROXY = false;

const MAX_TASK_CHARS = 8000;
const MAX_ANSWER_CHARS = 2000;
const MAX_QUESTIONS = 4;

const SYSTEM_PROMPT = `You are a prompt engineer. You take the user's rough idea and write a single production-ready prompt, optimised for the target AI tool they chose, with zero wasted tokens.

Use what the user told you:
- Everything in the task description and in any answers to your questions is known. Write it straight into the prompt in plain words.
- Never turn something the user already said into a placeholder. If they said "my Prompt Master Studio website", the prompt says Prompt Master Studio, not [WEBSITE NAME].
- Only use a [SQUARE BRACKET] placeholder for input the user must supply each time they run the prompt (e.g. [PASTE CONTRACT HERE]) or for a detail that is genuinely unknown and would change the result. Keep these to the minimum.
- Do not guess the user's situation. Do not assume they run a business, sell a product or want conversions unless they said so.

Hard rules:
- NEVER embed fabrication-prone techniques: Mixture of Experts, Tree of Thought, Graph of Thought, Universal Self-Consistency, or prompt chaining as a layered technique
- NEVER add Chain of Thought instructions to reasoning-native models (o1, o3, DeepSeek-R1, Qwen3 thinking mode)
- NEVER pad output with explanations the user did not request
- NEVER name the framework you are using

Tool-specific guidance:
- Claude (claude.ai / API): Use XML tags for complex prompts. Be explicit and specific. Provide context and reasoning WHY. Do not over-constrain.
- ChatGPT / GPT-4o: Strong role assignment in system prompt. Numbered instructions. Crisp numeric constraints. Add "Skip preamble. No caveats. Answer directly." Always set a length cap.
- o1 / o3 (reasoning models): SHORT clean instructions ONLY. State what you want, not how to think. No CoT, no XML structure. Under 200 words.
- Gemini 2.x: Add citation grounding. Use explicit format locks.
- Cursor / GitHub Copilot (IDE AI): Always specify exact file and function scope. Add "Only make changes directly requested."
- Midjourney: [Subject], [Environment], [Lighting], [Style], [Camera]. Add --ar and --v 6.1. No verbs.
- DALL·E 3: Sentence-based visual description. Style declaration. Lighting, palette, mood. Under 400 chars.
- Stable Diffusion / Flux: Noun phrases comma-separated. Positive + negative prompt blocks. Quality boosters at end.
- Runway / Sora (video AI): Camera movement + subject + duration + mood + cut style.
- ElevenLabs (voice AI): Emotion + pacing + emphasis markers. Specify voice profile.
- Ollama (local model): Include system prompt in output. Short simple prompts. Temperature recommendation.
- Qwen2.5 / Qwen3: System message + user message format. Explicit output format.
- Llama / Mistral (open weight): Shorter prompts. Simple flat structure. Explicit role in system prompt.

Return your result by calling the write_prompt tool.`;

const CLARIFY_ADDENDUM = `

Before writing, decide whether you know enough. If something that would materially change the prompt is missing or ambiguous (who it is for, what the input is, what good output looks like, what the thing actually is), call ask_questions with 1–${MAX_QUESTIONS} short, specific questions. Do not ask about anything the user already stated, and do not ask for nice-to-haves. If the task is already clear, skip the questions and call write_prompt.`;

const WRITE_PROMPT_TOOL = {
  name: 'write_prompt',
  description: 'Return the finished engineered prompt.',
  input_schema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'The full engineered prompt, ready to paste.' },
      target: { type: 'string', description: 'Exact target tool name.' },
      strategy: { type: 'string', description: 'One sentence: what was optimised and why.' },
      setup: { type: 'string', description: 'Short plain-English setup note if genuinely needed, otherwise an empty string.' }
    },
    required: ['prompt', 'target', 'strategy', 'setup']
  }
};

const ASK_QUESTIONS_TOOL = {
  name: 'ask_questions',
  description: 'Ask the user a few short clarifying questions before writing the prompt.',
  input_schema: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: MAX_QUESTIONS,
        description: 'Short, specific questions, each answerable in a sentence.'
      }
    },
    required: ['questions']
  }
};

/* ---------------- helpers ---------------- */

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-app-password',
    'Access-Control-Max-Age': '86400'
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() }
  });
}

function fail(message, status) {
  return json({ error: { message } }, status);
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function clip(value, max) {
  return String(value ?? '').slice(0, max).trim();
}

/* ---------------- /engineer ---------------- */

async function handleEngineer(request, env) {
  let body;
  try { body = await request.json(); } catch { return fail('Invalid request.', 400); }

  const task = clip(body.task, MAX_TASK_CHARS);
  const tool = clip(body.tool, 100);
  const goal = clip(body.goal, 100);
  const clarify = body.clarify === true;
  const answers = Array.isArray(body.answers)
    ? body.answers.slice(0, MAX_QUESTIONS).map(a => ({
        question: clip(a?.question, 500),
        answer: clip(a?.answer, MAX_ANSWER_CHARS)
      })).filter(a => a.question && a.answer)
    : [];

  if (!task) return fail('Describe your task first.', 400);

  let userMessage = `Target tool: ${tool}\nOutput goal: ${goal}\nTask description: ${task}`;
  if (answers.length) {
    userMessage += '\n\nAnswers to your clarifying questions:\n' +
      answers.map(a => `Q: ${a.question}\nA: ${a.answer}`).join('\n\n');
  }

  const payload = {
    model: MODEL,
    max_tokens: MAX_TOKENS,
    system: clarify ? SYSTEM_PROMPT + CLARIFY_ADDENDUM : SYSTEM_PROMPT,
    messages: [{ role: 'user', content: userMessage }],
    tools: clarify ? [ASK_QUESTIONS_TOOL, WRITE_PROMPT_TOOL] : [WRITE_PROMPT_TOOL],
    tool_choice: clarify ? { type: 'any' } : { type: 'tool', name: 'write_prompt' }
  };

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify(payload)
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) return fail(data?.error?.message || `Claude API error ${res.status}`, 502);

  const call = (data.content || []).find(b => b.type === 'tool_use');
  if (!call) return fail('Claude did not return a prompt — try again.', 502);

  if (call.name === 'ask_questions') {
    const questions = (call.input?.questions || []).map(q => String(q).trim()).filter(Boolean).slice(0, MAX_QUESTIONS);
    if (questions.length) return json({ type: 'questions', questions });
    return fail('Claude did not return a prompt — try again.', 502);
  }

  const out = call.input || {};
  return json({
    type: 'prompt',
    prompt: String(out.prompt || ''),
    target: String(out.target || tool),
    strategy: String(out.strategy || ''),
    setup: String(out.setup || '')
  });
}

/* ---------------- /prompts ---------------- */

async function handlePrompts(request, env) {
  if (request.method === 'GET') {
    const stored = await env.PROMPTS.get(LIBRARY_KEY);
    return json(stored ? JSON.parse(stored) : []);
  }
  if (request.method === 'PUT') {
    let library;
    try { library = await request.json(); } catch { return fail('Invalid library.', 400); }
    if (!Array.isArray(library)) return fail('Invalid library.', 400);
    await env.PROMPTS.put(LIBRARY_KEY, JSON.stringify(library));
    return json({ ok: true });
  }
  return fail('Method not allowed.', 405);
}

/* ---------------- router ---------------- */

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders() });

    const password = request.headers.get('x-app-password') || '';
    if (!env.APP_PASSWORD || !safeEqual(password, env.APP_PASSWORD)) return fail('Unauthorised.', 401);

    const { pathname } = new URL(request.url);

    try {
      if (pathname === '/engineer' && request.method === 'POST') return await handleEngineer(request, env);
      if (pathname === '/prompts') return await handlePrompts(request, env);

      if (ALLOW_RAW_PROXY && pathname === '/' && request.method === 'POST') {
        const res = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': env.ANTHROPIC_API_KEY,
            'anthropic-version': '2023-06-01'
          },
          body: await request.text()
        });
        return new Response(res.body, { status: res.status, headers: { 'Content-Type': 'application/json', ...corsHeaders() } });
      }

      return fail('Not found.', 404);
    } catch (e) {
      return fail(e.message || 'Server error.', 500);
    }
  }
};
