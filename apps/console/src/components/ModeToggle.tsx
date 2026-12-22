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
      aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}
      onClick={toggleMode}
    >
      {dark ? <SunIcon /> : <MoonIcon />}
    </Button>
  );
}
