import { ChevronDownIcon, CloseIcon } from "./icons";
import { cva, type VariantProps } from "class-variance-authority";
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type KeyboardEvent,
} from "react";
import { cn } from "../../lib/utils";
import { focusRing } from "../../lib/focus-ring";
import { filterItems, resolveItemLabel, type FilterableItem } from "./filter-items";
import { fieldVariants, type FieldVariantProps } from "./field-variants";

export type ComboboxOption = FilterableItem & {
  description?: string;
};

const comboboxTriggerVariants = cva(
  [
    "inline-flex w-full items-center justify-between gap-2 text-left font-normal",
    "disabled:cursor-not-allowed disabled:opacity-50",
    "[&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
    focusRing,
  ],
  {
    variants: {
      size: {
        sm: "h-9 text-xs",
        default: "h-10 text-sm",
        lg: "h-11 px-4 text-base",
      },
    },
    defaultVariants: {
      size: "default",
    },
  },
);

export interface ComboboxProps
  extends Omit<HTMLAttributes<HTMLDivElement>, "onChange" | "defaultValue">,
    FieldVariantProps,
    VariantProps<typeof comboboxTriggerVariants> {
  options: ComboboxOption[];
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  disabled?: boolean;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  name?: string;
}

const Combobox = forwardRef<HTMLDivElement, ComboboxProps>(
  (
    {
      className,
      options,
      value: valueProp,
      defaultValue = "",
      onValueChange,
      placeholder = "Select…",
      searchPlaceholder = "Search…",
      emptyMessage = "No results found.",
      disabled = false,
      open: openProp,
      defaultOpen = false,
      onOpenChange,
      variant,
      size,
      state,
      name,
      id,
      ...props
    },
    ref,
  ) => {
    const listId = useId();
    const rootRef = useRef<HTMLDivElement | null>(null);
    const [uncontrolledValue, setUncontrolledValue] = useState(defaultValue);
    const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
    const [query, setQuery] = useState("");
    const [highlight, setHighlight] = useState(0);
    const [placement, setPlacement] = useState<"bottom" | "top">("bottom");

    const value = valueProp !== undefined ? valueProp : uncontrolledValue;
    const open = openProp !== undefined ? openProp : uncontrolledOpen;

    const setOpen = useCallback(
      (next: boolean) => {
        if (openProp === undefined) {
          setUncontrolledOpen(next);
        }
        onOpenChange?.(next);
        if (!next) {
          setQuery("");
          setHighlight(0);
        }
      },
      [onOpenChange, openProp],
    );

    const setValue = useCallback(
      (next: string) => {
        if (valueProp === undefined) {
          setUncontrolledValue(next);
        }
        onValueChange?.(next);
        setOpen(false);
      },
      [onValueChange, setOpen, valueProp],
    );

    const filtered = useMemo(() => filterItems(options, query), [options, query]);
    const known = options.some((item) => item.value === value);
    const label = resolveItemLabel(options, value) || placeholder;
    const hasValue = known || Boolean(value);

    useEffect(() => {
      if (!open) {
        return;
      }
      function onPointerDown(event: PointerEvent) {
        if (!rootRef.current?.contains(event.target as Node)) {
          setOpen(false);
        }
      }
      function place() {
        const trigger = rootRef.current;
        if (!trigger) {
          return;
        }
        const rect = trigger.getBoundingClientRect();
        let limitTop = 0;
        let limitBottom = window.innerHeight;
        let node = trigger.parentElement;
        while (node) {
          const style = getComputedStyle(node);
          // overflow:hidden is for rounded cards, not a scrollport. Using it
          // as the limit flips the menu upward inside a short card.
          if (/(auto|scroll)/.test(style.overflowY)) {
            const bounds = node.getBoundingClientRect();
            limitTop = bounds.top;
            limitBottom = bounds.bottom;
            break;
          }
          node = node.parentElement;
        }
        const spaceBelow = limitBottom - rect.bottom;
        const spaceAbove = rect.top - limitTop;
        // The panel is about 17rem (search field plus a max-h-56 list).
        setPlacement(spaceBelow < 272 && spaceAbove > spaceBelow ? "top" : "bottom");
      }
      place();
      document.addEventListener("pointerdown", onPointerDown);
      document.addEventListener("scroll", place, true);
      window.addEventListener("resize", place);
      return () => {
        document.removeEventListener("pointerdown", onPointerDown);
        document.removeEventListener("scroll", place, true);
        window.removeEventListener("resize", place);
      };
    }, [open, setOpen]);

    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      if (disabled) {
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (!open) {
          setOpen(true);
          return;
        }
        setHighlight((index) => (filtered.length === 0 ? 0 : (index + 1) % filtered.length));
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        if (!open) {
          setOpen(true);
          return;
        }
        setHighlight((index) =>
          filtered.length === 0 ? 0 : (index - 1 + filtered.length) % filtered.length,
        );
      } else if (event.key === "Enter" && open) {
        event.preventDefault();
        const item = filtered[highlight];
        if (item && !item.disabled) {
          setValue(item.value);
        }
      } else if (event.key === "Escape" && open) {
        event.preventDefault();
        setOpen(false);
      }
    };

    return (
      <div
        ref={(node) => {
          rootRef.current = node;
          if (typeof ref === "function") {
            ref(node);
          } else if (ref) {
            ref.current = node;
          }
        }}
        data-slot="combobox"
        className={cn("relative w-full", open && "z-[calc(var(--z-modal)+2)]", className)}
        onKeyDown={onKeyDown}
        {...props}
      >
        {name ? <input type="hidden" name={name} value={value} /> : null}
        <button
          type="button"
          id={id}
          data-slot="combobox-trigger"
          disabled={disabled}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={listId}
          className={cn(
            fieldVariants({ variant, size, state }),
            comboboxTriggerVariants({ size }),
            !hasValue && "text-muted-foreground",
          )}
          onClick={() => setOpen(!open)}
        >
          <span className="truncate">{label}</span>
          <ChevronDownIcon className="size-4 opacity-60" />
        </button>
        {open ? (
          <div
            data-slot="combobox-content"
            data-placement={placement}
            className={cn(
              "absolute z-[calc(var(--z-modal)+2)] w-full overflow-hidden rounded-xl border border-border bg-card text-foreground shadow-lg",
              placement === "top" ? "bottom-full mb-1" : "top-full mt-1",
            )}
          >
            <div className="border-b border-border p-2">
              <input
                data-slot="combobox-search"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setHighlight(0);
                }}
                placeholder={searchPlaceholder}
                className={cn(fieldVariants({ variant: "outline", size: "sm" }), "h-9")}
                autoFocus
              />
            </div>
            <ul
              id={listId}
              role="listbox"
              data-slot="combobox-list"
              className="max-h-56 overflow-y-auto overscroll-contain p-1"
            >
              {filtered.length === 0 ? (
                <li
                  data-slot="combobox-empty"
                  className="px-2.5 py-6 text-center text-sm text-muted-foreground"
                >
                  {emptyMessage}
                </li>
              ) : (
                filtered.map((item, index) => {
                  const selected = item.value === value;
                  const active = index === highlight;
                  return (
                    <li key={item.value}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={selected}
                        data-slot="combobox-item"
                        data-selected={selected || undefined}
                        data-highlighted={active || undefined}
                        disabled={item.disabled}
                        className={cn(
                          "flex w-full flex-col items-start gap-0.5 rounded-lg px-2.5 py-2 text-left text-sm outline-none",
                          "disabled:pointer-events-none disabled:opacity-50",
                          active && "bg-muted",
                          selected && "font-semibold text-primary",
                          focusRing,
                        )}
                        onMouseEnter={() => setHighlight(index)}
                        onClick={() => {
                          if (!item.disabled) {
                            setValue(item.value);
                          }
                        }}
                      >
                        <span className="w-full truncate">{item.label}</span>
                        {item.description ? (
                          <span className="w-full truncate text-xs font-normal text-muted-foreground">
                            {item.description}
                          </span>
                        ) : null}
                      </button>
                    </li>
                  );
                })
              )}
            </ul>
          </div>
        ) : null}
      </div>
    );
  },
);
Combobox.displayName = "Combobox";

export interface MultiComboboxProps
  extends Omit<HTMLAttributes<HTMLDivElement>, "onChange" | "defaultValue">,
    FieldVariantProps {
  options: ComboboxOption[];
  values: string[];
  onValuesChange: (values: string[]) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  disabled?: boolean;
  clearLabel?: string;
  removeLabel?: (label: string) => string;
}

const MultiCombobox = forwardRef<HTMLDivElement, MultiComboboxProps>(
  (
    {
      className,
      options,
      values,
      onValuesChange,
      placeholder = "Select…",
      searchPlaceholder = "Search…",
      emptyMessage = "No results found.",
      disabled = false,
      clearLabel = "Clear",
      removeLabel = (label) => `Remove ${label}`,
      variant,
      state,
      id,
      ...props
    },
    ref,
  ) => {
    const listId = useId();
    const rootRef = useRef<HTMLDivElement | null>(null);
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState("");
    const [highlight, setHighlight] = useState(0);
    const [placement, setPlacement] = useState<"bottom" | "top">("bottom");
    const filtered = useMemo(() => filterItems(options, query), [options, query]);
    const selected = options.filter((item) => values.includes(item.value));

    useEffect(() => {
      if (!open) {
        return;
      }
      function onPointerDown(event: PointerEvent) {
        if (!rootRef.current?.contains(event.target as Node)) {
          setOpen(false);
          setQuery("");
        }
      }
      function place() {
        const trigger = rootRef.current;
        if (!trigger) {
          return;
        }
        const rect = trigger.getBoundingClientRect();
        let limitTop = 0;
        let limitBottom = window.innerHeight;
        let node = trigger.parentElement;
        while (node) {
          const style = getComputedStyle(node);
          if (/(auto|scroll)/.test(style.overflowY)) {
            const bounds = node.getBoundingClientRect();
            limitTop = bounds.top;
            limitBottom = bounds.bottom;
            break;
          }
          node = node.parentElement;
        }
        const spaceBelow = limitBottom - rect.bottom;
        const spaceAbove = rect.top - limitTop;
        setPlacement(spaceBelow < 272 && spaceAbove > spaceBelow ? "top" : "bottom");
      }
      place();
      document.addEventListener("pointerdown", onPointerDown);
      document.addEventListener("scroll", place, true);
      window.addEventListener("resize", place);
      return () => {
        document.removeEventListener("pointerdown", onPointerDown);
        document.removeEventListener("scroll", place, true);
        window.removeEventListener("resize", place);
      };
    }, [open]);

    function toggle(value: string) {
      onValuesChange(values.includes(value) ? values.filter((item) => item !== value) : [...values, value]);
    }

    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      if (disabled) {
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (!open) {
          setOpen(true);
          return;
        }
        setHighlight((index) => (filtered.length === 0 ? 0 : (index + 1) % filtered.length));
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        if (!open) {
          setOpen(true);
          return;
        }
        setHighlight((index) => (filtered.length === 0 ? 0 : (index - 1 + filtered.length) % filtered.length));
      } else if (event.key === "Enter" && open) {
        event.preventDefault();
        const item = filtered[highlight];
        if (item && !item.disabled) {
          toggle(item.value);
        }
      } else if (event.key === "Escape" && open) {
        event.preventDefault();
        setOpen(false);
        setQuery("");
      }
    };

    return (
      <div
        ref={(node) => {
          rootRef.current = node;
          if (typeof ref === "function") {
            ref(node);
          } else if (ref) {
            ref.current = node;
          }
        }}
        data-slot="multi-combobox"
        className={cn("relative w-full", open && "z-[calc(var(--z-modal)+2)]", className)}
        onKeyDown={onKeyDown}
        {...props}
      >
        <div
          id={id}
          role="combobox"
          tabIndex={disabled ? -1 : 0}
          aria-disabled={disabled || undefined}
          aria-expanded={open}
          aria-controls={listId}
          data-slot="multi-combobox-trigger"
          className={cn(
            fieldVariants({ variant, state }),
            "flex h-auto min-h-10 w-full flex-wrap items-center gap-1.5 px-2 py-1.5 text-left text-sm",
            disabled && "pointer-events-none opacity-50",
          )}
          onClick={() => {
            if (!disabled) {
              setOpen(true);
            }
          }}
        >
          {selected.map((item) => (
            <span
              key={item.value}
              className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-xs text-foreground"
            >
              <span className="truncate">{item.label}</span>
              <button
                type="button"
                className="rounded-sm text-muted-foreground hover:text-foreground"
                aria-label={removeLabel(item.label)}
                onClick={(event) => {
                  event.stopPropagation();
                  onValuesChange(values.filter((value) => value !== item.value));
                }}
              >
                <CloseIcon className="size-3" />
              </button>
            </span>
          ))}
          {selected.length === 0 ? <span className="px-1 text-muted-foreground">{placeholder}</span> : null}
          <span className="ml-auto flex shrink-0 items-center gap-1 pl-1">
            {selected.length > 0 ? (
              <button
                type="button"
                className="rounded-sm text-muted-foreground hover:text-foreground"
                aria-label={clearLabel}
                onClick={(event) => {
                  event.stopPropagation();
                  onValuesChange([]);
                }}
              >
                <CloseIcon className="size-4" />
              </button>
            ) : null}
            <ChevronDownIcon className="size-4 opacity-60" />
          </span>
        </div>
        {open ? (
          <div
            data-slot="combobox-content"
            data-placement={placement}
            className={cn(
              "absolute z-[calc(var(--z-modal)+2)] w-full overflow-hidden rounded-xl border border-border bg-card text-foreground shadow-lg",
              placement === "top" ? "bottom-full mb-1" : "top-full mt-1",
            )}
          >
            <div className="border-b border-border p-2">
              <input
                data-slot="combobox-search"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setHighlight(0);
                }}
                placeholder={searchPlaceholder}
                className={cn(fieldVariants({ variant: "outline", size: "sm" }), "h-9")}
                autoFocus
              />
            </div>
            <ul id={listId} role="listbox" aria-multiselectable="true" className="max-h-56 overflow-y-auto overscroll-contain p-1">
              {filtered.length === 0 ? (
                <li className="px-2.5 py-6 text-center text-sm text-muted-foreground">{emptyMessage}</li>
              ) : (
                filtered.map((item, index) => {
                  const chosen = values.includes(item.value);
                  const active = index === highlight;
                  return (
                    <li key={item.value}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={chosen}
                        disabled={item.disabled}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm outline-none",
                          "disabled:pointer-events-none disabled:opacity-50",
                          active && "bg-muted",
                          chosen && "font-semibold text-primary",
                          focusRing,
                        )}
                        onMouseEnter={() => setHighlight(index)}
                        onClick={() => {
                          if (!item.disabled) {
                            toggle(item.value);
                          }
                        }}
                      >
                        <span
                          className={cn(
                            "flex size-4 shrink-0 items-center justify-center rounded border border-border text-[10px]",
                            chosen && "border-primary bg-primary text-primary-foreground",
                          )}
                          aria-hidden
                        >
                          {chosen ? "✓" : ""}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{item.label}</span>
                          {item.description ? (
                            <span className="block truncate text-xs font-normal text-muted-foreground">{item.description}</span>
                          ) : null}
                        </span>
                      </button>
                    </li>
                  );
                })
              )}
            </ul>
          </div>
        ) : null}
      </div>
    );
  },
);
MultiCombobox.displayName = "MultiCombobox";

export { Combobox, MultiCombobox, comboboxTriggerVariants, filterItems, resolveItemLabel };
