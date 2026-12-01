/** How much lower the forecast's MAPE must be than the baseline's, as a share of it (#63). */
export const FORECAST_BAR = 0.15;

/** Allows for floating point, so a forecast exactly 15% better passes. */
const EPSILON = 1e-9;

export type Pair = { readonly actual: number; readonly predicted: number };

export type MapeResult = {
  /** Mean of |actual − predicted| / actual; null when no day had sales. */
  mape: number | null;
  /** Days scored. */
  scored: number;
  /** Days with no sales, which have no percentage error. */
  skipped: number;
};

/** Mean absolute percentage error, skipping days whose actual is 0. */
export function mape(pairs: readonly Pair[]): MapeResult {
  let sum = 0;
  let scored = 0;
  let skipped = 0;
  for (const { actual, predicted } of pairs) {
    if (actual === 0) {
      skipped++;
      continue;
    }
    sum += Math.abs(actual - predicted) / actual;
    scored++;
  }
  return { mape: scored === 0 ? null : sum / scored, scored, skipped };
}

/**
 * Whether the forecast's MAPE is at least `FORECAST_BAR` lower than the baseline's. A perfect
 * baseline cannot be beaten, so it fails with no improvement.
 */
export function meetsForecastBar({ forecast, baseline }: { forecast: number; baseline: number }): {
  improvement: number | null;
  passed: boolean;
} {
  if (baseline === 0) return { improvement: null, passed: false };
  const improvement = (baseline - forecast) / baseline;
  return { improvement, passed: improvement >= FORECAST_BAR - EPSILON };
}

/** One menu item on one held-out day: what sold, and what each method predicted. */
export type ItemDay = {
  readonly outlet: string;
  readonly item_id: string;
  readonly item_name: string;
  readonly date: string;
  /** Portions sold that day. */
  readonly actual: number;
  /** The Forecast step's stored forecast (`adjusted_qty`). */
  readonly forecast: number;
  /** The step's statistical baseline before any LLM adjustment (`baseline_qty`). */
  readonly statistical: number;
  /** Portions sold on the same weekday a week before. */
  readonly last_week: number;
};

export type Mapes = {
  forecast_mape: number | null;
  statistical_mape: number | null;
  last_week_mape: number | null;
  scored: number;
  skipped: number;
};

export type ItemScore = Pick<ItemDay, "outlet" | "item_id" | "item_name"> & Mapes;

export type OverallScore = {
  forecast_mape: number;
  statistical_mape: number;
  last_week_mape: number;
  /** How much lower the forecast's MAPE is than last week's, as a share of it. */
  improvement: number | null;
  passed: boolean;
  scored: number;
  skipped: number;
};

/** MAPE of the forecast and both baselines over the given item-days. */
export function mapes(days: readonly ItemDay[]): Mapes {
  const of = (predicted: (d: ItemDay) => number) =>
    mape(days.map((d) => ({ actual: d.actual, predicted: predicted(d) })));
  const forecast = of((d) => d.forecast);
  return {
    forecast_mape: forecast.mape,
    statistical_mape: of((d) => d.statistical).mape,
    last_week_mape: of((d) => d.last_week).mape,
    scored: forecast.scored,
    skipped: forecast.skipped,
  };
}

/**
 * MAPE of the forecast, its statistical baseline and "same weekday last week", per item and over
 * every item-day together. Only the overall forecast against last week is held to the bar.
 */
export function scoreForecasts(days: readonly ItemDay[]): {
  items: ItemScore[];
  overall: OverallScore;
} {
  const byItem = new Map<string, ItemDay[]>();
  for (const day of days) {
    const list = byItem.get(day.item_id) ?? [];
    list.push(day);
    byItem.set(day.item_id, list);
  }
  const items = [...byItem.values()].map((list) => {
    const { outlet, item_id, item_name } = list[0]!;
    return { outlet, item_id, item_name, ...mapes(list) };
  });

  const all = mapes(days);
  if (all.forecast_mape === null || all.statistical_mape === null || all.last_week_mape === null) {
    throw new Error("No held-out item-day had sales, so there is nothing to score");
  }
  const gate = meetsForecastBar({ forecast: all.forecast_mape, baseline: all.last_week_mape });
  return {
    items,
    overall: {
      forecast_mape: all.forecast_mape,
      statistical_mape: all.statistical_mape,
      last_week_mape: all.last_week_mape,
      ...gate,
      scored: all.scored,
      skipped: all.skipped,
    },
  };
}
