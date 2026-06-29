# Competitor Teardown

An AI agent that researches any company and writes a sourced competitive teardown — strengths, weaknesses, pricing gaps, and where you can beat them.

## Live demo

**[Try it live →](https://ai-agent-demo-1et.pages.dev)** · **[30s demo video](PLACEHOLDER_LOOM_URL)**

![screenshot](docs/screenshot.png)

Hit **▶ Watch it build a Vercel teardown** and the agent runs the real pipeline live — no input required — or enter any company to run your own. The brief **streams in live**, exposing real weaknesses and a concrete angle of attack.

## What it does

Give it a company name or URL and it:

1. Generates focused research queries,
2. Searches the live web (Tavily),
3. Streams a synthesized brief (Claude), and
4. Renders a structured, sourced teardown.

The brief is written as it streams — and unlike a generic summary, it's framed for a rival: it surfaces sourced weaknesses, pricing friction, and specific angles to win business away.

## How it works

```
Company
  └─> Haiku — generate 4 research queries
        └─> Tavily — web search per query (dedupe, keep top sources)
              └─> sources sent to the browser as a structured event
                    └─> Sonnet — stream the teardown as markdown, token by token
                          └─> Report UI (Snapshot · Strengths · Weaknesses · Pricing · Where you win · Recent moves)
```

- **Haiku** for query generation — fast and cheap for a lightweight step.
- **Sonnet** for synthesis — higher quality for the reasoning-heavy teardown, streamed live so it feels instant.
- **Keys stay server-side** — `ANTHROPIC_API_KEY` and `TAVILY_API_KEY` live only in Pages Functions environment variables and never reach the client. Source links come from the Tavily step (a separate structured event), never invented by the model.

## Tech

- **Cloudflare Pages** — static frontend in `/public`
- **Cloudflare Pages Functions** — the `/api/research` endpoint in `/functions`
- **Vanilla JS** — no framework, no build step, no CDN dependencies
- **Tavily** — web search API
- **Anthropic API** — Claude Haiku (queries) + Claude Sonnet (streamed synthesis)

## Run locally

```bash
git clone <your-repo-url>
cd <your-repo>
cp .dev.vars.example .dev.vars   # then fill in both keys
npx wrangler pages dev public
```

`.dev.vars` holds your local secrets (`ANTHROPIC_API_KEY`, `TAVILY_API_KEY`) and is gitignored.

## Deploy

1. Push to GitHub.
2. In the Cloudflare dashboard, create a **Pages** project and connect the repo.
3. Build settings: **framework preset = None**, **build command = empty**, **output directory = `public`**.
4. Add environment variables `ANTHROPIC_API_KEY` and `TAVILY_API_KEY` for **both Production and Preview**.
5. Deploy.

### Protecting your API keys / preventing abuse

This is a public demo that spends real money per run. Recommended guards:

- **Set a monthly budget cap** in the Anthropic Console, and a **usage cap** in Tavily.
- **Add a Cloudflare WAF rate-limiting rule** on `/api/research` (e.g. 5 requests/min per IP).
- **Optional KV daily cap:** bind a KV namespace named `RATE_KV` and set `DAILY_LIMIT` (e.g. `25`). The endpoint then caps runs per IP per UTC day. With no `RATE_KV` bound, this is skipped — local dev and fresh deploys work without KV.
- **Demo mode:** set `DEMO_MODE=true` to disable live generation entirely (the endpoint returns 403) so you can share the link wide while only the pre-baked sample shows.

## Built by

Daniel Margolese — [Get in touch](mailto:danielmargolese@gmail.com) · [GitHub](https://github.com/danielmargolese-cmyk/AI-AGENT-DEMO)
