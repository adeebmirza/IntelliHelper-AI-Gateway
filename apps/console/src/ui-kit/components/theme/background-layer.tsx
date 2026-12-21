import { getBackgroundPictureStyle, type BackgroundPictureValue } from "../ui/background-picture-picker";

function isPhotoBackground(value: BackgroundPictureValue): boolean {
  return Boolean(value.url);
}

export function ThemeBackgroundLayer({ value }: { value: BackgroundPictureValue }) {
  if (!value || value.source === "none") return null;

  const photo = isPhotoBackground(value);

  return (
    <div
      aria-hidden
      data-slot="theme-background"
      data-background-kind={photo ? "photo" : "preset"}
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden"
    >
      {value.url ? (
        <img
          alt=""
          src={value.url}
          data-slot="theme-background-image"
          className="absolute inset-0 size-full scale-[1.04] object-cover object-center blur-[5px]"
        />
      ) : (
        <div
          data-slot="theme-background-image"
          className="absolute inset-0"
          style={getBackgroundPictureStyle(value)}
        />
      )}
      <div data-slot="theme-background-scrim" className="absolute inset-0" />
      <div data-slot="theme-background-vignette" className="absolute inset-0" />
    </div>
  );
}
