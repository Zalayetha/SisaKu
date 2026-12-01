import { describe, expect, it } from "vitest";
import {
  FORECAST_BAR,
  mape,
  meetsForecastBar,
  scoreForecasts,
  type ItemDay,
} from "./forecast-metrics";

describe("mape", () => {
  it("is 0 for a perfect forecast", () => {
    expect(
      mape([
        { actual: 10, predicted: 10 },
        { actual: 4, predicted: 4 },
      ]),
    ).toEqual({ mape: 0, scored: 2, skipped: 0 });
  });

  it("averages the absolute error as a share of the actual", () => {
    // |10 - 12| / 10 = 0.2, |20 - 15| / 20 = 0.25 → 0.225
    expect(
      mape([
        { actual: 10, predicted: 12 },
        { actual: 20, predicted: 15 },
      ]),
    ).toEqual({ mape: 0.225, scored: 2, skipped: 0 });
  });

  it("skips days with no sales and counts them", () => {
    expect(
      mape([
        { actual: 0, predicted: 5 },
        { actual: 10, predicted: 5 },
      ]),
    ).toEqual({ mape: 0.5, scored: 1, skipped: 1 });
  });

  it("has no MAPE when every day had no sales", () => {
    expect(mape([{ actual: 0, predicted: 3 }])).toEqual({ mape: null, scored: 0, skipped: 1 });
  });
});

describe("meetsForecastBar", () => {
  it("asks for a forecast at least 15% better than the baseline", () => {
    expect(FORECAST_BAR).toBe(0.15);
  });

  it("passes at exactly 15% better", () => {
    // (0.4 - 0.34) / 0.4 = 0.15, which floating point puts just under 0.15
    expect(meetsForecastBar({ forecast: 0.34, baseline: 0.4 })).toEqual({
      improvement: expect.closeTo(0.15, 9),
      passed: true,
    });
  });

  it("fails just under 15% better", () => {
    expect(meetsForecastBar({ forecast: 0.341, baseline: 0.4 }).passed).toBe(false);
  });

  it("fails a forecast worse than the baseline", () => {
    expect(meetsForecastBar({ forecast: 0.5, baseline: 0.4 })).toEqual({
      improvement: expect.closeTo(-0.25, 9),
      passed: false,
    });
  });

  it("fails without dividing by zero when the baseline is perfect", () => {
    expect(meetsForecastBar({ forecast: 0, baseline: 0 })).toEqual({
      improvement: null,
      passed: false,
    });
  });
});

describe("scoreForecasts", () => {
  const day = (over: Partial<ItemDay>): ItemDay => ({
    outlet: "Warung Rina",
    item_id: "nasi",
    item_name: "Nasi Putih",
    date: "2026-03-20",
    actual: 10,
    forecast: 10,
    statistical: 10,
    last_week: 10,
    ...over,
  });

  it("scores each item and all items together, for the forecast and both baselines", () => {
    const score = scoreForecasts([
      day({ actual: 10, forecast: 9, statistical: 8, last_week: 5 }),
      day({ date: "2026-03-21", actual: 20, forecast: 20, statistical: 16, last_week: 30 }),
      day({
        item_id: "es",
        item_name: "Es Campur",
        actual: 4,
        forecast: 5,
        statistical: 5,
        last_week: 4,
      }),
      day({
        item_id: "es",
        item_name: "Es Campur",
        date: "2026-03-21",
        actual: 0,
        forecast: 3,
        statistical: 3,
        last_week: 2,
      }),
    ]);

    expect(score.items).toEqual([
      {
        outlet: "Warung Rina",
        item_id: "nasi",
        item_name: "Nasi Putih",
        // (0.1 + 0) / 2, (0.2 + 0.2) / 2, (0.5 + 0.5) / 2
        forecast_mape: expect.closeTo(0.05, 9),
        statistical_mape: expect.closeTo(0.2, 9),
        last_week_mape: expect.closeTo(0.5, 9),
        scored: 2,
        skipped: 0,
      },
      {
        outlet: "Warung Rina",
        item_id: "es",
        item_name: "Es Campur",
        forecast_mape: expect.closeTo(0.25, 9),
        statistical_mape: expect.closeTo(0.25, 9),
        last_week_mape: 0,
        scored: 1,
        skipped: 1,
      },
    ]);
    // Over the 3 scored item-days: (0.1 + 0 + 0.25) / 3, (0.2 + 0.2 + 0.25) / 3, (0.5 + 0.5 + 0) / 3
    expect(score.overall).toEqual({
      forecast_mape: expect.closeTo(0.35 / 3, 9),
      statistical_mape: expect.closeTo(0.65 / 3, 9),
      last_week_mape: expect.closeTo(1 / 3, 9),
      improvement: expect.closeTo(0.65, 9),
      passed: true,
      scored: 3,
      skipped: 1,
    });
  });

  it("refuses to score when no item-day had sales", () => {
    expect(() => scoreForecasts([day({ actual: 0 })])).toThrow("No held-out item-day had sales");
  });
});
