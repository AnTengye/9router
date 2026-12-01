import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import {
  MODEL_PRICING,
  ZERO_PRICING,
  isSubscriptionPlan,
  getPricingForModel,
  calculateCostFromTokens,
} from "../../open-sse/providers/pricing.js";
import {
  canonicalizeUsage,
  extractUsage,
} from "../../open-sse/utils/usageTracking.js";
import { toOpenAIUsage } from "../../open-sse/translator/concerns/usage.js";
import { translateNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

describe("calculateCostFromTokens — reasoning tokens subset (no double-counting)", () => {
  it("does not double-bill reasoning_tokens when output and reasoning rates are equal", () => {
    const pricing = { input: 1.5, output: 4.5, cached: 0.075, reasoning: 4.5, cache_creation: 1.875 };
    // completion_tokens=1000 includes reasoning_tokens=600 (400 visible + 600 reasoning)
    const cost = calculateCostFromTokens(
      { prompt_tokens: 1000, completion_tokens: 1000, reasoning_tokens: 600 },
      pricing
    );
    const expected = (1000 * 1.5 + 400 * 4.5 + 600 * 4.5) / 1_000_000;
    expect(cost).toBeCloseTo(expected, 12);
    expect(cost).toBeCloseTo((1000 * 1.5 + 1000 * 4.5) / 1_000_000, 12);
  });

  it("bills non-reasoning output at output rate and reasoning subset at reasoning rate when rates differ", () => {
    const pricing = { input: 0.5, output: 2.0, cached: 0.25, reasoning: 3.0, cache_creation: 0.5 };
    // completion_tokens=203 includes reasoning_tokens=187 -> 16 visible * $2 + 187 reasoning * $3
    const cost = calculateCostFromTokens(
      { prompt_tokens: 406, completion_tokens: 203, reasoning_tokens: 187 },
      pricing
    );
    const expected = (406 * 0.5 + 16 * 2.0 + 187 * 3.0) / 1_000_000;
    expect(cost).toBeCloseTo(expected, 12);
  });

  it("reads nested completion_tokens_details and output_tokens_details reasoning_tokens", () => {
    const pricing = { input: 2.0, output: 10.0, cached: 0.1, reasoning: 10.0, cache_creation: 2.5 };
    const chatCost = calculateCostFromTokens(
      { prompt_tokens: 1000, completion_tokens: 500, completion_tokens_details: { reasoning_tokens: 300 } },
      pricing
    );
    const responsesCost = calculateCostFromTokens(
      {
        input_tokens: 1000,
        output_tokens: 500,
        input_tokens_details: { cached_tokens: 400 },
        output_tokens_details: { reasoning_tokens: 300 },
      },
      pricing
    );
    expect(chatCost).toBeCloseTo((1000 * 2.0 + 500 * 10.0) / 1_000_000, 12);
    expect(responsesCost).toBeCloseTo((600 * 2.0 + 400 * 0.1 + 500 * 10.0) / 1_000_000, 12);
  });

  it("clamps non-reasoning output at 0 if reasoning_tokens exceeds completion_tokens", () => {
    const pricing = { input: 1.0, output: 2.0, reasoning: 3.0 };
    const cost = calculateCostFromTokens(
      { prompt_tokens: 100, completion_tokens: 50, reasoning_tokens: 90 },
      pricing
    );
    expect(cost).toBeCloseTo((100 * 1.0 + 0 * 2.0 + 90 * 3.0) / 1_000_000, 12);
  });

  it("respects explicit zero reasoning rate without falling back to output rate", () => {
    const pricing = { input: 1.0, output: 4.0, reasoning: 0 };
    const cost = calculateCostFromTokens(
      { prompt_tokens: 1000, completion_tokens: 500, reasoning_tokens: 300 },
      pricing
    );
    expect(cost).toBeCloseTo((1000 * 1.0 + 200 * 4.0) / 1_000_000, 12);
  });
});

describe("canonicalizeUsage cross-format consistency (OpenAI / Responses / Anthropic / Gemini)", () => {
  it("handles OpenAI Chat with cached + reasoning subsets consistently", () => {
    const raw = {
      prompt_tokens: 6949,
      completion_tokens: 975,
      prompt_tokens_details: { cached_tokens: 512 },
      completion_tokens_details: { reasoning_tokens: 468 },
    };
    const canon = canonicalizeUsage(raw);
    expect(canon).toEqual({
      prompt_tokens: 6949,
      completion_tokens: 975,
      total_tokens: 7924,
      cached_tokens: 512,
      cache_creation_input_tokens: 0,
      reasoning_tokens: 468,
    });
  });

  it("handles OpenAI Responses API input/output details directly", () => {
    const raw = {
      input_tokens: 3129,
      output_tokens: 252,
      input_tokens_details: { cached_tokens: 1000 },
      output_tokens_details: { reasoning_tokens: 120 },
    };
    const canon = canonicalizeUsage(raw);
    expect(canon).toEqual({
      prompt_tokens: 3129,
      completion_tokens: 252,
      total_tokens: 3381,
      cached_tokens: 1000,
      cache_creation_input_tokens: 0,
      reasoning_tokens: 120,
    });
  });

  it("handles Anthropic Claude cache-exclusive input and inclusive output", () => {
    const raw = {
      input_tokens: 100,
      output_tokens: 450,
      cache_read_input_tokens: 2000,
      cache_creation_input_tokens: 500,
    };
    const canon = canonicalizeUsage(raw);
    expect(canon).toEqual({
      prompt_tokens: 2600,
      completion_tokens: 450,
      total_tokens: 3050,
      cached_tokens: 2000,
      cache_creation_input_tokens: 500,
    });
  });

  it("folds Gemini thoughtsTokenCount into reasoning-inclusive completion_tokens across extractUsage, canonicalizeUsage, toOpenAIUsage, and nonStreaming translation", () => {
    const meta = {
      promptTokenCount: 1000,
      candidatesTokenCount: 200,
      thoughtsTokenCount: 300,
      cachedContentTokenCount: 400,
      totalTokenCount: 1500,
    };

    const fromExtract = canonicalizeUsage(extractUsage({ usageMetadata: meta }));
    const fromToOpenAI = canonicalizeUsage(toOpenAIUsage(meta, "gemini"));
    const fromDirectCanon = canonicalizeUsage(meta);

    const expected = {
      prompt_tokens: 1000,
      completion_tokens: 500,
      total_tokens: 1500,
      cached_tokens: 400,
      cache_creation_input_tokens: 0,
      reasoning_tokens: 300,
    };
    expect(fromExtract).toEqual(expected);
    expect(fromToOpenAI).toEqual(expected);
    expect(fromDirectCanon).toEqual(expected);

    const nonStream = translateNonStreamingResponse(
      {
        candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        usageMetadata: meta,
      },
      FORMATS.GEMINI,
      FORMATS.OPENAI
    );
    expect(nonStream.usage).toEqual({
      prompt_tokens: 1000,
      completion_tokens: 500,
      total_tokens: 1500,
      prompt_tokens_details: { cached_tokens: 400 },
      completion_tokens_details: { reasoning_tokens: 300 },
    });
  });
});

describe("MODEL_PRICING & subscription/Token Plan pricing resolution", () => {
  it("provides exact pricing for qwen4-max, qwen3.8-flash, qwen3.8-max, glm-5.3, and gpt-6.2-sol", () => {
    expect(MODEL_PRICING["qwen4-max"]).toMatchObject({ input: 1.5, output: 4.5, cached: 0.075, reasoning: 4.5 });
    expect(MODEL_PRICING["qwen3.8-flash"]).toMatchObject({ input: 0.15, output: 0.47, cached: 0.016, reasoning: 0.47 });
    expect(MODEL_PRICING["qwen3.8-max"]).toMatchObject({ input: 2.0, output: 6.0, cached: 0.25, reasoning: 6.0 });
    expect(MODEL_PRICING["glm-5.3"]).toMatchObject({ input: 1.4, output: 4.4, cached: 0.26, reasoning: 4.4 });
    expect(MODEL_PRICING["gpt-6.2-sol"]).toMatchObject({ input: 2.0, output: 10.0, cached: 0.1, reasoning: 10.0, cache_creation: 2.5 });
  });

  it("bills pay-as-you-go OpenAI compatible nodes (e.g. wwt gpt-6.2-sol) at list rate", () => {
    const pricing = getPricingForModel("openai-compatible-responses-wwt", "gpt-6.2-sol", {
      baseUrl: "https://api.openai.com/v1",
    });
    expect(pricing).toMatchObject({ input: 2.0, output: 10.0, cached: 0.1, reasoning: 10.0 });
    const cost = calculateCostFromTokens({ prompt_tokens: 3129, completion_tokens: 252 }, pricing);
    expect(cost).toBeCloseTo((3129 * 2.0 + 252 * 10.0) / 1_000_000, 12);
  });

  it("recognizes Token Plan / subscription providers & baseUrls as $0 marginal cost unless ignoreSubscription", () => {
    const aliTpCtx = { baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1" };
    expect(isSubscriptionPlan("openai-compatible-chat-ali", aliTpCtx)).toBe(true);
    expect(isSubscriptionPlan("alitp-intl")).toBe(true);
    expect(isSubscriptionPlan("alicode")).toBe(true);
    expect(isSubscriptionPlan("xiaomi-tokenplan")).toBe(true);
    expect(isSubscriptionPlan("openai-compatible-responses-wwt", { baseUrl: "https://api.openai.com/v1" })).toBe(false);

    expect(getPricingForModel("openai-compatible-chat-ali", "qwen4-max", aliTpCtx)).toEqual(ZERO_PRICING);
    expect(getPricingForModel("openai-compatible-chat-ali", "qwen3.8-flash", aliTpCtx)).toEqual(ZERO_PRICING);
    expect(
      getPricingForModel("openai-compatible-chat-ali", "qwen3.8-flash", { ...aliTpCtx, ignoreSubscription: true })
    ).toMatchObject({ input: 0.15, output: 0.47, reasoning: 0.47 });
  });
});

describe("pricingRepo + usageRepo integration for ali-tp Token Plan vs wwt OpenAI", () => {
  const originalDataDir = process.env.DATA_DIR;
  let tempDir;
  let db;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-pricing-plan-"));
    process.env.DATA_DIR = tempDir;
    vi.resetModules();
    db = await import("@/lib/db/index.js");
    await db.initDb();

    await db.createProviderNode({
      id: "openai-compatible-chat-alitp-test",
      type: "openai-compatible",
      name: "阿里云tokenplan",
      prefix: "ali-tp",
      apiType: "chat",
      baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    });
    await db.createProviderNode({
      id: "openai-compatible-responses-wwt-test",
      type: "openai-compatible",
      name: "wenworkteam",
      prefix: "wwt",
      apiType: "responses",
      baseUrl: "https://api.openai.com/v1",
    });
  });

  afterAll(() => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  it("bills wwt gpt-6.2-sol real cost while storing $0 marginal cost + equivalentCost meta for ali-tp", async () => {
    await db.saveRequestUsage({
      provider: "openai-compatible-responses-wwt-test",
      model: "gpt-6.2-sol",
      tokens: { prompt_tokens: 1_000_000, completion_tokens: 500_000, reasoning_tokens: 200_000 },
      status: "ok",
    });
    await db.saveRequestUsage({
      provider: "openai-compatible-chat-alitp-test",
      model: "qwen3.8-flash",
      tokens: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, reasoning_tokens: 500_000 },
      status: "ok",
    });

    const { getAdapter } = await import("@/lib/db/driver.js");
    const adapter = await getAdapter();
    const wwtRow = adapter.get(`SELECT cost, meta FROM usageHistory WHERE model = 'gpt-6.2-sol'`);
    const aliRow = adapter.get(`SELECT cost, meta FROM usageHistory WHERE model = 'qwen3.8-flash'`);

    // wwt: 1M * $2.00 + (300k + 200k) * $10.00 = $7.00
    expect(wwtRow.cost).toBeCloseTo(7.0, 6);
    expect(JSON.parse(wwtRow.meta)).toEqual({});

    // ali-tp: marginal cost = 0, equivalentCost = 1M * $0.15 + 1M * $0.47 = $0.62
    expect(aliRow.cost).toBe(0);
    const aliMeta = JSON.parse(aliRow.meta);
    expect(aliMeta.billingType).toBe("subscription");
    expect(aliMeta.equivalentCost).toBeCloseTo(0.62, 6);
  });
});
