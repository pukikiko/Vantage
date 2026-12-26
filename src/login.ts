// Standalone sign-in page served without a session.
// It is intentionally generic: nothing on this page describes what the
// application does or what data sits behind it.

export function renderLoginPage(options: { configured: boolean }): string {
  const configured = options.configured;
  const favicon =
    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%2314171c'/%3E%3Cpath d='M18 20l14 26 14-26' fill='none' stroke='%23e7eaf0' stroke-width='5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Sign in · Vantage</title>
<link rel="icon" href="${favicon}">
<style>
  :root { --bg:#0d0f12; --panel:#14171c; --line:#252a32; --text:#e8ebf0; --muted:#8a929e; --faint:#5f6773; --accent:#e9b15c; --red:#ff7b7b; }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0; background: var(--bg); color: var(--text);
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
    display: flex; align-items: center; justify-content: center; padding: 24px;
  }
  .card { width: 100%; max-width: 360px; }
  .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 34px; font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }
  .mark { width: 28px; height: 28px; border-radius: 7px; background: var(--panel); border: 1px solid var(--line); display: grid; place-items: center; }
  h1 { font-size: 24px; line-height: 1.2; letter-spacing: -0.025em; font-weight: 650; margin: 0 0 8px; }
  .sub { margin: 0 0 26px; color: var(--muted); font-size: 13.5px; line-height: 1.55; }
  label { display: block; font-size: 12.5px; font-weight: 550; color: var(--muted); margin-bottom: 7px; }
  input {
    width: 100%; height: 42px; padding: 0 12px; border-radius: 8px; border: 1px solid var(--line);
    background: var(--panel); color: var(--text); font: inherit; font-size: 14px; outline: none;
  }
  input:focus { border-color: #6b5a3d; box-shadow: 0 0 0 3px rgba(233,177,92,.12); }
  button {
    width: 100%; height: 42px; margin-top: 14px; border: 0; border-radius: 8px; cursor: pointer;
    background: var(--text); color: #14171c; font: inherit; font-size: 14px; font-weight: 650;
  }
  button:hover { background: #fff; }
  button:disabled { opacity: .55; cursor: wait; }
  .error { display: none; margin: 14px 0 0; color: var(--red); font-size: 13px; line-height: 1.45; }
  .error.show { display: block; }
  .note { margin: 0; color: var(--muted); font-size: 13.5px; line-height: 1.65; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; color: var(--text); background: var(--panel); border: 1px solid var(--line); border-radius: 5px; padding: 2px 5px; }
</style>
</head>
<body>
<main class="card">
  <div class="brand">
    <span class="mark" aria-hidden="true">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M5 6l7 13 7-13" stroke="#e8ebf0" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </span>
    <span>Vantage</span>
  </div>
  ${
    configured
      ? `<h1>Sign in</h1>
  <p class="sub">Enter your password to continue.</p>
  <form id="login-form" novalidate>
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
    <button type="submit" id="submit">Sign in</button>
    <p class="error" id="error" role="alert" aria-live="polite"></p>
  </form>`
      : `<h1>Sign in unavailable</h1>
  <p class="note">Access is not configured for this site. Set <code>ADMIN_PASSWORD</code> for this Worker, then reload this page.</p>`
  }
</main>
${
  configured
    ? `<script>
(function () {
  var form = document.getElementById("login-form");
  var input = document.getElementById("password");
  var button = document.getElementById("submit");
  var error = document.getElementById("error");
  function fail(message) {
    error.textContent = message;
    error.classList.add("show");
  }
  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    error.classList.remove("show");
    if (!input.value) {
      fail("Enter your password.");
      input.focus();
      return;
    }
    button.disabled = true;
    button.textContent = "Signing in…";
    try {
      var response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: input.value })
      });
      var data = await response.json().catch(function () { return {}; });
      if (response.ok && data.ok) {
        window.location.replace("/");
        return;
      }
      fail(data.error || "Sign in failed.");
      input.select();
    } catch (e) {
      fail("Network error. Try again.");
    }
    button.disabled = false;
    button.textContent = "Sign in";
  });
})();
</script>`
    : ""
}
</body>
</html>`;
}
