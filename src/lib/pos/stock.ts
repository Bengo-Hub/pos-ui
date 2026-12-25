/**
 * Stock a till can sell of a catalog item. A loose item sold from a pack (inventory-api
 * break_bulk, with the tenant's auto-open on) carries `stock_with_packs`: its own stock plus what
 * the sealed packs open into. A sale opens packs by itself, so that figure is what the badge,
 * the cart's In Stock column and the oversell guard count. Every other item uses
 * `stock_quantity`. Stock is display only and never blocks a sale.
 */
export interface StockFigures {
  stock_quantity?: number;
  stock_with_packs?: number;
}

/** What can be sold now: the pack figure when there is one, else the item's own stock. */
export function sellableStock(item: StockFigures): number | undefined {
  return typeof item.stock_with_packs === 'number' ? item.stock_with_packs : item.stock_quantity;
}

/** The item's own loose stock, only when sealed packs add to it (for "4 loose, 60 in packs"). */
export function looseStock(item: StockFigures): number | undefined {
  if (typeof item.stock_with_packs !== 'number' || typeof item.stock_quantity !== 'number') return undefined;
  return item.stock_with_packs > item.stock_quantity ? item.stock_quantity : undefined;
}
