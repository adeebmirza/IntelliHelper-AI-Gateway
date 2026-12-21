import { forwardRef, type TextareaHTMLAttributes } from "react";
import { useResolvedAutoFocus } from "../../lib/suppress-autofocus";
import { cn } from "../../lib/utils";
import { textareaVariants, type TextareaVariantProps } from "./field-variants";

export interface TextareaProps
  extends TextareaHTMLAttributes<HTMLTextAreaElement>,
    TextareaVariantProps {}

const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, variant, size, state, autoFocus, ...props }, ref) => {
    const resolvedAutoFocus = useResolvedAutoFocus(autoFocus);
    return (
      <textarea
        data-slot="textarea"
        className={cn(textareaVariants({ variant, size, state, className }))}
        ref={ref}
        autoFocus={resolvedAutoFocus}
        {...props}
      />
    );
  },
);
Textarea.displayName = "Textarea";

export { Textarea, textareaVariants };