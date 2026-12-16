/* theme.js: light / dark toggle. The choice is saved in localStorage ("theme");
   with no saved choice the page follows the OS setting. index.html sets the
   initial theme in <head> so the page never flashes the wrong colours. */
(() => {
  "use strict";
  const root = document.documentElement;
  const btn = document.getElementById("theme-btn");
  const media = matchMedia("(prefers-color-scheme: light)");

  const saved = () => { try { return localStorage.getItem("theme"); } catch { return null; } };

  function apply(theme) {
    root.dataset.theme = theme;
    if (btn) {
      const next = theme === "light" ? "dark" : "light";
      btn.textContent = theme === "light" ? "☀️" : "🌙";
      btn.title = `Switch to ${next} mode`;
      btn.setAttribute("aria-label", `Switch to ${next} mode`);
    }
  }

  apply(root.dataset.theme === "light" ? "light" : "dark");

  btn?.addEventListener("click", () => {
    const theme = root.dataset.theme === "light" ? "dark" : "light";
    try { localStorage.setItem("theme", theme); } catch {}
    apply(theme);
  });

  // follow the OS only until the user picks a theme themselves
  media.addEventListener?.("change", (e) => {
    const s = saved();
    if (s !== "light" && s !== "dark") apply(e.matches ? "light" : "dark");
  });
})();
