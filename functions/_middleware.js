import { hashIp, putLog } from "./_lib/log.js";

// Only the home page counts as a visit: it is the one public page. /studio is
// the owner's dashboard, and other addresses are mostly scanners asking for
// pages this site doesn't have. Those are answered with the home page, so they
// would otherwise look like real visits.
function isHomePage(pathname) {
  return pathname === "/";
}

// Match known bots, crawlers, monitors, and previewers so their traffic
// does not drown out real visitors. Case-insensitive.
const BOT_PATTERN = /bot|crawl|spider|slurp|facebookexternalhit|preview|monitor|uptimerobot|pingdom|statuscake|gptbot|google-inspectiontool|claude-?web|anthropic|openai|duckduckgo|yandex|baiduspider|semrush|ahrefs|mj12|dotbot|petalbot|chatgpt|perplexity|headlesschrome|lighthouse|pagespeed|dataforseo|fetch|curl|wget|python-requests|httpclient|axios|java\//i;

function isBot(ua) {
  if (!ua) return true; // no UA = almost always a bot / script
  return BOT_PATTERN.test(ua);
}

// The site has one CV file, Raj_Khatik_CV_2026.pdf: a new CV replaces its
// contents. Older CV addresses forward to it. The query string stops a loop in
// browsers that remember an earlier 2026 -> 2027_AI redirect.
const RETIRED = {
  "/Raj_Khatik_CV_2027_AI.pdf": "/Raj_Khatik_CV_2026.pdf?from=2027",
  "/Raj_Khatik_CV_2027_AI.docx": "/Raj_Khatik_CV_2026.pdf?from=2027",
  "/Raj_Khatik_CV_2026.docx": "/Raj_Khatik_CV_2026.pdf?from=word",
};

export async function onRequest(context) {
  const { request, env, next } = context;
  const { pathname, origin } = new URL(request.url);
  if (RETIRED[pathname]) {
    return new Response(null, {
      status: 302,
      headers: { Location: origin + RETIRED[pathname], "Cache-Control": "no-store" },
    });
  }
  const response = await next();

  try {
    const url = new URL(request.url);
    const ua = request.headers.get("User-Agent") || "";
    if (
      request.method === "GET" &&
      isHomePage(url.pathname) &&
      !isBot(ua) &&
      env.ANALYTICS
    ) {
      const cf = request.cf || {};
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      await putLog(env.ANALYTICS, "visit", {
        path: url.pathname,
        timestamp: new Date().toISOString(),
        country: cf.country || null,
        city: cf.city || null,
        region: cf.region || null,
        referrer: request.headers.get("Referer") || null,
        userAgent: ua,
        visitorHash: await hashIp(ip),
      });
    }
  } catch (err) {
    console.error("Visit logging failed:", err);
  }

  return response;
}
