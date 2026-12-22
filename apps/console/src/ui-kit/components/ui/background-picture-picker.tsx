"use client";

import { BanIcon, CheckIcon, UploadIcon } from "./icons";
import { cva, type VariantProps } from "class-variance-authority";
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
} from "react";
import { cn } from "../../lib/utils";
import { focusRing } from "../../lib/focus-ring";
import { TEXT } from "../../../constants";

export type BackgroundPictureSource = "none" | "preset" | "custom";

export interface BackgroundPictureValue {
  source: BackgroundPictureSource;
  presetId?: string;
  url?: string;
  background?: string;
}

export interface BackgroundPicturePreset {
  id: string;
  label: string;
  background?: string;
  url?: string;
}

export const NONE_BACKGROUND_VALUE: BackgroundPictureValue = { source: "none" };

/** Skip persisting blob URLs and oversized data URLs. */
export const MAX_PERSISTED_BACKGROUND_CHARS = 4_500_000;

export const DEFAULT_BACKGROUND_PRESETS: BackgroundPicturePreset[] = [
  {
    id: "aurora",
    label: TEXT.uiKit.backgroundPresets.aurora,
    background:
      "linear-gradient(135deg, oklch(0.55 0.16 195), oklch(0.52 0.22 290), oklch(0.35 0.12 270))",
  },
  {
    id: "royal-blue",
    label: TEXT.uiKit.backgroundPresets.royalBlue,
    background: "linear-gradient(160deg, #014BAA 0%, #014BAA 46%, #F8F3F0 54%, #F8F3F0 100%)",
  },
  {
    id: "wine-red",
    label: TEXT.uiKit.backgroundPresets.wineRed,
    background: "linear-gradient(160deg, #7F011F 0%, #7F011F 46%, #F5EBD0 54%, #F5EBD0 100%)",
  },
  {
    id: "plum",
    label: TEXT.uiKit.backgroundPresets.plum,
    background: "linear-gradient(160deg, #381932 0%, #381932 46%, #FFF3E6 54%, #FFF3E6 100%)",
  },
  {
    id: "forest",
    label: TEXT.uiKit.backgroundPresets.forest,
    background: "linear-gradient(160deg, #064734 0%, #064734 46%, #E0FFC2 54%, #E0FFC2 100%)",
  },
  {
    id: "ember",
    label: TEXT.uiKit.backgroundPresets.ember,
    background:
      "radial-gradient(circle at 20% 20%, oklch(0.72 0.18 45), transparent 55%), radial-gradient(circle at 80% 70%, oklch(0.45 0.2 25), transparent 50%), oklch(0.22 0.04 30)",
  },
];

export function presetToValue(preset: BackgroundPicturePreset): BackgroundPictureValue {
  return {
    source: "preset",
    presetId: preset.id,
    url: preset.url,
    background: preset.background,
  };
}

export function getBackgroundPictureStyle(
  value: BackgroundPictureValue | null | undefined,
): CSSProperties {
  if (!value || value.source === "none") {
    return {};
  }

  if (value.url) {
    return {
      backgroundImage: `url("${value.url}")`,
      backgroundSize: "cover",
      backgroundPosition: "center",
      backgroundRepeat: "no-repeat",
    };
  }

  if (value.background) {
    return { background: value.background };
  }

  return {};
}

export function isStorableBackgroundValue(value: BackgroundPictureValue): boolean {
  if (value.source === "custom") {
    if (!value.url || value.url.startsWith("blob:")) return false;
    if (value.url.length > MAX_PERSISTED_BACKGROUND_CHARS) return false;
  }
  return true;
}

export function parseStoredBackground(value: unknown): BackgroundPictureValue | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as BackgroundPictureValue;
  if (
    candidate.source !== "none" &&
    candidate.source !== "preset" &&
    candidate.source !== "custom"
  ) {
    return null;
  }
  if (!isStorableBackgroundValue(candidate)) return null;
  return {
    source: candidate.source,
    presetId: typeof candidate.presetId === "string" ? candidate.presetId : undefined,
    url: typeof candidate.url === "string" ? candidate.url : undefined,
    background: typeof candidate.background === "string" ? candidate.background : undefined,
  };
}

export async function persistBackgroundValue(
  value: BackgroundPictureValue,
): Promise<BackgroundPictureValue> {
  if (value.source !== "custom" || !value.url?.startsWith("blob:")) {
    return value;
  }

  try {
    const blob = await fetch(value.url).then((response) => response.blob());
    return fileToBackgroundValue(blob);
  } catch {
    return value;
  }
}

export async function fileToBackgroundValue(file: Blob): Promise<BackgroundPictureValue> {
  const original = await blobToDataUrl(file);
  if (original.length <= MAX_PERSISTED_BACKGROUND_CHARS) {
    return { source: "custom", url: original };
  }

  const compressed = await compressImageToDataUrl(file);
  return { source: "custom", url: compressed };
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function compressImageToDataUrl(file: Blob): Promise<string> {
  if (typeof createImageBitmap !== "function") {
    return blobToDataUrl(file);
  }

  const bitmap = await createImageBitmap(file);
  const maxEdge = 1920;
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    bitmap.close();
    return blobToDataUrl(file);
  }
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  return canvas.toDataURL("image/jpeg", 0.82);
}

function valuesEqual(
  a: BackgroundPictureValue | undefined,
  b: BackgroundPictureValue | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.source === b.source &&
    a.presetId === b.presetId &&
    a.url === b.url &&
    a.background === b.background
  );
}

const backgroundPicturePickerVariants = cva("flex flex-col gap-3", {
  variants: {
    size: {
      sm: "",
      default: "",
      lg: "",
    },
  },
  defaultVariants: {
    size: "default",
  },
});

const backgroundPictureTileVariants = cva(
  [
    "relative shrink-0 overflow-hidden rounded-xl border-2",
    "transition-[border-color,box-shadow,transform] duration-[var(--duration-normal)]",
    "[transition-timing-function:var(--ease-spring)]",
    "hover:scale-[1.03] active:scale-[0.98]",
    focusRing,
  ],
  {
    variants: {
      selected: {
        true: "border-primary shadow-[0_0_0_3px_color-mix(in_oklch,var(--primary)_18%,transparent)]",
        false:
          "border-[var(--glass-chrome-border)] hover:border-[color-mix(in_oklch,var(--primary)_35%,transparent)]",
      },
      kind: {
        preset: "",
        none: "border-dashed bg-[color-mix(in_oklch,var(--glass-chrome-bg-env)_52%,transparent)]",
        upload:
          "border-dashed bg-[color-mix(in_oklch,var(--glass-chrome-bg-env)_52%,transparent)]",
      },
      size: {
        sm: "size-14",
        default: "size-16",
        lg: "size-20",
      },
    },
    defaultVariants: {
      selected: false,
      kind: "preset",
      size: "default",
    },
  },
);

const backgroundPictureSurfaceVariants = cva("relative overflow-hidden", {
  variants: {
    variant: {
      fill: "bg-background",
      chrome: [
        "rounded-2xl border border-[var(--glass-chrome-border)]",
        "bg-[color-mix(in_oklch,var(--glass-chrome-bg-env)_52%,transparent)]",
        "backdrop-blur-[var(--glass-chrome-blur)]",
        "shadow-[var(--glass-chrome-shadow)]",
      ],
      content: [
        "rounded-3xl",
        "shadow-[0_12px_48px_color-mix(in_oklch,black_18%,transparent)]",
        "ring-1 ring-black/10",
      ],
    },
    empty: {
      true: "bg-background",
      false: "",
    },
  },
  defaultVariants: {
    variant: "chrome",
    empty: true,
  },
});

export interface BackgroundPictureSurfaceProps
  extends HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof backgroundPictureSurfaceVariants> {
  value?: BackgroundPictureValue | null;
  overlay?: ReactNode;
  overlayClassName?: string;
}

const BackgroundPictureSurface = forwardRef<HTMLDivElement, BackgroundPictureSurfaceProps>(
  (
    { className, variant, value, overlay, overlayClassName, children, style, ...props },
    ref,
  ) => {
    const hasBackground = Boolean(value && value.source !== "none");
    const backgroundStyle = getBackgroundPictureStyle(value ?? undefined);

    return (
      <div
        ref={ref}
        data-slot="background-picture-surface"
        data-has-background={hasBackground}
        className={cn(
          backgroundPictureSurfaceVariants({
            variant,
            empty: !hasBackground,
            className,
          }),
        )}
        style={{ ...backgroundStyle, ...style }}
        {...props}
      >
        {overlay ? (
          <div
            data-slot="background-picture-overlay"
            className={cn("absolute inset-0", overlayClassName)}
            aria-hidden="true"
          >
            {overlay}
          </div>
        ) : null}
        {children}
      </div>
    );
  },
);
BackgroundPictureSurface.displayName = "BackgroundPictureSurface";

export interface BackgroundPicturePickerProps
  extends Omit<HTMLAttributes<HTMLDivElement>, "defaultValue" | "onChange">,
    VariantProps<typeof backgroundPicturePickerVariants> {
  value?: BackgroundPictureValue;
  defaultValue?: BackgroundPictureValue;
  onValueChange?: (value: BackgroundPictureValue) => void;
  presets?: BackgroundPicturePreset[];
  accept?: string;
  uploadLabel?: string;
  noneLabel?: string;
  disabled?: boolean;
  showUpload?: boolean;
  showNone?: boolean;
  columns?: number;
  inputProps?: Omit<
    InputHTMLAttributes<HTMLInputElement>,
    "type" | "accept" | "onChange" | "disabled"
  >;
}

const BackgroundPicturePicker = forwardRef<HTMLDivElement, BackgroundPicturePickerProps>(
  (
    {
      className,
      size,
      value: valueProp,
      defaultValue = NONE_BACKGROUND_VALUE,
      onValueChange,
      presets = DEFAULT_BACKGROUND_PRESETS,
      accept = "image/*",
      uploadLabel = TEXT.uiKit.common.upload,
      noneLabel = TEXT.uiKit.common.none,
      disabled = false,
      showUpload = true,
      showNone = true,
      columns = 4,
      inputProps,
      ...props
    },
    ref,
  ) => {
    const [uncontrolledValue, setUncontrolledValue] =
      useState<BackgroundPictureValue>(defaultValue);
    const isControlled = valueProp !== undefined;
    const value = isControlled ? valueProp : uncontrolledValue;
    const fileInputRef = useRef<HTMLInputElement>(null);
    const customUrlRef = useRef<string | undefined>(
      value.source === "custom" ? value.url : undefined,
    );
    const uploadInputId = useId();

    const setValue = useCallback(
      (next: BackgroundPictureValue) => {
        if (!isControlled) {
          setUncontrolledValue(next);
        }
        onValueChange?.(next);
      },
      [isControlled, onValueChange],
    );

    const revokeCustomUrl = useCallback((url?: string) => {
      if (url?.startsWith("blob:")) {
        URL.revokeObjectURL(url);
      }
    }, []);

    useEffect(() => {
      if (value.source === "custom" && value.url) {
        customUrlRef.current = value.url;
      }
    }, [value]);

    useEffect(
      () => () => {
        revokeCustomUrl(customUrlRef.current);
      },
      [revokeCustomUrl],
    );

    const selectPreset = (preset: BackgroundPicturePreset) => {
      if (disabled) return;
      const next = presetToValue(preset);
      if (valuesEqual(value, next)) return;
      revokeCustomUrl(customUrlRef.current);
      customUrlRef.current = undefined;
      setValue(next);
    };

    const selectNone = () => {
      if (disabled) return;
      if (value.source === "none") return;
      revokeCustomUrl(customUrlRef.current);
      customUrlRef.current = undefined;
      setValue(NONE_BACKGROUND_VALUE);
    };

    const handleUploadClick = () => {
      if (disabled) return;
      fileInputRef.current?.click();
    };

    const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file || disabled) return;

      void fileToBackgroundValue(file).then((next) => {
        revokeCustomUrl(customUrlRef.current);
        customUrlRef.current = next.url;
        setValue(next);
      });
    };

    const isPresetSelected = (preset: BackgroundPicturePreset) =>
      value.source === "preset" && value.presetId === preset.id;

    const isCustomSelected = value.source === "custom";
    const isNoneSelected = value.source === "none";

    return (
      <div
        ref={ref}
        data-slot="background-picture-picker"
        data-disabled={disabled || undefined}
        className={cn(backgroundPicturePickerVariants({ size, className }))}
        {...props}
      >
        <div
          data-slot="background-picture-picker-grid"
          className="grid gap-2"
          style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
          role="listbox"
          aria-label={TEXT.uiKit.common.backgroundOptions}
        >
          {showNone ? (
            <button
              type="button"
              role="option"
              aria-selected={isNoneSelected}
              aria-label={noneLabel}
              disabled={disabled}
              onClick={selectNone}
              className={cn(
                backgroundPictureTileVariants({
                  selected: isNoneSelected,
                  kind: "none",
                  size,
                }),
                "flex flex-col items-center justify-center gap-1 text-muted-foreground",
                disabled && "pointer-events-none opacity-50",
              )}
            >
              <BanIcon className="size-4" />
              <span className="text-[10px] font-medium">{noneLabel}</span>
            </button>
          ) : null}

          {presets.map((preset) => {
            const selected = isPresetSelected(preset);
            const previewStyle = getBackgroundPictureStyle(presetToValue(preset));

            return (
              <button
                key={preset.id}
                type="button"
                role="option"
                aria-selected={selected}
                aria-label={preset.label}
                disabled={disabled}
                onClick={() => selectPreset(preset)}
                className={cn(
                  backgroundPictureTileVariants({
                    selected,
                    kind: "preset",
                    size,
                  }),
                  disabled && "pointer-events-none opacity-50",
                )}
              >
                <span className="absolute inset-0" style={previewStyle} aria-hidden="true" />
                <span className="sr-only">{preset.label}</span>
                {selected ? <SelectionBadge /> : null}
              </button>
            );
          })}

          {showUpload ? (
            <button
              type="button"
              role="option"
              aria-selected={isCustomSelected}
              aria-label={uploadLabel}
              disabled={disabled}
              onClick={handleUploadClick}
              className={cn(
                backgroundPictureTileVariants({
                  selected: isCustomSelected,
                  kind: "upload",
                  size,
                }),
                "flex flex-col items-center justify-center gap-1 text-muted-foreground",
                disabled && "pointer-events-none opacity-50",
              )}
            >
              {isCustomSelected && value.url ? (
                <>
                  <span
                    className="absolute inset-0"
                    style={{
                      backgroundImage: `url("${value.url}")`,
                      backgroundSize: "cover",
                      backgroundPosition: "center",
                    }}
                    aria-hidden="true"
                  />
                  <SelectionBadge />
                </>
              ) : (
                <>
                  <UploadIcon className="size-4" />
                  <span className="text-[10px] font-medium">{uploadLabel}</span>
                </>
              )}
            </button>
          ) : null}
        </div>

        {showUpload ? (
          <input
            {...inputProps}
            ref={fileInputRef}
            id={uploadInputId}
            type="file"
            accept={accept}
            disabled={disabled}
            className="sr-only"
            onChange={handleFileChange}
          />
        ) : null}
      </div>
    );
  },
);
BackgroundPicturePicker.displayName = "BackgroundPicturePicker";

function SelectionBadge() {
  return (
    <span
      className="absolute right-1 top-1 flex size-4 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-sm"
      aria-hidden="true"
    >
      <CheckIcon strokeWidth={3} className="size-2.5" />
    </span>
  );
}

export {
  BackgroundPicturePicker,
  BackgroundPictureSurface,
  backgroundPicturePickerVariants,
  backgroundPictureSurfaceVariants,
  backgroundPictureTileVariants,
};
