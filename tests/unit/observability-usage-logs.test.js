import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

describe("observability defaults and failed/retried usageHistory logging", () => {
  const originalDataDir = process.env.DATA_DIR;
  const originalEnableLogs = process.env.ENABLE_REQUEST_LOGS;
  const originalObservability = process.env.OBSERVABILITY_ENABLED;
  let tempDir;
  let db;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-obs-logs-"));
    process.env.DATA_DIR = tempDir;
    delete process.env.ENABLE_REQUEST_LOGS;
    delete process.env.OBSERVABILITY_ENABLED;
    vi.resetModules();
    db = await import("@/lib/db/index.js");
    await db.initDb();
  });

  afterAll(() => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    if (originalEnableLogs === undefined) delete process.env.ENABLE_REQUEST_LOGS;
    else process.env.ENABLE_REQUEST_LOGS = originalEnableLogs;
    if (originalObservability === undefined) delete process.env.OBSERVABILITY_ENABLED;
    else process.env.OBSERVABILITY_ENABLED = originalObservability;
  });

  it("enables requestDetails by default when settings row omits enableObservability", async () => {
    await db.updateSettings({ observabilityBatchSize: 1 });
    await db.saveRequestDetail({
      id: "default-obs-1",
      provider: "openai",
      model: "gpt-6.2-sol",
      status: "success",
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      request: { model: "gpt-6.2-sol" },
      response: { content: "hi" },
    });
    await new Promise((r) => setTimeout(r, 100));

    const got = await db.getRequestDetailById("default-obs-1");
    expect(got).not.toBeNull();
    expect(got.model).toBe("gpt-6.2-sol");
  });

  it("honors explicit enableObservability: false toggle in settings", async () => {
    await db.updateSettings({ enableObservability: false, observabilityBatchSize: 1 });
    await db.saveRequestDetail({
      id: "disabled-obs-1",
      provider: "openai",
      model: "gpt-6.2-sol",
      status: "success",
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      request: { model: "gpt-6.2-sol" },
      response: { content: "hi" },
    });
    await new Promise((r) => setTimeout(r, 100));

    const got = await db.getRequestDetailById("disabled-obs-1");
    expect(got).toBeNull();
  });

  it("persists FAILED and RETRY events to usageHistory and surfaces them in logs/stats without charging cost", async () => {
    const ts = new Date().toISOString();
    await db.appendRequestLog({
      provider: "openai",
      model: "gpt-6.2-sol",
      connectionId: "conn-1",
      apiKey: "sk-78f05f9a-test-1234",
      endpoint: "/v1/chat/completions",
      status: "PENDING",
      timestamp: ts,
    });
    await db.appendRequestLog({
      provider: "openai",
      model: "gpt-6.2-sol",
      connectionId: "conn-1",
      apiKey: "sk-78f05f9a-test-1234",
      endpoint: "/v1/chat/completions",
      status: "RETRY 401",
      timestamp: ts,
    });
    await db.appendRequestLog({
      provider: "openai",
      model: "gpt-6.2-sol",
      connectionId: "conn-1",
      apiKey: "sk-78f05f9a-test-1234",
      endpoint: "/v1/chat/completions",
      status: "FAILED 429",
      error: "rate limit exceeded",
      timestamp: ts,
    });
    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-6.2-sol",
      connectionId: "conn-1",
      apiKey: "sk-78f05f9a-test-1234",
      endpoint: "/v1/chat/completions",
      tokens: { prompt_tokens: 100, completion_tokens: 50 },
      status: "ok",
      timestamp: ts,
    });

    const hist = await db.getUsageHistory({ provider: "openai" });
    const statuses = hist.map((h) => h.status);
    expect(statuses).not.toContain("PENDING");
    expect(statuses).toContain("RETRY 401");
    expect(statuses).toContain("FAILED 429");
    expect(statuses).toContain("ok");

    const failedEntry = hist.find((h) => h.status === "FAILED 429");
    expect(failedEntry.cost).toBe(0);

    const logs = await db.getRecentLogs(20);
    expect(logs.some((l) => l.includes("FAILED 429"))).toBe(true);
    expect(logs.some((l) => l.includes("RETRY 401"))).toBe(true);

    const stats = await db.getUsageStats("24h");
    expect(stats.recentRequests.some((r) => r.status === "FAILED 429")).toBe(true);
    expect(stats.recentRequests.some((r) => r.status === "RETRY 401")).toBe(true);
  });
});
