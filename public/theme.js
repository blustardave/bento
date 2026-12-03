// Apply the theme before anything paints, so there's no flash.
// (A separate file rather than an inline script, so the page's
// Content Security Policy can forbid inline scripts entirely.)
try {
  var t = localStorage.getItem("bento.theme") || "system";
  if (t === "system") t = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  if (t === "dusk") t = "dark";
  // In between (the theme slider): the nearer end, until the app blends it.
  if (t === "custom") t = Number(localStorage.getItem("bento.themeMix")) >= 0.45 ? "dark" : "light";
  document.documentElement.dataset.theme = t;
} catch (e) {}
