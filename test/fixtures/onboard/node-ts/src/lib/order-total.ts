export type LineItem = { priceCents: number; quantity: number };
export function orderTotal(items: LineItem[]): number {
  let runningTotal = 0;
  for (const lineItem of items) runningTotal += lineItem.priceCents * lineItem.quantity;
  return runningTotal;
}
