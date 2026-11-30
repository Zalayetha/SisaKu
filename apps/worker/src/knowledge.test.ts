import { describe, expect, it, vi } from "vitest";
import { initWorkerKnowledge } from "./knowledge";

describe("initWorkerKnowledge", () => {
  it("logs a startup warning and returns undefined when QDRANT_URL is unset", () => {
    const warn = vi.fn();
    const handle = initWorkerKnowledge({ LLM_API_KEY: "test-key" }, warn);
    expect(handle).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/QDRANT_URL/i);
    expect(warn.mock.calls[0]?.[0]).toMatch(/search_knowledge/i);
  });

  it("logs a startup warning and returns undefined when QDRANT_URL is blank", () => {
    const warn = vi.fn();
    const handle = initWorkerKnowledge({ QDRANT_URL: "   ", LLM_API_KEY: "test-key" }, warn);
    expect(handle).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("returns a knowledge handle with store, embeddingModel, and close when QDRANT_URL is set", async () => {
    const warn = vi.fn();
    const handle = initWorkerKnowledge(
      { QDRANT_URL: "http://127.0.0.1:6333", LLM_API_KEY: "test-key" },
      warn,
    );
    expect(warn).not.toHaveBeenCalled();
    expect(handle).toBeDefined();
    expect(typeof handle!.store.search).toBe("function");
    expect(handle!.embeddingModel).toBeDefined();
    expect(typeof handle!.log).toBe("function");
    expect(typeof handle!.close).toBe("function");
    await handle!.close();
  });
});
