// Test for the single site identity config (site/assets/site-config.js)
// and its runtime consumers. Standalone Node script — run from the
// repo root:
//   node site/assets/site-config.test.mjs
//
// The literal expected values below are the PIN: if someone changes
// the domain in site-config.js, this test (and the consumer tests
// that assert send@rlibook.tech in user-facing pages) must be
// updated in the same commit, deliberately.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const SITE = require("./site-config.js");
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log("ok - " + name);
}

// A. The config produces exactly the live identity values.
check("config values are the live domain/sender", () => {
  assert.equal(SITE.DOMAIN, "rlibook.tech");
  assert.equal(SITE.ORIGIN, "https://rlibook.tech");
  assert.equal(SITE.WWW_DOMAIN, "www.rlibook.tech");
  assert.equal(SITE.ADMIN_DOMAIN, "admin.rlibook.tech");
  assert.equal(SITE.ADMIN_ORIGIN, "https://admin.rlibook.tech");
  assert.equal(SITE.SEND_EMAIL, "send@rlibook.tech");
  assert.equal(SITE.SEND_FROM, "RliBook <send@rlibook.tech>");
  assert.equal(
    SITE.CONTACT_UA,
    "RliBook/1.0 (https://rlibook.tech; contact: send@rlibook.tech)",
  );
});

// B. Derived values stay consistent with the one DOMAIN constant.
check("every derived value is built from DOMAIN", () => {
  assert.equal(SITE.ORIGIN, "https://" + SITE.DOMAIN);
  assert.equal(SITE.SEND_EMAIL, "send@" + SITE.DOMAIN);
  assert.ok(SITE.WWW_DOMAIN.endsWith("." + SITE.DOMAIN));
  assert.ok(SITE.ADMIN_DOMAIN.endsWith("." + SITE.DOMAIN));
});

// C. Runtime consumers import the config and keep no literal copy of
//    the sender/origin in code (comments may still name the domain
//    as documentation — strip them before checking).
const CONSUMERS = [
  "functions/api/email-send.js",
  "functions/api/send-to-kindle.js",
  "functions/api/tg-search.js",
  "functions/api/google-auth.js",
  "functions/api/stats.js",
  "functions/opds/search.js",
  "functions/kindle/[[path]].js",
  "functions/kindle/get.js",
];
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
}
for (const rel of CONSUMERS) {
  check(rel + " reads SITE from site-config, no literal sender/origin", () => {
    const src = readFileSync(join(ROOT, rel), "utf8");
    assert.ok(
      src.includes('from "../../site/assets/site-config.js"'),
      rel + " must import the single config",
    );
    const code = stripComments(src);
    assert.ok(!code.includes("send@rlibook.tech"), rel + " literal sender");
    assert.ok(!code.includes("https://rlibook.tech"), rel + " literal origin");
  });
}

// D. The reader page loads the config before reader-lib, and the
//    lib's allowlist carries the config hosts (not literals).
check("reader page loads site-config before reader-lib", () => {
  const html = readFileSync(join(ROOT, "site/reader/index.html"), "utf8");
  const cfg = html.indexOf("/site/assets/site-config.js");
  const lib = html.indexOf("/site/reader/reader-lib.js");
  assert.ok(cfg !== -1 && lib !== -1 && cfg < lib);
});
check("reader-lib allowlist comes from the config", () => {
  const Lib = require("../reader/reader-lib.js");
  assert.ok(Lib.ALLOWED_SRC_HOSTS.includes("rlibook.tech"));
  assert.ok(Lib.ALLOWED_SRC_HOSTS.includes("www.rlibook.tech"));
  assert.equal(Lib.isAllowedSrcUrl("https://rlibook.tech/files/x.epub"), true);
  assert.equal(Lib.isAllowedSrcUrl("https://evil.example/x.epub"), false);
});

// E. Service worker precaches the config with the reader shell.
check("sw.js precaches site-config", () => {
  const sw = readFileSync(join(ROOT, "site/sw.js"), "utf8");
  assert.ok(sw.includes('"/site/assets/site-config.js"'));
});

console.log("\nsite-config: " + passed + " checks passed");
