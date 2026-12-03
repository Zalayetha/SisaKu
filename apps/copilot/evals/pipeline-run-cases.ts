// Ordinary nights for the pipeline run eval (#143): nothing is planted, the mock data is as seeded.

const WARUNG = "Warung Rina";
const MINANG = "Rumah Makan Sari Minang";

/**
 * - quiet: no waste spike on the business date and no calendar day ahead, so no model is called
 * - spike: the Analyze step flags at least one spike, and the investigator explains it
 * - lebaran: spikes, and the day forecast is around Eid al-Fitr, so both agents run
 */
export type NightKind = "quiet" | "spike" | "lebaran";

export type PipelineRunCase = {
  id: string;
  outlet: string;
  /** The run's business date (YYYY-MM-DD). The run forecasts the day after. */
  date: string;
  metadata: { kind: NightKind };
};

/**
 * Two nights of each kind, one per outlet. Checked on 2026-12-03 against the Analyze step's spike
 * rule (over 1 kg and over twice the item's average on the last 14 days it was sold) over the
 * default mock data: 2026-03-25 and 2026-03-27 have no spike, 2026-03-14 flags Es Campur,
 * 2026-03-12 Sayur Lodeh and Kolak Pisang, 2026-03-19 four items and 2026-03-20 four. The forecast
 * adjustor runs when the day forecast is 19 to 23 March (#63). None is a Sunday, so no weekly
 * report is written. Every forecast day is in the mock data, so prep can be compared with sales.
 */
export const pipelineRunCases: readonly PipelineRunCase[] = [
  { id: "quiet-warung-rina-2026-03-25", outlet: WARUNG, date: "2026-03-25", kind: "quiet" },
  { id: "quiet-sari-minang-2026-03-27", outlet: MINANG, date: "2026-03-27", kind: "quiet" },
  { id: "spike-warung-rina-2026-03-14", outlet: WARUNG, date: "2026-03-14", kind: "spike" },
  { id: "spike-sari-minang-2026-03-12", outlet: MINANG, date: "2026-03-12", kind: "spike" },
  { id: "lebaran-warung-rina-2026-03-19", outlet: WARUNG, date: "2026-03-19", kind: "lebaran" },
  { id: "lebaran-sari-minang-2026-03-20", outlet: MINANG, date: "2026-03-20", kind: "lebaran" },
].map(({ kind, ...c }) => ({ ...c, metadata: { kind: kind as NightKind } }));
