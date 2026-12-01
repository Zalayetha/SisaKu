import {
  Usage,
  type CompletionModel,
  type CompletionRequest,
  type CompletionResponse,
  type JsonValue,
} from "@anvia/core";

export type Answer = { tool: string; input: JsonValue } | { text: string } | { hang: true };

/**
 * Answers by the user's message, so cases can run concurrently: the first request of a turn
 * gets the scripted answer, the request after a tool result gets a short text reply.
 */
export class ByMessageModel implements CompletionModel {
  readonly provider = "stub";
  readonly modelId = "by-message";
  readonly capabilities = {
    streaming: false,
    tools: true,
    toolChoice: true,
    imageInput: true,
    documentInput: false,
    outputSchema: false,
    reasoning: false,
  };
  readonly requests: CompletionRequest[] = [];
  constructor(private readonly answers: Record<string, Answer>) {}

  async completion(request: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(structuredClone(request));
    const base = { usage: Usage.empty(), rawResponse: {} };
    const last = request.chatHistory.at(-1);
    if (last?.role === "tool") {
      return { ...base, choice: [{ type: "text", text: "Selesai." }], finishReason: "stop" };
    }
    const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content);
    const answer = Object.entries(this.answers).find(([message]) => text.includes(message))?.[1];
    if (!answer) throw new Error(`no scripted answer for ${text}`);
    if ("hang" in answer) return new Promise(() => undefined);
    if ("text" in answer) {
      return { ...base, choice: [{ type: "text", text: answer.text }], finishReason: "stop" };
    }
    return {
      ...base,
      choice: [
        {
          type: "tool-call",
          toolCallId: `call-${this.requests.length}`,
          toolName: answer.tool,
          input: answer.input,
        },
      ],
      finishReason: "tool-calls",
    };
  }
}

/** What the forecast adjustor's prompt asks about: tomorrow's date and the eligible baselines. */
export type ForecastPrompt = {
  targetDate: string;
  items: { item_id: string; item_name: string; baseline_qty: number }[];
};

/**
 * Answers the forecast adjustor from a script, given its prompt read back into the target date
 * and items, so a test can adjust baselines without a real model.
 */
export class ForecastModel implements CompletionModel {
  readonly provider = "stub";
  readonly modelId = "forecast-script";
  readonly capabilities = {
    streaming: false,
    tools: false,
    toolChoice: false,
    imageInput: false,
    documentInput: false,
    outputSchema: false,
    reasoning: false,
  };
  readonly prompts: ForecastPrompt[] = [];
  constructor(
    private readonly answer: (
      prompt: ForecastPrompt,
    ) => { item_id: string; adjusted_qty: number; reason: string }[] | Error,
  ) {}

  async completion(request: CompletionRequest): Promise<CompletionResponse> {
    const last = request.chatHistory.at(-1);
    const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content);
    const targetDate = /Target date: (\d{4}-\d{2}-\d{2})/.exec(text)?.[1] ?? "";
    const items = [...text.matchAll(/^- (.+) \(item_id: ([^)]+)\): baseline_qty=([\d.]+)/gm)].map(
      (m) => ({ item_name: m[1]!, item_id: m[2]!, baseline_qty: Number(m[3]) }),
    );
    const prompt = { targetDate, items };
    this.prompts.push(prompt);
    const answer = this.answer(prompt);
    if (answer instanceof Error) throw answer;
    return {
      usage: Usage.empty(),
      rawResponse: {},
      choice: [{ type: "text", text: JSON.stringify({ adjustments: answer }) }],
      finishReason: "stop",
    };
  }
}

/**
 * A claim judge from a script: answers each judging request with `answer(prompt)` as its submitted
 * verdict, the way Anvia's `llmJudge` asks for it (a required `submit` tool call).
 */
export class JudgeModel implements CompletionModel {
  readonly provider = "stub";
  readonly modelId = "judge-script";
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
  constructor(private readonly answer: (prompt: string) => JsonValue | Error) {}

  async completion(request: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(structuredClone(request));
    const last = request.chatHistory.at(-1);
    const prompt = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content);
    const answer = this.answer(prompt);
    if (answer instanceof Error) throw answer;
    return {
      usage: Usage.empty(),
      rawResponse: {},
      choice: [
        {
          type: "tool-call",
          toolCallId: `judge-${this.requests.length}`,
          toolName: "submit",
          input: answer,
        },
      ],
      finishReason: "tool-calls",
    };
  }
}
