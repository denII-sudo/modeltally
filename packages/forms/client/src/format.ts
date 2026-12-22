// One human formatter for the whole client: ru-RU grouping, decimal
// comma and half-even rounding. Raw scaled/micros values are only
// rendered from drill-down details, never by these functions.

/** Half-even quotient for non-negative bigints (human rounding). */
export function roundHalfEvenDiv(value: bigint, divisor: bigint): bigint {
  const q = value / divisor;
  const r = value % divisor;
  const twice = r * 2n;
  if (twice > divisor) return q + 1n;
  if (twice === divisor && q % 2n === 1n) return q + 1n;
  return q;
}

/** Grouped integer with a narrow no-break space: `1 670`. */
export function groupInt(value: bigint): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString();
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return `${negative ? "−" : ""}${grouped}`;
}

/** ru-RU percent, one decimal, half-even: `81,1%`, `12%`, `<0,1%`. */
export function formatPercentHuman(scaled: string): string {
  let value: bigint;
  try { value = BigInt(scaled); } catch { return scaled; }
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const tenths = roundHalfEvenDiv(abs, 100_000n);
  if (tenths === 0n) return abs === 0n ? "0%" : "<0,1%";
  const whole = tenths / 10n;
  const frac = tenths % 10n;
  return `${negative ? "−" : ""}${groupInt(whole)}${frac === 0n ? "" : `,${frac.toString()}`}%`;
}

/** Money from exact scaled USD: `$25,86`, below a cent `$0,004`.
 *  exact_scaled_usd is micros × 10^10, so cents = value / 10^14. */
export function formatMoneyHuman(scaledExact: string): string {
  let value: bigint;
  try { value = BigInt(scaledExact); } catch { return scaledExact; }
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const cents = roundHalfEvenDiv(abs, 100_000_000_000_000n);
  const sign = negative && abs !== 0n ? "−" : "";
  if (cents >= 1n) {
    const dollars = cents / 100n;
    const rest = (cents % 100n).toString().padStart(2, "0");
    return rest === "00" ? `${sign}$${groupInt(dollars)}` : `${sign}$${groupInt(dollars)},${rest}`;
  }
  const thousandths = roundHalfEvenDiv(abs, 10_000_000_000_000n);
  if (thousandths > 0n) return `${sign}$0,${thousandths.toString().padStart(3, "0")}`;
  return abs === 0n ? "$0" : "<$0,001";
}

/** Money from USD micros (catalog prices, denominators). */
export function formatUsdMicrosHuman(micros: string): string {
  let value: bigint;
  try { value = BigInt(micros); } catch { return micros; }
  const cents = roundHalfEvenDiv(value, 10_000n);
  if (cents >= 1n) {
    const dollars = cents / 100n;
    const rest = (cents % 100n).toString().padStart(2, "0");
    return rest === "00" ? `$${groupInt(dollars)}` : `$${groupInt(dollars)},${rest}`;
  }
  const thousandths = roundHalfEvenDiv(value, 1_000n);
  if (thousandths > 0n) return `$0,${thousandths.toString().padStart(3, "0")}`;
  return value === 0n ? "$0" : "<$0,001";
}

/** Token counts compactly: `40,3M`, `1,2K`; full value stays in title. */
export function formatTokensHuman(count: string): string {
  let value: bigint;
  try { value = BigInt(count); } catch { return count; }
  if (value >= 1_000_000n) {
    const tenths = roundHalfEvenDiv(value, 100_000n);
    const whole = tenths / 10n;
    const frac = tenths % 10n;
    return `${groupInt(whole)}${frac === 0n ? "" : `,${frac.toString()}`}M`;
  }
  if (value >= 1_000n) {
    const tenths = roundHalfEvenDiv(value, 100n);
    const whole = tenths / 10n;
    const frac = tenths % 10n;
    return `${groupInt(whole)}${frac === 0n ? "" : `,${frac.toString()}`}K`;
  }
  return groupInt(value);
}

export function formatCountHuman(count: string | undefined): string {
  if (count === undefined) return "неизвестно";
  try { return groupInt(BigInt(count)); } catch { return count; }
}

export function pluralRu(n: number, forms: readonly [string, string, string]): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return forms[0];
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms[1];
  return forms[2];
}

/** Catalog multiplier: `×2`, `×0,5`. */
export function formatFactor(scaled: string): string {
  let value: bigint;
  try { value = BigInt(scaled); } catch { return scaled; }
  const whole = value / 10_000n;
  const frac = (value % 10_000n).toString().padStart(4, "0").replace(/0+$/, "");
  return `×${whole.toString()}${frac === "" ? "" : `,${frac}`}`;
}
