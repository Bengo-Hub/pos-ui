// Modifier (size, topping, ...) choices for the till, in one place.
// Pure functions only (run by node-tests/modifiers.test.ts).

import type { ModifierGroup } from '@/components/pos/modifier-modal';

/** A single chosen modifier, resolved to the exact catalog data at the moment it was
 *  selected. This is what gets sent to pos-api (metadata.modifiers), not the raw
 *  group to option-id map, since the server has no other way to know the option's
 *  name/price/sku without a second round trip. */
export interface SelectedModifierDetail {
  group_id: string;
  group_name: string;
  option_id: string;
  option_name: string;
  price_adjustment: number;
  sku?: string;
}

/** The chosen options (group id to option ids) with their catalog data, in menu order. */
export function selectedModifierDetails(
  groups: ModifierGroup[] | undefined,
  selections: Record<string, string[]> | undefined,
): SelectedModifierDetail[] {
  const out: SelectedModifierDetail[] = [];
  for (const group of groups ?? []) {
    for (const optionId of selections?.[group.id] ?? []) {
      const opt = group.options.find((o) => o.id === optionId);
      if (!opt) continue;
      out.push({
        group_id: group.id,
        group_name: group.name,
        option_id: opt.id,
        option_name: opt.name,
        price_adjustment: opt.price,
        sku: opt.sku,
      });
    }
  }
  return out;
}

export const modifiersTotal = (details: SelectedModifierDetail[]) =>
  details.reduce((sum, m) => sum + m.price_adjustment, 0);
