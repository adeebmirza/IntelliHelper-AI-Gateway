import { TEXT } from "../constants";

const SIZE_PX = { sm: 32, md: 48, lg: 80 } as const;

export function BrandLogo({ size = "md" }: { size?: keyof typeof SIZE_PX }) {
  const displayPx = SIZE_PX[size];
  const className = size === "sm" ? "size-8" : size === "lg" ? "size-20" : "size-12";

  return (
    <img
      src="/intelli_logo.webp"
      alt={TEXT.app.logoAlt}
      width={displayPx}
      height={displayPx}
      decoding="async"
      className={`${className} shrink-0 rounded-full object-cover shadow-sm`}
    />
  );
}
