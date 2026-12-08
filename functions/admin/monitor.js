// Cloudflare Pages Function: owner monitor page (item 1a, slice 1).
// Route: GET /admin/monitor
//
//   GET /admin/monitor[?fp=<fingerprint>]
//     -> 200 text/html — the shell: one health pill per registered
//        monstate: target, a pass summary, and the day's log table
//        with a level filter and a search box.
//     -> 403 text/html — no valid credential: no data, only how the
//        owner opens the page.
//     -> 503 text/html — KV missing, or the fingerprint lookup
//        errored (fail closed; the viewer is never told "not the
//        owner" when the store is unreadable).
//
// GATE: EITHER credential the owner already holds, checked by
// isOwnerOrSession in ../api/monitor/_shared.js — the fingerprint
// gate that /admin/reports uses, or the rlb_mon password session
// that /admin/ uses. Both cookies are HttpOnly, so page JS never
// sees either value; the same-origin fetches below carry them
// automatically. That is why this page needs no token field, and
// why it cannot leak one.
//
// A ?fp= that passes the gate sets the rlb_fp cookie (cookieHeader
// from ../api/identify.js), exactly like /admin/reports, so a later
// visit needs no parameter. A ?fp= that arrives with only a session
// credential must NOT write that cookie: the reports page reads it
// as the owner identity, and a stale link would log the owner out
// of it.
//
// DATA: the shell fetches /api/monitor/health, /api/monitor/logs,
// /api/monitor/queue and /api/monitor/exemptions, all of which
// forward to the Worker with BOT_ADMIN_TOKEN held server-side
// (never in this page, never in the browser). The Worker stays the
// only source of truth for health, logs, queue and exemptions.
// Slice 1b adds the queue resolve and exemptions sections: resolve
// and revoke POST back through the same proxy; the page never holds
// a token, and every mutation re-fetches the section it changed.
//
// What this page deliberately does NOT show: predictions (repeated
// failures, latency trends, quota burn, tier expiry). Nothing in
// monstate: or monlog: supports them yet, and a panel that guesses
// is trusted once and wrong once. Latency history is one number per
// target (lastCheck.latencyMs) plus today's check.ok lines; the
// log table shows both, and that is the honest extent of it.

import { cookieHeader } from "../api/identify.js";
import { isOwnerOrSession } from "../api/monitor/_shared.js";

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
};

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function head(title) {
  return "<!DOCTYPE html>\n<html lang=\"ar\" dir=\"rtl\">\n<head>\n"
    + "<meta charset=\"utf-8\">\n"
    + "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
    + "<title>" + esc(title) + " — RliBook</title>\n"
    + "<style>body{font-family:system-ui,Tahoma,sans-serif;max-width:900px;"
    + "margin:0 auto;padding:1rem;line-height:1.7;color:#1C2826;background:#DFF1F4}"
    + "h1{font-size:1.4rem;margin-bottom:.2rem}h2{font-size:1.1rem;margin:1.2rem 0 .4rem}"
    + "a{color:#0b5cad}.btn{display:inline-block;padding:.4rem .9rem;margin:.2rem;"
    + "border-radius:6px;background:#44667b;color:#fff;text-decoration:none;font-weight:600;"
    + "border:0;cursor:pointer;font-size:1rem}.btn.secondary{background:#7b8f9a}"
    + ".card{border:1px solid #C4E0EB;border-radius:8px;background:#fff;padding:.6rem .9rem;margin:.5rem 0}"
    + ".row{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center}"
    + ".note{color:#555;font-size:.9rem}.meta{color:#555;font-size:.9rem}"
    + ".wrap{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:.9rem}"
    + "th,td{text-align:right;border-bottom:1px solid #eee;padding:.35rem .3rem;vertical-align:top}"
    + "th{background:#eef4f6}input,select{padding:.45rem .5rem;border:1px solid #bbb;"
    + "border-radius:6px;font:inherit;background:#fff}"
    + ".pill{display:inline-block;border-radius:20px;padding:2px 10px;font-size:.8rem;font-weight:700}"
    + ".pill.up{background:#e2f3e5;color:#14532d}.pill.degraded{background:#fef3c7;color:#92400e}"
    + ".pill.down{background:#fbe3e3;color:#8b1a1a}.pill.unknown{background:#eee;color:#555}"
    + ".when{color:#666;font-size:.85rem;margin-inline-start:.5rem}"
    + ".btn:disabled{opacity:.5;cursor:default}.revoked{opacity:.55}"
    + ".lvl-debug{color:#666}.lvl-info{color:#0b5cad}.lvl-warn{color:#92400e}.lvl-error{color:#8b1a1a;font-weight:700}"
    + "#status{font-weight:700;color:#8b1a1a}</style>\n</head>\n<body>\n"
    + "<h1>🖥️ المونيتور</h1>\n"
    + "<p class=\"note\">صحة الخدمات واللوجات وقائمة المراجعة والإعفاءات — تُقرأ من الـ Worker مباشرة.</p>\n";
}

const foot = "<p class=\"note\"><a href=\"/admin/\">← الإدارة</a> • "
  + "<a href=\"/\">الرئيسية</a></p>\n</body></html>";

function deniedPage(status) {
  if (status === 503) {
    return head("تعذّر التحقق")
      + "<p>تعذّر التحقق من الهوية الآن — حاول مجدداً بعد قليل.</p>\n" + foot;
  }
  return head("للمالك فقط")
    + "<p>هذه الصفحة للمالك فقط — لا تعرض أي بيانات دون بصمة المالك "
    + "أو جلسة المراقبة.</p>\n"
    + "<p>للدخول: <a href=\"/libraries-monitor\">سجّل الدخول بكلمة المرور</a> "
    + "ثم عُد إلى هنا، أو افتح الصفحة من ملف الكتالوج (الرابط يحمل بصمتك).</p>\n"
    + foot;
}

const PAGE_SCRIPT = `
<script>
(function () {
  "use strict";
  var statusEl = document.getElementById("status");
  var healthEl = document.getElementById("health");
  var summaryEl = document.getElementById("summary");
  var passEl = document.getElementById("pass");
  var logsEl = document.getElementById("logs");
  var logsInfoEl = document.getElementById("logsInfo");
  var dayEl = document.getElementById("logDay");
  var levelEl = document.getElementById("logLevel");
  var qEl = document.getElementById("logQ");

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function say(t) { if (statusEl) statusEl.textContent = t || ""; }

  // Same rule as the hub badge: any down wins, then any degraded,
  // then all-up, else unknown. Keeping one rule in two places is
  // the price of the hub rendering before this page exists.
  function worst(targets) {
    if (!targets || targets.length === 0) return "unknown";
    var i;
    for (i = 0; i < targets.length; i++) if (targets[i].health === "down") return "down";
    for (i = 0; i < targets.length; i++) if (targets[i].health === "degraded") return "degraded";
    for (i = 0; i < targets.length; i++) if (targets[i].health !== "up") return "unknown";
    return "up";
  }
  var LABEL = {
    up: "كل الخدمات تعمل", degraded: "خدمة متدهورة",
    down: "خدمة متوقفة", unknown: "لا أهداف مسجّلة"
  };

  function detailOf(lc) {
    if (!lc) return "";
    var d = lc.latencyMs != null ? lc.latencyMs + "ms" : (lc.errKind || "");
    return (lc.ts || "").slice(11, 19) + " · " + lc.event + (d ? " · " + d : "");
  }

  function loadHealth() {
    return fetch("/api/monitor/health", { headers: { accept: "application/json" } })
      .then(function (r) {
        return r.json().then(function (d) { return { ok: r.ok, d: d }; });
      })
      .then(function (out) {
        var d = out.d || {};
        if (!out.ok) {
          healthEl.innerHTML = "<p class='note'>تعذّر قراءة الصحة: "
            + esc(d.error || "خطأ") + "</p>";
          summaryEl.innerHTML = "<span class='pill unknown'>—</span>";
          return;
        }
        var targets = d.targets || [];
        var w = worst(targets);
        summaryEl.innerHTML = "<span class='pill " + esc(w) + "'>" + esc(w)
          + "</span> <b>" + esc(LABEL[w] || w) + "</b>"
          + " <span class='when'>" + targets.length + " هدف</span>";
        if (targets.length === 0) {
          healthEl.innerHTML = "<p class='note'>لا توجد أهداف مراقبة مسجّلة بعد "
            + "(لا مفاتيح monstate: في KV).</p>";
        } else {
          healthEl.innerHTML = targets.map(function (t) {
            return "<div class='card'><span class='pill " + esc(t.health) + "'>"
              + esc(t.health) + "</span> <b>" + esc(t.target) + "</b>"
              + (t.lastCheck ? "<span class='when'>" + esc(detailOf(t.lastCheck))
                + "</span>" : "<span class='when'>لا فحص مسجّل</span>")
              + "</div>";
          }).join("");
        }
        passEl.textContent = d.lastPassAt
          ? "آخر pass: " + d.lastPassAt + (d.lastPassMs != null ? " (" + d.lastPassMs + "ms)" : "")
            + " · " + (d.entriesToday || 0) + " سجل اليوم · اليوم " + (d.latestDay || "—")
          : "لا يوجد pass مسجّل بعد.";
      })
      .catch(function () {
        healthEl.innerHTML = "<p class='note'>تعذّر الاتصال — تحقق من الإنترنت.</p>";
        summaryEl.innerHTML = "<span class='pill unknown'>—</span>";
      });
  }

  function logDetail(e) {
    if (e.event === "check.ok") {
      return (e.check || "") + (e.latencyMs != null ? " " + e.latencyMs + "ms" : "");
    }
    if (e.event === "check.fail" || e.event === "check.timeout") {
      return (e.check || "") + " " + (e.errKind || "") + " " + (e.errMsg || "");
    }
    if (e.event === "state.change") return e.from + " → " + e.to;
    if (e.event === "heartbeat") return "passMs " + (e.passMs != null ? e.passMs : "");
    try { return JSON.stringify(e).slice(0, 200); } catch (err) { return ""; }
  }

  function loadLogs() {
    var day = (dayEl.value || "").trim();
    var level = levelEl.value || "all";
    var q = (qEl.value || "").trim();
    // limit is explicit on every request: one day key is the whole
    // day's JSONL, so an unbounded read is the expensive one.
    var url = "/api/monitor/logs?limit=200&level=" + encodeURIComponent(level)
      + (day ? "&day=" + encodeURIComponent(day) : "")
      + (q ? "&q=" + encodeURIComponent(q) : "");
    logsInfoEl.textContent = "جارٍ التحميل…";
    fetch(url, { headers: { accept: "application/json" } })
      .then(function (r) {
        return r.json().then(function (d) { return { ok: r.ok, d: d }; });
      })
      .then(function (out) {
        var d = out.d || {};
        if (!out.ok) {
          logsEl.innerHTML = "<tr><td colspan='5'>تعذّر القراءة: "
            + esc(d.error || "خطأ") + "</td></tr>";
          logsInfoEl.textContent = "";
          return;
        }
        var rows = (d.entries || []).map(function (e) {
          return "<tr><td>" + esc((e.ts || "").slice(11, 19)) + "</td>"
            + "<td class='lvl-" + esc(e.level) + "'>" + esc(e.level) + "</td>"
            + "<td>" + esc(e.event) + "</td>"
            + "<td>" + esc(e.target || e.service || "") + "</td>"
            + "<td>" + esc(logDetail(e)) + "</td></tr>";
        }).join("");
        logsEl.innerHTML = rows || "<tr><td colspan='5'>لا يوجد سجل لهذا اليوم.</td></tr>";
        logsInfoEl.textContent = (d.total || 0) + " سجل · اليوم " + (d.day || "—")
          + " · الأحدث أولاً · بحد أقصى 200 صف";
      })
      .catch(function () {
        logsEl.innerHTML = "<tr><td colspan='5'>تعذّر الاتصال.</td></tr>";
        logsInfoEl.textContent = "";
      });
  }

  loadHealth();
  loadLogs();
  var timer = setInterval(function () {
    if (document.visibilityState === "visible") loadHealth();
  }, 60000);
  window.addEventListener("pagehide", function () { clearInterval(timer); });
  document.getElementById("reloadBtn").addEventListener("click", function () {
    say(""); loadHealth(); loadLogs();
  });
  document.getElementById("logsBtn").addEventListener("click", loadLogs);
})();</
script>
`;

// Slice 1b: queue resolve + exemptions. A second, independent
// <script> block — it reads its own elements and never depends on
// the first block's scope, so a mistake here cannot break health
// or logs, and vice versa. No timer for these sections: the owner
// re-fetches with the same "تحديث" button, or the tables reload
// after each mutation. The Worker (not this page) is the source of
// truth; every mutation ends in a re-fetch, never an optimistic
// DOM update, so a re-resolve cannot re-send the DM twice while
// the row's buttons are disabled mid-flight.
const PAGE_SCRIPT_1B = `
<script>
(function () {
  "use strict";
  var statusEl = document.getElementById("status");
  var queueEl = document.getElementById("queue");
  var queueCountEl = document.getElementById("queueCount");
  var exEl = document.getElementById("exemptions");
  var exCountEl = document.getElementById("exCount");
  var showRevokedEl = document.getElementById("showRevoked");
  var exForm = document.getElementById("exForm");
  var exTgIdEl = document.getElementById("exTgId");
  var exUsernameEl = document.getElementById("exUsername");
  var exUntilEl = document.getElementById("exUntil");
  var exNoteEl = document.getElementById("exNote");
  var exAllEl = document.getElementById("exAll");

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function say(t) { if (statusEl) statusEl.textContent = t || ""; }
  function getJSON(url) {
    return fetch(url, { headers: { accept: "application/json" } })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); });
  }
  function postJSON(url, body) {
    return fetch(url, { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); });
  }

  // ---- Queue ----
  var queueBusy = false;
  var queueItems = [];
  function loadQueue() {
    if (queueBusy) return;
    queueBusy = true;
    getJSON("/api/monitor/queue").then(function (out) {
      queueBusy = false;
      var d = out.d || {};
      if (!out.ok) {
        queueEl.innerHTML = "<tr><td colspan='7'>تعذّر القراءة: " + esc(d.error || "خطأ") + "</td></tr>";
        return;
      }
      renderQueue(d.items || []);
    }).catch(function () {
      queueBusy = false;
      queueEl.innerHTML = "<tr><td colspan='7'>تعذّر الاتصال.</td></tr>";
    });
  }
  function renderQueue(items) {
    queueItems = items;
    queueCountEl.textContent = "(" + items.length + ")";
    if (items.length === 0) {
      queueEl.innerHTML = "<tr><td colspan='7'>القائمة فاضية — لا يوجد ما ينتظر قراراً.</td></tr>";
      return;
    }
    queueEl.innerHTML = items.map(function (it, i) {
      return "<tr><td>" + esc(it.title || "") + "</td>"
        + "<td>" + esc(it.type || "") + "</td>"
        + "<td>" + esc(it.status || "") + "</td>"
        + "<td>" + esc(it.userId != null ? String(it.userId) : "") + "</td>"
        + "<td>" + esc(String(it.createdAt || "").slice(0, 19).replace("T", " ")) + "</td>"
        + "<td>" + esc(it.detail || "") + "</td>"
        + "<td><button class='btn' data-q='" + i + "' data-a='approve'>✅ موافقة</button> "
        + "<button class='btn secondary' data-q='" + i + "' data-a='reject'>✕ رفض</button></td></tr>";
    }).join("");
  }
  function resolveOne(btn, item, action) {
    if (queueBusy) return;
    var note = "";
    if (action === "reject") {
      note = window.prompt("رفض «" + (item.title || "") + "»؟ اكتب ملاحظة للمستخدم (اختياري)، أو اضغط إلغاء للتراجع.", "");
      if (note === null) return;
    }
    var row = btn.closest ? btn.closest("tr") : null;
    if (row) {
      var bs = row.querySelectorAll("button");
      for (var k = 0; k < bs.length; k++) bs[k].disabled = true;
    }
    queueBusy = true;
    say("جارٍ التنفيذ…");
    var body = { kind: item.kind, key: item.key, action: action };
    if (note) body.note = note;
    postJSON("/api/monitor/resolve", body).then(function (out) {
      var d = out.d || {};
      queueBusy = false;
      if (!out.ok) {
        say("تعذّر التنفيذ: " + (d.error || "خطأ"));
        loadQueue();
        return;
      }
      say(action === "approve" ? "تمت الموافقة." : "تم الرفض.");
      loadQueue();
    }).catch(function () {
      queueBusy = false;
      say("تعذّر الاتصال.");
      loadQueue();
    });
  }

  // ---- Exemptions ----
  var exBusy = false;
  var exItems = [];
  function loadExemptions() {
    if (exBusy) return;
    exBusy = true;
    getJSON("/api/monitor/exemptions").then(function (out) {
      exBusy = false;
      var d = out.d || {};
      if (!out.ok) {
        exEl.innerHTML = "<tr><td colspan='6'>تعذّر القراءة: " + esc(d.error || "خطأ") + "</td></tr>";
        return;
      }
      renderExemptions(d.exemptions || []);
    }).catch(function () {
      exBusy = false;
      exEl.innerHTML = "<tr><td colspan='6'>تعذّر الاتصال.</td></tr>";
    });
  }
  function scopeText(scope) {
    if (scope === "all") return "الكل";
    if (Array.isArray(scope)) return scope.join("، ");
    return "";
  }
  function renderExemptions(items) {
    exItems = items;
    var active = 0, revoked = 0, i;
    for (i = 0; i < items.length; i++) { if (items[i].active) active++; else revoked++; }
    exCountEl.textContent = "— نشط " + active + " · ملغى " + revoked;
    var showRev = showRevokedEl && showRevokedEl.checked;
    var rows = items.filter(function (ex) { return ex.active || showRev; });
    rows.sort(function (a, b) { return (a.active === b.active) ? 0 : (a.active ? -1 : 1); });
    if (rows.length === 0) {
      exEl.innerHTML = "<tr><td colspan='6'>لا يوجد إعفاءات.</td></tr>";
      return;
    }
    exEl.innerHTML = rows.map(function (ex) {
      var pill = ex.active ? "" : " <span class='pill unknown'>ملغى</span>";
      var until = ex.until ? esc(ex.until.slice(0, 10)) : "دائم";
      var rev = (!ex.active && ex.revokedAt) ? " <span class='when'>" + esc(ex.revokedAt.slice(0, 10)) + "</span>" : "";
      var btn = ex.active ? "<button class='btn secondary' data-ex='" + esc(ex.id) + "'>إلغاء</button>" : "";
      return "<tr" + (ex.active ? "" : " class='revoked'") + "><td>" + esc(String(ex.tgId)) + "</td>"
        + "<td>" + esc(ex.username ? "@" + ex.username : "") + "</td>"
        + "<td>" + esc(scopeText(ex.scope)) + "</td>"
        + "<td>" + until + "</td>"
        + "<td>" + pill + rev + "</td>"
        + "<td>" + btn + "</td></tr>";
    }).join("");
  }
  function addExemption(ev) {
    if (ev) ev.preventDefault();
    if (exBusy) return;
    var tgIdRaw = (exTgIdEl.value || "").trim();
    var username = (exUsernameEl.value || "").trim();
    var untilRaw = (exUntilEl.value || "").trim();
    var note = (exNoteEl.value || "").trim();
    if (!tgIdRaw && !username) { say("اكتب Telegram ID أو @username."); return; }
    if (tgIdRaw && !/^\d+$/.test(tgIdRaw)) { say("Telegram ID أرقام فقط."); return; }
    var scope;
    if (exAllEl.checked) {
      scope = "all";
    } else {
      scope = [];
      var boxes = exForm.querySelectorAll("input[name='exScope']:checked");
      for (var i = 0; i < boxes.length; i++) scope.push(boxes[i].value);
      if (scope.length === 0) { say("اختار نطاقاً واحداً على الأقل، أو علّم «الكل»."); return; }
    }
    var before = {};
    for (var j = 0; j < exItems.length; j++) before[exItems[j].id] = true;
    var body = { scope: scope, until: untilRaw ? untilRaw + "T23:59:59Z" : null };
    if (tgIdRaw) body.tgId = Number(tgIdRaw);
    if (username) body.username = username;
    if (note) body.note = note;
    exBusy = true;
    say("جارٍ التنفيذ…");
    postJSON("/api/monitor/exemptions", body).then(function (out) {
      var d = out.d || {};
      exBusy = false;
      if (!out.ok) { say("تعذّر التنفيذ: " + (d.error || "خطأ")); return; }
      var ex = d.exemption || {};
      say(before[ex.id] ? "كان موجوداً بالفعل: " + (ex.id || "") : "تمت الإضافة: " + (ex.id || ""));
      loadExemptions();
    }).catch(function () {
      exBusy = false;
      say("تعذّر الاتصال.");
    });
  }
  function revokeExemption(id) {
    if (exBusy) return;
    var ex = null, i;
    for (i = 0; i < exItems.length; i++) if (exItems[i].id === id) ex = exItems[i];
    var who = (ex && ex.username) ? "@" + ex.username : (ex ? String(ex.tgId) : id);
    if (!window.confirm("إلغاء إعفاء " + who + "؟ سيعود للحدود العادية فوراً.")) return;
    exBusy = true;
    say("جارٍ التنفيذ…");
    postJSON("/api/monitor/exemptions-revoke", { id: id }).then(function (out) {
      var d = out.d || {};
      exBusy = false;
      if (!out.ok) { say("تعذّر التنفيذ: " + (d.error || "خطأ")); loadExemptions(); return; }
      say("تم الإلغاء.");
      loadExemptions();
    }).catch(function () {
      exBusy = false;
      say("تعذّر الاتصال.");
      loadExemptions();
    });
  }

  // ---- Init ----
  function syncScopeBoxes() {
    var boxes = exForm.querySelectorAll("input[name='exScope']");
    for (var i = 0; i < boxes.length; i++) boxes[i].disabled = exAllEl.checked;
  }
  loadQueue();
  loadExemptions();
  syncScopeBoxes();
  document.getElementById("reloadBtn").addEventListener("click", function () { loadQueue(); loadExemptions(); });
  if (showRevokedEl) showRevokedEl.addEventListener("change", function () { renderExemptions(exItems); });
  if (exForm) exForm.addEventListener("submit", addExemption);
  if (exAllEl) exAllEl.addEventListener("change", syncScopeBoxes);
  queueEl.addEventListener("click", function (ev) {
    var b = (ev.target && ev.target.closest) ? ev.target.closest("button[data-a]") : null;
    if (!b) return;
    var item = queueItems[Number(b.getAttribute("data-q"))];
    if (!item) return;
    resolveOne(b, item, b.getAttribute("data-a"));
  });
  exEl.addEventListener("click", function (ev) {
    var b = (ev.target && ev.target.closest) ? ev.target.closest("button[data-ex]") : null;
    if (!b) return;
    revokeExemption(b.getAttribute("data-ex"));
  });
})();
</
script>
`;

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405, headers: HTML_HEADERS });
  }
  if (!env || !env.RLIBOOK_KV) {
    return new Response(
      head("الخدمة غير جاهزة")
      + "<p>المراقبة غير مهيأة على الخادم (لا يوجد ربط KV).</p>\n" + foot,
      { status: 503, headers: HTML_HEADERS },
    );
  }

  const gate = await isOwnerOrSession(env, request);
  if (!gate.ok) {
    return new Response(deniedPage(gate.status), {
      status: gate.status,
      headers: HTML_HEADERS,
    });
  }

  const headers = { ...HTML_HEADERS };
  const url = new URL(request.url);
  const fp = (url.searchParams.get("fp") || "").trim();
  // Write the cookie only when the fingerprint itself passed the
  // gate (gate.via === "fingerprint"). A session-only visit must not
  // overwrite rlb_fp with whatever ?fp= said: /admin/reports reads
  // that cookie as the owner identity, so a stale catalog link
  // would log the owner out of the reports page.
  if (fp && gate.via === "fingerprint") headers["set-cookie"] = cookieHeader(fp);

  let body = head("المونيتور");
  body += "<p class=\"row\"><button id=\"reloadBtn\" class=\"btn\">تحديث</button>"
    + "<span id=\"summary\"></span></p>\n"
    + "<p id=\"status\" role=\"status\"></p>\n"
    + "<h2>الصحة</h2>\n"
    + "<div id=\"health\"><p class=\"note\">جارٍ التحميل…</p></div>\n"
    + "<p id=\"pass\" class=\"meta\"></p>\n"
    + "<h2>اللوجات</h2>\n"
    + "<div class=\"row\">"
    + "<input id=\"logDay\" type=\"text\" placeholder=\"YYYY-MM-DD\" style=\"flex:0 0 150px\">"
    + "<select id=\"logLevel\">"
    + "<option value=\"all\">كل المستويات</option>"
    + "<option value=\"debug\">debug</option>"
    + "<option value=\"info\">info</option>"
    + "<option value=\"warn\">warn</option>"
    + "<option value=\"error\">error</option>"
    + "</select>"
    + "<input id=\"logQ\" type=\"text\" placeholder=\"بحث\" style=\"flex:1\">"
    + "<button id=\"logsBtn\" class=\"btn secondary\">عرض</button>"
    + "</div>\n"
    + "<div class=\"wrap\"><table><thead><tr>"
    + "<th>الوقت</th><th>المستوى</th><th>الحدث</th><th>الهدف</th><th>التفاصيل</th>"
    + "</tr></thead><tbody id=\"logs\"></tbody></table></div>\n"
    + "<p id=\"logsInfo\" class=\"meta\"></p>\n"
    + "<p class=\"note\">ما لا يُعرض هنا: توقعات الأعطال، واتجاهات اللاتنسي عبر الأيام، "
    + "واستهلاك الحصة، وانتهاء الطبقة المجانية — لا بيانات تجمعها اليوم، "
    + "واللوحة التي تخمّن تُصدَّق مرة وتُكذَّب مرة.</p>\n"
    + "<h2>قائمة المراجعة <span id=\"queueCount\" class=\"meta\"></span></h2>\n"
    + "<p class=\"note\">موافقة مكتبة Drive لا تنشرها فوراً على الموقع: التفعيل يتم عبر الـ sweep والمستخدم يُبلَّغ بذلك.</p>\n"
    + "<div class=\"wrap\"><table><thead><tr>"
    + "<th>العنوان</th><th>النوع</th><th>الحالة</th><th>المستخدم</th><th>الوقت</th><th>التفاصيل</th><th>قرار</th>"
    + "</tr></thead><tbody id=\"queue\"></tbody></table></div>\n"
    + "<h2>الإعفاءات <span id=\"exCount\" class=\"meta\"></span></h2>\n"
    + "<form id=\"exForm\"><div class=\"row\">"
    + "<input id=\"exTgId\" type=\"text\" placeholder=\"Telegram ID\" style=\"flex:0 0 160px\">"
    + "<input id=\"exUsername\" type=\"text\" placeholder=\"@username (اختياري)\" style=\"flex:0 0 180px\">"
    + "<input id=\"exUntil\" type=\"date\" title=\"حتى تاريخ (فاضي = دائم)\">"
    + "<input id=\"exNote\" type=\"text\" placeholder=\"ملاحظة (اختياري)\" style=\"flex:1\">"
    + "</div><div class=\"row\">"
    + "<label><input id=\"exAll\" type=\"checkbox\" checked> الكل</label>"
    + "<label><input type=\"checkbox\" name=\"exScope\" value=\"download\"> download</label>"
    + "<label><input type=\"checkbox\" name=\"exScope\" value=\"email\"> email</label>"
    + "<label><input type=\"checkbox\" name=\"exScope\" value=\"convert\"> convert</label>"
    + "<label><input type=\"checkbox\" name=\"exScope\" value=\"askai\"> askai</label>"
    + "<label><input type=\"checkbox\" name=\"exScope\" value=\"addchannel\"> addchannel</label>"
    + "<button class=\"btn\" type=\"submit\">➕ إضافة إعفاء</button>"
    + "</div></form>\n"
    + "<p class=\"row\"><label><input id=\"showRevoked\" type=\"checkbox\"> إظهار الملغاة</label></p>\n"
    + "<div class=\"wrap\"><table><thead><tr>"
    + "<th>Telegram ID</th><th>@username</th><th>النطاق</th><th>حتى</th><th>الحالة</th><th>إجراء</th>"
    + "</tr></thead><tbody id=\"exemptions\"></tbody></table></div>\n"
    + PAGE_SCRIPT
    + PAGE_SCRIPT_1B
    + foot;

  return new Response(body, { status: 200, headers });
}
