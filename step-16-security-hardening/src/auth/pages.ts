// The small pages of the sign-in flow, and the invitation page, served by the Worker itself.
//
// Better Auth's OAuth server sends the browser to each page with a signed query string
// (the original authorization request plus a signature). The page sends that query back
// as `oauth_query`, so the server can resume the same authorization after each step.
//
// The HTML holds no request data: every dynamic value is set with textContent by the script,
// so nothing a user or an app supplies is ever parsed as HTML. The script and styles are
// separate files, which lets the Content-Security-Policy forbid inline script entirely.

import { APPROVE_PAGE } from "../security/approvals";
import { PAGES } from "./config";

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function shell(page: string, title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Stockroom sales</title>
<link rel="stylesheet" href="/auth-pages.css">
<script src="/auth-pages.js" defer></script>
</head>
<body data-page="${page}">
<main>
<h1>${title}</h1>
${body}
<p id="error" class="error" role="alert" hidden></p>
</main>
</body>
</html>`;
}

const SIGN_IN = shell(
  "sign-in",
  "Sign in",
  `<p>Sign in to connect your AI app to Stockroom sales data.</p>
<form id="form">
  <label id="name-row" hidden>Your name <input id="name" name="name" autocomplete="name" maxlength="60"></label>
  <label>Email <input id="email" name="email" type="email" autocomplete="email" required maxlength="254"></label>
  <label>Password <input id="password" name="password" type="password" autocomplete="current-password" required minlength="12" maxlength="128"></label>
  <button id="submit" type="submit">Sign in</button>
</form>
<p><button id="toggle" type="button" class="link">New here? Create an account</button></p>
<p class="note">Test accounts only. This bootcamp server does not verify email addresses.</p>`,
);

const SELECT_COMPANY = shell(
  "select-company",
  "Choose a company",
  `<p>Your AI app will see only this company's sales data.</p>
<form id="form">
  <fieldset id="companies"><legend>Your companies</legend></fieldset>
  <button id="submit" type="submit">Continue</button>
</form>`,
);

const CONSENT = shell(
  "consent",
  "Allow access?",
  `<p><strong id="client"></strong> <span id="client-kind" class="badge"></span></p>
<p>wants to read your Stockroom sales data on your behalf.</p>
<dl>
  <dt>It will send you back to</dt><dd id="redirect-host"></dd>
  <dt>Permissions requested</dt><dd id="scopes"></dd>
</dl>
<p>
  <button id="allow" type="button">Allow</button>
  <button id="deny" type="button" class="secondary">Deny</button>
</p>`,
);

const ACCEPT_INVITATION = shell(
  "accept-invitation",
  "Join a company",
  `<p>You were invited to join a company on Stockroom sales. Sign in with the email address the invitation was sent to.</p>
<form id="form">
  <label>Email <input id="email" name="email" type="email" autocomplete="email" required maxlength="254"></label>
  <label>Password <input id="password" name="password" type="password" autocomplete="current-password" required minlength="12" maxlength="128"></label>
  <button id="submit" type="submit">Sign in</button>
</form>
<p><button id="accept" type="button" hidden>Accept the invitation</button></p>
<p id="done" hidden></p>
<p class="note">Only a verified email address that matches the invitation can accept it. This server sends no email.</p>`,
);

// Step 16 (issue #35): the browser approval for a client that can't show a confirmation form.
// The summary and the word are filled in with textContent from /api/approvals/<id>, which answers
// only the signed-in user the approval belongs to.
const APPROVE = shell(
  "approve",
  "Approve an action",
  `<form id="signin" hidden>
  <p>Sign in as the user who asked your AI app for this action.</p>
  <label>Email <input id="email" name="email" type="email" autocomplete="email" required maxlength="254"></label>
  <label>Password <input id="password" name="password" type="password" autocomplete="current-password" required minlength="12" maxlength="128"></label>
  <button id="signin-submit" type="submit">Sign in</button>
</form>
<section id="approval" hidden>
  <p>Your AI app asked to do this for you:</p>
  <p><strong id="summary"></strong></p>
  <p class="note">Tool: <span id="tool"></span>. Expires: <span id="expires"></span>.</p>
  <form id="decide">
    <label>Type <strong id="word"></strong> to approve <input id="typed" name="typed" autocomplete="off" maxlength="300"></label>
    <button id="approve-button" type="submit">Approve</button>
    <button id="deny-button" type="button" class="secondary">Decline</button>
  </form>
</section>
<p id="done" hidden></p>
<p class="note">Approve only what you asked for. Nothing changes until you approve here and your AI app calls again.</p>`,
);

const STYLES = `body{font-family:system-ui,sans-serif;background:#f6f7f9;color:#1d2330;margin:0}
main{max-width:26rem;margin:3rem auto;background:#fff;padding:2rem;border-radius:.75rem;box-shadow:0 1px 4px #0002}
h1{font-size:1.4rem;margin-top:0}label{display:block;margin:.75rem 0}
input{display:block;width:100%;box-sizing:border-box;padding:.5rem;margin-top:.25rem;font:inherit}
fieldset{border:1px solid #ccd;border-radius:.5rem}fieldset label{display:flex;gap:.5rem;align-items:center}
fieldset input{display:inline;width:auto;margin:0}
button{font:inherit;padding:.55rem 1.1rem;border-radius:.4rem;border:0;background:#2b5cd6;color:#fff;cursor:pointer}
button.secondary{background:#e4e7ee;color:#1d2330}button.link{background:none;color:#2b5cd6;padding:0}
button:disabled{opacity:.6}.error{color:#b3261e}.note{color:#667;font-size:.85rem}
.badge{font-size:.75rem;padding:.1rem .45rem;border-radius:1rem;background:#e4e7ee}
.badge.warn{background:#fde7c6}dd{margin:0 0 .5rem 0;font-family:ui-monospace,monospace;word-break:break-all}`;

// Plain browser JavaScript, served as /auth-pages.js. Kept small and free of dependencies.
const SCRIPT = `"use strict";
(function () {
  var page = document.body.dataset.page;
  var errorBox = document.getElementById("error");

  // The signed part of this page's query: the parameters named by ba_param, plus sig and ba_param.
  function signedQuery() {
    var params = new URLSearchParams(location.search);
    if (!params.has("sig")) return undefined;
    var names = params.getAll("ba_param");
    if (names.length === 0) return undefined;
    var signed = new URLSearchParams();
    params.forEach(function (value, key) {
      if (key === "sig" || key === "ba_param" || names.indexOf(key) !== -1) signed.append(key, value);
    });
    return signed.toString();
  }

  function showError(message) {
    errorBox.textContent = message;
    errorBox.hidden = false;
  }

  async function api(path, body) {
    var init = { method: body === undefined ? "GET" : "POST", credentials: "same-origin", headers: { Accept: "application/json" } };
    if (body !== undefined) {
      var oauthQuery = signedQuery();
      if (oauthQuery) body.oauth_query = oauthQuery;
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    var response = await fetch("/api/auth" + path, init);
    var data = null;
    try { data = await response.json(); } catch (e) { data = null; }
    if (!response.ok) {
      var message = (data && (data.message || data.error_description || data.error)) || "Something went wrong (" + response.status + ").";
      throw new Error(message);
    }
    return data;
  }

  // Better Auth answers the last step of each page with { redirect: true, url }.
  function follow(data) {
    if (data && data.url) { location.assign(data.url); return true; }
    return false;
  }

  async function guarded(button, work) {
    button.disabled = true;
    errorBox.hidden = true;
    try { await work(); } catch (e) { showError(e.message); } finally { button.disabled = false; }
  }

  if (page === "sign-in") {
    var creating = false;
    var toggle = document.getElementById("toggle");
    toggle.addEventListener("click", function () {
      creating = !creating;
      document.getElementById("name-row").hidden = !creating;
      document.getElementById("name").required = creating;
      document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
      toggle.textContent = creating ? "Already have an account? Sign in" : "New here? Create an account";
    });
    document.getElementById("form").addEventListener("submit", function (event) {
      event.preventDefault();
      guarded(document.getElementById("submit"), async function () {
        var email = document.getElementById("email").value.trim();
        var password = document.getElementById("password").value;
        var data = creating
          ? await api("/sign-up/email", { name: document.getElementById("name").value.trim(), email: email, password: password })
          : await api("/sign-in/email", { email: email, password: password });
        if (!follow(data)) showError("Signed in, but this page was not opened by an AI app's sign-in. Start again from the app.");
      });
    });
  }

  if (page === "select-company") {
    var list = document.getElementById("companies");
    api("/organization/list").then(function (companies) {
      if (!companies || companies.length === 0) { showError("You don't belong to any company."); return; }
      companies.forEach(function (company, index) {
        var label = document.createElement("label");
        var input = document.createElement("input");
        input.type = "radio"; input.name = "company"; input.value = company.id; input.checked = index === 0;
        label.appendChild(input);
        label.appendChild(document.createTextNode(company.name));
        list.appendChild(label);
      });
    }).catch(function (e) { showError(e.message); });
    document.getElementById("form").addEventListener("submit", function (event) {
      event.preventDefault();
      guarded(document.getElementById("submit"), async function () {
        var chosen = document.querySelector('input[name="company"]:checked');
        if (!chosen) throw new Error("Choose a company.");
        await api("/organization/set-active", { organizationId: chosen.value });
        if (!follow(await api("/oauth2/continue", { postLogin: true }))) throw new Error("Could not continue the sign-in.");
      });
    });
  }

  if (page === "accept-invitation") {
    var invitationId = new URLSearchParams(location.search).get("id") || "";
    var acceptButton = document.getElementById("accept");
    var done = document.getElementById("done");
    if (!invitationId) showError("This link has no invitation id. Ask the admin who invited you for a new link.");
    function ready() {
      document.getElementById("form").hidden = true;
      acceptButton.hidden = false;
    }
    api("/get-session").then(function (session) { if (session && session.user) ready(); }).catch(function () {});
    document.getElementById("form").addEventListener("submit", function (event) {
      event.preventDefault();
      guarded(document.getElementById("submit"), async function () {
        await api("/sign-in/email", { email: document.getElementById("email").value.trim(), password: document.getElementById("password").value });
        ready();
      });
    });
    acceptButton.addEventListener("click", function () {
      guarded(acceptButton, async function () {
        await api("/organization/accept-invitation", { invitationId: invitationId });
        acceptButton.hidden = true;
        done.textContent = "You joined the company. In your AI app, reconnect and choose it on the sign-in page to work in it.";
        done.hidden = false;
      });
    });
  }

  if (page === "approve") {
    var approvalId = new URLSearchParams(location.search).get("id") || "";
    var signinForm = document.getElementById("signin");
    var approvalBox = document.getElementById("approval");
    var doneBox = document.getElementById("done");
    async function approvalApi(body) {
      var init = { method: body === undefined ? "GET" : "POST", credentials: "same-origin", headers: { Accept: "application/json" } };
      if (body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
      var response = await fetch("/api/approvals/" + encodeURIComponent(approvalId), init);
      var data = null;
      try { data = await response.json(); } catch (e) { data = null; }
      return { status: response.status, data: data || {} };
    }
    function finish(message) {
      approvalBox.hidden = true; signinForm.hidden = true;
      doneBox.textContent = message; doneBox.hidden = false;
    }
    async function load() {
      var r = await approvalApi();
      if (r.status === 401) { signinForm.hidden = false; approvalBox.hidden = true; return; }
      if (r.status !== 200) { signinForm.hidden = true; showError(r.data.message || "This approval can't be shown."); return; }
      signinForm.hidden = true;
      if (r.data.status !== "pending") { finish("This approval was already decided."); return; }
      document.getElementById("summary").textContent = r.data.summary;
      document.getElementById("tool").textContent = r.data.tool;
      document.getElementById("expires").textContent = r.data.expires_at;
      document.getElementById("word").textContent = r.data.word;
      approvalBox.hidden = false;
    }
    async function decide(decision, button) {
      await guarded(button, async function () {
        var r = await approvalApi({ decision: decision, typed: document.getElementById("typed").value });
        if (r.status === 200) { finish(r.data.message); return; }
        throw new Error(r.data.message || "Something went wrong (" + r.status + ").");
      });
    }
    if (!/^[0-9a-f]{32}$/.test(approvalId)) showError("This link has no approval id. Ask your AI app for a new link.");
    else load().catch(function (e) { showError(e.message); });
    signinForm.addEventListener("submit", function (event) {
      event.preventDefault();
      guarded(document.getElementById("signin-submit"), async function () {
        await api("/sign-in/email", { email: document.getElementById("email").value.trim(), password: document.getElementById("password").value });
        await load();
      });
    });
    document.getElementById("decide").addEventListener("submit", function (event) {
      event.preventDefault();
      decide("approve", document.getElementById("approve-button"));
    });
    document.getElementById("deny-button").addEventListener("click", function () {
      decide("deny", document.getElementById("deny-button"));
    });
  }

  if (page === "consent") {
    var params = new URLSearchParams(location.search);
    var clientId = params.get("client_id") || "(unknown app)";
    var kind = document.getElementById("client-kind");
    var isMetadataUrl = /^https:\\/\\//.test(clientId);
    document.getElementById("client").textContent = isMetadataUrl ? new URL(clientId).hostname : clientId;
    // A CIMD client_id is a URL on the app's own domain; a DCR client named itself.
    kind.textContent = isMetadataUrl ? "verified by its domain" : "unverified: registered itself";
    if (!isMetadataUrl) kind.classList.add("warn");
    var redirect = params.get("redirect_uri");
    try { document.getElementById("redirect-host").textContent = redirect ? new URL(redirect).host : "(none)"; }
    catch (e) { document.getElementById("redirect-host").textContent = "(invalid)"; }
    document.getElementById("scopes").textContent = params.get("scope") || "(default)";
    ["allow", "deny"].forEach(function (id) {
      var button = document.getElementById(id);
      button.addEventListener("click", function () {
        guarded(button, async function () {
          if (!follow(await api("/oauth2/consent", { accept: id === "allow" }))) throw new Error("Could not finish the sign-in.");
        });
      });
    });
  }
})();
`;

/** Answers the page routes. Returns null for any other path. */
export function servePage(pathname: string): Response | null {
  const html = (body: string) =>
    new Response(body, { headers: { ...SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8" } });
  switch (pathname) {
    case PAGES.signIn:
      return html(SIGN_IN);
    case PAGES.selectCompany:
      return html(SELECT_COMPANY);
    case PAGES.consent:
      return html(CONSENT);
    case PAGES.acceptInvitation:
      return html(ACCEPT_INVITATION);
    case APPROVE_PAGE:
      return html(APPROVE);
    case "/auth-pages.js":
      return new Response(SCRIPT, {
        headers: { ...SECURITY_HEADERS, "Content-Type": "text/javascript; charset=utf-8" },
      });
    case "/auth-pages.css":
      return new Response(STYLES, { headers: { ...SECURITY_HEADERS, "Content-Type": "text/css; charset=utf-8" } });
    default:
      return null;
  }
}
