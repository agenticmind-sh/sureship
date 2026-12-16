import { readFileSync } from 'node:fs';
import { formatPlacedAt, formatPrice } from './format.js';

/** The order list as rows to show: { id, customer, total, placed }. */
export function orderRows(file = new URL('../data/orders.json', import.meta.url)) {
  const { timeZone, orders } = JSON.parse(readFileSync(file, 'utf8'));
  return orders.map((o) => ({
    id: o.id,
    customer: o.customer,
    total: formatPrice(o.total),
    placed: formatPlacedAt(o.placedAt, timeZone),
  }));
}
