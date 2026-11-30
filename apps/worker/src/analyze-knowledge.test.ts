import {
  Usage,
  type CompletionModel,
  type CompletionRequest,
  type CompletionResponse,
} from "@anvia/core";
import type { EmbeddingModel } from "@anvia/core/embeddings";
import type { McpServer } from "@anvia/core/mcp";
import { EMBEDDING_DIMENSIONS, SEARCH_KNOWLEDGE_TOOL_NAME } from "@sisaku/rag";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "./runs";
import { defaultSteps, type StepContext } from "./steps";

const OUTLET_ID = "00000000-0000-4000-8000-00000000000a";
const ITEM_ID = "00000000-0000-4000-8000-000000000201";

class RecordingModel implements CompletionModel {
  readonly provider = "stub";
  readonly modelId = "recording";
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

  async completion(request: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(structuredClone(request));
    return {
      usage: Usage.empty(),
      rawResponse: {},
      choice: [
        {
          type: "text",
          text: '{"kind":"spoilage","evidence":"All waste entries were spoilage."}',
        },
      ],
      finishReason: "stop",
    };
  }
}

const stubEmbeddingModel: EmbeddingModel = {
  provider: "stub",
  modelId: "stub-embedder",
  dimensions: EMBEDDING_DIMENSIONS,
  async embedTexts(texts: string[]) {
    return texts.map((document) => ({
      document,
      vector: Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0),
      dimensions: EMBEDDING_DIMENSIONS,
    }));
  },
};

function makeSpikeServer(): McpServer {
  const days = Array.from({ length: 10 }, (_, i) => `2026-03-${String(i + 5).padStart(2, "0")}`);
  const wrap = (json: unknown) => ({ content: [{ type: "text", text: JSON.stringify(json) }] });
  const tool = (name: string, call: (args: Record<string, unknown>) => unknown) => ({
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
    async call(args: Record<string, unknown>) {
      return wrap(call(args));
    },
  });
  return {
    name: "kitchen",
    tools: [
      tool("query_waste", (args) => {
        if (args.group_by === "item") {
          return {
            groups: [
              {
                item_id: ITEM_ID,
                item_name: "Rendang Sapi",
                waste_kg: 3.6,
                portions: 30,
                cost_idr: 390_000,
              },
            ],
          };
        }
        if (args.group_by === "cause") {
          return {
            groups: [{ cause: "spoilage", waste_kg: 3.6, portions: 30, cost_idr: 390_000 }],
          };
        }
        return {
          groups: days.map((date) => ({ date, waste_kg: 0.5, portions: 4, cost_idr: 52_000 })),
        };
      }),
      tool("get_sales", () => ({
        rows: days.map((date) => ({ date, item_id: ITEM_ID, qty_sold: 40 })),
      })),
      tool("get_prep_log", () => ({ rows: [] })),
      tool("list_entries", () => ({ entries: [] })),
    ],
  } as unknown as McpServer;
}

function makeStepContext(servers: readonly McpServer[]): StepContext {
  return {
    run: {
      id: "run-1",
      outletId: OUTLET_ID,
      location: "Jakarta",
      timezone: "Asia/Jakarta",
      businessDate: "2026-03-19",
    },
    db: {} as Db,
    outputs: {},
    servers,
    trace: { name: "test-trace" },
    observability: { observers: {} },
    signal: new AbortController().signal,
    onSave: () => undefined,
  };
}

describe("analyze step knowledge forwarding", () => {
  it("forwards knowledge into investigateSpike when configured", async () => {
    const model = new RecordingModel();
    const steps = defaultSteps({
      model,
      knowledge: {
        store: { search: vi.fn().mockResolvedValue([]) },
        embeddingModel: stubEmbeddingModel,
      },
    });

    await steps.analyze.run(makeStepContext([makeSpikeServer()]));

    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]!.tools.map((t) => t.name)).toContain(SEARCH_KNOWLEDGE_TOOL_NAME);
  });

  it("runs analyze without search_knowledge when knowledge is omitted", async () => {
    const model = new RecordingModel();
    const steps = defaultSteps({ model });

    await steps.analyze.run(makeStepContext([makeSpikeServer()]));

    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]!.tools.map((t) => t.name)).not.toContain(SEARCH_KNOWLEDGE_TOOL_NAME);
  });
});
