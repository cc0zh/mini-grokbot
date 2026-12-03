# Mini-Grokbot

A private workspace for your own Bots and groups. Each group has a conversation and its own briefing Page. Start with the built-in 简报团队 (Briefing Team), or create Bots and explicitly `@` the ones you want to run in order.

Requires Node.js ≥22.19.0 and pnpm 10.4.1.

1. Run `pnpm install --frozen-lockfile`.
2. Run `pnpm build`.
3. Copy `.env.example` to `.env` and set `ACCESS_TOKEN` to a high-entropy token.
4. Run `pnpm start`, open `http://127.0.0.1:3000` (or your configured `PORT`), and enter that token.

`AI_MODE=mock` is the default and needs no model credentials. For live replies, set `AI_MODE=live`, `AI_BASE_URL` (the OpenAI-compatible API root, e.g. `https://api.openai.com/v1`, not the `/chat/completions` endpoint), `AI_API_KEY`, and `AI_MODEL` (a model that supports streaming tool calls). See [V1 scope and acceptance](docs/handoff.md).

Licensed under Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE).
