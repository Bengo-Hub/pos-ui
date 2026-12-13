/**
 * Interchangeable items at the till (C37). Pure, so node tests cover it.
 *
 * inventory-api owns the link between items (a substitute group or one-way alternatives) behind
 * a tenant setting, off by default. When a sale asks for more than the till knows is in stock,
 * the till offers an alternative that is in stock at this outlet. A swap sells the alternative
 * (stock comes off the item that actually left the shelf) and records what the customer asked
 * for on the line, which feeds the substitutions report.
 */

export interface AlternativeItem {
  item_id: string;
  name: string;
  sku?: string;
  relation?: 'group' | 'alternative' | string;
  on_hand?: number;
  available: number;
}

/** Offer alternatives only when the stock is known and the cart now asks for more. */
export function shouldOfferAlternatives(stockQuantity: number | undefined, qtyInCart: number): boolean {
  return typeof stockQuantity === 'number' && qtyInCart > stockQuantity;
}

/** The first alternative in stock that this till can sell (inventory already sorts in-stock first). */
export function pickAlternative(alts: AlternativeItem[], onMenu: (itemId: string) => boolean): AlternativeItem | undefined {
  return alts.find((a) => a.available > 0 && onMenu(a.item_id));
}

interface SwappableLine {
  id: string;
  name: string;
  quantity: number;
  substitutedFor?: { item_id: string; name: string };
}

/** Move qty units of line fromId onto the alternative, marking what the customer asked for. */
export function swapLine<L extends SwappableLine, A extends Omit<L, 'quantity' | 'substitutedFor'>>(
  cart: L[], fromId: string, alt: A, qty: number,
): L[] {
  const from = cart.find((l) => l.id === fromId);
  if (!from || qty <= 0) return cart;
  const moved = Math.min(qty, from.quantity);
  const asked = from.substitutedFor ?? { item_id: from.id, name: from.name };
  const out: L[] = [];
  let merged = false;
  for (const l of cart) {
    if (l.id === fromId) {
      if (l.quantity - moved > 0) out.push({ ...l, quantity: l.quantity - moved });
      continue;
    }
    if (l.id === alt.id && l.substitutedFor?.item_id === asked.item_id) {
      out.push({ ...l, quantity: l.quantity + moved });
      merged = true;
      continue;
    }
    out.push(l);
  }
  if (!merged) out.push({ ...(alt as unknown as L), quantity: moved, substitutedFor: asked });
  return out;
}
