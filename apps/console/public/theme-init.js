(function () {
  try {
    var parsed = JSON.parse(localStorage.getItem("ih-console-theme") || "null");
    if (!parsed || (parsed.mode !== "dark" && parsed.mode !== "light")) return;
    var root = document.documentElement;
    root.classList.remove("light", "dark");
    root.classList.add(parsed.mode);
    root.style.colorScheme = parsed.mode;
  } catch {}
})();
