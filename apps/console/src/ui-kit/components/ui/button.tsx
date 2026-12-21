import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { forwardRef, type ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/utils";
import { focusRing } from "../../lib/focus-ring";
import { Spinner } from "./spinner";

const buttonVariants = cva(
  [
    "inline-flex items-center justify-center gap-2 whitespace-nowrap text-sm font-semibold",
    "transition-[filter,transform,color] duration-[var(--duration-normal)] [transition-timing-function:var(--ease-default)]",
    "disabled:pointer-events-none disabled:opacity-50",
    "[&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
    focusRing,
  ],
  {
    variants: {
      variant: {
        default: [
          "border border-border bg-card text-foreground shadow-none",
          "hover:bg-muted",
        ],
        primary: [
          "border border-transparent bg-primary text-primary-foreground",
          "shadow-[0_1px_2px_oklch(0.45_0.18_292/0.28)]",
          "hover:brightness-105",
        ],
        destructive: [
          "border border-transparent bg-destructive text-destructive-foreground",
          "hover:brightness-110",
        ],
        outline: [
          "border border-border bg-background text-foreground shadow-none",
          "hover:bg-muted",
        ],
        secondary: [
          "border border-transparent bg-muted text-foreground shadow-none",
          "hover:bg-muted/80",
        ],
        ghost: [
          "border border-transparent bg-transparent text-foreground shadow-none",
          "hover:bg-muted",
        ],
        glass: [
          "border border-border bg-card text-foreground shadow-none",
          "hover:bg-muted",
        ],
        link: [
          "text-primary font-medium [text-shadow:none]",
          "bg-transparent shadow-none border-0",
          "glass-link-underline",
        ],
      },
      shape: {
        rounded: "rounded-xl",
        pill: "rounded-full",
        rectangular: "rounded-md",
      },
      size: {
        default: "h-10 px-5 py-2",
        sm: "h-9 px-4 text-xs",
        lg: "h-12 px-8 text-base",
        icon: "h-10 w-10 shrink-0 px-0",
      },
    },
    compoundVariants: [
      {
        shape: "rectangular",
        size: "sm",
        className: "rounded-sm",
      },
      {
        shape: "rectangular",
        size: "lg",
        className: "rounded-lg",
      },
      {
        shape: "pill",
        size: "sm",
        className: "px-5",
      },
      {
        shape: "pill",
        size: "lg",
        className: "px-10",
      },
      {
        variant: ["outline", "secondary", "ghost", "glass"],
        size: "icon",
        shape: "pill",
        className: "rounded-full",
      },
    ],
    defaultVariants: {
      variant: "default",
      shape: "rounded",
      size: "default",
    },
  },
);

export interface ButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  loading?: boolean;
}

const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  (
    { className, variant, shape, size, asChild = false, loading, disabled, children, ...props },
    ref,
  ) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        data-slot="button"
        data-loading={loading || undefined}
        className={cn(
          buttonVariants({ variant, shape, size, className }),
          loading && "pointer-events-none opacity-80",
        )}
        ref={ref}
        disabled={disabled || loading}
        aria-busy={loading || undefined}
        {...props}
      >
        {asChild ? (
          children
        ) : (
          <>
            {loading ? (
              <Spinner type="apple" size="sm" className="text-current" aria-hidden />
            ) : null}
            {children}
          </>
        )}
      </Comp>
    );
  },
);
Button.displayName = "Button";

export { Button, buttonVariants };