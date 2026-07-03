// worker to proxy analytics requests to work around CORS

// Decode JWT payload without verification — Azure validates the real token;
// we only need the email claim to route the license check.
function extractEmailFromJWT(bearerToken) {
  try {
    const parts = bearerToken.split('.');
    if (parts.length < 2) return null;
    const payload = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(payload));
    return claims.preferred_username || claims.upn || claims.email || null;
  } catch {
    return null;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // === Handle CORS preflight (OPTIONS) ===
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": env.CORS_ALLOWED || "https://agileviz.com",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Max-Age": "86400",
          "Vary": "Origin",
        },
      });
    }

    // restrict methods
    if (request.method !== "GET" && request.method !== "OPTIONS") {
      return new Response('nope', { status: 403 })
    }

    // restrict origins
    const origin = request.headers.get("Origin");
    const allowedOrigins = (env.CORS_ALLOWED || "https://agileviz.com")
      .split(",")
      .map(s => s.trim());
    if (origin === null || origin === undefined || !allowedOrigins.includes(origin)) {
      return new Response("nope", { status: 403 });
    }

    // require authorization Bearer
    const authHeader = request.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) return new Response('Unauthorized', { status: 401 });

    // extract target URL from ?query= parameter (needed before license check for org extraction)
    const targetUrl = url.searchParams.get("query");
    if (!targetUrl || !targetUrl.startsWith("https://analytics.dev.azure.com/")) {
      return new Response("Not Found", {
        status: 404,
      });
    }

    // === Dev mode — skip license check (local KV is isolated per-worker) ===
    const AZURE_PAT = env.AZURE_PAT;
    const ENVIRONMENT = env.ENVIRONMENT;
    const isDev = ENVIRONMENT === 'development';
    const usePatAuth = !!(AZURE_PAT && isDev);

    // === License check (skipped in dev — KV not shared with license-worker locally) ===
    let licenseResult = null;
    if (!isDev) {
      const bearerToken = authHeader.substring(7);
      const email = extractEmailFromJWT(bearerToken);
      if (!email) {
        return new Response(JSON.stringify({ error: 'invalid_token' }), {
          status: 400,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': origin || allowedOrigins[0],
            'Vary': 'Origin',
          },
        });
      }

      // Extract org from the analytics URL for team license matching
      const orgMatch = targetUrl.match(/^https:\/\/analytics\.dev\.azure\.com\/([^/]+)/);
      const orgName = orgMatch ? decodeURIComponent(orgMatch[1]) : null;
      const licResp = await env.LICENSE_SERVICE.fetch(
        new Request('https://license/api/license/internal/check', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Secret': env.INTERNAL_SECRET,
          },
          body: JSON.stringify({ email, orgName, timezone: request.cf?.timezone }),
        })
      );
      if (!licResp.ok) {
        return new Response(JSON.stringify({ error: 'license_check_failed' }), {
          status: 502,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': origin || allowedOrigins[0],
            'Vary': 'Origin',
          },
        });
      }
      licenseResult = await licResp.json();
      if (!licenseResult.allowed) {
        return new Response(JSON.stringify({ error: licenseResult.error }), {
          status: 403,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': origin || allowedOrigins[0],
            'Vary': 'Origin',
          },
        });
      }
    }

    // === Prepare headers for Azure DevOps Analytics ===
    const headers = new Headers(request.headers);
    headers.delete("origin");
    headers.delete("referer");
    headers.delete("host");

    if (usePatAuth) {
      // for Basic auth using PAT, Azure expects username empty, PAT as password
      headers.set("Authorization", "Basic " + btoa(":" + AZURE_PAT));
      console.log(`Using PAT for auth... (${env.AZURE_PAT_NAME || ''})`);
    } else {
      headers.set("Authorization", `Bearer ${authHeader.substring(7).trim()}`);
    }
    headers.set("Accept", "application/json;odata.metadata=none");
    headers.set("Prefer", "odata.include-annotations=\"\"")
    headers.set("Prefer", "odata.maxpagesize=5000");

    // === Create proxied request ===
    const proxyRequest = new Request(targetUrl, {
      method: request.method,
      headers: headers,
      body: request.body,         // forward body (needed for POST with $apply)
      redirect: "follow",
    });

    // === Forward to Azure and stream response back ===
    const response = await fetch(proxyRequest);

    const responseHeaders = new Headers(response.headers);
    responseHeaders.set("Access-Control-Allow-Origin", origin || allowedOrigins[0]);
    responseHeaders.set("Access-Control-Allow-Credentials", "true");
    responseHeaders.set("Access-Control-Expose-Headers", "X-License-Type, X-License-Days-Remaining, X-License-Slots-Used, X-License-Slots-Total");
    responseHeaders.set("Vary", "Origin");
    if (licenseResult) {
      responseHeaders.set("X-License-Type", licenseResult.entry?.type || 'unknown');
      responseHeaders.set("X-License-Days-Remaining", String(licenseResult.daysRemaining ?? 0));
      if (licenseResult.slotsUsed != null) {
        responseHeaders.set("X-License-Slots-Used", String(licenseResult.slotsUsed));
        responseHeaders.set("X-License-Slots-Total", String(licenseResult.slotsTotal));
      }
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    });
  },
};
