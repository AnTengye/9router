import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

vi.mock("../../open-sse/handlers/chatCore/requestDetail.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    saveUsageStats: vi.fn(),
  };
});

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({
    noAuth: false,
    execute: mocks.execute,
  }),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(),
}));

const { resolveThinkingOverride } = await import("../../src/sse/handlers/chat.js");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

describe("resolveThinkingOverride priority (API key / model / provider)", () => {
  const chatSettings = {
    providerThinking: {
      "openai-compatible-chat-alitp": { mode: "on" },
      "openai-compatible-chat-alitp/qwen3.8-flash": { mode: "off" },
      "*/qwen3.8-flash": { mode: "low" },
    },
    apiKeyThinking: {
      "key-id-finetranslate": {
        mode: "off",
        models: {
          "qwen4-max": { mode: "auto" },
        },
      },
    },
  };

  it("prefers API-key model override over API-key default and provider overrides", () => {
    expect(
      resolveThinkingOverride({
        chatSettings,
        provider: "openai-compatible-chat-alitp",
        model: "qwen4-max",
        apiKeyRecord: { id: "key-id-finetranslate", name: "finetranslate" },
      })
    ).toEqual({ mode: "auto" });
  });

  it("uses API-key default override for keys configured like finetranslate", () => {
    expect(
      resolveThinkingOverride({
        chatSettings,
        provider: "openai-compatible-chat-alitp",
        model: "qwen3.8-flash",
        apiKeyRecord: { id: "key-id-finetranslate", name: "finetranslate" },
      })
    ).toEqual({ mode: "off" });
  });

  it("uses provider/model override ahead of wildcard */model and provider default", () => {
    expect(
      resolveThinkingOverride({
        chatSettings,
        provider: "openai-compatible-chat-alitp",
        model: "qwen3.8-flash",
        apiKeyRecord: { id: "other-key", name: "other" },
      })
    ).toEqual({ mode: "off" });

    expect(
      resolveThinkingOverride({
        chatSettings,
        provider: "opencode-go",
        model: "qwen3.8-flash",
      })
    ).toEqual({ mode: "low" });
  });

  it("falls back to providerThinking[provider] when no model or key rule matches", () => {
    expect(
      resolveThinkingOverride({
        chatSettings,
        provider: "openai-compatible-chat-alitp",
        model: "qwen4-max",
        apiKeyRecord: { id: "other-key", name: "other" },
      })
    ).toEqual({ mode: "on" });
  });
});

describe("handleChatCore thinking disable injection for qwen3.8-flash", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.execute.mockResolvedValue({
      response: new Response(
        JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion",
          created: 1700000000,
          model: "qwen3.8-flash",
          choices: [{ index: 0, message: { role: "assistant", content: "你好" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      ),
      url: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions",
      headers: {},
      transformedBody: null,
    });
  });

  it("injects enable_thinking: false for qwen3.8-flash when providerThinking mode is off", async () => {
    await handleChatCore({
      body: {
        model: "ali-tp/qwen3.8-flash",
        stream: false,
        messages: [{ role: "user", content: "Translate: hello" }],
      },
      modelInfo: { provider: "openai-compatible-chat-alitp", model: "qwen3.8-flash" },
      credentials: { apiKey: "sk-sp-test" },
      providerThinking: { mode: "off" },
      clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
    });

    expect(mocks.execute).toHaveBeenCalledTimes(1);
    const sentBody = mocks.execute.mock.calls[0][0].body;
    expect(sentBody.enable_thinking).toBe(false);
    expect(sentBody.reasoning_effort).toBeUndefined();
    expect(sentBody.thinking).toBeUndefined();
  });

  it("keeps enable_thinking: false even if last message is assistant (prefill turn)", async () => {
    await handleChatCore({
      body: {
        model: "ali-tp/qwen3.8-flash",
        stream: false,
        messages: [
          { role: "user", content: "Translate: hello" },
          { role: "assistant", content: "Translation:" },
        ],
      },
      modelInfo: { provider: "openai-compatible-chat-alitp", model: "qwen3.8-flash" },
      credentials: { apiKey: "sk-sp-test" },
      providerThinking: { mode: "off" },
      clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
    });

    const sentBody = mocks.execute.mock.calls[0][0].body;
    expect(sentBody.enable_thinking).toBe(false);
  });

  it("does not overwrite explicit client enable_thinking: true", async () => {
    await handleChatCore({
      body: {
        model: "ali-tp/qwen3.8-flash",
        stream: false,
        enable_thinking: true,
        messages: [{ role: "user", content: "Translate: hello" }],
      },
      modelInfo: { provider: "openai-compatible-chat-alitp", model: "qwen3.8-flash" },
      credentials: { apiKey: "sk-sp-test" },
      providerThinking: { mode: "off" },
      clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
    });

    const sentBody = mocks.execute.mock.calls[0][0].body;
    expect(sentBody.enable_thinking).toBe(true);
  });
});
