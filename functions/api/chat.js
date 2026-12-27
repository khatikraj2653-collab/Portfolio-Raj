import { buildSystemPrompt } from "../_lib/knowledge.js";
import { getLivePageText } from "../_lib/livePage.js";
import { hashIp, putLog } from "../_lib/log.js";

const MAX_MESSAGE_LEN = 800;
const MAX_HISTORY_TURNS = 6; // 6 messages = 3 user/assistant pairs
const MODEL = "gpt-6-luna";
const MAX_OUTPUT_TOKENS = 400;

const DISSERTATION_KNOWLEDGE = `
ADDITIONAL CONTEXT — MSc DISSERTATION & RESULTS DASHBOARD:
Raj's MSc dissertation (MSc Applied Artificial Intelligence, WMG, University of Warwick) is titled "Understanding the Role of Artificial Intelligence in Life Cycle Assessment (LCA)", supervised by Dr. You Wu. It was submitted in September 2026. Raj has been awarded the MSc with Merit. Interactive results dashboard: https://khatikraj2653-collab.github.io/Raj-Dissertation-LCA-AI-Dashboard/ — code and data: https://github.com/khatikraj2653-collab/Raj-Dissertation

The dissertation has three objectives:

Objective 1 — Landscape review:
- The PRISMA systematic review is NOT Raj's work. It is by Mensikova, Rizzo and Hinkelman (2026, arXiv:2602.22500): 1,509 candidate papers; 538 screened; 209 analysed in full. Always credit them.
- Raj's own work: a structured review of 8 commercial AI-powered LCA platforms, mapped against the four ISO 14040/14044 stages.
- The review's finding (Mensikova et al.): growing attention to the Goal & Scope Definition and Life Cycle Inventory stages.
- Raj's finding from the platforms: commercial tooling concentrates on the Life Cycle Inventory stage; none of the 8 platforms target AI-assisted goal-and-scope drafting — the gap Objective 3 addresses.

Objective 2 — Applied ML on life cycle inventory data (ecoinvent 3.11, 25,412 activity-geography records):
- 68 redundant climate indicators (49.6% of pairs correlated > 0.98) reduced to 7 distinct features.
- KMeans and Agglomerative clustering converged (silhouette 0.689 vs 0.686, k=8).
- Isolation Forest flagged 509 anomalies (2%); near-zero agreement with LOF (Jaccard 0.001) traced to 23.2% of activities sharing duplicate climate-impact profiles — a data artefact, not a model error.

Objective 3 — LLM evaluation on LCA tasks (six models: Claude Haiku 4.5, GPT-4o-mini, GPT-5.6 Terra, Gemini 3.5 Flash, Llama 3.3 70B, GPT-OSS 120B):
- Tested on structured extraction and ISO 14044 goal-and-scope drafting. An initial ~100% extraction accuracy (5 of 6 models) collapsed once a harder, paraphrased variant removed the quoted-answer shortcut.
- Paraphrased accuracy dropped by up to 65 percentage points (GPT-4o-mini 91%→26%; GPT-OSS 120B 100%→44%).
- Gemini 3.5 Flash held up best (100%→86%), significantly outperforming the two weakest models (Cochran's Q = 66.7, p < 0.000001).

Methods used across the dissertation: McNemar's test, Cochran's Q, logistic regression and chi-square. The dashboard includes an LLM leaderboard, a PRISMA funnel chart, a McNemar p-value heatmap, a cluster word cloud, and the accuracy-collapse visualization.

When asked about the dissertation, LCA, the objectives, the results or the dashboard, use these facts to give precise, grounded answers, and include the dashboard link when relevant.
`;

// Per-IP sliding window limit. Lives in the isolate's memory, so it only
// throttles requests handled by the same warm isolate — not a durable
// global limit (that would need a Cloudflare KV/Durable Object binding).
// Still a meaningful guard against a single client hammering the endpoint.
const RATE_LIMIT_MAX = 8;
const RATE_LIMIT_WINDOW_MS = 60_000;
const requestLog = new Map(); // ip -> array of request timestamps

function isRateLimited(ip) {
  const now = Date.now();
  const timestamps = (requestLog.get(ip) || []).filter(
    (t) => now - t < RATE_LIMIT_WINDOW_MS
  );
  timestamps.push(now);
  requestLog.set(ip, timestamps);

  // Periodically prevent unbounded growth from many distinct IPs.
  if (requestLog.size > 5000) requestLog.clear();

  return timestamps.length > RATE_LIMIT_MAX;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function sanitizeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter(
      (m) =>
        m &&
        (m.role === "user" || m.role === "assistant") &&
        typeof m.content === "string"
    )
    .slice(-MAX_HISTORY_TURNS)
    .map((m) => ({
      role: m.role,
      content: m.content.slice(0, MAX_MESSAGE_LEN),
    }));
}

export async function onRequestPost({ request, env }) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const cf = request.cf || {};
  if (isRateLimited(ip)) {
    return jsonResponse(
      { error: "Too many messages sent too quickly. Please wait a moment and try again." },
      429
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400);
  }

  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if (!message) {
    return jsonResponse({ error: "Message is required." }, 400);
  }
  if (message.length > MAX_MESSAGE_LEN) {
    return jsonResponse(
      { error: `Message is too long (max ${MAX_MESSAGE_LEN} characters).` },
      400
    );
  }

  if (!env.OPENAI_API_KEY) {
    return jsonResponse(
      { error: "Chat is not configured yet. Please email khatikraj2653@gmail.com." },
      500
    );
  }

  const history = sanitizeHistory(body?.history);

  const origin = new URL(request.url).origin;
  const livePageText = await getLivePageText(origin);

  const messages = [
    { role: "system", content: buildSystemPrompt(livePageText) + DISSERTATION_KNOWLEDGE },
    ...history,
    { role: "user", content: message },
  ];

  let upstream;
  try {
    upstream = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0,
        // gpt-6-luna is a reasoning model: disable reasoning so the whole
        // token budget goes to the visible reply (otherwise it can return
        // empty), and use the current max_completion_tokens field.
        reasoning_effort: "none",
        max_completion_tokens: MAX_OUTPUT_TOKENS,
        messages,
      }),
    });
  } catch (err) {
    console.error("OpenAI fetch failed:", err);
    return jsonResponse(
      { error: "Couldn't reach the assistant right now. Please try again shortly." },
      502
    );
  }

  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => "");
    console.error("OpenAI API error:", upstream.status, detail);
    return jsonResponse(
      { error: "The assistant hit an error. Please try again shortly." },
      502
    );
  }

  const data = await upstream.json();
  const reply = data?.choices?.[0]?.message?.content?.trim();

  if (!reply) {
    return jsonResponse(
      { error: "No response generated. Please try again." },
      502
    );
  }

  if (env.ANALYTICS) {
    await putLog(env.ANALYTICS, "chat", {
      question: message,
      reply,
      timestamp: new Date().toISOString(),
      country: cf.country || null,
      city: cf.city || null,
      visitorHash: await hashIp(ip),
    });
  }

  return jsonResponse({ reply });
}

export async function onRequestGet() {
  return jsonResponse({ error: "Use POST." }, 405);
}

