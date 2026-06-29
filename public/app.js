(function () {
  "use strict";

  // Cache element refs.
  var els = {
    topic: document.getElementById("topic"),
    go: document.getElementById("go"),
    steps: document.getElementById("steps"),
    queries: document.getElementById("queries"),
    result: document.getElementById("result"),
    reportHead: document.getElementById("report-head"),
    reportCompany: document.getElementById("report-company"),
    brief: document.getElementById("brief"),
    meta: document.getElementById("meta"),
    sources: document.getElementById("sources"),
    download: document.getElementById("download"),
    error: document.getElementById("error"),
    demoBtn: document.getElementById("demo-btn"),
  };

  // Streaming + reveal state.
  var targetText = ""; // everything received from token events
  var shownLen = 0; // how many chars are currently revealed
  var doneReceived = false; // the `done` event has arrived
  var rafId = null; // handle for the steady reveal loop
  var sourcesData = []; // [{title, url}] from the sources event
  var lastTopic = "";
  var startTime = 0;

  function show(el) {
    el.hidden = false;
  }
  function hide(el) {
    el.hidden = true;
  }

  function stepEl(n) {
    return els.steps.querySelector('[data-step="' + n + '"]');
  }

  function setStep(n, state) {
    var el = stepEl(n);
    if (!el) return;
    el.classList.remove("pending", "active", "done", "failed");
    el.classList.add(state);
  }

  function resetSteps() {
    setStep(1, "active");
    setStep(2, "pending");
    setStep(3, "pending");
  }

  function setBusy(busy) {
    els.go.disabled = busy;
    els.topic.disabled = busy;
    if (els.demoBtn) els.demoBtn.disabled = busy;
  }

  function fail(msg) {
    cancelRevealLoop();
    var active = els.steps.querySelector(".step.active");
    if (active) {
      active.classList.remove("active");
      active.classList.add("failed");
    }
    els.error.textContent = msg || "Something went wrong.";
    show(els.error);
    setBusy(false);
  }

  // Transparent rough per-run estimate of Haiku + Sonnet + Tavily spend.
  function estimateCost(sourceCount) {
    var est = 0.02 + 0.004 * sourceCount;
    if (est < 0.02) est = 0.02;
    if (est > 0.5) est = 0.5;
    return est.toFixed(2);
  }

  function metaLine(seconds, sourceCount) {
    return (
      "Generated in " +
      seconds +
      "s · " +
      sourceCount +
      " sources · ~$" +
      estimateCost(sourceCount)
    );
  }

  // --- Tiny markdown renderer (no dependencies, line-based) ---

  function escapeHtml(s) {
    return s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function inlineFormat(s) {
    // **bold** -> <strong> (applied after escaping, so it's safe).
    return s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  }

  // Line-based so an incomplete final line still formats correctly:
  // "## Wea" -> <h2>Wea</h2>, "- a point" -> <li>a point</li>.
  function renderMarkdown(md) {
    var lines = escapeHtml(md).split("\n");
    var html = "";
    var i = 0;
    while (i < lines.length) {
      var line = lines[i];
      if (line.indexOf("## ") === 0) {
        html += "<h2>" + inlineFormat(line.slice(3).trim()) + "</h2>";
        i++;
      } else if (line.indexOf("### ") === 0) {
        html += "<h3>" + inlineFormat(line.slice(4).trim()) + "</h3>";
        i++;
      } else if (line.indexOf("- ") === 0) {
        html += "<ul>";
        while (i < lines.length && lines[i].indexOf("- ") === 0) {
          html += "<li>" + inlineFormat(lines[i].slice(2).trim()) + "</li>";
          i++;
        }
        html += "</ul>";
      } else if (line.trim() === "") {
        i++;
      } else {
        html += "<p>" + inlineFormat(line.trim()) + "</p>";
        i++;
      }
    }
    return html;
  }

  // Append the blinking caret to the last block (last <li> if a list).
  function appendCaret() {
    var caret = document.createElement("span");
    caret.className = "caret";
    var last = els.brief.lastElementChild;
    if (!last) {
      els.brief.appendChild(caret);
      return;
    }
    if (last.tagName === "UL") {
      var lastLi = last.lastElementChild;
      (lastLi || last).appendChild(caret);
    } else {
      last.appendChild(caret);
    }
  }

  // Render the currently-revealed prefix, hiding half-typed markdown markers.
  function renderPartial() {
    var partial = targetText.slice(0, shownLen);

    // Don't flash a half-typed bold marker.
    var stars = (partial.match(/\*\*/g) || []).length;
    if (stars % 2 === 1) {
      var s = partial.lastIndexOf("**");
      partial = partial.slice(0, s) + partial.slice(s + 2);
    }

    // Don't flash a bare "##" / "-" before its text has arrived.
    var nl = partial.lastIndexOf("\n");
    var lastLine = partial.slice(nl + 1);
    if (/^\s*#{1,6}\s*$/.test(lastLine) || /^\s*-\s*$/.test(lastLine)) {
      partial = nl < 0 ? "" : partial.slice(0, nl);
    }

    els.brief.innerHTML = renderMarkdown(partial);
    appendCaret();
  }

  function startRevealLoop() {
    cancelRevealLoop();
    rafId = requestAnimationFrame(revealLoop);
  }

  function cancelRevealLoop() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  // Steady typing: decouple display speed from network arrival.
  function revealLoop() {
    rafId = null;

    var backlog = targetText.length - shownLen;
    if (backlog > 0) {
      // step=2 keeps a smooth pace; backlog/30 lets it catch up on big chunks.
      var step = Math.max(2, Math.ceil(backlog / 30));
      shownLen = Math.min(targetText.length, shownLen + step);
      renderPartial();
    }

    if (doneReceived && shownLen === targetText.length) {
      finishRender();
      return;
    }

    rafId = requestAnimationFrame(revealLoop);
  }

  function finishRender() {
    setStep(3, "done");
    els.brief.innerHTML = renderMarkdown(targetText); // no caret

    var secs = Math.round((Date.now() - startTime) / 1000);
    els.meta.textContent = metaLine(secs, sourcesData.length);

    renderSources();
    show(els.download);
    setBusy(false);
  }

  function renderChips(queries) {
    els.queries.innerHTML = "";
    queries.forEach(function (q) {
      var chip = document.createElement("span");
      chip.className = "chip";
      chip.textContent = q;
      els.queries.appendChild(chip);
    });
    show(els.queries);
  }

  function renderSources() {
    els.sources.innerHTML = "";
    if (!sourcesData.length) return;
    var h2 = document.createElement("h2");
    h2.textContent = "Sources";
    els.sources.appendChild(h2);
    var ul = document.createElement("ul");
    sourcesData.forEach(function (s) {
      var li = document.createElement("li");
      var a = document.createElement("a");
      a.href = s.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = s.title || s.url;
      li.appendChild(a);
      ul.appendChild(li);
    });
    els.sources.appendChild(ul);
  }

  function buildMarkdown() {
    return (
      targetText +
      "\n\n## Sources\n" +
      sourcesData
        .map(function (s) {
          return "- [" + (s.title || s.url) + "](" + s.url + ")";
        })
        .join("\n")
    );
  }

  function downloadMarkdown() {
    if (!targetText) return;
    var blob = new Blob([buildMarkdown()], { type: "text/markdown" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = "competitor-teardown.md";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function handleEvent(event, data) {
    switch (event) {
      case "queries":
        setStep(1, "done");
        setStep(2, "active");
        renderChips(data.queries || []);
        break;
      case "progress":
        if (data.phase === "searching") {
          setStep(2, "active");
        } else if (data.phase === "synthesizing") {
          setStep(2, "done");
          setStep(3, "active");
          els.reportCompany.textContent = lastTopic;
          show(els.reportHead);
          show(els.result);
          els.brief.innerHTML = '<span class="caret"></span>';
          startRevealLoop();
        }
        break;
      case "sources":
        sourcesData = data.sources || [];
        break;
      case "token":
        // Accumulate only; the reveal loop controls display speed.
        targetText += data.text;
        break;
      case "done":
        doneReceived = true;
        break;
      case "error":
        fail(data.message);
        break;
    }
  }

  function processBlock(block) {
    var lines = block.split("\n");
    var event = "message";
    var dataStr = "";
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (line.indexOf("event:") === 0) {
        event = line.slice(6).trim();
      } else if (line.indexOf("data:") === 0) {
        dataStr += line.slice(5).trim();
      }
    }
    if (!dataStr) return;
    var data;
    try {
      data = JSON.parse(dataStr);
    } catch (e) {
      return;
    }
    handleEvent(event, data);
  }

  async function run() {
    var topic = els.topic.value.trim();
    if (!topic) {
      els.error.textContent = "Enter a company.";
      show(els.error);
      return;
    }
    lastTopic = topic;
    startTime = Date.now();

    // Reset streaming + reveal state and UI.
    cancelRevealLoop();
    targetText = "";
    shownLen = 0;
    doneReceived = false;
    sourcesData = [];
    els.brief.innerHTML = "";
    els.meta.textContent = "";
    els.reportCompany.textContent = "";
    els.sources.innerHTML = "";
    els.queries.innerHTML = "";

    setBusy(true);
    hide(els.error);
    hide(els.queries);
    hide(els.result);
    hide(els.reportHead);
    hide(els.download);
    show(els.steps);
    resetSteps();

    var res;
    try {
      res = await fetch("/api/research", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ topic: topic }),
      });
    } catch (err) {
      fail("Network error: " + String(err));
      return;
    }

    if (!res.ok) {
      var message = "Request failed (" + res.status + ").";
      try {
        var errData = await res.json();
        // Server uses {message} for validation and {error} for the abuse guards.
        if (errData && (errData.error || errData.message)) {
          message = errData.error || errData.message;
        }
      } catch (e) {}
      fail(message);
      return;
    }

    var reader = res.body.getReader();
    var decoder = new TextDecoder();
    var sseBuffer = "";

    try {
      while (true) {
        var chunk = await reader.read();
        if (chunk.done) break;
        sseBuffer += decoder.decode(chunk.value, { stream: true });

        var idx;
        while ((idx = sseBuffer.indexOf("\n\n")) !== -1) {
          var block = sseBuffer.slice(0, idx);
          sseBuffer = sseBuffer.slice(idx + 2);
          processBlock(block);
        }
      }
    } catch (err) {
      fail("Stream error: " + String(err));
    }
  }

  // Wire up interactions.
  els.go.addEventListener("click", run);
  els.topic.addEventListener("keydown", function (e) {
    if (e.key === "Enter") {
      e.preventDefault();
      run();
    }
  });
  els.download.addEventListener("click", downloadMarkdown);

  // One-click live demo: a normal, pre-filled run — no special-casing.
  if (els.demoBtn) {
    els.demoBtn.addEventListener("click", function () {
      els.topic.value = "Vercel";
      run();
    });
  }

  // Footer: copy the contact email to the clipboard (scoped to #copy-email only).
  var copyEmail = document.getElementById("copy-email");
  if (copyEmail) {
    var EMAIL = "danielmargolese@gmail.com";
    var copyTimer = null;
    copyEmail.addEventListener("click", async function () {
      try {
        await navigator.clipboard.writeText(EMAIL);
      } catch (e) {
        // Fallback: select the button text so the user can copy manually.
        try {
          var range = document.createRange();
          range.selectNodeContents(copyEmail);
          var sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        } catch (e2) {}
      }
      copyEmail.textContent = "Copied!";
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(function () {
        copyEmail.textContent = EMAIL;
      }, 1500);
    });
  }

  var exampleChips = document.querySelectorAll(".example-chip");
  for (var c = 0; c < exampleChips.length; c++) {
    (function (chip) {
      chip.addEventListener("click", function () {
        els.topic.value = chip.textContent;
        run();
      });
    })(exampleChips[c]);
  }
})();
