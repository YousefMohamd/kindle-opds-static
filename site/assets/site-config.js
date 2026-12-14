// RliBook — THE single site identity config (domain + sender).
//
// Every runtime use of the public domain, its subdomains and the
// send@ address reads from here: Cloudflare Pages Functions import
// this file (relative import outside functions/ — Pages bundles it),
// and static pages load it as a classic script BEFORE the page script
// that needs it (it sets window.RLIBOOK_SITE). Change the domain in
// ONE place: here. Nothing in this file is a secret.
//
// Deliberately NOT covered (documented, by design):
//   - Test files keep literal expected strings — they are the pin
//     that proves this config still produces the live values.
//   - Docs/comments/marketing copy name the domain as content.
//   - Generated feeds/indexes (OPDS XML, telegram index, newspapers)
//     use relative URLs and contain no domain at all; their
//     generators must keep it that way.
//   - Python tools (scripts/, telegram/tbi/, images/koreader/) keep
//     their own UA/URL literals — they cannot import this file.
//   - _redirects / DNS / BotFather / Google OAuth console settings
//     are platform configuration, not code: a domain change still
//     needs those updated by hand (see docs/kindle-delivery.md).
//
// UMD shape (same pattern as site/reader/reader-lib.js): in Node /
// the Pages bundler it is a CommonJS module (default import), in the
// browser a classic <script> exposing window.RLIBOOK_SITE. Keep it
// dependency-free and synchronous — pages read it at parse time.
(function (root, factory) {
  var config = factory();
  // Always expose the global too: if a bundler ever parses this file
  // as ESM (no `module`), the value still lands on globalThis.
  root.RLIBOOK_SITE = config;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = config;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var DOMAIN = "rlibook.tech";
  var ORIGIN = "https://" + DOMAIN;
  var WWW_DOMAIN = "www." + DOMAIN;
  var ADMIN_DOMAIN = "admin." + DOMAIN;
  var ADMIN_ORIGIN = "https://" + ADMIN_DOMAIN;
  // The one sender identity: users add this address to their
  // reader's approved-senders list (Kindle / PocketBook), and every
  // email provider (Resend / Brevo / SMTP2GO) sends from it.
  var SEND_EMAIL = "send@" + DOMAIN;
  var SEND_FROM = "RliBook <" + SEND_EMAIL + ">";
  // Contact identity for outbound API User-Agents (IA / Open Library
  // / Google Books / Wikisource ask heavy users to identify).
  var CONTACT_UA = "RliBook/1.0 (" + ORIGIN + "; contact: " + SEND_EMAIL + ")";

  return {
    DOMAIN: DOMAIN,
    ORIGIN: ORIGIN,
    WWW_DOMAIN: WWW_DOMAIN,
    ADMIN_DOMAIN: ADMIN_DOMAIN,
    ADMIN_ORIGIN: ADMIN_ORIGIN,
    SEND_EMAIL: SEND_EMAIL,
    SEND_FROM: SEND_FROM,
    CONTACT_UA: CONTACT_UA,
  };
});
