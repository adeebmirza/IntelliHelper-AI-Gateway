import { Button } from "../ui-kit/components/ui/button";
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
          <DialogTitle id="show-once-title">Copy this key now</DialogTitle>
          <DialogDescription>
            This is the only time the key is shown. It cannot be shown again.
          </DialogDescription>
        </DialogHeader>
        <TypographyInlineCode className="mt-4 block break-all">{token}</TypographyInlineCode>
        <DialogFooter>
          <Button type="button" variant="primary" autoFocus onClick={onClose}>
            I have copied it
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
