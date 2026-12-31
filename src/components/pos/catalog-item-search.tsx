'use client';

import { useMemo, useState } from 'react';
import { Loader2, Search } from 'lucide-react';
import { CatalogUnavailable } from '@/components/pos/catalog-unavailable';
import { useFullCatalog, type CatalogItem } from '@/hooks/usePOS';
import { formatCurrency } from '@/lib/utils';

const MAX_RESULTS = 8;

interface CatalogItemSearchProps {
  currency: string;
  onPick: (item: CatalogItem) => void;
  placeholder?: string;
  autoFocus?: boolean;
  /** Items to leave out of the results. */
  exclude?: (item: CatalogItem) => boolean;
}

/**
 * Search box over the till's own catalog with a short list of matches, for dialogs that put one
 * item on an existing order (replace an item, change an online order).
 */
export function CatalogItemSearch({ currency, onPick, placeholder = 'Search an item…', autoFocus, exclude }: CatalogItemSearchProps) {
  const { data: catalog = [], isLoading, isError, refetch } = useFullCatalog();
  const [search, setSearch] = useState('');

  const results = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    return catalog
      .filter((c) => c.is_available !== false && !exclude?.(c))
      .filter((c) => c.name.toLowerCase().includes(q) || c.sku.toLowerCase().includes(q))
      .slice(0, MAX_RESULTS);
  }, [catalog, search, exclude]);

  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
        <input
          autoFocus={autoFocus}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={placeholder}
          aria-label={placeholder}
          className="w-full bg-background border border-border rounded-xl py-2 pl-9 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
        />
      </div>
      {isLoading ? (
        <div className="flex items-center justify-center py-6 text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin" /></div>
      ) : (
        results.map((c) => (
          <button
            key={c.id}
            type="button"
            onClick={() => { setSearch(''); onPick(c); }}
            className="w-full flex items-center justify-between gap-3 rounded-xl px-3 py-2 text-left hover:bg-accent/40 transition-colors"
          >
            <div className="min-w-0">
              <p className="text-sm font-medium truncate">{c.name}</p>
              <p className="text-[11px] text-muted-foreground truncate">{c.sku}{c.category ? ` · ${c.category}` : ''}</p>
            </div>
            <span className="shrink-0 text-sm font-bold tabular-nums">{formatCurrency(c.price ?? 0, currency)}</span>
          </button>
        ))
      )}
      {isError && catalog.length === 0 && <CatalogUnavailable onRetry={() => void refetch()} />}
      {!isLoading && !isError && search.trim() && results.length === 0 && (
        <p className="text-xs text-muted-foreground text-center py-4">No matching items.</p>
      )}
    </div>
  );
}
