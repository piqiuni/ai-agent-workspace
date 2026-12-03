(function () {
  var key = "codex.prefs.theme";
  var mode = "system";
  try {
    mode = localStorage.getItem(key) || "system";
  } catch (error) {}
  if (mode !== "light" && mode !== "dark") mode = "system";
  var theme =
    mode === "system"
      ? window.matchMedia("(prefers-color-scheme: light)").matches
        ? "light"
        : "dark"
      : mode;
  var root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", theme === "light" ? "#ffffff" : "#141416");
})();
