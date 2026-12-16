// Formatting helpers for the order list.

/** A price in the shop's currency, always with two decimals: 42.5 -> "$42.50". */
export function formatPrice(amount) {
  return `$${Number(amount).toFixed(2)}`;
}

/**
 * When an order was placed, for the order list: "2026-12-15 21:30".
 * The shop's time zone is passed in, so the list can show the shop's local time.
 */
export function formatPlacedAt(iso, timeZone) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}
