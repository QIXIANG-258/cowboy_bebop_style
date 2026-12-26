/* First-paint theme sync (external script to stay 100% strict CSP compliant). */
(function () {
  try {
    var root = document.documentElement;
    var theme = localStorage.getItem("qx_bebop_theme");
    if (theme === "dark" || theme === "light") {
      root.setAttribute("data-theme", theme);
    } else {
      root.setAttribute("data-theme", "light");
    }
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute("content", root.getAttribute("data-theme") === "dark" ? "#0E0E10" : "#F2ECE1");
    }
  } catch (_) {}
})();
