# Mini-Grokbot

A private workspace where two fixed roles turn team notes into a single briefing, keeping confirmed progress separate from open questions.

1. Run `pnpm install --frozen-lockfile` and `pnpm build`.
2. Copy `.env.example` to `.env` and set `ACCESS_TOKEN` to a high-entropy token. The default `AI_MODE=mock` uses offline model replies through the real service. For live replies, set `AI_MODE=live`, `AI_BASE_URL` (the OpenAI-compatible API root, e.g. `https://api.openai.com/v1`, without `/chat/completions`), `AI_API_KEY`, and `AI_MODEL` (a model that supports streaming tool calls).
3. Run `pnpm start`, open `http://127.0.0.1:3000` (or the configured `PORT`), and enter the same access token. Hono serves the workbench and API from that origin; the browser remembers a valid token locally.

For frontend development, run `pnpm dev` alongside the service for the real API. To use the isolated browser fixtures instead, explicitly open `/?fixture=success` on the Vite dev server. Production builds do not include the browser fixture transport.

Licensed under Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE).
