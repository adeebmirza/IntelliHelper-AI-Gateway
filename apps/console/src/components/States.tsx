import type { ReactNode } from "react";

import { TEXT } from "../constants";
import { Alert, AlertDescription } from "../ui-kit/components/ui/alert";
import { Button } from "../ui-kit/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader } from "../ui-kit/components/ui/empty";
import { Label } from "../ui-kit/components/ui/label";
import { Skeleton } from "../ui-kit/components/ui/skeleton";
import { TypographyMuted } from "../ui-kit/components/ui/typography";

export function Loading({ rows = 3 }: { rows?: number }) {
  return (
    <div className="flex max-w-xl flex-col gap-2" role="status">
      <span className="sr-only">{TEXT.states.loading}</span>
      {Array.from({ length: rows }, (_unused, index) => (
        <Skeleton key={index} variant="text" className="h-4 w-full" aria-hidden="true" />
      ))}
    </div>
  );
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <Alert variant="destructive" role="alert" className="max-w-xl">
      <AlertDescription>{message}</AlertDescription>
      {onRetry ? (
        <Button type="button" variant="outline" size="sm" className="mt-3" onClick={onRetry}>
          {TEXT.states.retry}
        </Button>
      ) : null}
    </Alert>
  );
}

export function FormError({ children }: { children: ReactNode }) {
  return (
    <Alert variant="destructive" role="alert">
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return (
    <Empty className="max-w-xl">
      <EmptyHeader>
        <EmptyDescription>{children}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

export function Field({
  id,
  label,
  hint,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex max-w-xl flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <TypographyMuted className="mt-0">{hint}</TypographyMuted> : null}
    </div>
  );
}
