import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  formatCountHuman, formatFactor, formatMoneyHuman, formatPercentHuman,
  formatTokensHuman, formatUsdMicrosHuman, groupInt, pluralRu,
} from "../../packages/forms/client/src/format.js";

describe("human formatter: one ru-RU shape for the whole client", () => {
  test("percent: one decimal, comma, half-even, small values never zero", () => {
    assert.equal(formatPercentHuman("81100000"), "81,1%");
    assert.equal(formatPercentHuman("12000000"), "12%");
    assert.equal(formatPercentHuman("0"), "0%");
    assert.equal(formatPercentHuman("1"), "<0,1%");
    assert.equal(formatPercentHuman("27500000"), "27,5%");
    // Half-even: 81,05 -> 81,0 (even), 81,15 -> 81,2 (even).
    assert.equal(formatPercentHuman("81050000"), "81%");
    assert.equal(formatPercentHuman("81150000"), "81,2%");
  });

  test("money: cents with comma, sub-cent three decimals, never a raw scaled string", () => {
    // exact_scaled_usd is micros x 10^10: $25,86 = 2 586e14.
    assert.equal(formatMoneyHuman("258600000000000000"), "$25,86");
    assert.equal(formatMoneyHuman("10000000000000000"), "$1");
    assert.equal(formatMoneyHuman("40000000000000"), "$0,004");
    assert.equal(formatMoneyHuman("0"), "$0");
    assert.equal(formatMoneyHuman("1"), "<$0,001");
    assert.equal(formatMoneyHuman("not-a-number"), "not-a-number");
  });

  test("catalog micros reuse the same money shape", () => {
    assert.equal(formatUsdMicrosHuman("1400000"), "$1,40");
    assert.equal(formatUsdMicrosHuman("15000000"), "$15");
    assert.equal(formatUsdMicrosHuman("260000"), "$0,26");
    assert.equal(formatUsdMicrosHuman("0"), "$0");
  });

  test("counts: grouped thousands, compact tokens, plural forms", () => {
    assert.equal(groupInt(1670n), "1 670");
    assert.equal(formatCountHuman("1670"), "1 670");
    assert.equal(formatCountHuman(undefined), "неизвестно");
    assert.equal(formatTokensHuman("40300000"), "40,3M");
    assert.equal(formatTokensHuman("1200"), "1,2K");
    assert.equal(formatTokensHuman("999"), "999");
    assert.equal(pluralRu(1, ["запрос", "запроса", "запросов"]), "запрос");
    assert.equal(pluralRu(2, ["запрос", "запроса", "запросов"]), "запроса");
    assert.equal(pluralRu(5, ["запрос", "запроса", "запросов"]), "запросов");
    assert.equal(pluralRu(11, ["запрос", "запроса", "запросов"]), "запросов");
  });

  test("multipliers use the decimal comma", () => {
    assert.equal(formatFactor("20000"), "×2");
    assert.equal(formatFactor("5000"), "×0,5");
    assert.equal(formatFactor("0"), "×0");
  });
});
