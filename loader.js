/* Loads the vendored Anthropic SDK (same origin, see vendor/) for direct API use outside claude.ai, then the app scripts. */
(async function () {
  var inClaude = typeof claude !== "undefined";
  window.NSL_SDK = null;
  if (!inClaude) {
    try { var m = await import("./vendor/anthropic-sdk.js"); window.NSL_SDK = m.default; }
    catch (e) { console.warn("SDK failed to load", e); }
  }
  function load(src) {
    return new Promise(function (res, rej) {
      var s = document.createElement("script"); s.src = src; s.onload = res;
      s.onerror = function () { rej(new Error("failed " + src)); }; document.body.appendChild(s);
    });
  }
  await load("core.js"); await load("app.js");
})();
