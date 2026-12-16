document.getElementById("f").addEventListener("submit", async function (e) {
  e.preventDefault();
  var err = document.getElementById("err"); err.textContent = "";
  try {
    var r = await fetch("api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: document.getElementById("pw").value }) });
    var j = await r.json().catch(function () { return {}; });
    if (r.ok) { location.href = "./"; } else { err.textContent = j.message || "Could not sign in."; }
  } catch (x) { err.textContent = "Could not reach the server."; }
});
