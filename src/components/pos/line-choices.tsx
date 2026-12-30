import { choiceLines } from '@/lib/pos/modifiers';
import { cn } from '@/lib/utils';

/** The options chosen on a dish, one line per kind under its name. Shows nothing without any. */
export function LineChoices({ modifiers, className }: { modifiers: unknown; className?: string }) {
  const lines = choiceLines(modifiers);
  if (lines.length === 0) return null;
  return (
    <span className={cn('block text-xs text-muted-foreground', className)}>
      {lines.map((line, i) => (
        <span key={i} className="block">{line}</span>
      ))}
    </span>
  );
}
