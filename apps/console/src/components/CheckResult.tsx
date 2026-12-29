import type { ReactNode } from "react";

import { Button } from "../ui-kit/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui-kit/components/ui/dialog";
import { CheckIcon, CloseIcon } from "../ui-kit/components/ui/icons";

export function CheckResult({
  pending,
  ok,
  title,
  subject,
  closeLabel,
  onClose,
  children,
}: {
  pending: boolean;
  ok: boolean;
  title: string;
  subject: string;
  closeLabel: string;
  onClose: () => void;
  children?: ReactNode;
}) {
  const answered = !pending && ok;
  const failed = !pending && !ok;
  const mark = answered
    ? "bg-success/15 text-success-foreground"
    : failed
      ? "bg-destructive/10 text-destructive"
      : "bg-muted text-muted-foreground";
  return (
    <div className="flex flex-col items-center pt-2 text-center">
      <span className={`flex size-14 items-center justify-center rounded-full ${mark}`}>
        {answered ? <CheckIcon className="size-7" strokeWidth={2.5} /> : null}
        {failed ? <CloseIcon className="size-7" /> : null}
        {pending ? <span className="text-sm font-semibold">…</span> : null}
      </span>
      <DialogHeader className="mt-4 items-center pr-0 text-center sm:text-center">
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{subject}</DialogDescription>
      </DialogHeader>
      {children}
      <DialogFooter className="mt-5 w-full sm:justify-center">
        <Button type="button" variant="outline" className="w-full" onClick={onClose} disabled={pending}>
          {closeLabel}
        </Button>
      </DialogFooter>
    </div>
  );
}

export function CheckExchange({
  sentLabel,
  sent,
  replyLabel,
  reply,
}: {
  sentLabel: string;
  sent: string;
  replyLabel: string;
  reply: string;
}) {
  return (
    <dl className="mt-5 w-full overflow-hidden rounded-xl border border-border text-left text-sm">
      <div className="border-b border-border px-4 py-3">
        <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{sentLabel}</dt>
        <dd className="mt-1">{sent}</dd>
      </div>
      <div className="bg-success/10 px-4 py-3">
        <dt className="text-xs font-medium uppercase tracking-wide text-success-foreground">{replyLabel}</dt>
        <dd className="mt-1 text-lg font-semibold text-foreground">{reply}</dd>
      </div>
    </dl>
  );
}
