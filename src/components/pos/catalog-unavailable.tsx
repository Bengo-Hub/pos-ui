'use client';

import { CloudOff, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * Shown where products belong when none could be loaded. "No items found" there would tell the
 * cashier the shop has no such product, which nobody knows until the list loads.
 */
export function CatalogUnavailable({
  offline = false, onRetry, className,
}: {
  /** The till is offline and has never saved this outlet's products. */
  offline?: boolean;
  onRetry?: () => void;
  className?: string;
}) {
  return (
    <div
      role="alert"
      data-testid="pos-catalog-unavailable"
      className={cn('flex flex-col items-center justify-center gap-2 p-4 text-center text-muted-foreground', className)}
    >
      <CloudOff className="h-8 w-8 opacity-40" />
      <p className="text-sm font-medium text-foreground">{offline ? 'You are offline' : 'Products could not be loaded'}</p>
      <p className="max-w-xs text-xs">
        {offline
          ? 'This till has no saved products yet. They load when the connection is back.'
          : 'This does not mean they are out of stock. Check the connection and try again.'}
      </p>
      {onRetry && !offline && (
        <button
          type="button"
          onClick={onRetry}
          className="mt-1 inline-flex items-center gap-1.5 rounded-xl border border-border bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
        >
          <RefreshCw className="h-4 w-4" /> Try again
        </button>
      )}
    </div>
  );
}
