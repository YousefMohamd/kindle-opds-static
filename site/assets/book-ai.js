// Book-linked AI (2026-12-15): "✨ اسأل عن الكتاب" on /book cards.
(function () {
  function ask(box, q) {
    var ans = box.querySelector(".book-ai-answer");
    ans.textContent = "…يفكر";
    fetch("/api/book-ai", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: box.dataset.title,
        author: box.dataset.author,
        library: box.dataset.library,
        formats: (box.dataset.formats || "").split(",").filter(Boolean),
        size: box.dataset.size,
        question: q || "",
        lang: "ar",
      }),
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        ans.textContent = d && d.ok ? d.answer : "تعذرت الإجابة الآن — حاول بعد قليل.";
      })
      .catch(function () {
        ans.textContent = "تعذرت الإجابة الآن — حاول بعد قليل.";
      });
  }
  document.addEventListener("click", function (e) {
    var b = e.target.closest(".book-ai-btn,.book-ai-ask");
    if (!b) return;
    var box = b.closest(".book-ai");
    var panel = box.querySelector(".book-ai-panel");
    if (b.classList.contains("book-ai-btn")) {
      panel.hidden = false;
      if (!box.dataset.started) { box.dataset.started = "1"; ask(box, ""); }
      return;
    }
    var inp = box.querySelector(".book-ai-q");
    var q = (inp.value || "").trim();
    if (q) { inp.value = ""; ask(box, q); }
  });
})();
