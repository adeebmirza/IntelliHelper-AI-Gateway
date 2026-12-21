import { forwardRef, type InputHTMLAttributes } from "react";
import { useResolvedAutoFocus } from "../../lib/suppress-autofocus";
import { cn } from "../../lib/utils";
import { fieldVariants, type FieldVariantProps } from "./field-variants";

export interface InputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "size">,
    FieldVariantProps {}

const Input = forwardRef<HTMLInputElement, InputProps>(
  ({ className, type = "text", variant, size, state, autoFocus, ...props }, ref) => {
    const resolvedAutoFocus = useResolvedAutoFocus(autoFocus);
    return (
      <input
        type={type}
        data-slot="input"
        className={cn(fieldVariants({ variant, size, state, className }))}
        ref={ref}
        autoFocus={resolvedAutoFocus}
        {...props}
      />
    );
  },
);
Input.displayName = "Input";

export { Input, fieldVariants };