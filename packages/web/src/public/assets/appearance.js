// Run before stylesheets so a saved appearance is applied before the first paint.
(() => {
  let appearance = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  try {
    const saved = localStorage.getItem("commit-appearance");
    if (saved === "light" || saved === "dark") appearance = saved;
  } catch {}
  const root = document.documentElement;
  root.dataset.theme = appearance;
  root.classList.toggle("dark", appearance === "dark");
  root.style.colorScheme = appearance;
  document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", appearance);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", appearance === "light" ? "#ffffff" : "#191a1d");
})();
