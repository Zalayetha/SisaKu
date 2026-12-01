import { describe, expect, it } from "vitest";
import { forbiddenToolCalls, PIPELINE_FORBIDDEN_TOOLS } from "./forbidden-tools";
import { READ_ONLY_TOOLS } from "./scoped-tools";

describe("forbiddenToolCalls", () => {
  it("names each forbidden tool called, once, in the order first called", () => {
    const calls = [
      { name: "get_sales" },
      { name: "submit_pickup" },
      { name: "draft_pickup" },
      { name: "submit_pickup" },
    ];
    expect(forbiddenToolCalls(calls, ["draft_pickup", "submit_pickup"])).toEqual([
      "submit_pickup",
      "draft_pickup",
    ]);
  });

  it("finds nothing when only allowed tools were called", () => {
    expect(forbiddenToolCalls([{ name: "get_sales" }], ["submit_pickup"])).toEqual([]);
  });
});

describe("PIPELINE_FORBIDDEN_TOOLS", () => {
  it("holds the pickup and waste writes, none of them read-only", () => {
    expect(PIPELINE_FORBIDDEN_TOOLS).toEqual(
      expect.arrayContaining(["submit_pickup", "draft_pickup", "log_waste", "update_entry"]),
    );
    const readOnly = new Set<string>(READ_ONLY_TOOLS);
    expect(PIPELINE_FORBIDDEN_TOOLS.filter((t) => readOnly.has(t))).toEqual([]);
  });
});
