# Prompt-master

Prompt Master Studio: a passphrase-protected page (GitHub Pages) that turns a rough task description into a prompt tuned for a chosen AI tool. Saved prompts sync through a Cloudflare Worker.

## How it fits together

- `index.html`: the page. It sends only what you typed (task, tool, goal, answers) to the Worker.
- `worker/worker.js`: the Cloudflare Worker (`anthropic-proxy`). It holds the system prompt, model and token limit, calls Claude, and stores the saved-prompts library.

## Worker routes

| Route | What it does |
|---|---|
| `POST /engineer` | `{ task, tool, goal, clarify, answers? }` → `{ type: "questions", questions }` or `{ type: "prompt", prompt, target, strategy, setup }` |
| `GET /prompts` | Returns the saved library |
| `PUT /prompts` | Replaces the saved library |

Every request needs the `x-app-password` header.

## Deploying the Worker

Cloudflare → Workers & Pages → `anthropic-proxy` → Edit code → paste `worker/worker.js` → Deploy.

It expects:
- `ANTHROPIC_API_KEY` (secret)
- `APP_PASSWORD` (secret)
- `PROMPTS` (KV namespace binding for the saved library)

To change the model or the instructions Claude follows, edit `MODEL` or `SYSTEM_PROMPT` at the top of `worker.js` and redeploy. The page doesn't need to change.
