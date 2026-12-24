/**
 * Streams the hero videos and poster from Cloudflare R2 on the site's own address.
 *
 * Needs one setting, made in the Cloudflare dashboard for both Production and Preview:
 * an R2 bucket binding with the variable name HERO_MEDIA.
 *
 * Only the files listed here are served, so the rest of the bucket is not exposed.
 * Each name must match the object name in the bucket exactly, including capitals and spaces.
 */
const FILES = {
  "weboptimised.mp4": "video/mp4",
  "mobileoptimised.mp4": "video/mp4",
  "Poster image.jpg": "image/jpeg",
};

// Short enough that a replaced file reaches returning visitors within the hour.
const CACHE_CONTROL = "public, max-age=3600";

// A single byte range. Anything else is ignored and answered with the whole file, as HTTP allows.
const SINGLE_RANGE = /^bytes=(?:(\d+)-(\d*)|-(\d+))$/;

export async function onRequest({ request, env, params }) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return fail(405, "Method not allowed", { Allow: "GET, HEAD" });
  }

  const name = decodeName(params.name);
  if (!Object.hasOwn(FILES, name)) return fail(404, "Not found");

  if (!env.HERO_MEDIA) {
    console.error("Hero media is not configured: add the HERO_MEDIA R2 binding");
    return fail(503, "Media is not configured");
  }

  try {
    return await serve(request, env.HERO_MEDIA, name);
  } catch (error) {
    console.error(`Reading "${name}" from R2 failed`, error);
    return fail(502, "Media is unavailable");
  }
}

async function serve(request, bucket, name) {
  const info = await bucket.head(name);
  if (!info) {
    console.error(`"${name}" is not in the bucket`);
    return fail(404, "Not found");
  }

  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Cache-Control": CACHE_CONTROL,
    "Content-Type": FILES[name],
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
  const object = await bucket.get(name, {
    onlyIf: { etagMatches: info.etag },
    ...(range && { range }),
  });
  if (!object?.body) return fail(503, "File changed, try again", { "Retry-After": "1" });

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

function decodeName(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function fail(status, message, headers = {}) {
  return new Response(message, { status, headers: { "Cache-Control": "no-store", ...headers } });
}
