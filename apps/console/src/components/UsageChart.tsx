import { TEXT } from "../constants";
import { formatCount } from "../lib/format";
import { ModelLogo } from "./ModelLogo";

export interface TokenBar {
  name: string;
  hint?: string;
  capability: string;
  input: number;
  output: number;
  cache: number;
}

export function TokenChart({ rows }: { rows: TokenBar[] }) {
  const max = Math.max(...rows.map((row) => row.input + row.output + row.cache), 1);
  return (
    <figure className="flex flex-col gap-3">
      <figcaption className="text-sm font-semibold">{TEXT.usage.charts.tokens}</figcaption>
      <div className="text-muted-foreground flex flex-wrap gap-4 text-xs">
        <Legend swatch="bg-primary" label={TEXT.usage.charts.legendInput} />
        <Legend swatch="bg-primary/45" label={TEXT.usage.charts.legendOutput} />
        <Legend swatch="bg-foreground/35" label={TEXT.usage.charts.legendCache} />
      </div>
      <div className="flex flex-col gap-3">
        {rows.map((row) => {
          const total = row.input + row.output + row.cache;
          return (
            <div key={`${row.name}|${row.capability}`} className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-3 text-sm">
                <span className="flex min-w-0 items-center gap-2">
                  <ModelLogo name={row.name} hint={row.hint} />
                  <span className="truncate">{row.name}</span>
                </span>
                <span className="shrink-0 tabular-nums">{formatCount(total)}</span>
              </div>
              <div
                className="bg-muted flex h-2.5 overflow-hidden rounded-full"
                role="img"
                aria-label={`${row.name}: ${formatCount(row.input)} input, ${formatCount(row.output)} output, ${formatCount(row.cache)} cache read`}
              >
                <Bar width={row.input / max} className="bg-primary" />
                <Bar width={row.output / max} className="bg-primary/45" />
                <Bar width={row.cache / max} className="bg-foreground/35" />
              </div>
            </div>
          );
        })}
      </div>
      <p className="text-muted-foreground text-xs">{TEXT.usage.charts.tokensHint}</p>
    </figure>
  );
}

function Legend({ swatch, label }: { swatch: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={`${swatch} size-2.5 rounded-full`} aria-hidden="true" />
      {label}
    </span>
  );
}

function Bar({ width, className }: { width: number; className: string }) {
  if (width <= 0) {
    return null;
  }
  return <span className={className} style={{ width: `${width * 100}%` }} />;
}
