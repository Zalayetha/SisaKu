// Ordinary nights for the pipeline run eval (#143): nothing is planted, the mock data is as seeded.

const WARUNG = "Warung Rina";
const MINANG = "Rumah Makan Sari Minang";

/**
 * - quiet: no waste spike on the business date and no calendar day ahead, so no model is called
 * - spike: the Analyze step flags a spike, and the investigator explains it; no calendar day ahead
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
 * default mock data: 2026-03-25 and 2026-03-27 have no spike, 2026-02-10 flags Telur Balado,
 * 2026-02-12 Ayam Goreng, 2026-03-19 four items and 2026-03-20 four. The forecast adjustor runs
 * whenever the day forecast has a calendar event, and every day of Ramadan (18 February to 19
 * March 2026) is one: the spike nights come before it. A first choice of 12 and 14 March also ran
 * the adjustor. None is a Sunday, so no weekly report is written. Every forecast day is in the
 * mock data, so prep can be compared with sales.
 */
export const pipelineRunCases: readonly PipelineRunCase[] = [
  { id: "quiet-warung-rina-2026-03-25", outlet: WARUNG, date: "2026-03-25", kind: "quiet" },
  { id: "quiet-sari-minang-2026-03-27", outlet: MINANG, date: "2026-03-27", kind: "quiet" },
  { id: "spike-warung-rina-2026-02-10", outlet: WARUNG, date: "2026-02-10", kind: "spike" },
  { id: "spike-sari-minang-2026-02-12", outlet: MINANG, date: "2026-02-12", kind: "spike" },
  { id: "lebaran-warung-rina-2026-03-19", outlet: WARUNG, date: "2026-03-19", kind: "lebaran" },
  { id: "lebaran-sari-minang-2026-03-20", outlet: MINANG, date: "2026-03-20", kind: "lebaran" },
].map(({ kind, ...c }) => ({ ...c, metadata: { kind: kind as NightKind } }));
