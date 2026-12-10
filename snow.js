/* Seasonal snow — subtle, brand-appropriate, theme-aware.
   A single fixed <canvas> below the header/controls/modals (z-index 35) so it
   dusts the page without ever blocking the UI. Disabled for reduced-motion and
   when tabbed away (saves battery). Delete the <script src="snow.js"> tags (or
   this file) after the season to turn it off. */
(function () {
  "use strict";
  if (window.__ssSnow) return;               // guard against double-include
  if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  window.__ssSnow = true;

  function init() {
    var canvas = document.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    canvas.style.cssText =
      "position:fixed;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:35;";
    document.body.appendChild(canvas);
    var ctx = canvas.getContext("2d");

    var w = 0, h = 0, dpr = 1, flakes = [], raf = null;

    // white on dark, soft slate on light so flakes stay visible either way
    function flakeRGB() {
      return document.documentElement.getAttribute("data-theme") === "light"
        ? "120,128,140,"
        : "255,255,255,";
    }

    function build() {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = window.innerWidth;
      h = window.innerHeight;
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // density scales with width but stays light/elegant (capped)
      var count = Math.max(24, Math.min(80, Math.round(w / 16)));
      flakes = [];
      for (var i = 0; i < count; i++) {
        flakes.push({
          x: Math.random() * w,
          y: Math.random() * h,
          r: Math.random() * 1.9 + 0.7,          // small flakes
          sp: Math.random() * 0.55 + 0.25,       // slow fall
          drift: Math.random() * 0.5 - 0.25,
          o: Math.random() * 0.45 + 0.25,        // low opacity
          ph: Math.random() * Math.PI * 2
        });
      }
    }

    function frame() {
      ctx.clearRect(0, 0, w, h);
      var rgb = flakeRGB();
      for (var i = 0; i < flakes.length; i++) {
        var f = flakes[i];
        f.y += f.sp;
        f.ph += 0.01;
        f.x += f.drift + Math.sin(f.ph) * 0.3;
        if (f.y > h + 6) { f.y = -6; f.x = Math.random() * w; }
        if (f.x > w + 6) f.x = -6; else if (f.x < -6) f.x = w + 6;
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(" + rgb + f.o.toFixed(2) + ")";
        ctx.fill();
      }
      raf = requestAnimationFrame(frame);
    }

    function start() { if (!raf) raf = requestAnimationFrame(frame); }
    function stop() { if (raf) { cancelAnimationFrame(raf); raf = null; } }

    build();
    start();
    window.addEventListener("resize", build);
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) stop(); else start();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
