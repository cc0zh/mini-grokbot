import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONTEXT_WINDOW, resolveModelConfig } from "./model-config.js";

describe("model-config live validation & credential redaction", () => {
  const root = "http://127.0.0.1:1/root-canary/v1";
  const key = "fixture-key-canary";
  const valid: NodeJS.ProcessEnv = {
    AI_MODE: "live",
    OPENAI_BASE_URL: root,
    OPENAI_API_KEY: key,
    OPENAI_MODEL: "fixture",
  };

  it("accepts valid live model configuration and defaults maxTokens/supportsVision", async () => {
    const resolved = await resolveModelConfig(valid);
    expect(resolved.mode).toBe("live");
    expect(resolved.baseUrl).toBe(root);
    expect(resolved.apiKey).toBe(key);
    expect(resolved.modelId).toBe("fixture");
    expect(resolved.backgroundModelId).toBe("fixture");
    expect(resolved.maxTokens).toBe(16_384);
    expect(resolved.contextWindow).toBeUndefined();
    expect(DEFAULT_CONTEXT_WINDOW).toBe(273_000);

    const withOverrides = await resolveModelConfig({
      OPENAI_BASE_URL: "https://api.example.com/v1",
      OPENAI_API_KEY: "k",
      OPENAI_MODEL: "main-m",
      OPENAI_BACKGROUND_MODEL: "bg-m",
      OPENAI_CONTEXT_WINDOW: "128000",
      OPENAI_MAX_TOKENS: "8192",
      OPENAI_SUPPORTS_VISION: "false",
    });
    expect(withOverrides.mode).toBe("live");
    expect(withOverrides.backgroundModelId).toBe("bg-m");
    expect(withOverrides.contextWindow).toBe(128_000);
    expect(withOverrides.maxTokens).toBe(8_192);
    expect(withOverrides.supportsVision).toBe(false);
  });

  it("rejects all invalid environment matrix permutations without echoing -canary URL, credentials, or API key", async () => {
    const legacyPairs: ReadonlyArray<readonly [string, string]> = [
      ["AI_API_KEY", key],
      ["AI_BASE_URL", root],
      ["AI_MODEL", "fixture"],
    ];
    const cases: Array<readonly [string, string, NodeJS.ProcessEnv]> = [
      ["disabled mock mode", "AI_MODE", { ...valid, AI_MODE: "mock" }],
      ["invalid AI_MODE value", "AI_MODE", { ...valid, AI_MODE: "invalid" }],
      ...legacyPairs.flatMap(
        ([legacy, value]): Array<readonly [string, string, NodeJS.ProcessEnv]> => {
          const field = `OPEN${legacy}`;
          const env: NodeJS.ProcessEnv = { ...valid };
          delete env[field];
          return [
            [`missing ${field}`, field, env],
            [`only legacy ${legacy}`, field, { ...env, [legacy]: value }],
          ];
        },
      ),
      ...["not-a-number", "0", "-1", "10.5", "", "9007199254740992"].map(
        (value): readonly [string, string, NodeJS.ProcessEnv] => [
          `invalid live window: ${JSON.stringify(value)}`,
          "OPENAI_CONTEXT_WINDOW",
          { ...valid, OPENAI_CONTEXT_WINDOW: value },
        ],
      ),
      ...["not-a-number", "0", "-1", "10.5", "", "9007199254740992"].map(
        (value): readonly [string, string, NodeJS.ProcessEnv] => [
          `invalid max tokens: ${JSON.stringify(value)}`,
          "OPENAI_MAX_TOKENS",
          { ...valid, OPENAI_MAX_TOKENS: value },
        ],
      ),
      ...(
        [
          ["endpoint suffix", `${root}/chat/completions`],
          ["mixed-case endpoint suffix", "HTTPS://h/CHAT/completions"],
          ["non-HTTP scheme", root.replace("http:", "ftp:")],
          ["credentials", root.replace("//", "//user-canary:password-canary@")],
          [
            "compound",
            "http://user-canary:password-canary@127.0.0.1:1/root-canary/v1?token=query-canary",
          ],
          ["query", `${root}?token=query-canary`],
          ["fragment", `${root}#hash-canary`],
        ] as const
      ).map(([label, url]): readonly [string, string, NodeJS.ProcessEnv] => [
        label,
        "OPENAI_BASE_URL",
        { ...valid, OPENAI_BASE_URL: url },
      ]),
    ];

    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const [label, field, env] of cases) {
      let caught: unknown = null;
      try {
        await resolveModelConfig(env);
      } catch (err) {
        caught = err;
      }
      expect(caught, `${label}: expected rejection`).toBeInstanceOf(Error);
      const errObj = caught as Error;
      const diagnostic = `${errObj.message}\n${errObj.stack ?? ""}`;
      expect(diagnostic.includes("-canary"), `${label}: leaked canary secret or URL`).toBe(false);
      expect(errObj.message, `${label}: must identify ${field}`).toContain(field);
    }
  });

  it("parses .env files with export prefixes/quotes and merges DESK_ENV_FILE defaults without overriding explicit env", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mgb-model-cfg-"));
    try {
      const envFile = path.join(dir, ".env");
      writeFileSync(
        envFile,
        "# comment\nexport OPENAI_MODEL='file-model'\nOPENAI_BASE_URL=\"https://api.example.org/v1\"\nOPENAI_API_KEY=file-key # inline comment\n",
        "utf8",
      );
      const fromFile = await resolveModelConfig({ DESK_ENV_FILE: envFile });
      expect(fromFile).toMatchObject({
        modelId: "file-model",
        baseUrl: "https://api.example.org/v1",
        apiKey: "file-key",
      });
      const explicitWins = await resolveModelConfig({
        DESK_ENV_FILE: envFile,
        OPENAI_MODEL: "explicit-model",
      });
      expect(explicitWins.modelId).toBe("explicit-model");
      writeFileSync(
        envFile,
        [
          'export OPENAI_MODEL="hot#reload" # changed',
          'OPENAI_BACKGROUND_MODEL="summarizer"',
          "OPENAI_REASONING_EFFORT=high",
          "OPENAI_BACKGROUND_REASONING_EFFORT=low",
          "OPENAI_INPUT_LIMIT=68000",
          "SESSION_ROLL_TOKENS=45000",
        ].join("\n"),
      );
      const { OPENAI_MODEL: _model, ...withoutModel } = valid;
      const hot = await resolveModelConfig(
        { ...withoutModel, DESK_ENV_FILE: path.join(dir, "unused") },
        { envFilePath: envFile },
      );
      expect(hot.modelId).toBe("hot#reload");
      expect(hot).toMatchObject({
        backgroundModelId: "summarizer",
        reasoningEffort: "high",
        backgroundReasoningEffort: "low",
        compaction: { OPENAI_INPUT_LIMIT: "68000", SESSION_ROLL_TOKENS: "45000" },
      });
      writeFileSync(envFile, "\uFEFFOPENAI_MODEL=invalid");
      await expect(resolveModelConfig(valid, { envFilePath: envFile })).rejects.toThrow(
        /UTF-8 BOM/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
