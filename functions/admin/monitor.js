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
// DATA: the shell fetches /api/monitor/health and /api/monitor/logs,
// both of which forward to the Worker with BOT_ADMIN_TOKEN held
// server-side (never in this page, never in the browser). The
// Worker stays the only source of truth for health and logs.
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
    + ".lvl-debug{color:#666}.lvl-info{color:#0b5cad}.lvl-warn{color:#92400e}.lvl-error{color:#8b1a1a;font-weight:700}"
    + "#status{font-weight:700;color:#8b1a1a}</style>\n</head>\n<body>\n"
    + "<h1>🖥️ المونيتور</h1>\n"
    + "<p class=\"note\">صحة الخدمات واللوجات — تُقرأ من الـ Worker مباشرة.</p>\n";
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
    + PAGE_SCRIPT
    + foot;

  return new Response(body, { status: 200, headers });
}
