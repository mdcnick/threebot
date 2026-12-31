import { SLUG_RE } from "../gateway-http.mts";

export function parseScopedCredentials(value: string) {
  const credentials = new Map<string, string>();
  if (value.startsWith("{")) {
    try {
      for (const [slug, credential] of Object.entries(JSON.parse(value))) {
        if (SLUG_RE.test(slug) && typeof credential === "string" && credential.trim()) credentials.set(slug, credential.trim());
      }
    } catch {
      // A malformed map must not enable the shared credential.
      return new Map<string, string>();
    }
  } else {
    for (const pair of value.split(",")) {
      const split = pair.indexOf("=");
      const slug = pair.slice(0, split).trim();
      const credential = pair.slice(split + 1).trim();
      if (split > 0 && SLUG_RE.test(slug) && credential) credentials.set(slug, credential);
    }
  }
  return credentials;
}
