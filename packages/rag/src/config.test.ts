import { describe, expect, it } from "vitest";
import { DEFAULT_EMBEDDING_MODEL_ID, resolveEmbeddingConfig } from "./config";

describe("resolveEmbeddingConfig", () => {
  it("defaults model to text-embedding-3-small and falls back to LLM_API_KEY and LLM_BASE_URL", () => {
    const config = resolveEmbeddingConfig({
      LLM_API_KEY: "llm-secret",
      LLM_BASE_URL: "https://llm.example/v1",
    });

    expect(config).toEqual({
      modelId: DEFAULT_EMBEDDING_MODEL_ID,
      apiKey: "llm-secret",
      baseUrl: "https://llm.example/v1",
    });
    expect(DEFAULT_EMBEDDING_MODEL_ID).toBe("text-embedding-3-small");
  });

  it("prefers dedicated EMBEDDING_* variables over LLM_* fallbacks", () => {
    const config = resolveEmbeddingConfig({
      EMBEDDING_MODEL_ID: "openai/text-embedding-3-small",
      EMBEDDING_API_KEY: "emb-secret",
      EMBEDDING_BASE_URL: "https://emb.example/v1",
      LLM_API_KEY: "llm-secret",
      LLM_BASE_URL: "https://llm.example/v1",
    });

    expect(config).toEqual({
      modelId: "openai/text-embedding-3-small",
      apiKey: "emb-secret",
      baseUrl: "https://emb.example/v1",
    });
  });

  it("treats blank env values as unset", () => {
    const config = resolveEmbeddingConfig({
      EMBEDDING_MODEL_ID: "",
      EMBEDDING_API_KEY: "   ",
      EMBEDDING_BASE_URL: "",
      LLM_API_KEY: "llm-secret",
      LLM_BASE_URL: "",
    });

    expect(config).toEqual({
      modelId: "text-embedding-3-small",
      apiKey: "llm-secret",
      baseUrl: undefined,
    });
  });

  it("throws when neither EMBEDDING_API_KEY nor LLM_API_KEY is set", () => {
    expect(() => resolveEmbeddingConfig({})).toThrow(/EMBEDDING_API_KEY.*LLM_API_KEY/);
  });
});
