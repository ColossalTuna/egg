import { formatEIValue, parseValueWithUnit } from 'lib';

/** A typed amount, plain or in game units (`10S`). NaN unless it is a finite number of at least 0. */
export function parseBudgetInput(raw: string): number {
  const text = raw.trim();
  if (!text) return NaN;
  const value = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? Number(text) : parseValueWithUnit(text, false);
  return value !== null && Number.isFinite(value) && value >= 0 ? value : NaN;
}

/** The typed amount in game units. Kept as typed when it is invalid or when the units would round it. */
export function normalizeBudgetInput(raw: string): string {
  const value = parseBudgetInput(raw);
  if (!Number.isFinite(value)) return raw;
  const formatted = formatBudgetValue(value);
  return parseBudgetInput(formatted) === value ? formatted : raw.trim();
}

/** A budget in game units, rounded to three decimals. */
export function formatBudgetValue(value: number): string {
  return formatEIValue(value, { trim: true });
}
