/**
 * The model-written text that reports carry verbatim (#64, ADR 0022): a spike investigator's
 * evidence ("Penjelasan") and a forecast adjustor's reason ("Alasan"). Each case regenerates one
 * from the seeded mock data, so its tool results are the data the text must stay within.
 */
export type FaithfulnessCase =
  | {
      id: string;
      kind: "spike";
      outlet: string;
      /** The business date of the spike (YYYY-MM-DD). */
      date: string;
      item: string;
    }
  | {
      id: string;
      kind: "forecast";
      outlet: string;
      /** The day forecast (YYYY-MM-DD); the run's business date is the day before. */
      date: string;
    };

const WARUNG = "Warung Rina";
const MINANG = "Rumah Makan Sari Minang";

/**
 * Waste spikes the Analyze step flags in the default mock data, chosen to vary: the week before
 * Ramadan, Ramadan desserts, Eid leftovers, perishables, and late single-item spikes. Checked on
 * 2026-12-01 against `findSpikes` over every mock day (94 spikes).
 */
const SPIKES: [outlet: string, date: string, item: string][] = [
  [WARUNG, "2026-02-15", "Nasi Putih"],
  [WARUNG, "2026-02-23", "Gado-gado"],
  [WARUNG, "2026-03-14", "Es Campur"],
  [WARUNG, "2026-03-21", "Nasi Putih"],
  [WARUNG, "2026-04-01", "Ikan Bakar"],
  [MINANG, "2026-02-21", "Nasi Putih"],
  [MINANG, "2026-02-22", "Ayam Goreng"],
  [MINANG, "2026-03-12", "Kolak Pisang"],
  [MINANG, "2026-03-20", "Es Campur"],
  [MINANG, "2026-03-23", "Telur Balado"],
];

/** The held-out days with calendar events, when the forecast adjustor writes reasons (#63). */
const FORECAST_DAYS = ["2026-03-19", "2026-03-20", "2026-03-21", "2026-03-22", "2026-03-23"];

const kebab = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

export const faithfulnessCases: readonly FaithfulnessCase[] = [
  ...SPIKES.map(([outlet, date, item]) => ({
    id: `spike-${kebab(outlet)}-${date}-${kebab(item)}`,
    kind: "spike" as const,
    outlet,
    date,
    item,
  })),
  ...[WARUNG, MINANG].flatMap((outlet) =>
    FORECAST_DAYS.map((date) => ({
      id: `reason-${kebab(outlet)}-${date}`,
      kind: "forecast" as const,
      outlet,
      date,
    })),
  ),
];
