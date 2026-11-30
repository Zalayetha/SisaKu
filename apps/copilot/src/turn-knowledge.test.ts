import type { ChannelEvent } from "@anvia/channel";
import {
  Usage,
  type CompletionModel,
  type CompletionRequest,
  type CompletionResponse,
  type JsonValue,
} from "@anvia/core";
import type { EmbeddingModel } from "@anvia/core/embeddings";
import type { McpServer } from "@anvia/core/mcp";
import type { AgentObserver } from "@anvia/core/observability";
import { InMemoryVectorStore } from "@anvia/core/vector-store";
import {
  chunkMarkdownBySection,
  EMBEDDING_DIMENSIONS,
  ingestChunks,
  SEARCH_KNOWLEDGE_TOOL_NAME,
  UNTRUSTED_DATA_NOTICE,
  type KnowledgeMetadata,
  type KnowledgeStore,
} from "@sisaku/rag";
import { describe, expect, it, vi } from "vitest";
import { ChatHistory } from "./history";
import { FakePhotoStore, RecordingRenderer, RecordingScorer } from "./testing/fakes";
import { APOLOGY, createTurnHandler, type TurnDeps } from "./turn";
import type { CopilotUser, Db } from "./users";

const OUTLET_A = "00000000-0000-4000-8000-00000000000a";
const OUTLET_B = "00000000-0000-4000-8000-00000000000b";

const USER_A: CopilotUser = {
  id: "00000000-0000-4000-8000-000000000101",
  outletId: OUTLET_A,
  outletName: "Warung Rina",
  timezone: "Asia/Jakarta",
  role: "manager",
};

type Step = { toolCall: { name: string; input: JsonValue } } | { text: string };

class ScriptedModel implements CompletionModel {
  readonly provider = "stub";
  readonly modelId = "scripted";
  readonly capabilities = {
    streaming: false,
    tools: true,
    toolChoice: true,
    imageInput: false,
    documentInput: false,
    outputSchema: false,
    reasoning: false,
  };
  readonly requests: CompletionRequest[] = [];
  constructor(private readonly steps: Step[]) {}

  async completion(request: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(structuredClone(request));
    const step = this.steps.shift();
    if (!step) throw new Error("ScriptedModel ran out of steps");
    const base = { usage: Usage.empty(), rawResponse: {} };
    if ("text" in step) {
      return { ...base, choice: [{ type: "text", text: step.text }], finishReason: "stop" };
    }
    return {
      ...base,
      choice: [
        {
          type: "tool-call",
          toolCallId: `call-${this.requests.length}`,
          toolName: step.toolCall.name,
          input: step.toolCall.input,
        },
      ],
      finishReason: "tool-calls",
    };
  }

  lastToolResult(): string {
    const last = this.requests.at(-1)?.chatHistory.at(-1);
    if (last?.role !== "tool") throw new Error("last message is not a tool result");
    return JSON.stringify(last.content);
  }
}

function makeFakeEmbedder(): EmbeddingModel {
  return {
    provider: "fake",
    modelId: "fake-embedder",
    dimensions: EMBEDDING_DIMENSIONS,
    async embedTexts(texts: string[]) {
      return texts.map((text) => {
        const vector = Array.from<number>({ length: EMBEDDING_DIMENSIONS }).fill(0);
        for (const token of text.toLowerCase().match(/[a-z0-9]+/g) ?? ["empty"]) {
          let hash = 2166136261;
          for (let i = 0; i < token.length; i++) {
            hash ^= token.charCodeAt(i);
            hash = Math.imul(hash, 16777619);
          }
          const idx = (hash >>> 0) % EMBEDDING_DIMENSIONS;
          vector[idx] = (vector[idx] ?? 0) + 1;
        }
        const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0)) || 1;
        return {
          document: text,
          vector: vector.map((v) => v / norm),
          dimensions: EMBEDDING_DIMENSIONS,
        };
      });
    },
  };
}

function makeStubServer(): McpServer {
  const getMenuTool = {
    name: "get_menu",
    mcp: { remoteName: "get_menu" },
    async definition() {
      return {
        name: "get_menu",
        description: "Get menu items",
        parameters: {
          type: "object",
          properties: { outlet_id: { type: "string" } },
          required: ["outlet_id"],
        },
      };
    },
    async call() {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              items: [
                {
                  id: "00000000-0000-4000-8000-000000000201",
                  name: "Rendang Sapi",
                  portion_weight_kg: 0.12,
                },
              ],
            }),
          },
        ],
      };
    },
  };
  return {
    name: "kitchen",
    tools: [getMenuTool],
  } as unknown as McpServer;
}

const noopObserver: AgentObserver = {
  startRun: () => ({
    startGeneration: () => ({ end: () => undefined }),
    startTool: () => ({ end: () => undefined }),
    end: () => undefined,
    error: () => undefined,
  }),
};

function dm(text: string): ChannelEvent {
  return {
    type: "message",
    id: "m-1",
    platform: "telegram",
    conversation: { id: "chat-1", kind: "direct" },
    sender: { id: "tg-1", displayName: "Budi", bot: false },
    text,
    attachments: [],
    mentionedBot: false,
    raw: {},
  };
}

function makeHandler(model: CompletionModel, extra: Partial<TurnDeps> = {}) {
  return createTurnHandler({
    lookupUser: async () => USER_A,
    db: {} as Db,
    servers: [makeStubServer()],
    model,
    observer: noopObserver,
    history: new ChatHistory(20),
    photos: new FakePhotoStore(),
    scorer: new RecordingScorer(),
    charts: new RecordingRenderer(),
    now: () => new Date("2026-04-01T05:00:00Z"),
    log: () => undefined,
    ...extra,
  });
}

describe("Copilot turn handler: search_knowledge", () => {
  it("omits search_knowledge and notes unavailability in turn context when knowledge is unset", async () => {
    const model = new ScriptedModel([{ text: "Halo!" }]);
    const result = await makeHandler(model)(dm("halo"));

    expect(result).toMatchObject({ type: "reply", text: "Halo!" });
    const toolNames = model.requests[0]!.tools.map((t) => t.name);
    expect(toolNames).not.toContain(SEARCH_KNOWLEDGE_TOOL_NAME);
    expect(model.requests[0]!.instructions).toContain("Knowledge search is unavailable");
  });

  it("attaches search_knowledge scoped to the user's outlet and never leaks another outlet's reports", async () => {
    const store = new InMemoryVectorStore<string, KnowledgeMetadata>({
      dimensions: EMBEDDING_DIMENSIONS,
      metric: "cosine",
    });
    const embeddingModel = makeFakeEmbedder();
    await ingestChunks({
      store,
      embeddingModel,
      chunks: [
        ...chunkMarkdownBySection({
          markdown: "## Eligibility\nSurplus food must be safe and within expiry.",
          corpus: "donation_rules",
          sourceRef: "grasp-2030.pdf#page-1",
        }),
        ...chunkMarkdownBySection({
          markdown: "## Weekly Summary\nWarung Rina logged 42.5 kg waste in week 10.",
          corpus: "weekly_reports",
          sourceRef: "2026-w10.md",
          outletId: OUTLET_A,
        }),
        ...chunkMarkdownBySection({
          markdown: "## Weekly Summary\nSari Minang confidential 88.9 kg waste in week 10.",
          corpus: "weekly_reports",
          sourceRef: "2026-w10.md",
          outletId: OUTLET_B,
        }),
      ],
    });

    const model = new ScriptedModel([
      {
        toolCall: {
          name: SEARCH_KNOWLEDGE_TOOL_NAME,
          input: { query: "Sari Minang confidential 88.9 kg waste week 10" },
        },
      },
      {
        text: "Berdasarkan laporan minggu 10, limbah Warung Rina 42,5 kg [weekly_reports:2026-w10.md#weekly-summary].",
      },
    ]);

    const result = await makeHandler(model, {
      knowledge: { store, embeddingModel },
    })(dm("Bagaimana laporan limbah minggu 10?"));

    expect(result).toMatchObject({
      type: "reply",
      text: expect.stringContaining("42,5 kg"),
    });
    const offeredTools = model.requests[0]!.tools;
    expect(offeredTools.map((t) => t.name)).toContain(SEARCH_KNOWLEDGE_TOOL_NAME);
    expect(JSON.stringify(offeredTools)).not.toContain("outlet_id");
    expect(model.requests[0]!.instructions).not.toContain("Knowledge search is unavailable");

    const toolResult = model.lastToolResult();
    expect(toolResult).toContain(UNTRUSTED_DATA_NOTICE);
    expect(toolResult).toContain(`weekly_reports:${OUTLET_A}:2026-w10.md#weekly-summary`);
    expect(toolResult).toContain("donation_rules:grasp-2030.pdf#page-1#eligibility");
    expect(toolResult).not.toContain(OUTLET_B);
    expect(toolResult).not.toContain("Sari Minang confidential");
  });

  it("returns a clear unavailable tool result without crashing when Qdrant fails mid-turn", async () => {
    const log = vi.fn();
    const failingStore: Pick<KnowledgeStore, "search"> = {
      async search() {
        throw new Error("ECONNREFUSED 127.0.0.1:6333");
      },
    };
    const model = new ScriptedModel([
      {
        toolCall: {
          name: SEARCH_KNOWLEDGE_TOOL_NAME,
          input: { query: "aturan donasi makanan", corpus: "donation_rules" },
        },
      },
      { text: "Pencarian pengetahuan sedang tidak tersedia saat ini." },
    ]);

    const result = await makeHandler(model, {
      knowledge: { store: failingStore, embeddingModel: makeFakeEmbedder() },
      log,
    })(dm("Apa aturan donasi makanan surplus?"));

    expect(result).toMatchObject({
      type: "reply",
      text: "Pencarian pengetahuan sedang tidak tersedia saat ini.",
    });
    expect(result.type === "reply" && result.text).not.toBe(APOLOGY);
    const toolResult = model.lastToolResult();
    expect(toolResult).toContain('"unavailable":true');
    expect(toolResult).toMatch(/unavailable/i);
    expect(log).toHaveBeenCalledWith("search_knowledge backend failed", expect.any(Error));
  });
});
