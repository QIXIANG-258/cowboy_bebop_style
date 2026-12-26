/* ==========================================================================
 * bebop.qxtime.dev/tech.html — Technical Overview Interactions
 *   - Shares Paper <-> Darkroom View Transition & saved spot ink
 *   - One-shot staggered scroll reveals & footer typewriter easter egg
 *   - Strict CSP compliant (external script, zero inline handlers)
 * ========================================================================== */
(function () {
  "use strict";

  var themeToggle = document.getElementById("themeToggle");
  var liveSpotText = document.getElementById("liveSpotText");
  var copyCliBtn = document.getElementById("copyCliBtn");
  var toastEl = document.getElementById("toast");

  function prefersReducedMotion() {
    return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }

  var toastTimer = null;
  function showToast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.classList.remove("show");
    }, 2400);
  }

  function hexToRgb(hex) {
    var m = String(hex || "").replace(/^#/, "");
    if (m.length !== 6) return [228, 108, 52];
    return [
      parseInt(m.slice(0, 2), 16),
      parseInt(m.slice(2, 4), 16),
      parseInt(m.slice(4, 6), 16)
    ];
  }

  function relLum(rgb) {
    var s = rgb.map(function (c) {
      var u = c / 255;
      return u <= 0.03928 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * s[0] + 0.7152 * s[1] + 0.0722 * s[2];
  }

  var currentSpot = { hex: "#E46C34", name: "SPIKE" };
  try {
    var saved = JSON.parse(localStorage.getItem("qx_bebop_spot") || "null");
    if (saved && /^#[0-9A-Fa-f]{6}$/.test(saved.hex)) {
      currentSpot = { hex: saved.hex.toUpperCase(), name: String(saved.name || "CUSTOM") };
    }
  } catch (_) {}

  function applySpotTheme(hex, label) {
    var rgb = hexToRgb(hex);
    var L = relLum(rgb);
    var spotInk = L > 0.26 ? "#0D0D0F" : "#FAF6EE";
    var isDark = document.documentElement.getAttribute("data-theme") === "dark";
    var spotMark = hex;
    if (!isDark && L > 0.45) {
      var factor = L > 0.65 ? 0.36 : 0.62;
      spotMark = "rgb(" + Math.round(rgb[0] * factor) + "," + Math.round(rgb[1] * factor) + "," + Math.round(rgb[2] * factor) + ")";
    } else if (isDark && L < 0.14) {
      spotMark = "rgb(" +
        Math.min(255, Math.round(rgb[0] + (255 - rgb[0]) * 0.35)) + "," +
        Math.min(255, Math.round(rgb[1] + (255 - rgb[1]) * 0.35)) + "," +
        Math.min(255, Math.round(rgb[2] + (255 - rgb[2]) * 0.35)) + ")";
    }
    var rs = document.documentElement.style;
    rs.setProperty("--spot", hex);
    rs.setProperty("--spot-ink", spotInk);
    rs.setProperty("--spot-mark", spotMark);
    if (liveSpotText) liveSpotText.textContent = label + " · " + hex;
  }

  function syncThemeButton() {
    var isDark = document.documentElement.getAttribute("data-theme") === "dark";
    if (themeToggle) themeToggle.textContent = isDark ? "纸本模式" : "暗房模式";
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", isDark ? "#0E0E10" : "#F2ECE1");
    applySpotTheme(currentSpot.hex, currentSpot.name);
  }

  if (themeToggle) {
    themeToggle.addEventListener("click", function () {
      var next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      var apply = function () {
        document.documentElement.setAttribute("data-theme", next);
        try { localStorage.setItem("qx_bebop_theme", next); } catch (_) {}
        syncThemeButton();
      };
      if (!document.startViewTransition || prefersReducedMotion()) {
        apply();
        return;
      }
      var rect = themeToggle.getBoundingClientRect();
      var x = rect.left + rect.width / 2;
      var y = rect.top + rect.height / 2;
      var maxR = Math.hypot(
        Math.max(x, window.innerWidth - x),
        Math.max(y, window.innerHeight - y)
      );
      var rs = document.documentElement.style;
      rs.setProperty("--vt-x", x.toFixed(1) + "px");
      rs.setProperty("--vt-y", y.toFixed(1) + "px");
      rs.setProperty("--vt-r", Math.ceil(maxR) + "px");
      try {
        document.startViewTransition(apply);
      } catch (_) {
        apply();
      }
    });
  }

  if (copyCliBtn) {
    copyCliBtn.addEventListener("click", function () {
      var txt = [
        "git clone https://github.com/QIXIANG-258/cowboy_bebop_style.git",
        "cd cowboy_bebop_style && pip install -r requirements.txt",
        "python ui/server.py"
      ].join("\n");
      if (navigator.clipboard) {
        navigator.clipboard.writeText(txt).then(function () {
          showToast("已复制命令行指令");
        }).catch(function () {
          showToast("请手动选中复制");
        });
      }
    });
  }

  function initObservers() {
    var groups = [
      document.querySelectorAll(".pipe-grid .bebop-reveal"),
      document.querySelectorAll(".algo-table-wrap.bebop-reveal"),
      document.querySelectorAll(".cli-grid .bebop-reveal")
    ];
    var footerCowboy = document.getElementById("footerCowboy");

    if (!("IntersectionObserver" in window) || prefersReducedMotion()) {
      groups.forEach(function (list) {
        list.forEach(function (el) { el.classList.add("is-visible"); });
      });
      if (footerCowboy) footerCowboy.classList.add("is-visible");
      return;
    }

    var revealIO = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        entry.target.classList.add("is-visible");
        revealIO.unobserve(entry.target);
      });
    }, { threshold: 0.12 });

    groups.forEach(function (list) {
      list.forEach(function (el, idx) {
        el.style.setProperty("--stagger-delay", (idx * 45) + "ms");
        revealIO.observe(el);
      });
    });

    if (footerCowboy) {
      var footerTarget = footerCowboy.closest(".site-footer") || footerCowboy.parentElement || footerCowboy;
      var cowboyIO = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          footerCowboy.classList.add("is-visible");
          cowboyIO.unobserve(footerTarget);
        });
      }, { threshold: 0.1 });
      cowboyIO.observe(footerTarget);
    }
  }

  syncThemeButton();
  initObservers();
})();
