// Tests for the OPDS search routes (Area 2 review).
// Standalone Node scripts — run from the repo root:
//   node functions/opds/search.test.mjs
//   node functions/opds/fp.test.mjs
//
// Covers what the original build never tested:
//   - every OPDS search route refuses non-GET with 405 (a feed is a
//     read-only lookup; a POST used to return a feed);
//   - a missing or malformed search index is a 500 naming the index,
//     never an uncaught throw (a bare runtime 500) and never partial
//     results presented as complete;
//   - the combined search still finds a real book from the real
//     local indexes (no regression from the hardening).
// No network, no production D1/KV, no deploy. Exit 0 = all pass.

import { readFileSync } from "node:fs";
import { onRequest as combinedSearch, loadSearchIndex, indexTextMayContain, searchInternetArchive, searchOpenLibrary, searchGutenberg, searchWikisourceAr, parseGbSearchEntries, pickGbEpub, pickIaFile, iaTitleOk } from "./search.js";
import { onRequest as khazendarSearch } from "../khazendar/opds/search.js";
import { onRequest as quransFeed } from "./qurans.js";
import { onRequest as quransApi } from "../api/qurans.js";

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) {
    pass++;
    console.log(`  PASS ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${extra ? " — " + extra : ""}`);
  }
}

const idx = {};
for (const s of ["khazendar", "sahwa", "electronic", "hindawi", "doab", "drive"]) {
  idx["/" + s + "/search-index.json"] = readFileSync(
    new URL("../../" + s + "/search-index.json", import.meta.url),
    "utf8",
  );
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (u) => {
  const url = new URL(u);
  if (idx[url.pathname]) {
    return new Response(idx[url.pathname], { headers: { "content-type": "application/json" } });
  }
  return new Response("not found", { status: 404 });
};

async function call(fn, method, path, env = {}) {
  const res = await fn({
    request: new Request("https://rlibook.tech" + path, { method }),
    env,
    params: {},
  });
  return { status: res.status, body: await res.text(), headers: res.headers };
}

// 1. Non-GET is 405 on every OPDS search route.
{
  for (const [name, fn, path] of [
    ["combined /opds/search", combinedSearch, "/opds/search?q=test"],
    ["khazendar /khazendar/opds/search", khazendarSearch, "/khazendar/opds/search?q=test"],
    ["OPDS Qurans feed", quransFeed, "/opds/qurans"],
    ["Qurans API", quransApi, "/api/qurans"],
  ]) {
    const r = await call(fn, "POST", path);
    check(`1 ${name}: POST -> 405`, r.status === 405, `status=${r.status}`);
  }
}

// 2. Combined search still works (no regression).
{
  const r = await call(combinedSearch, "GET", "/opds/search?q=" + encodeURIComponent("لؤلؤة الحب"));
  check("2 combined search: 200 + Atom feed",
    r.status === 200 && r.body.includes("<feed") && r.body.includes("لؤلؤة الحب"),
    `status=${r.status}`);
  check("2 combined search: acquisition link, no double-escaped ampersand",
    r.body.includes("hindawi.org/books/13028368.epub") && !r.body.includes("&amp;amp;"));
  const empty = await call(combinedSearch, "GET", "/opds/search?q=");
  check("2 combined search: empty query -> empty valid feed",
    empty.status === 200 && empty.body.includes("<feed"));
  const kh = await call(khazendarSearch, "GET", "/khazendar/opds/search?q=" + encodeURIComponent("الحب"));
  check("2 khazendar search: 200 + results",
    kh.status === 200 && kh.body.includes("<feed") && kh.body.includes("opds:totalResults"),
    `status=${kh.status}`);
  // WAVE 4, WS8 — the sixth index: a Drive-library book (Oriental
  // Music) appears in the combined OPDS feed with a Drive uc link.
  const rd = await call(combinedSearch, "GET", "/opds/search?q=" + encodeURIComponent("نزهة الزمان"));
  check("2b combined search: Drive book found in the OPDS feed",
    rd.status === 200 && rd.body.includes("نزهة الزمان") && rd.body.includes("drive.google.com/uc?id=1I7rOn96NuAgIUQBdCjmGcZnM3BCwH6uX"),
    `status=${rd.status}`);
}

// 3. Missing / malformed index -> 500 naming the index, never a throw.
{
  const saved = globalThis.fetch;
  globalThis.fetch = async (u) => {
    const url = new URL(u);
    if (url.pathname === "/sahwa/search-index.json") return new Response("x", { status: 404 });
    return saved(u);
  };
  const r = await call(combinedSearch, "GET", "/opds/search?q=" + encodeURIComponent("الحب"));
  check("3 missing index: 500 naming the failed index",
    r.status === 500 && r.body.includes("/sahwa/search-index.json"),
    `status=${r.status} body=${r.body.slice(0, 80)}`);
  globalThis.fetch = saved;
}
{
  const saved = globalThis.fetch;
  globalThis.fetch = async (u) => {
    const url = new URL(u);
    if (url.pathname === "/khazendar/search-index.json") {
      return new Response('{"not": "an array"}', { headers: { "content-type": "application/json" } });
    }
    return saved(u);
  };
  const r = await call(khazendarSearch, "GET", "/khazendar/opds/search?q=" + encodeURIComponent("الحب"));
  check("3 malformed index (non-array JSON): 500, not a throw",
    r.status === 500 && r.body.includes("search index not found"),
    `status=${r.status} body=${r.body.slice(0, 80)}`);
  globalThis.fetch = saved;
}
{
  const saved = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("network down"); };
  const r = await call(combinedSearch, "GET", "/opds/search?q=" + encodeURIComponent("الحب"));
  check("3 fetch throw: 500 naming the index, not a runtime crash",
    r.status === 500 && r.body.includes("/khazendar/search-index.json"),
    `status=${r.status} body=${r.body.slice(0, 80)}`);
  globalThis.fetch = saved;
}

// 4. REGRESSION (1102): search-index pre-filter.
// The old code JSON.parse()d every index on every search (44–53 ms
// CPU for a no-hit query). loadSearchIndex now skips the parse when
// the needle provably cannot match. These tests FAIL on the old code
// (no loader; json() is always called) and PASS with the fix — and
// they pin that skipping never changes the results.
{
  const KH_TEXT = idx["/khazendar/search-index.json"];
  check("4 indexTextMayContain: Arabic needle present -> true",
    indexTextMayContain(KH_TEXT, "الحب") === true);
  check("4 indexTextMayContain: Arabic needle absent -> false (skip is safe)",
    indexTextMayContain(KH_TEXT, "كلمةغيرموجودة") === false);
  check("4 indexTextMayContain: Latin needle -> true (case could differ, must parse)",
    indexTextMayContain(KH_TEXT, "love") === true);
  check("4 indexTextMayContain: uppercase Greek needle -> true (must parse)",
    indexTextMayContain(KH_TEXT, "ΑΘΉΝΑ") === true);
  check("4 indexTextMayContain: needle with a quote -> true (JSON escaping could hide it)",
    indexTextMayContain(KH_TEXT, 'الحب"') === true);
  check("4 indexTextMayContain: needle with a backslash -> true",
    indexTextMayContain(KH_TEXT, "الحب\\") === true);

  // A counting JSON.parse proves the no-hit path never parses (the
  // loader parses the fetched text itself — it never calls res.json()).
  let parseCalls = 0;
  const realParse = JSON.parse;
  JSON.parse = (...a) => { parseCalls++; return realParse(...a); };
  const countingFetch = async (u) => {
    const url = new URL(u);
    const text = idx[url.pathname];
    if (!text) return new Response("not found", { status: 404 });
    return new Response(text, { headers: { "content-type": "application/json" } });
  };
  const saved = globalThis.fetch;
  globalThis.fetch = countingFetch;
  try {
    parseCalls = 0;
    const skipped = await loadSearchIndex("https://rlibook.tech", "khazendar", "كلمةغيرموجودة");
    check("4 loadSearchIndex: no-hit Arabic needle -> { skip: true }, JSON.parse never called",
      skipped.skip === true && parseCalls === 0, JSON.stringify({ skipped, parseCalls }));
    parseCalls = 0;
    const hit = await loadSearchIndex("https://rlibook.tech", "khazendar", "الحب");
    check("4 loadSearchIndex: hit Arabic needle -> { books }, JSON.parse called once",
      Array.isArray(hit.books) && hit.books.length > 0 && parseCalls === 1,
      `books=${hit.books && hit.books.length} parseCalls=${parseCalls}`);
    parseCalls = 0;
    const latin = await loadSearchIndex("https://rlibook.tech", "khazendar", "love");
    check("4 loadSearchIndex: Latin needle -> parsed (JSON.parse called, guard tripped)",
      parseCalls === 1, `parseCalls=${parseCalls}`);
    void latin;
  } finally {
    globalThis.fetch = saved;
    JSON.parse = realParse;
  }

  // Malformed indexes must still error, never read as "no hits" —
  // even when the needle is absent from the corrupt text.
  const badFetch = (body) => async () => new Response(body, { headers: { "content-type": "application/json" } });
  const saved2 = globalThis.fetch;
  try {
    globalThis.fetch = badFetch("{not json");
    const bad = await loadSearchIndex("https://rlibook.tech", "sahwa", "الحب");
    check("4 loadSearchIndex: invalid JSON -> { error: true }, not a silent skip",
      bad.error === true, JSON.stringify(bad));
    globalThis.fetch = badFetch('{"not": "an array"}');
    const nonArray = await loadSearchIndex("https://rlibook.tech", "khazendar", "الحب");
    check("4 loadSearchIndex: non-array JSON -> { error: true }",
      nonArray.error === true, JSON.stringify(nonArray));
    globalThis.fetch = badFetch('[{"t": "الحب", "a": "", "i": "x", "m": "application/epub+zip"},');
    const truncated = await loadSearchIndex("https://rlibook.tech", "khazendar", "كلمةغيرموجودة");
    check("4 loadSearchIndex: truncated array -> { error: true }",
      truncated.error === true, JSON.stringify(truncated));
    globalThis.fetch = badFetch("[]");
    const empty = await loadSearchIndex("https://rlibook.tech", "khazendar", "الحب");
    check("4 loadSearchIndex: empty array -> skip (no hits, correctly)",
      empty.skip === true, JSON.stringify(empty));
  } finally {
    globalThis.fetch = saved2;
  }

  // End to end: the combined feed with the fix returns EXACTLY the
  // same titles as a direct full-parse scan of the local indexes,
  // for hit, no-hit, Arabic and Latin queries.
  const unesc = (s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"');
  const referenceTitles = (q) => {
    const needle = q.toLowerCase();
    const out = [];
    for (const s of ["khazendar", "sahwa", "electronic", "hindawi", "doab", "drive"]) {
      const books = JSON.parse(idx["/" + s + "/search-index.json"]);
      for (const b of books) {
        if (((b.t || "") + " " + (b.a || "")).toLowerCase().includes(needle)) {
          out.push(b.t);
          if (out.length >= 100) return out;
        }
      }
      if (out.length >= 100) break;
    }
    return out;
  };
  for (const q of ["لؤلؤة الحب", "الحب", "كلمةغيرموجودة", "love", "Mobi", "الصلح"]) {
    const r = await call(combinedSearch, "GET", "/opds/search?q=" + encodeURIComponent(q));
    const feedTitles = [...r.body.matchAll(/<entry><title>(.*?)<\/title>/g)].map((m) => unesc(m[1]));
    const expected = referenceTitles(q);
    check(`4 equivalence: combined search "${q}" returns the same ${expected.length} titles as a full-parse scan`,
      r.status === 200 && JSON.stringify(feedTitles) === JSON.stringify(expected),
      `status=${r.status} got=${feedTitles.length} expected=${expected.length}`);
  }
  const noHit = await call(combinedSearch, "GET", "/opds/search?q=" + encodeURIComponent("كلمةغيرموجودة"));
  check("4 no-hit Arabic query: 200 + empty feed (totalResults 0), not a 500",
    noHit.status === 200 && noHit.body.includes("<opds:totalResults>0</opds:totalResults>"),
    `status=${noHit.status}`);
  const noHitLib = await call(khazendarSearch, "GET", "/khazendar/opds/search?q=" + encodeURIComponent("كلمةغيرموجودة"));
  check("4 no-hit per-library query: 200 + empty feed",
    noHitLib.status === 200 && noHitLib.body.includes("<opds:totalResults>0</opds:totalResults>"),
    `status=${noHitLib.status}`);
}

// 5. SOURCE 1 — Internet Archive, Arabic PUBLIC texts only.
// Fixtures mirror the live API shapes (verified 2026-12-08:
// advancedsearch + metadata for Alf-Layla-Cairo; a borrow-only
// item with access-restricted-item "true" + an LCP Encrypted PDF).
{
  const IA_META = {
    "Alf-Layla-Cairo": {
      metadata: { mediatype: "texts", language: "ara", licenseurl: "https://creativecommons.org/publicdomain/mark/1.0/" },
      files: [
        { name: "__ia_thumb.jpg", format: "Item Tile" },
        { name: "الف ليلة وليلة..المجلد الاول.pdf", format: "Image Container PDF" },
        { name: "الف ليلة وليلة..المجلد الاول_djvu.txt", format: "DjVuTXT" },
      ],
    },
    "junk-tool": {
      metadata: { mediatype: "texts", language: "ara" },
      files: [{ name: "unc0ver_release_8.0.2", format: "Unknown" }],
    },
    "restricted-one": {
      metadata: { mediatype: "texts", language: "ara", "access-restricted-item": "true" },
      files: [
        { name: "restricted-one.pdf", format: "Text PDF" },
        { name: "restricted-one.lcpdf", format: "LCP Encrypted PDF" },
      ],
    },
    "epub-book": {
      metadata: { mediatype: "texts", language: "ara", licenseurl: "https://creativecommons.org/licenses/by/4.0/" },
      files: [
        { name: "epub-book_epub.epub", format: "EPUB" },
        { name: "epub-book_text.pdf", format: "Text PDF" },
      ],
    },
  };
  const IA_DOCS = [
    { identifier: "Alf-Layla-Cairo", title: "ألف ليلة وليلة", creator: "مجهول" },
    { identifier: "junk-tool", title: "unc0ver", creator: "" },
    { identifier: "restricted-one", title: "كتاب مقيد", creator: "مؤلف" },
    { identifier: "epub-book", title: "كتاب إلكتروني", creator: "كاتب" },
    { identifier: "no-title", title: "", creator: "" },
    { identifier: "numeric-title", title: "1", creator: "" },
  ];
  let iaSearchUrl = "";
  let iaFail = false;
  const iaFetch = async (u, opts) => {
    const url = new URL(u);
    if (url.hostname === "archive.org" && url.pathname === "/advancedsearch.php") {
      iaSearchUrl = u;
      if (iaFail) return new Response("upstream down", { status: 500 });
      return new Response(JSON.stringify({ response: { numFound: IA_DOCS.length, docs: IA_DOCS } }),
        { headers: { "content-type": "application/json" } });
    }
    if (url.hostname === "archive.org" && url.pathname.startsWith("/metadata/")) {
      const id = decodeURIComponent(url.pathname.slice("/metadata/".length));
      const meta = IA_META[id];
      if (!meta) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify(meta), { headers: { "content-type": "application/json" } });
    }
    return realFetch(u, opts);
  };
  // The static-index mock from the top of the file does not know
  // archive.org; compose: IA routes first, static indexes second.
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (u, opts) => {
    const url = new URL(u);
    if (url.hostname === "archive.org") return iaFetch(u, opts);
    return savedFetch(u, opts);
  };
  try {
    // 5a. Unit: file picker order + LCP exclusion.
    check("5 pickIaFile: EPUB beats PDF",
      pickIaFile(IA_META["epub-book"].files).format === "epub");
    check("5 pickIaFile: PDF picked when no EPUB",
      pickIaFile(IA_META["Alf-Layla-Cairo"].files).format === "pdf");
    check("5 pickIaFile: LCP Encrypted PDF NEVER picked (LCP-only -> null)",
      pickIaFile([{ name: "restricted-one.lcpdf", format: "LCP Encrypted PDF" }]) === null);
    check("5 pickIaFile: Text PDF picked over the LCP file beside it",
      pickIaFile(IA_META["restricted-one"].files).format === "pdf"
        && pickIaFile(IA_META["restricted-one"].files).name === "restricted-one.pdf");
    check("5 pickIaFile: no book file -> null",
      pickIaFile(IA_META["junk-tool"].files) === null);
    check("5 pickIaFile: non-array -> null", pickIaFile(null) === null);
    check("5 iaTitleOk: numeric junk title rejected",
      iaTitleOk("1") === false && iaTitleOk("ألف ليلة وليلة") === true);
    // 5b. Unit: searchInternetArchive — public gate, both layers.
    const found = await searchInternetArchive("ألف ليلة", globalThis.fetch);
    check("5 searchInternetArchive: public book with PDF found",
      found.length === 2 && found.some((b) => b.t === "ألف ليلة وليلة"
        && b.i === "https://archive.org/download/Alf-Layla-Cairo/%D8%A7%D9%84%D9%81%20%D9%84%D9%8A%D9%84%D8%A9%20%D9%88%D9%84%D9%8A%D9%84%D8%A9..%D8%A7%D9%84%D9%85%D8%AC%D9%84%D8%AF%20%D8%A7%D9%84%D8%A7%D9%88%D9%84.pdf"
        && b.m === "application/pdf"),
      JSON.stringify(found.map((b) => b.t)));
    check("5 searchInternetArchive: borrow-only + junk + untitled dropped",
      !found.some((b) => b.t === "كتاب مقيد" || b.t === "unc0ver" || b.t === "1"),
      JSON.stringify(found.map((b) => b.t)));
    check("5 searchInternetArchive: query is public-only (language + NOT restricted)",
      iaSearchUrl.includes("language%3A%28ara%29")
        && iaSearchUrl.includes("NOT+access-restricted-item%3A%28true%29"),
      iaSearchUrl.slice(0, 160));
    // 5c. Combined feed: IA entries appear with urn:ia: + direct href.
    const r = await call(combinedSearch, "GET", "/opds/search?q=" + encodeURIComponent("ألف ليلة"));
    check("5 combined search: 200 + IA entry (urn:ia: + archive.org href + category)",
      r.status === 200 && r.body.includes("urn:ia:https://archive.org/download/Alf-Layla-Cairo/")
        && r.body.includes("archive.org/download/Alf-Layla-Cairo/")
        && r.body.includes('term="Internet Archive"'),
      `status=${r.status}`);
    // 5d. Fail-open: IA upstream 500 -> search still 200, static
    // results intact, no IA entries, never a 500.
    iaFail = true;
    const r2 = await call(combinedSearch, "GET", "/opds/search?q=" + encodeURIComponent("ألف ليلة"));
    check("5 fail-open: IA down -> 200, static results only, no IA entries",
      r2.status === 200 && !r2.body.includes("archive.org/download/"),
      `status=${r2.status}`);
    iaFail = false;
  } finally {
    globalThis.fetch = savedFetch;
  }
}

// 6. SOURCE 2 — Open Library (search layer over the IA files).
// Fixtures mirror the live API shapes (verified 2026-12-08:
// search.json for "naguib mahfouz" — public_scan_b /
// ebook_access / ia — plus IA metadata for the kept hit).
{
  const OL_META = {
    "miramar00mahf": {
      metadata: { mediatype: "texts", language: "ara" },
      files: [
        { name: "miramar00mahf_epub.epub", format: "EPUB" },
        { name: "miramar00mahf_text.pdf", format: "Text PDF" },
      ],
    },
    "restricted-ol": {
      metadata: { mediatype: "texts", language: "ara", "access-restricted-item": "true" },
      files: [{ name: "restricted-ol.pdf", format: "Text PDF" }],
    },
    "nofile-ol": {
      metadata: { mediatype: "texts", language: "ara" },
      files: [{ name: "nofile-ol_thumb.jpg", format: "Item Tile" }],
    },
  };
  const OL_DOCS = [
    { key: "/works/OL123W", title: "ميرامار", author_name: ["نجيب محفوظ"], ia: ["miramar00mahf"], public_scan_b: true, ebook_access: "public" },
    { key: "/works/OL124W", title: "كتاب مستعار", author_name: ["مؤلف"], ia: ["borrowed-ol"], public_scan_b: false, ebook_access: "borrowable" },
    { key: "/works/OL125W", title: "بلا ملف", author_name: ["كاتب"], public_scan_b: true, ebook_access: "public" },
    { key: "/works/OL126W", title: "كتاب مقيد", author_name: ["مؤلف"], ia: ["restricted-ol"], public_scan_b: true, ebook_access: "public" },
    { key: "/works/OL127W", title: "بلا ملف قابل للتنزيل", author_name: ["كاتب"], ia: ["nofile-ol"], public_scan_b: true, ebook_access: "public" },
    { key: "/works/OL128W", title: "1", author_name: ["كاتب"], ia: ["numeric-ol"], public_scan_b: true, ebook_access: "public" },
  ];
  let olSearchUrl = "";
  let olFail = false;
  const olFetch = async (u, opts) => {
    const url = new URL(u);
    if (url.hostname === "openlibrary.org" && url.pathname === "/search.json") {
      olSearchUrl = u;
      if (olFail) return new Response("upstream down", { status: 500 });
      return new Response(JSON.stringify({ numFound: OL_DOCS.length, docs: OL_DOCS }),
        { headers: { "content-type": "application/json" } });
    }
    if (url.hostname === "archive.org" && url.pathname === "/advancedsearch.php") {
      // The IA live backend is not under test here — keep it quiet.
      return new Response("upstream down", { status: 500 });
    }
    if (url.hostname === "archive.org" && url.pathname.startsWith("/metadata/")) {
      const id = decodeURIComponent(url.pathname.slice("/metadata/".length));
      const meta = OL_META[id];
      if (!meta) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify(meta), { headers: { "content-type": "application/json" } });
    }
    return realFetch(u, opts);
  };
  // The static-index mock from the top of the file does not know
  // openlibrary.org; compose: OL + IA-metadata routes first,
  // static indexes second.
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (u, opts) => {
    const url = new URL(u);
    if (url.hostname === "openlibrary.org" || url.hostname === "archive.org") return olFetch(u, opts);
    return savedFetch(u, opts);
  };
  try {
    // 6a. Unit: searchOpenLibrary — public gate, both layers.
    const found = await searchOpenLibrary("ميرامار", globalThis.fetch);
    check("6 searchOpenLibrary: public book with EPUB found",
      found.length === 1 && found[0].t === "ميرامار"
        && found[0].a === "نجيب محفوظ"
        && found[0].i === "https://archive.org/download/miramar00mahf/miramar00mahf_epub.epub"
        && found[0].m === "application/epub+zip",
      JSON.stringify(found.map((b) => b.t)));
    check("6 searchOpenLibrary: borrow-only + no-ia + restricted + no-file + numeric dropped",
      !found.some((b) => ["كتاب مستعار", "بلا ملف", "كتاب مقيد", "بلا ملف قابل للتنزيل", "1"].includes(b.t)),
      JSON.stringify(found.map((b) => b.t)));
    check("6 searchOpenLibrary: query asks for the public fields",
      olSearchUrl.includes("public_scan_b") && olSearchUrl.includes("ebook_access"),
      olSearchUrl.slice(0, 160));
    // 6b. Combined feed: OL entries appear with urn:ol: + direct href.
    const r = await call(combinedSearch, "GET", "/opds/search?q=" + encodeURIComponent("ميرامار"));
    check("6 combined search: 200 + OL entry (urn:ol: + archive.org href + category)",
      r.status === 200 && r.body.includes("urn:ol:https://archive.org/download/miramar00mahf/")
        && r.body.includes("archive.org/download/miramar00mahf/")
        && r.body.includes('term="Open Library"'),
      `status=${r.status}`);
    // 6c. Fail-open: OL upstream 500 -> search still 200, static
    // results intact, no OL entries, never a 500.
    olFail = true;
    const r2 = await call(combinedSearch, "GET", "/opds/search?q=" + encodeURIComponent("ميرامار"));
    check("6 fail-open: OL down -> 200, static results only, no OL entries",
      r2.status === 200 && !r2.body.includes("urn:ol:"),
      `status=${r2.status}`);
    olFail = false;
  } finally {
    globalThis.fetch = savedFetch;
  }
}

// 7. SOURCE 3 — Project Gutenberg (OPDS search feed).
// Fixtures mirror the live feed shapes (verified 2026-12-08:
// search.opds/?query=pride and prejudice -> 11 entries, #1342
// first; /ebooks/1342.opds lists EPUB3/EPUB/Kindle links).
{
  const GB_FEED = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">
<id>http://www.gutenberg.org/ebooks/search.opds/</id>
<updated>2026-12-08T21:43:27Z</updated>
<title>All Books</title>
<entry>
<updated>2026-12-08T21:42:14Z</updated>
<id>https://www.gutenberg.org/ebooks/1342.opds</id>
<title>Pride and Prejudice</title>
<content type="text">Jane Austen</content>
<link type="application/atom+xml;profile=opds-catalog" rel="subsection" href="/ebooks/1342.opds"/>
</entry>
<entry>
<updated>2026-12-08T21:42:14Z</updated>
<id>https://www.gutenberg.org/ebooks/99999.opds</id>
<title>Book Without Epub</title>
<content type="text">Some Author</content>
<link type="application/atom+xml;profile=opds-catalog" rel="subsection" href="/ebooks/99999.opds"/>
</entry>
</feed>`;
  const GB_BOOK_1342 = `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">
<title>Pride and Prejudice by Jane Austen</title>
<entry><title>Pride and Prejudice</title>
<link type="application/epub+zip" rel="http://opds-spec.org/acquisition" title="EPUB (older e-readers, no images)" length="609138" href="https://www.gutenberg.org/ebooks/1342.epub.noimages"/>
<link type="application/x-mobipocket-ebook" rel="http://opds-spec.org/acquisition" title="Kindle (no images)" length="540013" href="https://www.gutenberg.org/ebooks/1342.kindle.noimages"/>
<link type="application/epub+zip" rel="http://opds-spec.org/acquisition" title="EPUB3 (E-readers incl. Send-to-Kindle)" length="24864457" href="https://www.gutenberg.org/ebooks/1342.epub3.images"/>
<link type="application/epub+zip" rel="http://opds-spec.org/acquisition" title="EPUB (older e-readers)" length="24876678" href="https://www.gutenberg.org/ebooks/1342.epub.images"/>
</entry></feed>`;
  // Small book (#11, Alice): every EPUB is small, so EPUB3 wins.
  const GB_BOOK_SMALL = `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">
<title>Alice's Adventures in Wonderland by Lewis Carroll</title>
<entry><title>Alice's Adventures in Wonderland</title>
<link type="application/epub+zip" rel="http://opds-spec.org/acquisition" title="EPUB (older e-readers, no images)" length="133000" href="https://www.gutenberg.org/ebooks/11.epub.noimages"/>
<link type="application/x-mobipocket-ebook" rel="http://opds-spec.org/acquisition" title="Kindle (no images)" length="150000" href="https://www.gutenberg.org/ebooks/11.kindle.noimages"/>
<link type="application/epub+zip" rel="http://opds-spec.org/acquisition" title="EPUB3 (E-readers incl. Send-to-Kindle)" length="184000" href="https://www.gutenberg.org/ebooks/11.epub3.images"/>
<link type="application/epub+zip" rel="http://opds-spec.org/acquisition" title="EPUB (older e-readers)" length="183000" href="https://www.gutenberg.org/ebooks/11.epub.images"/>
</entry></feed>`;
  const GB_BOOK_NOEPUB = `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">
<title>Book Without Epub</title>
<entry><title>Book Without Epub</title>
<link type="application/x-mobipocket-ebook" rel="http://opds-spec.org/acquisition" title="Kindle" length="540013" href="https://www.gutenberg.org/ebooks/99999.kindle.noimages"/>
</entry></feed>`;
  let gbFail = false;
  const gbFetch = async (u, opts) => {
    const url = new URL(u);
    if (url.hostname === "www.gutenberg.org" && url.pathname === "/ebooks/search.opds/") {
      if (gbFail) return new Response("upstream down", { status: 500 });
      return new Response(GB_FEED, { headers: { "content-type": "application/atom+xml" } });
    }
    if (url.hostname === "www.gutenberg.org" && url.pathname === "/ebooks/1342.opds") {
      return new Response(GB_BOOK_1342, { headers: { "content-type": "application/atom+xml" } });
    }
    if (url.hostname === "www.gutenberg.org" && url.pathname === "/ebooks/99999.opds") {
      return new Response(GB_BOOK_NOEPUB, { headers: { "content-type": "application/atom+xml" } });
    }
    if (["archive.org", "openlibrary.org", "ar.wikisource.org"].includes(url.hostname)) {
      // The other live backends are not under test here — keep them quiet.
      return new Response("upstream down", { status: 500 });
    }
    return realFetch(u, opts);
  };
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (u, opts) => {
    const url = new URL(u);
    if (url.hostname === "www.gutenberg.org" || ["archive.org", "openlibrary.org", "ar.wikisource.org"].includes(url.hostname)) return gbFetch(u, opts);
    return savedFetch(u, opts);
  };
  try {
    // 7a. Unit: feed parser + EPUB picker.
    const parsed = parseGbSearchEntries(GB_FEED);
    check("7 parseGbSearchEntries: 2 entries with title/author/bookHref",
      parsed.length === 2 && parsed[0].title === "Pride and Prejudice"
        && parsed[0].author === "Jane Austen" && parsed[0].bookHref === "/ebooks/1342.opds",
      JSON.stringify(parsed.map((p) => p.title)));
    check("7 parseGbSearchEntries: feed-level title never picked up",
      !parsed.some((p) => p.title === "All Books"));
    check("7 pickGbEpub: EPUB3-with-images preferred when small",
      pickGbEpub(GB_BOOK_SMALL) === "https://www.gutenberg.org/ebooks/11.epub3.images");
    check("7 pickGbEpub: oversized EPUB3 (24.8 MB) loses to small noimages (Varnish 503)",
      pickGbEpub(GB_BOOK_1342) === "https://www.gutenberg.org/ebooks/1342.epub.noimages");
    check("7 pickGbEpub: MOBI-only page -> null (never offer MOBI)",
      pickGbEpub(GB_BOOK_NOEPUB) === null);
    check("7 pickGbEpub: non-string -> null", pickGbEpub(null) === null);
    // 7b. Unit: searchGutenberg — EPUB book found, no-EPUB dropped.
    const found = await searchGutenberg("pride and prejudice", globalThis.fetch);
    check("7 searchGutenberg: public book found (noimages — its EPUB3 is oversized)",
      found.length === 1 && found[0].t === "Pride and Prejudice"
        && found[0].a === "Jane Austen"
        && found[0].i === "https://www.gutenberg.org/ebooks/1342.epub.noimages"
        && found[0].m === "application/epub+zip",
      JSON.stringify(found.map((b) => b.t)));
    // 7c. Combined feed: Gutenberg entries with urn:gutenberg:.
    const r = await call(combinedSearch, "GET", "/opds/search?q=" + encodeURIComponent("pride and prejudice"));
    check("7 combined search: 200 + Gutenberg entry (urn:gutenberg: + gutenberg.org href + category)",
      r.status === 200 && r.body.includes("urn:gutenberg:https://www.gutenberg.org/ebooks/1342.epub.noimages")
        && r.body.includes("gutenberg.org/ebooks/1342.epub.noimages")
        && r.body.includes('term="Project Gutenberg"'),
      `status=${r.status}`);
    // 7d. Fail-open: Gutenberg upstream 500 -> 200, no Gutenberg entries.
    gbFail = true;
    const r2 = await call(combinedSearch, "GET", "/opds/search?q=" + encodeURIComponent("pride and prejudice"));
    check("7 fail-open: Gutenberg down -> 200, static results only, no Gutenberg entries",
      r2.status === 200 && !r2.body.includes("urn:gutenberg:"),
      `status=${r2.status}`);
    gbFail = false;
  } finally {
    globalThis.fetch = savedFetch;
  }
}

// 8. SOURCE 4 — Wikisource Arabic (MediaWiki search + ws-export).
// Fixtures mirror the live API shapes (verified 2026-12-08:
// ar.wikisource.org search for "ألف ليلة وليلة" — main page first,
// then subpages; ws-export URL -> HTTP 200, 454,483 B valid EPUB).
{
  const WS_DOCS = [
    { ns: 0, title: "ألف ليلة وليلة" },
    { ns: 0, title: "ألف ليلة وليلة/الجزء الأول" },
    { ns: 0, title: "كتاب آخر" },
  ];
  let wsFail = false;
  const wsFetch = async (u, opts) => {
    const url = new URL(u);
    if (url.hostname === "ar.wikisource.org" && url.pathname === "/w/api.php") {
      if (wsFail) return new Response("upstream down", { status: 500 });
      return new Response(JSON.stringify({ query: { search: WS_DOCS } }),
        { headers: { "content-type": "application/json" } });
    }
    if (["archive.org", "openlibrary.org", "www.gutenberg.org"].includes(url.hostname)) {
      // The other live backends are not under test here — keep them quiet.
      return new Response("upstream down", { status: 500 });
    }
    return realFetch(u, opts);
  };
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (u, opts) => {
    const url = new URL(u);
    if (url.hostname === "ar.wikisource.org" || ["archive.org", "openlibrary.org", "www.gutenberg.org"].includes(url.hostname)) return wsFetch(u, opts);
    return savedFetch(u, opts);
  };
  try {
    // 8a. Unit: searchWikisourceAr — main pages only, subpages dropped.
    const found = await searchWikisourceAr("ألف ليلة", globalThis.fetch);
    check("8 searchWikisourceAr: main pages found with ws-export URLs",
      found.length === 2 && found[0].t === "ألف ليلة وليلة"
        && found[0].i === "https://ws-export.wmcloud.org/?format=epub&lang=ar&page=%D8%A3%D9%84%D9%81_%D9%84%D9%8A%D9%84%D8%A9_%D9%88%D9%84%D9%8A%D9%84%D8%A9"
        && found[0].m === "application/epub+zip",
      JSON.stringify(found.map((b) => b.t)));
    check("8 searchWikisourceAr: subpage dropped (exports one part only)",
      !found.some((b) => b.t.includes("/")),
      JSON.stringify(found.map((b) => b.t)));
    // 8b. Combined feed: Wikisource entries with urn:wsar:.
    const r = await call(combinedSearch, "GET", "/opds/search?q=" + encodeURIComponent("ألف ليلة"));
    check("8 combined search: 200 + Wikisource entry (urn:wsar: + ws-export href + category)",
      r.status === 200 && r.body.includes("urn:wsar:https://ws-export.wmcloud.org/?format=epub")
        && r.body.includes("ws-export.wmcloud.org/?format=epub")
        && r.body.includes('term="Wikisource (Arabic)"'),
      `status=${r.status}`);
    // 8c. Fail-open: Wikisource upstream 500 -> 200, no Wikisource entries.
    wsFail = true;
    const r2 = await call(combinedSearch, "GET", "/opds/search?q=" + encodeURIComponent("ألف ليلة"));
    check("8 fail-open: Wikisource down -> 200, static results only, no Wikisource entries",
      r2.status === 200 && !r2.body.includes("urn:wsar:"),
      `status=${r2.status}`);
    wsFail = false;
  } finally {
    globalThis.fetch = savedFetch;
  }
}

globalThis.fetch = realFetch;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
