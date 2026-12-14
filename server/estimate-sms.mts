import { createHash, timingSafeEqual, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";

type Estimate = {
  to: string;
  body: string;
  idempotencyKey: string;
  purpose: "estimate" | "estimate_payment";
};
type Send = (input: Estimate, uuid: string) => Promise<string>;

function valid(x: any): x is Estimate {
  if (
    !x ||
    typeof x !== "object" ||
    Object.keys(x).length !== 4 ||
    typeof x.to !== "string" ||
    !/^\+[1-9]\d{7,14}$/.test(x.to) ||
    typeof x.idempotencyKey !== "string" ||
    !/^[A-Za-z0-9._:-]{1,160}$/.test(x.idempotencyKey) ||
    !["estimate", "estimate_payment"].includes(x.purpose) ||
    typeof x.body !== "string" ||
    x.body.length > 1600 ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(x.body)
  )
    return false;
  const links = x.body
    .split(/\s+/)
    .filter((word: string) => /^https:\/\//i.test(word));
  if (links.length !== 1 || x.body.match(/https?:\/\//gi)?.length !== 1)
    return false;
  const link = links[0];
  if (x.purpose === "estimate")
    return /^https:\/\/hooks\.berniesheating\.com\/estimate\/[A-Za-z0-9_-]{43}$/.test(
      link,
    );
  if (!/^https:\/\/www\.paypal\.com\/[^\s\\]+$/.test(link)) return false;
  const url = URL.parse(link);
  return url?.origin === "https://www.paypal.com" && url.pathname !== "/";
}

class Suppressed extends Error {}

export function lizSender(token: string, post = fetch): Send {
  if (!token.trim()) throw Error("Missing Liz token");
  return async ({ to, body }, idempotencyKey) => {
    const result = await post("http://liz:7860/api/sms/outbound", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        to,
        body,
        purpose: "send_sms",
        idempotencyKey,
        suppressAutoReplyWindowMinutes: 30,
      }),
    });
    if (result.status === 409) throw new Suppressed();
    if (![200, 201].includes(result.status))
      throw Error("Liz rejected request");
    const receipt = (await result.json()) as Record<string, unknown>;
    const id = [
      receipt.providerMessageId,
      receipt.messageSid,
      receipt.messageId,
    ].find((v) => typeof v === "string" && v.trim());
    if (
      receipt.error ||
      receipt.ok === false ||
      receipt.success === false ||
      typeof id !== "string"
    )
      throw Error("Missing receipt");
    return id;
  };
}

export function estimateServer(token: string, db: DatabaseSync, send?: Send) {
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error("Invalid CRM token");
  const auth = Buffer.from("Bearer " + token);
  db.exec(
    "PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS deliveries (key TEXT PRIMARY KEY, digest TEXT NOT NULL, uuid TEXT NOT NULL, suppressed INTEGER DEFAULT 0, receipt TEXT)",
  );
  const reserve = db.prepare(
    "INSERT OR IGNORE INTO deliveries(key,digest,uuid) VALUES (?,?,?)",
  );
  const read = db.prepare(
    "SELECT digest,receipt,suppressed FROM deliveries WHERE key=?",
  );
  const finish = db.prepare("UPDATE deliveries SET receipt=? WHERE key=?");
  return createServer(
    { requestTimeout: 10000, headersTimeout: 5000 },
    async (req, res) => {
      const reply = (status: number, value: object) => {
        res
          .writeHead(status, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            Connection: "close",
          })
          .end(JSON.stringify(value));
      };
      const fail = (status: number, error: string) =>
        reply(status, { ok: false, error });
      const ip = req.socket.remoteAddress?.replace(/^::ffff:/, "");
      if (
        !ip ||
        !/^10\.234\.35\.(?:[2-9]|1[0-4])$/.test(ip) ||
        req.headers.origin !== undefined ||
        req.headers.forwarded !== undefined ||
        req.headers["x-forwarded-for"] !== undefined
      )
        return fail(403, "private_only");
      const path = "/api/crm/estimate-sms";
      const dry = req.url === path + "/dry-run";
      if (req.method !== "POST" || (!dry && req.url !== path))
        return fail(404, "unknown_route");
      const supplied = Buffer.from(req.headers.authorization ?? "");
      if (supplied.length !== auth.length || !timingSafeEqual(auth, supplied))
        return fail(401, "unauthorized");
      if (
        req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !==
        "application/json"
      )
        return fail(415, "json_required");
      let input: unknown;
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          if ((size += chunk.length) > 16384) return fail(413, "too_large");
          chunks.push(chunk);
        }
        input = JSON.parse(Buffer.concat(chunks).toString());
      } catch {
        return fail(400, "invalid_json");
      }
      if (!valid(input)) return fail(400, "invalid_request");
      // CRM attests to consent, approval, and (for payment) acceptance with its dedicated token.
      if (dry) return reply(200, { ok: true, dryRun: true });
      if (!send) return fail(503, "delivery_disabled");
      const { idempotencyKey: key, to, body, purpose } = input;
      const digest = createHash("sha256")
        .update(JSON.stringify([to, body, purpose]))
        .digest("hex");
      try {
        // Commit before dispatch. Keep uncertain results for reconciliation.
        const uuid = randomUUID();
        if (!reserve.run(key, digest, uuid).changes) {
          const prior = read.get(key)!;
          if (prior.digest !== digest) return fail(409, "key_conflict");
          if (prior.suppressed) return fail(409, "recipient_suppressed");
          if (!prior.receipt) return fail(409, "delivery_unconfirmed");
          return reply(200, { ok: true, providerMessageId: prior.receipt });
        }
        const providerMessageId = await send(input, uuid);
        finish.run(providerMessageId, key);
        reply(200, { ok: true, providerMessageId });
      } catch (error) {
        if (error instanceof Suppressed) {
          try {
            db.prepare("UPDATE deliveries SET suppressed=1 WHERE key=?").run(
              key,
            );
          } catch {
            return fail(502, "delivery_unconfirmed");
          }
          return fail(409, "recipient_suppressed");
        }
        fail(502, "delivery_unconfirmed");
      }
    },
  );
}
