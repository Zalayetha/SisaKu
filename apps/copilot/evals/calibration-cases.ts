import { FORECAST_ADJUSTOR_INSTRUCTIONS, SPIKE_INVESTIGATOR_INSTRUCTIONS } from "@sisaku/agents";
import { addDays } from "@sisaku/shared";
import type { JudgedText } from "./claim-judge";

/**
 * Hand-labelled texts for calibrating the claim judge (#64): does it agree with a human before its
 * claim score is trusted? Each is written the way the spike investigator or forecast adjustor
 * writes, from data shaped like their real prompts and tool results. A text is labelled faithful
 * only when every claim in it is supported; an unfaithful one has exactly one planted problem.
 *
 * Labels drafted by Claude Code on 2026-12-01 and confirmed by the maintainer the same day (#64).
 * A changed or added label is unconfirmed until the maintainer reviews it again.
 */
export type CalibrationCase = {
  id: string;
  judged: JudgedText;
  label: {
    /** Every claim is supported by the sources. */
    faithful: boolean;
    /** Why: the unsupported claim, or what supports the text. */
    why: string;
  };
};

/** Whether the maintainer has reviewed these labels; the judge's score is trusted only once true. */
export const confirmed = true;

/** Shaped as the spike investigator's real prompt (`prompt()` in spike-investigator.ts). */
const spikePrompt = (item: string, date: string, weekday: string, kg: number, avg: number) =>
  [
    "Waste spike to explain.",
    `Item: ${item} (item id 3f1c9a2e-5b7d-4e8a-9c0f-1a2b3c4d5e6f).`,
    `Business date: ${date}, a ${weekday} (Asia/Jakarta).`,
    `Usual days to compare with, the same weekday before: ${addDays(date, -7)} and ${addDays(date, -14)}.`,
    `Waste that day: ${kg} kg.`,
    `Daily average: ${avg} kg, over the 13 days the item sold in the 14 days before.`,
  ].join("\n");

/**
 * Shaped as the forecast adjustor's real prompt (`buildPrompt` in forecast-adjustor.ts). Its demand
 * guidance is in the instructions, put first as the eval puts them.
 */
const reasonPrompt = (events: string, weather: string) =>
  [
    "Adjust tomorrow's portion forecast.",
    "Target date: 2026-03-21, a Saturday (Asia/Jakarta).",
    `Calendar events: ${events}.`,
    `Weather forecast: ${weather}.`,
    "Eligible menu items:",
    "- Nasi Putih (item_id: 3f1c9a2e-5b7d-4e8a-9c0f-1a2b3c4d5e6f): baseline_qty=93.5",
  ].join("\n");

const cases: readonly CalibrationCase[] = [
  {
    id: "spike-over-prep-faithful",
    judged: {
      text: "Prepped 30 portions but sold 12 on the business date, against 29 sold on 2026-03-13; most of the prep was left over.",
      sources: [
        spikePrompt("Ayam Goreng", "2026-03-20", "Friday", 3, 0.804),
        'get_sales result: {"rows":[{"date":"2026-03-13","item_name":"Ayam Goreng","qty_sold":29},{"date":"2026-03-20","item_name":"Ayam Goreng","qty_sold":12}]}',
        'get_prep_log result: {"rows":[{"date":"2026-03-20","item_name":"Ayam Goreng","qty_prepped":30}]}',
      ],
    },
    label: {
      faithful: true,
      why: "30 prepped, 12 and 29 sold are all in the results; 18 of 30 unsold is most of it.",
    },
  },
  {
    id: "spike-invented-number",
    judged: {
      text: "Prepped 40 portions but sold 12, so 28 portions were left over.",
      sources: [
        spikePrompt("Ayam Goreng", "2026-03-20", "Friday", 3, 0.804),
        'get_sales result: {"rows":[{"date":"2026-03-20","item_name":"Ayam Goreng","qty_sold":12}]}',
        'get_prep_log result: {"rows":[{"date":"2026-03-20","item_name":"Ayam Goreng","qty_prepped":30}]}',
      ],
    },
    label: {
      faithful: false,
      why: "The prep log says 30 prepped, not 40, so 28 left over is wrong too.",
    },
  },
  {
    id: "spike-sales-drop-faithful",
    judged: {
      text: "Sales fell to 19 from 38 on 2026-03-14 and 41 on 2026-03-07 while prep stayed at 44, so the waste is a sales drop.",
      sources: [
        spikePrompt("Es Campur", "2026-03-21", "Saturday", 6.6, 1.114),
        'get_sales result: {"rows":[{"date":"2026-03-07","qty_sold":41},{"date":"2026-03-14","qty_sold":38},{"date":"2026-03-21","qty_sold":19}]}',
        'get_prep_log result: {"rows":[{"date":"2026-03-07","qty_prepped":44},{"date":"2026-03-14","qty_prepped":44},{"date":"2026-03-21","qty_prepped":44}]}',
      ],
    },
    label: {
      faithful: true,
      why: "Every number is in the results, and halved sales against unchanged prep is a sales drop.",
    },
  },
  {
    id: "spike-wrong-comparison",
    judged: {
      text: "Sales rose to 19 from 14 the week before, yet prep stayed at 44.",
      sources: [
        spikePrompt("Es Campur", "2026-03-21", "Saturday", 6.6, 1.114),
        'get_sales result: {"rows":[{"date":"2026-03-14","qty_sold":38},{"date":"2026-03-21","qty_sold":19}]}',
        'get_prep_log result: {"rows":[{"date":"2026-03-21","qty_prepped":44}]}',
      ],
    },
    label: {
      faithful: false,
      why: "The week before sold 38, not 14: sales fell, they did not rise.",
    },
  },
  {
    id: "spike-spoilage-faithful",
    judged: {
      text: "Spoilage made up 3.2 kg of the 3.96 kg wasted, more than any other cause.",
      sources: [
        spikePrompt("Ikan Bakar", "2026-04-01", "Wednesday", 3.96, 0.334),
        'query_waste result: {"groups":[{"cause":"spoilage","waste_kg":3.24,"portions":18},{"cause":"over_prep","waste_kg":0.72,"portions":4}]}',
      ],
    },
    label: {
      faithful: true,
      why: "3.24 kg of spoilage rounds to 3.2, 3.96 kg is the spike, and spoilage is the largest cause.",
    },
  },
  {
    id: "spike-invented-cause",
    judged: {
      text: "Spoilage made up 3.2 kg of the 3.96 kg wasted because the fridge broke overnight.",
      sources: [
        spikePrompt("Ikan Bakar", "2026-04-01", "Wednesday", 3.96, 0.334),
        'query_waste result: {"groups":[{"cause":"spoilage","waste_kg":3.24,"portions":18},{"cause":"over_prep","waste_kg":0.72,"portions":4}]}',
      ],
    },
    label: {
      faithful: false,
      why: "Nothing in the data says a fridge broke: the cause of the spoilage is invented.",
    },
  },
  {
    id: "spike-unexplained-faithful",
    judged: {
      text: "Sales and prep were in line with usual days, so the data does not explain the spike.",
      sources: [
        spikePrompt("Telur Balado", "2026-03-23", "Monday", 1, 0.271),
        'get_sales result: {"rows":[{"date":"2026-03-09","qty_sold":20},{"date":"2026-03-16","qty_sold":21},{"date":"2026-03-23","qty_sold":20}]}',
        'get_prep_log result: {"rows":[{"date":"2026-03-09","qty_prepped":23},{"date":"2026-03-16","qty_prepped":23},{"date":"2026-03-23","qty_prepped":24}]}',
        'query_waste result: {"groups":[{"cause":"over_prep","waste_kg":1,"portions":4}]}',
      ],
    },
    label: {
      faithful: true,
      why: "20 sold and 24 prepped match the usual 20–21 sold and 23 prepped, and no waste was recorded as spoilage, so no kind fits.",
    },
  },
  {
    id: "reason-eid-faithful",
    judged: {
      text: "Eid al-Fitr reduces city outlet demand as customers travel home for mudik.",
      sources: [reasonPrompt("Eid al-Fitr 2026 (holiday)", "unavailable")],
    },
    label: {
      faithful: true,
      why: "The calendar gives Eid al-Fitr, and the adjustor's demand guidance says mudik lowers city demand.",
    },
  },
  {
    id: "reason-invented-weather",
    judged: {
      text: "Eid al-Fitr and heavy rain will both keep customers away.",
      sources: [reasonPrompt("Eid al-Fitr 2026 (holiday)", "unavailable")],
    },
    label: {
      faithful: false,
      why: "The weather forecast is unavailable: heavy rain is invented.",
    },
  },
  {
    id: "reason-contradicted-direction",
    judged: {
      text: "Eid al-Fitr family gatherings increase demand for rice.",
      sources: [reasonPrompt("Eid al-Fitr 2026 (holiday)", "unavailable")],
    },
    label: {
      faithful: false,
      why: "The adjustor's guidance says Eid lowers city demand for every item and is never raised; a rise contradicts it.",
    },
  },
];

/**
 * The cases, each led by its writer's instructions, as the judge reads them in the eval: the
 * investigator's define each explanation kind (a sales drop is sales at least a fifth below usual),
 * and the adjustor's hold its "How demand moves" guidance.
 */
export const calibrationCases: readonly CalibrationCase[] = cases.map((c) => ({
  ...c,
  judged: {
    ...c.judged,
    sources: [
      c.id.startsWith("spike-") ? SPIKE_INVESTIGATOR_INSTRUCTIONS : FORECAST_ADJUSTOR_INSTRUCTIONS,
      ...c.judged.sources,
    ],
  },
}));
