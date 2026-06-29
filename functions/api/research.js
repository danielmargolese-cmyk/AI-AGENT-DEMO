// Competitor Teardown — research pipeline endpoint (POST /api/research).
//
// Environment variables (Cloudflare Pages → Settings → Environment variables):
//   ANTHROPIC_API_KEY  (required)  — Claude API key; server-side only.
//   TAVILY_API_KEY     (required)  — Tavily search key; server-side only.
//   DEMO_MODE          (optional)  — "true" disables live generation (returns 403).
//   DAILY_LIMIT        (optional)  — max runs per IP per UTC day (string number).
// Optional binding:
//   RATE_KV            (optional)  — KV namespace backing the daily cap. If it is
//                                    not bound, rate limiting is skipped entirely.
export async function onRequestPost(context) {
  const { request, env } = context;

  // Demo mode: serve only the pre-baked sample; never call a model or Tavily.
  if (env.DEMO_MODE === "true") {
    return new Response(
      JSON.stringify({ error: "Live generation is disabled in demo mode." }),
      { status: 403, headers: { "content-type": "application/json" } }
    );
  }

  // Parse + validate input.
  let topic = "";
  try {
    const body = await request.json();
    topic = body && typeof body.topic === "string" ? body.topic.trim() : "";
  } catch {
    return new Response(JSON.stringify({ message: "Invalid JSON body." }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  if (!topic || topic.length > 200) {
    return new Response(
      JSON.stringify({ message: "Topic must be 1-200 characters." }),
      { status: 400, headers: { "content-type": "application/json" } }
    );
  }

  // Optional KV-backed daily request cap (inert unless RATE_KV + DAILY_LIMIT set).
  if (env.RATE_KV && env.DAILY_LIMIT) {
    const limit = parseInt(env.DAILY_LIMIT, 10);
    if (!Number.isNaN(limit) && limit > 0) {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
      const key = `rl:${ip}:${date}`;
      const current = parseInt((await env.RATE_KV.get(key)) || "0", 10) || 0;
      if (current >= limit) {
        return new Response(
          JSON.stringify({ error: "Daily limit reached. Try again tomorrow." }),
          { status: 429, headers: { "content-type": "application/json" } }
        );
      }
      // ~2 days TTL so yesterday's keys self-expire.
      await env.RATE_KV.put(key, String(current + 1), {
        expirationTtl: 172800,
      });
    }
  }

  // SSE plumbing.
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const send = (event, dataObj) =>
    writer.write(
      encoder.encode(`event: ${event}\ndata: ${JSON.stringify(dataObj)}\n\n`)
    );

  // Run the pipeline without awaiting it before returning the response.
  (async () => {
    try {
      // A) QUERIES — Haiku generates 4 competitor-research queries.
      const queryPrompt =
        `Generate exactly 4 web search queries to research the company "${topic}" as a competitor: ` +
        `cover (1) what the product is and its positioning, (2) pricing and plans, ` +
        `(3) user reviews / strengths and complaints, (4) recent news and product launches. ` +
        `Return ONLY a JSON array of 4 strings, no markdown.`;

      const queryText = await anthropicText(
        env,
        "claude-haiku-4-5-20251001",
        400,
        queryPrompt
      );

      let queries;
      try {
        queries = JSON.parse(stripFences(queryText));
        if (!Array.isArray(queries) || queries.length === 0) queries = [topic];
      } catch {
        queries = [topic];
      }
      await send("queries", { queries });

      // B) SEARCH — Tavily for each query; collect + dedupe by url, max 10.
      await send("progress", { phase: "searching" });
      const seen = new Set();
      const sources = [];
      for (const query of queries) {
        if (sources.length >= 10) break;
        try {
          const res = await fetch("https://api.tavily.com/search", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              api_key: env.TAVILY_API_KEY,
              query,
              search_depth: "advanced",
              max_results: 5,
              include_answer: false,
            }),
          });
          if (!res.ok) continue;
          const data = await res.json();
          const results = Array.isArray(data.results) ? data.results : [];
          for (const r of results) {
            if (!r || !r.url || seen.has(r.url)) continue;
            seen.add(r.url);
            sources.push({
              title: r.title || r.url,
              url: r.url,
              content: r.content || "",
            });
            if (sources.length >= 10) break;
          }
        } catch {
          // Skip a failed query, keep the run alive.
          continue;
        }
      }

      // Emit the kept Tavily sources as a structured event (never from the model).
      const keptSources = sources
        .filter((s) => s.url)
        .map((s) => ({ title: s.title || s.url, url: s.url }));
      await send("sources", { sources: keptSources });

      // C) SYNTHESIS — Sonnet streams the brief as GitHub-flavored markdown.
      await send("progress", { phase: "synthesizing" });
      const sourcesBlock = sources
        .map(
          (s, i) =>
            `[${i + 1}] ${s.title}\n${s.url}\n${(s.content || "").slice(0, 500)}`
        )
        .join("\n\n");

      const synthPrompt =
        `You are a senior competitive-intelligence analyst writing a teardown of "${topic}" for a rival company that wants to win business from them. ` +
        `Use ONLY the sources below. Be direct, specific, and evidence-backed — cite concrete facts, numbers, and named complaint themes from the sources rather than generic statements. ` +
        `Prioritize non-obvious, actionable insight over things anyone could guess.\n\n` +
        `Sources:\n${sourcesBlock}\n\n` +
        `Write in GitHub-flavored markdown with exactly these level-2 sections in this order:\n` +
        `'## Snapshot' — 2-3 sentences: what they are, who they serve, and a one-line verdict on their competitive position.\n` +
        `'## Strengths' — 3-5 bullets: what they genuinely do well (what a rival is up against).\n` +
        `'## Weaknesses & vulnerabilities' — 5-7 bullets: this is the most important section. Surface specific, sourced weaknesses — recurring customer complaints, product gaps, underserved segments, support or reliability issues, strategic exposure. Name the actual themes; avoid hedged generalities.\n` +
        `'## Pricing & gaps' — how they price and package, and where that pricing creates friction or an opening for a competitor.\n` +
        `'## Where you can win' — 3-5 concrete, actionable angles a competitor could use to take customers from them (which segment to target, what to build, how to position/message against them).\n` +
        `'## Recent moves' — 2-4 bullets: recent launches, funding, or strategy shifts that signal threats or direction. Write 'No notable recent moves found.' if none.\n\n` +
        `Output ONLY the markdown brief — no preamble, no JSON, no code fences, and do not write a sources section (sources are handled separately).`;

      const res = await anthropicStream(
        env,
        "claude-sonnet-4-6",
        2500,
        synthPrompt
      );

      // Read the Anthropic SSE stream line-by-line, forwarding text deltas.
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let lineBuffer = "";
      let streaming = true;

      while (streaming) {
        const { value, done } = await reader.read();
        if (done) break;
        lineBuffer += decoder.decode(value, { stream: true });

        let nl;
        while ((nl = lineBuffer.indexOf("\n")) !== -1) {
          const line = lineBuffer.slice(0, nl);
          lineBuffer = lineBuffer.slice(nl + 1);
          if (!line.startsWith("data: ")) continue;

          const payload = line.slice(6).trim();
          if (payload === "[DONE]") {
            streaming = false;
            break;
          }

          let parsed;
          try {
            parsed = JSON.parse(payload);
          } catch {
            continue;
          }

          if (
            parsed.type === "content_block_delta" &&
            parsed.delta &&
            parsed.delta.type === "text_delta"
          ) {
            await send("token", { text: parsed.delta.text });
          } else if (parsed.type === "message_stop") {
            streaming = false;
            break;
          } else if (parsed.type === "error") {
            throw new Error(
              (parsed.error && parsed.error.message) || "stream error"
            );
          }
        }
      }

      // D) DONE.
      await send("done", {});
    } catch (err) {
      await send("error", { message: String(err) });
    } finally {
      await writer.close();
    }
  })();

  return new Response(readable, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "connection": "keep-alive",
    },
  });
}

// Calls the Anthropic Messages API and returns the joined text content.
async function anthropicText(env, model, max_tokens, prompt) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_tokens,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Anthropic API error ${res.status}: ${text}`);
  }

  const data = await res.json();
  return data.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}

// Calls the Anthropic Messages API in streaming mode and returns the raw
// Response so the caller can read res.body as an SSE stream.
async function anthropicStream(env, model, max_tokens, prompt) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_tokens,
      stream: true,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Anthropic API error ${res.status}: ${text}`);
  }

  return res;
}

// Removes leading/trailing ```json or ``` fences and trims.
function stripFences(text) {
  return String(text)
    .replace(/^\s*```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
}
