// Standalone sign-in page served without a session.
// It is intentionally generic: nothing on this page describes what the
// application does or what data sits behind it.

export function renderLoginPage(options: { configured: boolean }): string {
  const configured = options.configured;
  const favicon =
    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' fill='%23FA8072'/%3E%3Ctext x='30' y='50' font-family='Georgia,serif' font-style='italic' font-size='54' text-anchor='middle' fill='%231B0B08'%3EV%3C/text%3E%3C/svg%3E";
  return `<!doctype html>
<html lang="en" data-theme="ink">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#0C0A09">
<meta name="robots" content="noindex,nofollow">
<title>Sign in · Vantage</title>
<link rel="icon" href="${favicon}">
<style>
  @font-face {
    font-family: "Instrument Serif";
    src: url("/fonts/InstrumentSerif-Italic.woff2") format("woff2");
    font-style: italic;
    font-weight: 400;
    font-display: swap;
  }
  @font-face {
    font-family: "IBM Plex Mono";
    src: url("/fonts/IBMPlexMono-400.woff2") format("woff2");
    font-style: normal;
    font-weight: 400;
    font-display: swap;
  }
  @font-face {
    font-family: "IBM Plex Mono";
    src: url("/fonts/IBMPlexMono-600.woff2") format("woff2");
    font-style: normal;
    font-weight: 600;
    font-display: swap;
  }
  :root {
    color-scheme: dark;
    --bg: #0C0A09;
    --surface: #141110;
    --text: #F7F1EE;
    --muted: #B7A9A3;
    --faint: #948680;
    --accent: #FA8072;
    --accent-hover: #FF978B;
    --accent-text: #FD9284;
    --accent-soft: rgba(250, 128, 114, 0.14);
    --accent-wash: rgba(250, 128, 114, 0.08);
    --on-accent: #1B0B08;
    --line: rgba(247, 241, 238, 0.13);
    --line-strong: rgba(247, 241, 238, 0.25);
    --focus: #FFAA9C;
    --danger: #E0605A;
    --danger-soft: rgba(224, 96, 90, 0.12);
    --field-bg: rgba(255, 244, 240, 0.04);
    --glass-bg-strong: rgba(255, 243, 239, 0.085);
    --glass-border-strong: rgba(255, 235, 228, 0.27);
    --glass-highlight: rgba(255, 255, 255, 0.14);
    --shadow-lift: 0 10px 24px rgba(0, 0, 0, 0.32), 0 2px 6px rgba(0, 0, 0, 0.24);
    --shadow-lift-lg: 0 20px 44px rgba(0, 0, 0, 0.4), 0 4px 12px rgba(0, 0, 0, 0.26);
    --font-display: "Instrument Serif", "Iowan Old Style", "Palatino Linotype", Georgia, serif;
    --font-body: "IBM Plex Mono", "SFMono-Regular", Consolas, "Liberation Mono", monospace;
  }
  *, *::before, *::after { box-sizing: border-box; border-radius: 0; }
  html, body { min-height: 100%; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 28px 20px;
    background: var(--bg);
    color: var(--text);
    font-family: var(--font-body);
    font-size: 13px;
    line-height: 1.6;
    -webkit-font-smoothing: antialiased;
  }
  ::selection { background: var(--accent); color: var(--on-accent); }
  :focus-visible { outline: 2px solid var(--focus); outline-offset: 3px; }
  .card {
    width: 100%;
    max-width: 420px;
    padding: 36px 32px 32px;
    border: 1px solid var(--glass-border-strong);
    background: var(--glass-bg-strong);
    box-shadow: inset 0 1px 0 var(--glass-highlight), var(--shadow-lift-lg);
    -webkit-backdrop-filter: blur(32px) saturate(150%);
    backdrop-filter: blur(32px) saturate(150%);
  }
  @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
    .card { background: #171312; }
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 11px;
    margin-bottom: 38px;
  }
  .mark { display: block; width: 13px; height: 13px; flex: none; background: var(--accent); }
  .brand-name {
    font-family: var(--font-display);
    font-style: italic;
    font-size: 30px;
    font-weight: 400;
    line-height: 0.82;
    letter-spacing: -0.025em;
  }
  h1 {
    margin: 0 0 10px;
    font-family: var(--font-display);
    font-style: italic;
    font-weight: 400;
    font-size: clamp(2.75rem, 8vw, 3.5rem);
    line-height: 0.92;
    letter-spacing: -0.02em;
  }
  .sub {
    margin: 0 0 28px;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.7;
  }
  label {
    display: block;
    margin-bottom: 8px;
    color: var(--muted);
    font-size: 9.5px;
    font-weight: 600;
    letter-spacing: 0.11em;
    text-transform: uppercase;
  }
  input {
    width: 100%;
    height: 44px;
    padding: 0 13px;
    border: 1px solid var(--line-strong);
    background: var(--field-bg);
    color: var(--text);
    font-family: var(--font-body);
    font-size: 12px;
    outline: none;
    transition: border-color 0.2s ease, box-shadow 0.2s ease;
  }
  input:hover { border-color: var(--faint); }
  input:focus {
    outline: none;
    border-color: var(--accent);
    box-shadow: 0 0 0 1px var(--accent), inset 0 0 0 2px var(--accent-wash);
  }
  button[type="submit"] {
    width: 100%;
    height: 46px;
    margin-top: 16px;
    border: 1px solid var(--accent);
    background: var(--accent);
    color: var(--on-accent);
    font-family: var(--font-body);
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    cursor: pointer;
    transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1), box-shadow 0.2s cubic-bezier(0.22, 1, 0.36, 1), background-color 0.2s ease;
  }
  button[type="submit"]:hover:not(:disabled) {
    background: var(--accent-hover);
    border-color: var(--accent-hover);
    transform: scale(1.02);
    box-shadow: var(--shadow-lift);
  }
  button[type="submit"]:active:not(:disabled) { transform: scale(1); box-shadow: none; }
  button[type="submit"]:disabled { opacity: 0.55; cursor: wait; }
  .error {
    display: none;
    margin: 16px 0 0;
    padding: 10px 12px;
    border: 1px solid var(--line);
    border-left: 3px solid var(--danger);
    background: var(--danger-soft);
    color: var(--text);
    font-size: 11px;
    line-height: 1.65;
  }
  .error.show { display: block; }
  .note { margin: 0; color: var(--muted); font-size: 11.5px; line-height: 1.75; }
  code {
    padding: 2px 6px;
    border: 1px solid var(--line);
    background: rgba(0, 0, 0, 0.24);
    color: var(--text);
    font-family: var(--font-body);
    font-size: 11px;
  }
  @media (max-width: 420px) {
    .card { padding: 28px 22px 24px; box-shadow: inset 0 1px 0 var(--glass-highlight), var(--shadow-lift-lg); }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }
  }
</style>
</head>
<body>
<main class="card">
  <div class="brand">
    <span class="mark" aria-hidden="true"></span>
    <span class="brand-name">Vantage</span>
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
