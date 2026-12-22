import { TEXT } from "../constants";
import { useTheme } from "../ui-kit/components/theme";
import { Button } from "../ui-kit/components/ui/button";
import { MoonIcon, SunIcon } from "../ui-kit/components/ui/icons";

export function ModeToggle() {
  const { mode, toggleMode } = useTheme();
  const dark = mode === "dark";
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      shape="pill"
      aria-label={dark ? TEXT.modeToggle.switchToLight : TEXT.modeToggle.switchToDark}
      onClick={toggleMode}
    >
      {dark ? <SunIcon /> : <MoonIcon />}
    </Button>
  );
}
