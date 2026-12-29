import { TEXT } from "../constants";
import { Button } from "../ui-kit/components/ui/button";
import { CopyButton } from "../ui-kit/components/ui/copy-button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui-kit/components/ui/dialog";
import { TypographyInlineCode } from "../ui-kit/components/ui/typography";

export function ShowOnceModal({ token, onClose }: { token: string; onClose: () => void }) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle id="show-once-title">{TEXT.showOnce.title}</DialogTitle>
          <DialogDescription>{TEXT.showOnce.description}</DialogDescription>
        </DialogHeader>
        <div className="mt-4 flex items-start gap-2">
          <TypographyInlineCode className="block min-w-0 flex-1 break-all">{token}</TypographyInlineCode>
          <CopyButton value={token} variant="outline" />
        </div>
        <DialogFooter>
          <Button type="button" variant="primary" autoFocus onClick={onClose}>
            {TEXT.showOnce.confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
