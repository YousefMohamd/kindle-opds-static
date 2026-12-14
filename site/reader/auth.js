// RliBook Reader — login (Block 11b): Google + Telegram (via the bot).
//
// APPLE LOGIN IS NOT BUILT HERE, on purpose: Apple Sign In needs a
// paid Apple Developer Program membership ($99/year) and payments are
// forbidden. Recorded in ~/workspace/blocks-open-questions.md.
//
// What "logged in" means here: a local label (name + provider) that
// unlocks Highlight and lets the reader queue highlights/progress for
// sync. There is NO account backend yet, so:
//   - Google: the ID token is decoded in the browser ONLY to read the
//     name/email; the token itself is NOT stored.
//   - Telegram: the Login Widget payload is accepted locally and marked
//     verified:false — the server MUST verify it (bot token) in
//     /api/reading-sync before any sync trusts it. See README.md.
//   - Until that endpoint exists, sync attempts get a 404 and the
//     reader says so honestly; nothing is lost, everything stays on
//     the device (see reader.js queueSync).
//
// Session: localStorage "rlibook-auth" { provider, name, id }.
// No secrets are ever written to storage, the repo, or the report.
(function () {
  "use strict";
  var KEY = "rlibook-auth";

  function cfg() {
    return window.RLIBOOK_READER_CONFIG || {};
  }

  function load() {
    try {
      var raw = window.localStorage.getItem(KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function save(user) {
    try {
      if (user) window.localStorage.setItem(KEY, JSON.stringify(user));
      else window.localStorage.removeItem(KEY);
    } catch (e) { /* private mode: login lasts for this tab only */ }
  }

  var listeners = [];
  function emit(user) {
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](user); } catch (e) { /* ignore */ }
    }
  }

  function setUser(user) {
    save(user);
    emit(user);
    return user;
  }

  // Decode a JWT payload without verifying (Google ID token: the
  // browser only needs the name/email to show; verification happens
  // server-side when the sync endpoint exists).
  function decodeJwt(token) {
    try {
      var parts = String(token).split(".");
      var payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
      while (payload.length % 4) payload += "=";
      return JSON.parse(window.atob(payload));
    } catch (e) { return null; }
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src; s.async = true;
      s.onload = resolve; s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  // Google Identity Services. No-op with an honest note when no
  // client ID is configured (config.js).
  function initGoogle(container) {
    var c = cfg();
    if (!c.GOOGLE_CLIENT_ID) {
      if (container) {
        container.textContent = "Google login is not set up yet — use Telegram below.";
      }
      return;
    }
    if (!container) return;
    loadScript("https://accounts.google.com/gsi/client").then(function () {
      if (!window.google || !window.google.accounts) return;
      window.google.accounts.id.initialize({
        client_id: c.GOOGLE_CLIENT_ID,
        callback: function (resp) {
          // Server verifies the ID token and sets the session cookie
          // (same identity as the Drive link). Local label only after
          // the server accepts — never trust the browser decode alone.
          window.fetch("/api/auth-google", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ credential: resp.credential }),
          }).then(function (r) { return r.json(); }).then(function (data) {
            if (data && data.ok && data.user) setUser(data.user);
          }).catch(function () { /* stay signed out honestly */ });
        },
      });
      window.google.accounts.id.renderButton(container, {
        theme: "outline", size: "large", text: "signin_with",
      });
    }).catch(function () {
      container.textContent = "Google login did not load — check your connection and try again.";
    });
  }

  // Telegram Login Widget. Telegram calls window.onTelegramAuth(user)
  // with the auth payload when the user approves in the Telegram app.
  // The widget only renders when the bot's domain is set in BotFather
  // (/setdomain -> rlibook.tech); otherwise Telegram shows its own
  // error inside the widget and the bot link below stays usable.
  function initTelegram(container) {
    var c = cfg();
    if (!container) return;
    window.onTelegramAuth = function (user) {
      if (!user) return;
      window.fetch("/api/auth-telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user: user }),
      }).then(function (r) { return r.json(); }).then(function (data) {
        if (data && data.ok && data.user) setUser(data.user);
      }).catch(function () { /* stay signed out honestly */ });
    };
    var s = document.createElement("script");
    s.src = "https://telegram.org/js/telegram-widget.js?22";
    s.async = true;
    s.setAttribute("data-telegram-login", c.BOT_USERNAME || "RliBook_bot");
    s.setAttribute("data-size", "large");
    s.setAttribute("data-onauth", "onTelegramAuth(user)");
    s.setAttribute("data-request-access", "write");
    container.appendChild(s);
  }

  function initTurnstile(container) {
    var c = cfg();
    if (!container || !c.TURNSTILE_SITE_KEY) return;
    loadScript("https://challenges.cloudflare.com/turnstile/v0/api.js").then(function () {
      if (window.turnstile) {
        window.turnstile.render(container, {
          sitekey: c.TURNSTILE_SITE_KEY,
          // A fresh token is ready: let a sync that was waiting for
          // one (reader.js flushSync) go out with it.
          callback: function () {
            document.dispatchEvent(new Event("rlibook-turnstile"));
          },
          // Tokens expire (~5 min) and are single-use: refresh so
          // getResponse() never hands out a dead one.
          "expired-callback": function () {
            try { window.turnstile.reset(); } catch (e) { /* ignore */ }
          },
        });
      }
    }).catch(function () { /* bot check is enforced server-side when set */ });
  }

  // Facebook Login (public_profile only). The email permission is not
  // added to the app's use case, so requesting it fails the whole
  // dialog with "Invalid Scopes: email" (2026-12-14). Identity is all
  // sign-in needs; an email is collected only via the separate
  // newsletter-consent field. The JS SDK returns a
  // user access token; the server verifies it (debug_token) and sets
  // the session cookie. Honest note until FACEBOOK_APP_ID is filled.
  function initFacebook(container) {
    var c = cfg();
    if (!container) return;
    if (!c.FACEBOOK_APP_ID) {
      container.innerHTML = '<p class="note">Facebook sign-in is being prepared \u2014 it needs a Meta app approval first.</p>';
      return;
    }
    container.innerHTML = "";
    var btn = document.createElement("button");
    btn.className = "btn"; btn.type = "button";
    btn.textContent = "Continue with Facebook";
    btn.onclick = function () {
      loadScript("https://connect.facebook.net/en_US/sdk.js").then(function () {
        window.FB.init({ appId: c.FACEBOOK_APP_ID, cookie: false, xfbml: false, version: "v21.0" });
        window.FB.login(function (resp) {
          var token = resp && resp.authResponse && resp.authResponse.accessToken;
          if (!token) return;
          window.fetch("/api/auth-facebook", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ accessToken: token }),
          }).then(function (r) { return r.json(); }).then(function (data) {
            if (data && data.ok && data.user) setUser(data.user);
          }).catch(function () { /* stay signed out honestly */ });
        }, { scope: "public_profile" });
      }).catch(function () {
        container.innerHTML = '<p class="note">Facebook login did not load \u2014 check your connection and try again.</p>';
      });
    };
    container.appendChild(btn);
  }

  // The server session cookie (rlb_web / rlb_tg / rlb_fb) is the
  // truth; localStorage is only a label. After the Google redirect
  // flow the cookie exists but no label was ever written, so the
  // reader looked signed out — ask the server on load and mirror it.
  function refreshSession() {
    return window.fetch("/api/session", { credentials: "same-origin" })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data && data.ok && data.user) { setUser(data.user); return data.user; }
        var cur = load();
        if (cur && cur.provider !== "telegram") setUser(null);
        return null;
      })
      .catch(function () { return load(); });
  }

  function logout() {
    setUser(null);
    window.fetch("/api/session", { method: "DELETE", credentials: "same-origin" })
      .catch(function () { /* label already cleared */ });
  }

  // Consent + preferences box: shown only when the server session
  // exists. Nothing is sent before the user ticks a purpose and saves.
  function initProfile() {
    var box = document.getElementById("profile-box");
    if (!box) return;
    var line = document.getElementById("profile-line");
    function api(body) {
      return window.fetch("/api/profile", body ? {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      } : {}).then(function (r) { return r.json(); });
    }
    function split(id) {
      return document.getElementById(id).value.split(",")
        .map(function (s) { return s.trim(); }).filter(Boolean);
    }
    api(null).then(function (data) {
      if (!data || !data.ok) return; // not signed in: stay hidden
      box.style.display = "";
      var p = data.profile;
      if (!p) return;
      ["preferences", "analytics", "newsletter"].forEach(function (purpose) {
        document.getElementById("consent-" + purpose).checked =
          !!(p.consent[purpose] && p.consent[purpose].granted);
      });
      document.getElementById("prefs-topics").value = (p.prefs.topics || []).join(", ");
      document.getElementById("prefs-authors").value = (p.prefs.authors || []).join(", ");
      document.getElementById("prefs-languages").value = (p.prefs.languages || []).join(", ");
      if (p.contact && p.contact.email)
        document.getElementById("contact-email").value = p.contact.email;
    }).catch(function () { /* stay hidden honestly */ });
    document.getElementById("profile-save").onclick = function () {
      var purposes = ["preferences", "analytics", "newsletter"];
      var chain = Promise.resolve();
      purposes.forEach(function (purpose) {
        chain = chain.then(function () {
          return api({ action: "consent", purpose: purpose,
            granted: document.getElementById("consent-" + purpose).checked });
        });
      });
      chain.then(function () {
        if (document.getElementById("consent-preferences").checked)
          return api({ action: "prefs", topics: split("prefs-topics"),
            authors: split("prefs-authors"), languages: split("prefs-languages") });
      }).then(function () {
        var email = document.getElementById("contact-email").value.trim();
        var phone = document.getElementById("contact-phone").value.trim();
        if (email || phone) return api({ action: "contact", email: email, phone: phone });
      }).then(function () { line.textContent = "Saved. Unticking a box deletes that data."; })
        .catch(function () { line.textContent = "Could not save — try again."; });
    };
    document.getElementById("profile-export").onclick = function () {
      api({ action: "export" }).then(function (data) {
        var blob = new Blob([JSON.stringify(data.export, null, 2)],
          { type: "application/json" });
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "rlibook-my-data.json";
        a.click();
        URL.revokeObjectURL(a.href);
      }).catch(function () { line.textContent = "Export failed — try again."; });
    };
    document.getElementById("profile-delete").onclick = function () {
      if (!window.confirm("Delete your preferences, contact hashes and reading sync data?")) return;
      api({ action: "delete" }).then(function () {
        line.textContent = "Deleted.";
        box.style.display = "none";
      }).catch(function () { line.textContent = "Delete failed — try again."; });
    };
  }

  window.RliAuth = {
    getUser: load,
    onChange: function (fn) { listeners.push(fn); },
    initGoogle: initGoogle,
    initTelegram: initTelegram,
    initTurnstile: initTurnstile,
    initFacebook: initFacebook,
    initProfile: initProfile,
    refreshSession: refreshSession,
    logout: logout,
  };
})();
