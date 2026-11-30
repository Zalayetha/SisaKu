import { readFileSync } from "node:fs";
import {
  Usage,
  type CompletionModel,
  type CompletionRequest,
  type CompletionResponse,
  type JsonValue,
} from "@anvia/core";
import type { EmbeddingModel } from "@anvia/core/embeddings";
import type { McpServer } from "@anvia/core/mcp";
import { InMemoryVectorStore } from "@anvia/core/vector-store";
import {
  chunkMarkdownBySection,
  EMBEDDING_DIMENSIONS,
  ingestChunks,
  SEARCH_KNOWLEDGE_TOOL_NAME,
  UNTRUSTED_DATA_NOTICE,
  type KnowledgeMetadata,
} from "@sisaku/rag";
import { describe, expect, it, vi } from "vitest";
import {
  investigateSpike,
  MAX_INVESTIGATION_TOOL_CALLS,
  parseSpikeExplanation,
  SPIKE_INVESTIGATOR_INSTRUCTIONS_VERSION,
  spikeInvestigatorInstructionsFingerprint,
  type SpikeToInvestigate,
} from "./spike-investigator";

const changelog = readFileSync(
  new URL("../SPIKE-INVESTIGATOR-CHANGELOG.md", import.meta.url),
  "utf8",
);
const entries = changelog.split(/^(?=## )/m).slice(1);

describe("spike investigator instructions changelog", () => {
  it("has an entry for the current instructions version, newest first", () => {
    const versions = entries.map((e) => /^## (\S+)/.exec(e)![1]);
    expect(versions[0]).toBe(SPIKE_INVESTIGATOR_INSTRUCTIONS_VERSION);
    expect(new Set(versions).size).toBe(versions.length);
  });

  it("fails when the instructions change without a new version", () => {
    const fingerprint = spikeInvestigatorInstructionsFingerprint();
    const pinned = /^- Fingerprint: `(\w+)`/m.exec(entries[0]!)?.[1];
    expect(
      pinned,
      `SPIKE_INVESTIGATOR_INSTRUCTIONS changed: bump SPIKE_INVESTIGATOR_INSTRUCTIONS_VERSION and add a changelog entry with "- Fingerprint: \`${fingerprint}\`"`,
    ).toBe(fingerprint);
  });
});

describe("a spike explanation from the model's answer", () => {
  it.each([
    ['{"kind":"spoilage","evidence":"3 of 4 entries were spoilage."}', "spoilage"],
    ['Here it is: {"kind":"over_prep","evidence":"Prep was 60 against 30."}', "over_prep"],
    ['{"kind":"unexplained"}', "unexplained"],
    ['{"kind":"sales_drop"}', "unexplained"], // no evidence
    ['{"kind":"theft","evidence":"x"}', "unexplained"],
    ["Sales dropped.", "unexplained"],
    ["{not json}", "unexplained"],
  ])("%s is %s", (text, kind) => {
    expect(parseSpikeExplanation(text).kind).toBe(kind);
  });
});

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

function makeStubMcpServer(): McpServer {
  const tool = (name: string) => ({
    name,
    mcp: { remoteName: name },
    async definition() {
      return {
        name,
        description: name,
        parameters: {
          type: "object",
          properties: { outlet_id: { type: "string" } },
          required: ["outlet_id"],
        },
      };
    },
    async call() {
      return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
    },
  });
  return {
    name: "kitchen",
    tools: [tool("get_sales"), tool("get_prep_log"), tool("query_waste"), tool("list_entries")],
  } as unknown as McpServer;
}

const OUTLET_A = "00000000-0000-4000-8000-00000000000a";
const OUTLET_B = "00000000-0000-4000-8000-00000000000b";

const SAMPLE_SPIKE: SpikeToInvestigate = {
  item_id: "00000000-0000-4000-8000-000000000201",
  item_name: "Rendang Sapi",
  business_date: "2026-03-19",
  waste_kg: 3.6,
  average_kg: 1.1,
  days_counted: 14,
};

describe("investigateSpike knowledge wiring", () => {
  it("omits search_knowledge when no knowledge retriever is configured", async () => {
    const model = new ScriptedModel([
      { text: '{"kind":"spoilage","evidence":"All 3 entries were spoilage."}' },
    ]);
    const explanation = await investigateSpike({
      model,
      servers: [makeStubMcpServer()],
      outletId: OUTLET_A,
      timezone: "Asia/Jakarta",
      spike: SAMPLE_SPIKE,
    });

    expect(explanation).toEqual({ kind: "spoilage", evidence: "All 3 entries were spoilage." });
    const toolNames = model.requests[0]!.tools.map((t) => t.name);
    expect(toolNames).not.toContain(SEARCH_KNOWLEDGE_TOOL_NAME);
  });

  it("attaches search_knowledge scoped to the investigated outlet and never leaks other outlets", async () => {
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
          markdown: "## Storage\nRendang Sapi chilled max 3 days at 1-4 C.",
          corpus: "recipes",
          sourceRef: "rendang-sapi.md",
        }),
        ...chunkMarkdownBySection({
          markdown: "## Weekly Summary\nWarung Rina logged 42.5 kg waste in week 10.",
          corpus: "weekly_reports",
          sourceRef: "2026-w10.md",
          outletId: OUTLET_A,
        }),
        ...chunkMarkdownBySection({
          markdown: "## Weekly Summary\nSari Minang secret 88.9 kg waste in week 10.",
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
          input: { query: "Sari Minang secret 88.9 kg waste week 10 Rendang storage" },
        },
      },
      {
        text: '{"kind":"spoilage","evidence":"Rendang held past 3-day chiller limit (recipes:rendang-sapi.md#storage, rendang-sapi.md#storage)."}',
      },
    ]);

    const explanation = await investigateSpike({
      model,
      servers: [makeStubMcpServer()],
      outletId: OUTLET_A,
      timezone: "Asia/Jakarta",
      spike: SAMPLE_SPIKE,
      knowledge: { store, embeddingModel },
    });

    expect(explanation.kind).toBe("spoilage");
    const tools = model.requests[0]!.tools;
    expect(tools.map((t) => t.name)).toContain(SEARCH_KNOWLEDGE_TOOL_NAME);
    expect(JSON.stringify(tools)).not.toContain("outlet_id");

    const result = model.lastToolResult();
    expect(result).toContain(UNTRUSTED_DATA_NOTICE);
    expect(result).toContain(`weekly_reports:${OUTLET_A}:2026-w10.md#weekly-summary`);
    expect(result).toContain("recipes:rendang-sapi.md#storage");
    expect(result).not.toContain(OUTLET_B);
    expect(result).not.toContain("Sari Minang secret");
  });

  it("enforces the shared 5-tool-call budget across MCP tools and search_knowledge", async () => {
    const search = vi.fn().mockResolvedValue([]);
    const model = new ScriptedModel([
      { toolCall: { name: "get_sales", input: {} } },
      { toolCall: { name: "get_prep_log", input: {} } },
      { toolCall: { name: "query_waste", input: {} } },
      { toolCall: { name: SEARCH_KNOWLEDGE_TOOL_NAME, input: { query: "rendang storage" } } },
      { toolCall: { name: "list_entries", input: {} } },
      // 6th call must be refused without reaching the underlying store
      { toolCall: { name: SEARCH_KNOWLEDGE_TOOL_NAME, input: { query: "past weekly report" } } },
      { text: '{"kind":"over_prep","evidence":"Prepped 60 vs 30 usual."}' },
    ]);

    const explanation = await investigateSpike({
      model,
      servers: [makeStubMcpServer()],
      outletId: OUTLET_A,
      timezone: "Asia/Jakarta",
      spike: SAMPLE_SPIKE,
      knowledge: { store: { search }, embeddingModel: makeFakeEmbedder() },
    });

    expect(explanation).toEqual({ kind: "over_prep", evidence: "Prepped 60 vs 30 usual." });
    expect(search).toHaveBeenCalledTimes(1);
    expect(model.lastToolResult()).toContain(
      `Tool call limit of ${MAX_INVESTIGATION_TOOL_CALLS} reached`,
    );
  });

  it("logs search_knowledge backend errors via knowledge.log and continues the investigation", async () => {
    const log = vi.fn();
    const search = vi.fn().mockRejectedValue(new Error("ECONNREFUSED 127.0.0.1:6333"));
    const model = new ScriptedModel([
      { toolCall: { name: SEARCH_KNOWLEDGE_TOOL_NAME, input: { query: "rendang storage" } } },
      { text: '{"kind":"spoilage","evidence":"All 3 entries were spoilage."}' },
    ]);

    const explanation = await investigateSpike({
      model,
      servers: [makeStubMcpServer()],
      outletId: OUTLET_A,
      timezone: "Asia/Jakarta",
      spike: SAMPLE_SPIKE,
      knowledge: { store: { search }, embeddingModel: makeFakeEmbedder(), log },
    });

    expect(explanation).toEqual({ kind: "spoilage", evidence: "All 3 entries were spoilage." });
    expect(model.lastToolResult()).toContain('"unavailable":true');
    expect(log).toHaveBeenCalledWith("search_knowledge backend failed", expect.any(Error));
  });
});
