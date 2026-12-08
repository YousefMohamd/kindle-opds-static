// RliBook Drive — my library (item 6): Google login -> link Drive
// -> the RliBook folder is created in YOUR Drive -> books you send
// land in it, and the folder's contents are your library.
//
// The page has three states, shown one at a time:
//   1. sign-in: Google sign-in button (GIS, name/email only, the
//      token is NOT stored) or "Link my Drive" straight away.
//   2. link: the server OAuth flow (/api/google-auth) — Google asks
//      for Drive access (drive.file: only files THIS app creates),
//      the server creates the RliBook folder and signs you in.
//   3. library: your folder's books (GET /api/my-drive) + the
//      "Send a book / Add books" file picker (POST /api/my-drive).
// No secrets are ever written to storage, the repo, or the report.
(function () {
  "use strict";

  var $ = function (id) {
    return document.getElementById(id);
  };
  var cfg = (window.RLIBOOK_DRIVE_CONFIG || {}).GOOGLE_CLIENT_ID || "";

  function show(id) {
    ["drive-signin", "drive-link", "drive-library", "drive-error"].forEach(function (x) {
      var el = $(x);
      if (el) el.hidden = x !== id;
    });
  }

  function setError(msg) {
    var el = $("drive-error-text");
    if (el) el.textContent = msg;
    show("drive-error");
  }

  function decodeJwt(token) {
    try {
      var parts = String(token).split(".");
      var payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
      while (payload.length % 4) payload += "=";
      return JSON.parse(window.atob(payload));
    } catch (e) {
      return null;
    }
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  function initGoogle(container) {
    if (!cfg) {
      if (container) container.textContent = "Google login is not set up yet — use “Link my Drive” below.";
      return;
    }
    if (!container) return;
    loadScript("https://accounts.google.com/gsi/client")
      .then(function () {
        if (!window.google || !window.google.accounts) return;
        window.google.accounts.id.initialize({
          client_id: cfg,
          callback: function (resp) {
            var claims = decodeJwt(resp.credential);
            if (!claims) return;
            var name = claims.name || claims.email || "Google user";
            var el = $("drive-user-name");
            if (el) el.textContent = name;
            show("drive-link");
          },
        });
        window.google.accounts.id.renderButton(container, {
          theme: "outline",
          size: "large",
          text: "signin_with",
        });
      })
      .catch(function () {
        container.textContent = "Google login did not load — check your connection and try again.";
      });
  }

  function fmtSize(n) {
    if (n == null || isNaN(n)) return "";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / (1024 * 1024)).toFixed(1) + " MB";
  }

  function fmtDate(s) {
    if (!s) return "";
    try {
      return new Date(s).toLocaleDateString();
    } catch (e) {
      return "";
    }
  }

  async function loadLibrary() {
    var list = $("drive-books");
    if (list) list.textContent = "Loading your books…";
    var res;
    try {
      res = await fetch("/api/my-drive", { credentials: "same-origin" });
    } catch (e) {
      setError("Could not reach the server — check your connection and try again.");
      return;
    }
    var data;
    try {
      data = await res.json();
    } catch (e) {
      setError("The server answered badly — try again.");
      return;
    }
    if (!res.ok || !data.ok) {
      if (res.status === 401) {
        show("drive-signin");
        return;
      }
      setError(data.error || "Could not load your library — try again.");
      return;
    }
    var count = $("drive-count");
    if (count) count.textContent = data.files.length + (data.files.length === 1 ? " book" : " books");
    if (!list) return;
    list.textContent = "";
    if (data.files.length === 0) {
      list.textContent = "Your RliBook folder is empty — send your first book below.";
      return;
    }
    data.files.forEach(function (f) {
      var li = document.createElement("li");
      var name = document.createElement("strong");
      name.textContent = f.name;
      li.appendChild(name);
      var meta = document.createElement("span");
      meta.textContent = "  " + fmtSize(f.size) + (f.modifiedTime ? " · " + fmtDate(f.modifiedTime) : "");
      li.appendChild(meta);
      list.appendChild(li);
    });
    show("drive-library");
  }

  async function uploadBook(file) {
    var status = $("drive-upload-status");
    if (!file) return;
    if (status) status.textContent = "Sending “" + file.name + "”…";
    var form = new FormData();
    form.append("file", file);
    var res;
    try {
      res = await fetch("/api/my-drive", { method: "POST", body: form, credentials: "same-origin" });
    } catch (e) {
      if (status) status.textContent = "Could not reach the server — try again.";
      return;
    }
    var data = {};
    try {
      data = await res.json();
    } catch (e) {
      /* fall through to the error branch */
    }
    if (!res.ok || !data.ok) {
      if (status) status.textContent = data.error || "The upload failed — try again.";
      return;
    }
    if (status) status.textContent = "“" + (data.name || file.name) + "” is in your RliBook folder.";
    var input = $("drive-file-input");
    if (input) input.value = "";
    await loadLibrary();
  }

  document.addEventListener("DOMContentLoaded", function () {
    initGoogle($("drive-google-btn"));
    var linkBtn = $("drive-link-btn");
    if (linkBtn) {
      linkBtn.addEventListener("click", function () {
        window.location.href = "/api/google-auth?step=start";
      });
    }
    var signoutBtn = $("drive-signout-btn");
    if (signoutBtn) {
      signoutBtn.addEventListener("click", function () {
        window.location.href = "/api/google-auth?step=signout";
      });
    }
    var input = $("drive-file-input");
    if (input) {
      input.addEventListener("change", function () {
        if (input.files && input.files[0]) uploadBook(input.files[0]);
      });
    }
    var params = new URLSearchParams(window.location.search);
    if (params.get("linked") === "1") {
      if (params.get("folder") === "failed") {
        setError("Signed in, but the RliBook folder could not be created — tap “Link my Drive” again.");
        return;
      }
      loadLibrary();
    } else {
      loadLibrary();
    }
  });
})();
