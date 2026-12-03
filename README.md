# Mini-Grokbot

A private workspace for your own Bots and groups. Each group has a conversation and its own briefing Page. Start with the built-in 简报团队 (Briefing Team), or create Bots and explicitly `@` the ones you want to run in order.

Requires Node.js ≥22.19.0 and pnpm 10.4.1.

1. Run `pnpm install --frozen-lockfile`.
2. Run `pnpm build`.
3. Copy `.env.example` to `.env` and set `ACCESS_TOKEN` to a high-entropy token.
4. Run `pnpm start`, open `http://127.0.0.1:3000` (or your configured `PORT`), and enter that token.

`AI_MODE=mock` is the default and needs no model credentials. For live replies, set `AI_MODE=live`, `OPENAI_BASE_URL` (the OpenAI-compatible API root, e.g. `https://api.openai.com/v1`, not the `/chat/completions` endpoint), `OPENAI_API_KEY`, and `OPENAI_MODEL` (a model that supports streaming tool calls). On its first model request, the service lazily reads `context_window` for that model from `GET /models`, when available (as [documented by DeepSeek](https://api-docs.deepseek.com/api/list-models)), then caches it. An explicit positive integer `OPENAI_CONTEXT_WINDOW` overrides discovery; if neither is available, the fallback is `273000`. Mock mode uses the Pi faux model's own window unless a window is explicitly set. See [V1 scope and acceptance](docs/handoff.md).

Before each model call, the runtime estimates the full input and reserves `4096` tokens for output. If the input does not fit, the Run fails with `context_overflow` without sending that request. It keeps submitted material and does not trim or summarize history.

This release creates SQLite schema v4. A nonempty database from an older version is rejected at startup and left untouched. To start fresh, point `DB_PATH` at a new file or remove the old file if you no longer need it. The ready banner identifies mock/live mode; live also shows the model and API host, never the key or full URL. A UTF-8 BOM in `.env` is rejected instead of silently falling back to mock.

Licensed under Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE).
