// Modifier (cooking style, accompaniment, size, topping, ...) choices for the till, in one place.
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
  /** What the choice is (preparation, accompaniment, choice, extra, removal) and the words
   *  printed in front of it. Kept with the line, so an old bill reads as it was sold. */
  kind?: string;
  line_label?: string;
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
        ...(group.kind ? { kind: group.kind } : {}),
        ...(group.lineLabel ? { line_label: group.lineLabel } : {}),
      });
    }
  }
  return out;
}

export const modifiersTotal = (details: SelectedModifierDetail[]) =>
  details.reduce((sum, m) => sum + m.price_adjustment, 0);

/** What is chosen when a dish opens: the defaults, never more than the group allows. */
export function defaultSelections(groups: ModifierGroup[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const group of groups) {
    const ids = group.options.filter((o) => o.isDefault).map((o) => o.id);
    if (ids.length > 0) out[group.id] = ids.slice(0, group.maxSelections || ids.length);
  }
  return out;
}

/** Enough options are chosen in the group. A required group always needs at least one. */
export function groupIsComplete(group: ModifierGroup, selected: string[] | undefined): boolean {
  return !group.isRequired || (selected?.length ?? 0) >= Math.max(1, group.minSelections);
}

/** Groups under one heading per kind, in the order the menu sends them (cooking style first). */
export function groupsByKind(groups: ModifierGroup[]): { kind: string; label: string; groups: ModifierGroup[] }[] {
  const sections: { kind: string; label: string; groups: ModifierGroup[] }[] = [];
  for (const group of groups) {
    const kind = group.kind ?? '';
    let section = sections.find((s) => s.kind === kind);
    if (!section) {
      section = { kind, label: group.kindLabel ?? '', groups: [] };
      sections.push(section);
    }
    section.groups.push(group);
  }
  return sections;
}

/** The order the kinds print in, the same as pos-api's linechoices. */
const KIND_ORDER = ['preparation', 'accompaniment', 'choice', 'extra', 'removal'];

/** Words an option name may already start with, so "No onions" under No reads "No: Onions". */
const SPOKEN_PREFIX: Record<string, string[]> = {
  accompaniment: ['with'],
  extra: ['extra', 'add'],
  removal: ['no', 'without'],
};

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

const position = (kind: string) => (KIND_ORDER.includes(kind) ? KIND_ORDER.indexOf(kind) : KIND_ORDER.length);

function withoutPrefix(name: string, prefixes: string[]): string {
  for (const p of prefixes) {
    if (!name.toLowerCase().startsWith(`${p.toLowerCase()} `)) continue;
    const rest = name.slice(p.length).trim();
    return rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : name;
  }
  return name;
}

/**
 * The options chosen on a line as lines of text, one per kind: "Wet fry", "With: Chips,
 * Kachumbari", "Extra: Cheese", "No: Onions". Takes a cart line's details or the
 * metadata.modifiers of a server line. The same rule as pos-api's linechoices.Lines, so the till,
 * its own dockets and the server's dockets read the same. Options of older bills have no kind and
 * keep a line each, "Group: Option".
 */
export function choiceLines(chosen: unknown): string[] {
  const rows: { kind: string; label: string; names: string[] }[] = [];
  for (const entry of Array.isArray(chosen) ? chosen : []) {
    const m = (typeof entry === 'string' ? { option_name: entry } : (entry ?? {})) as Record<string, unknown>;
    const name = text(m.option_name) || text(m.name) || text(m.optionName);
    if (!name) continue;
    const kind = text(m.kind);
    if (!kind) {
      const group = text(m.group_name) || text(m.groupName);
      rows.push({ kind, label: group.toLowerCase() === name.toLowerCase() ? '' : group, names: [name] });
      continue;
    }
    const label = text(m.line_label);
    let row = rows.find((r) => r.kind === kind && r.label === label);
    if (!row) {
      row = { kind, label, names: [] };
      rows.push(row);
    }
    row.names.push(label ? withoutPrefix(name, [label, ...(SPOKEN_PREFIX[kind] ?? [])]) : name);
  }
  return rows
    .sort((a, b) => position(a.kind) - position(b.kind))
    .map((r) => (r.label ? `${r.label}: ${r.names.join(', ')}` : r.names.join(', ')));
}
