import type { EmbeddingModel } from "@anvia/core/embeddings";
import { OpenAIClient } from "@anvia/openai";

export const DEFAULT_EMBEDDING_MODEL_ID = "text-embedding-3-small";

export type EmbeddingConfig = {
  readonly modelId: string;
  readonly apiKey: string;
  readonly baseUrl: string | undefined;
};

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Resolves embedding provider settings from the environment.
 * Model defaults to `text-embedding-3-small`; API key and base URL fall back to
 * `LLM_API_KEY` and `LLM_BASE_URL` when dedicated `EMBEDDING_*` variables are unset or blank.
 */
export function resolveEmbeddingConfig(env: NodeJS.ProcessEnv = process.env): EmbeddingConfig {
  const apiKey = nonEmpty(env.EMBEDDING_API_KEY) ?? nonEmpty(env.LLM_API_KEY);
  if (!apiKey) {
    throw new Error("EMBEDDING_API_KEY (or fallback LLM_API_KEY) is not set");
  }
  const baseUrl = nonEmpty(env.EMBEDDING_BASE_URL) ?? nonEmpty(env.LLM_BASE_URL);
  const modelId = nonEmpty(env.EMBEDDING_MODEL_ID) ?? DEFAULT_EMBEDDING_MODEL_ID;
  return { modelId, apiKey, baseUrl };
}

/**
 * Creates the Anvia OpenAI-compatible embedding model from environment variables.
 */
export function createEmbeddingModel(env: NodeJS.ProcessEnv = process.env): EmbeddingModel {
  const { modelId, apiKey, baseUrl } = resolveEmbeddingConfig(env);
  const client = new OpenAIClient({
    apiKey,
    ...(baseUrl ? { baseUrl } : {}),
  });
  return client.embeddingModel({ modelId });
}
