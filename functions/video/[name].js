/**
 * Streams the hero videos from Cloudflare R2 on the site's own address.
 *
 * Settings, made in the Cloudflare dashboard for both Production and Preview:
 *   VIDEOS             R2 bucket binding
 *   HERO_VIDEO_WEB     object name of the desktop video, for example "hero-web.mp4"
 *   HERO_VIDEO_MOBILE  object name of the mobile video
 *
 * Only the names listed in VIDEO_SETTINGS are served, so the rest of the bucket stays private.
 */
const VIDEO_SETTINGS = {
  "hero-web.mp4": "HERO_VIDEO_WEB",
  "hero-mobile.mp4": "HERO_VIDEO_MOBILE",
};

// Short enough that a replaced video reaches returning visitors within the hour.
const CACHE_CONTROL = "public, max-age=3600";

// A single byte range. Anything else is ignored and answered with the whole file, as HTTP allows.
const SINGLE_RANGE = /^bytes=(?:(\d+)-(\d*)|-(\d+))$/;

export async function onRequest({ request, env, params }) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return fail(405, "Method not allowed", { Allow: "GET, HEAD" });
  }

  if (!Object.hasOwn(VIDEO_SETTINGS, params.name)) return fail(404, "Not found");

  const setting = VIDEO_SETTINGS[params.name];
  const key = env[setting];
  if (!env.VIDEOS || !key) {
    console.error(`Video is not configured: set the VIDEOS binding and ${setting}`);
    return fail(503, "Video is not configured");
  }

  try {
    return await serve(request, env.VIDEOS, key, setting);
  } catch (error) {
    console.error(`Reading the video for ${setting} failed`, error);
    return fail(502, "Video is unavailable");
  }
}

async function serve(request, bucket, key, setting) {
  const info = await bucket.head(key);
  if (!info) {
    console.error(`No object in the bucket matches ${setting}`);
    return fail(404, "Not found");
  }

  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Cache-Control": CACHE_CONTROL,
    "Content-Type": videoType(info),
    ETag: info.httpEtag,
    "X-Content-Type-Options": "nosniff",
  });

  if (matchesEtag(request.headers.get("If-None-Match"), info.httpEtag)) {
    return new Response(null, { status: 304, headers });
  }

  const range = requestedRange(request, info);
  if (range === "unsatisfiable") {
    return fail(416, "Range not satisfiable", { "Content-Range": `bytes */${info.size}` });
  }

  const status = range ? 206 : 200;
  headers.set("Content-Length", String(range ? range.length : info.size));
  if (range) {
    const last = range.offset + range.length - 1;
    headers.set("Content-Range", `bytes ${range.offset}-${last}/${info.size}`);
  }
  if (request.method === "HEAD") return new Response(null, { status, headers });

  // The etag condition stops a file replaced between the two reads from being sent with stale headers.
  const object = await bucket.get(key, {
    onlyIf: { etagMatches: info.etag },
    ...(range && { range }),
  });
  if (!object?.body) return fail(503, "Video changed, try again", { "Retry-After": "1" });

  return new Response(object.body, { status, headers });
}

function requestedRange(request, { size, httpEtag }) {
  const match = SINGLE_RANGE.exec(request.headers.get("Range") ?? "");
  if (!match) return null;

  const ifRange = request.headers.get("If-Range");
  if (ifRange && ifRange !== httpEtag) return null;

  const [, first, last, suffix] = match;
  if (suffix !== undefined) {
    const length = Math.min(Number(suffix), size);
    return length > 0 ? { offset: size - length, length } : "unsatisfiable";
  }

  const offset = Number(first);
  if (last && Number(last) < offset) return null;
  if (offset >= size) return "unsatisfiable";
  const end = last ? Math.min(Number(last), size - 1) : size - 1;
  return { offset, length: end - offset + 1 };
}

function matchesEtag(header, etag) {
  if (!header) return false;
  return header.split(",").some((value) => {
    const candidate = value.trim();
    return candidate === "*" || candidate.replace(/^W\//, "") === etag;
  });
}

function videoType({ httpMetadata }) {
  const type = httpMetadata?.contentType;
  return type?.startsWith("video/") ? type : "video/mp4";
}

function fail(status, message, headers = {}) {
  return new Response(message, { status, headers: { "Cache-Control": "no-store", ...headers } });
}
