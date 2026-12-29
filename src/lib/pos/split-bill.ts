/**
 * What each guest pays when a bill is split by item. Tested in node-tests/split-bill.test.ts.
 *
 * A discount on the whole bill is not in the line prices, so the guests share it in proportion to
 * what they had. Charging the plain line prices took more than the bill. When the bill is higher
 * than its lines (charges, tax added on top) the shares stay at the line prices and the window
 * asks for the rest.
 */
export function guestTotals(
  lines: Array<{ totalPrice: number }>,
  /** Guest number of each line, 0 while unassigned. */
  assignments: number[],
  billTotal: number,
): Map<number, number> {
  const linesTotal = lines.reduce((sum, l) => sum + l.totalPrice, 0);
  const share = linesTotal > billTotal ? billTotal / linesTotal : 1;
  const totals = new Map<number, number>();
  lines.forEach((l, i) => {
    const guest = assignments[i] ?? 0;
    totals.set(guest, (totals.get(guest) ?? 0) + l.totalPrice * share);
  });
  // Up to the next cent, so the guests together never fall a cent short of the bill.
  for (const [guest, amount] of totals) totals.set(guest, Math.ceil(Math.round(amount * 1e6) / 1e4) / 100);
  return totals;
}
