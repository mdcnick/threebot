import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { inspect } from "node:util";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { orderPinnedAddresses } from "./external-fetch.mts";
import {
  fetchPinnedPeer,
  formatPeerError,
  formatPeerHttpError,
  PeerRequestError,
  resolvePeerAddresses,
  safeDiagnosticUrl,
} from "./peer-network.mts";

test("peer DNS permits private LAN and Tailscale addresses and rejects mixed or reserved results", async () => {
  const url = new URL("https://peer.home.arpa:8443");
  const ip = { address: "100.72.10.11", family: 4 };
  const ip6 = { address: "fd7a:115c:a1e0::10", family: 6 };
  const lookup = (addresses: typeof ip[]) => async (host: string) => {
    assert.equal(host, "peer.home.arpa");
    return addresses;
  };
  assert.deepEqual(await resolvePeerAddresses(url, {}, lookup([ip6, ip])), [ip6, ip]);
  for (const address of ["8.8.8.8", "127.0.0.1", "169.254.169.254", "100.100.100.200", "fd00:ec2::254", "::ffff:7f00:1"]) {
    await assert.rejects(resolvePeerAddresses(url, {}, lookup([ip, { address, family: address.includes(":") ? 6 : 4 }])), /private network/);
  }
  for (const address of ["169.254.169.254", "100.100.100.200", "[fd00:ec2::254]"]) {
    await assert.rejects(resolvePeerAddresses(new URL(`https://${address}`), { allowPublic: true }), /reserved|private network/);
  }
  const publicAddresses = [{ address: "8.8.8.8", family: 4 }];
  assert.deepEqual(await resolvePeerAddresses(url, { allowPublic: true }, lookup(publicAddresses)), publicAddresses);
});

test("pinned peer requests decode compressed responses through the validated address", async (t) => {
  const json = JSON.stringify({ ok: true, version: "0.1.53" });
  const compressed = new Map([
    ["/gzip", [gzipSync(json), "gzip"] as const],
    ["/deflate", [deflateSync(json), "deflate"] as const],
    ["/raw-deflate", [deflateRawSync(json), "deflate"] as const],
    ["/br", [brotliCompressSync(json), "br"] as const],
  ]);
  const server = createServer((req, res) => {
    const encoded = compressed.get(req.url ?? "");
    if (!encoded) { res.writeHead(404).end(); return; }
    const [bytes, encoding] = encoded;
    res.writeHead(200, { "content-encoding": encoding, "content-length": bytes.length });
    res.write(bytes.subarray(0, 1));
    setImmediate(() => res.end(bytes.subarray(1)));
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  for (const pathname of compressed.keys()) {
    const url = new URL(`http://peer.test:${address.port}${pathname}`);
    const response = await fetchPinnedPeer(url, {}, [{ address: "127.0.0.1", family: 4 }]);
    assert.deepEqual(await response.json(), { ok: true, version: "0.1.53" });
  }
});

test("pinned response bodies settle after truncated compression or cancellation", { timeout: 5000 }, async (t) => {
  const json = '{"ok":true}';
  const bytes = deflateSync(json);
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-encoding": "deflate" });
    if (req.url === "/truncated") res.end(bytes.subarray(0, -2));
    else res.write(bytes.subarray(0, 3));
  }).listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://peer.test:${address.port}`;
  const pin = [{ address: "127.0.0.1", family: 4 }];
  const truncated = await fetchPinnedPeer(new URL("/truncated", origin), {}, pin);
  // Fetch may accept the complete payload despite the missing checksum. Either way, the
  // body must settle without an uncaught decompressor error.
  await truncated.text().then((body) => assert.equal(body, json), (error) => assert.ok(error instanceof TypeError));
  const controller = new AbortController();
  const streaming = await fetchPinnedPeer(new URL("/stream", origin), { signal: controller.signal }, pin);
  const pending = streaming.text();
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("peer requests connect to the vetted IP, retain the original host and do not follow redirects", async (t) => {
  const hosts: Array<string | undefined> = [];
  const paths: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    hosts.push(req.headers.host);
    paths.push(req.url);
    if (req.url === "/unsupported") { res.writeHead(700).end(); return; }
    res.writeHead(302, { location: "/next" }).end();
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const host = `test-address.invalid:${address.port}`;
  const addresses = [{ address: "127.0.0.1", family: 4 }];
  await assert.rejects(fetchPinnedPeer(new URL(`http://${host}/health`), {}, addresses), /cannot follow redirects/);
  assert.deepEqual(hosts, [host]);
  assert.deepEqual(paths, ["/health"]);
  await assert.rejects(fetchPinnedPeer(new URL(`http://${host}/unsupported`), {}, addresses), /unsupported HTTP status/);
});

test("pinned peer requests fall back to another vetted address family", { timeout: 5000 }, async (t) => {
  const server = createServer((req, res) => res.end(req.headers.host)).listen(0, "::1");
  try {
    await once(server, "listening");
  } catch (error) {
    if (!["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    return t.skip("IPv6 loopback is unavailable");
  }
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = new URL(`http://peer.test:${address.port}/health`);
  const ipv4 = { address: "127.0.0.1", family: 4 };
  const ipv6 = { address: "::1", family: 6 };
  await assert.rejects(fetchPinnedPeer(url, {}, [ipv4]));
  const response = await fetchPinnedPeer(url, {}, [ipv4, ipv6]);
  assert.equal(await response.text(), url.host);
});

test("orderPinnedAddresses prefers IPv4 before IPv6 and deduplicates entries", () => {
  const ordered = orderPinnedAddresses([
    { address: "fd7a:115c:a1e0::10", family: 6 },
    { address: "100.72.10.11", family: 4 },
    { address: "FD7A:115C:A1E0::10", family: 6 },
    { address: "100.72.10.11", family: 4 },
    { address: "100.72.10.12", family: 4 },
  ]);
  assert.deepEqual(ordered, [
    { address: "100.72.10.11", family: 4 },
    { address: "100.72.10.12", family: 4 },
    { address: "fd7a:115c:a1e0::10", family: 6 },
  ]);
});

test("peer diagnostics classify dual-stack failures, TLS, timeouts, DNS, and Cloudflare Access without leaking private IPs or secrets", async (t) => {
  const winUrl = "https://user:supersecret@win-pc.tail1234.ts.net:8443/api/cluster/redeem?code=TB-AAAAAA-BBBBBB-CCCCCC#frag";
  assert.equal(safeDiagnosticUrl(winUrl), "https://win-pc.tail1234.ts.net:8443/api/cluster/redeem");
  assert.equal(safeDiagnosticUrl("https://100.72.10.11:8443/api/cluster/redeem?token=xyz"), "https://<private-ipv4>:8443/api/cluster/redeem");
  assert.equal(safeDiagnosticUrl("https://[fd7a:115c:a1e0::10]:8443/api/cluster/redeem"), "https://<private-ipv6>:8443/api/cluster/redeem");

  const dualStack = [
    { address: "fd7a:115c:a1e0::10", family: 6 },
    { address: "100.72.10.11", family: 4 },
  ];

  // Dual-stack AggregateError (Windows Tailscale IPv4 timeout + IPv6 unreachable)
  const dualErr = new TypeError("fetch failed", {
    cause: new AggregateError([
      Object.assign(new Error("connect ETIMEDOUT 100.72.10.11:8443"), { code: "ETIMEDOUT", address: "100.72.10.11", port: 8443 }),
      Object.assign(new Error("connect ENETUNREACH fd7a:115c:a1e0::10:8443"), { code: "ENETUNREACH", address: "fd7a:115c:a1e0::10", port: 8443 }),
    ]),
  });
  const timedOut = formatPeerError(dualErr, { url: winUrl, addresses: dualStack, purpose: "node-sync" });
  assert.ok(timedOut instanceof PeerRequestError);
  assert.equal(timedOut.status, 504);
  assert.equal(timedOut.diagnostic.category, "timeout");
  assert.equal(timedOut.diagnostic.addressFamily, "IPv4+IPv6");
  assert.equal(timedOut.diagnostic.errorCode, "ETIMEDOUT");
  assert.equal(timedOut.diagnostic.url, "https://win-pc.tail1234.ts.net:8443/api/cluster/redeem");
  assert.doesNotMatch(timedOut.message, /^fetch failed$/i);
  assert.doesNotMatch(inspect(timedOut), /100\.72\.10\.11|fd7a:115c:a1e0::10|supersecret|TB-AAAAAA/);

  // Connection refused on dual-stack
  const refusedErr = new TypeError("fetch failed", {
    cause: new AggregateError([
      Object.assign(new Error("connect ECONNREFUSED 100.72.10.11:8443"), { code: "ECONNREFUSED", address: "100.72.10.11" }),
      Object.assign(new Error("connect ECONNREFUSED fd7a:115c:a1e0::10:8443"), { code: "ECONNREFUSED", address: "fd7a:115c:a1e0::10" }),
    ]),
  });
  const refused = formatPeerError(refusedErr, { url: winUrl, addresses: dualStack, purpose: "node-sync" });
  assert.equal(refused.diagnostic.category, "connection_refused");
  assert.equal(refused.diagnostic.addressFamily, "IPv4+IPv6");
  assert.equal(refused.diagnostic.errorCode, "ECONNREFUSED");
  assert.equal(refused.allConnectionRefused, true);
  assert.match(refused.message, /ECONNREFUSED/);
  assert.match(refused.message, /other Tailscale services/i);
  assert.doesNotMatch(inspect(refused), /100\.72\.10\.11|fd7a:115c:a1e0::10/);

  // TLS hostname mismatch
  const tlsErr = new TypeError("fetch failed", {
    cause: Object.assign(new Error("Hostname/IP does not match certificate's altnames"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }),
  });
  const tls = formatPeerError(tlsErr, { url: winUrl, addresses: [{ address: "100.72.10.11", family: 4 }] });
  assert.equal(tls.diagnostic.category, "tls");
  assert.equal(tls.diagnostic.errorCode, "ERR_TLS_CERT_ALTNAME_INVALID");
  assert.equal(tls.diagnostic.addressFamily, "IPv4");
  assert.match(tls.message, /TLS certificate hostname mismatch/);

  // Undici connect timeout
  const undiciTimeout = new TypeError("fetch failed", {
    cause: Object.assign(new Error("Connect Timeout Error (attempted address: 100.72.10.11:8443)"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
  });
  const ct = formatPeerError(undiciTimeout, { url: winUrl, addresses: dualStack });
  assert.equal(ct.diagnostic.category, "timeout");
  assert.equal(ct.diagnostic.errorCode, "UND_ERR_CONNECT_TIMEOUT");
  assert.doesNotMatch(inspect(ct), /100\.72\.10\.11/);

  // Generic bare "fetch failed" never escapes verbatim
  const bare = formatPeerError(new TypeError("fetch failed"), { url: winUrl, addresses: [{ address: "100.72.10.11", family: 4 }] });
  assert.doesNotMatch(bare.message, /^fetch failed$/i);
  assert.match(bare.message, /win-pc\.tail1234\.ts\.net:8443\/api\/cluster\/redeem/);
  assert.equal(bare.diagnostic.addressFamily, "IPv4");

  // Cloudflare Access 302 login redirect (live server)
  const server = createServer((req, res) => {
    if (req.url === "/cf-302") {
      res.writeHead(302, {
        location: "https://myteam.cloudflareaccess.com/cdn-cgi/access/login/win-pc?kid=secret-kid&redirect_url=https%3A%2F%2F100.72.10.11",
        "cf-ray": "9999999-FRA",
      }).end();
      return;
    }
    res.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const cfUrl = new URL(`http://win-pc.tail1234.ts.net:${address.port}/cf-302`);
  await assert.rejects(
    fetchPinnedPeer(cfUrl, {}, [{ address: "127.0.0.1", family: 4 }]),
    (err: unknown) => {
      assert.ok(err instanceof PeerRequestError);
      assert.equal(err.diagnostic.category, "cloudflare_access");
      assert.equal(err.diagnostic.cloudflareAccess, true);
      assert.equal(err.diagnostic.httpStatus, 302);
      assert.equal(err.diagnostic.redirectTarget, "https://myteam.cloudflareaccess.com");
      assert.match(err.message, /cannot follow redirects/i);
      assert.match(err.message, /Cloudflare Access/i);
      assert.doesNotMatch(err.message, /secret-kid|100\.72\.10\.11/);
      return true;
    },
  );

  // Cloudflare Access 403 block
  const cf403 = formatPeerHttpError({
    url: "https://win-pc.example.com/api/cluster/redeem",
    response: new Response("<html><title>Cloudflare Access</title></html>", {
      status: 403,
      headers: { "content-type": "text/html", "cf-ray": "abc123", "cf-mitigated": "challenge" },
    }),
    addresses: [{ address: "100.72.10.11", family: 4 }],
    bodyText: "<html><title>Cloudflare Access</title></html>",
  });
  assert.equal(cf403.diagnostic.category, "cloudflare_access");
  assert.equal(cf403.diagnostic.cloudflareAccess, true);
  assert.equal(cf403.diagnostic.httpStatus, 403);
  assert.match(cf403.message, /Cloudflare Access/);

  // DNS failure via resolvePeerAddresses
  await assert.rejects(
    resolvePeerAddresses(
      new URL("https://win-pc.tail1234.ts.net:8443/api/cluster/redeem"),
      {},
      async () => { throw Object.assign(new Error("getaddrinfo ENOTFOUND win-pc.tail1234.ts.net"), { code: "ENOTFOUND" }); },
    ),
    (err: unknown) => {
      assert.ok(err instanceof PeerRequestError);
      assert.equal(err.diagnostic.category, "dns");
      assert.equal(err.diagnostic.errorCode, "ENOTFOUND");
      assert.match(err.message, /DNS lookup failed/);
      return true;
    },
  );

  // Server error redaction (never echoes bearer token, join code, or private IP)
  const redacted = formatPeerHttpError({
    url: "https://100.72.10.11:8443/api/cluster/redeem",
    response: new Response(null, { status: 500 }),
    serverError: "Rejected Bearer top-secret-token for TB-111111-222222-333333 from 100.72.10.11, fd7a:115c:a1e0::10, [::ffff:a00:1], ?client_secret=mysecret",
    prefix: "Peer refused join",
  });
  assert.doesNotMatch(redacted.message, /top-secret-token|TB-111111|100\.72\.10\.11|fd7a:115c:a1e0::10|a00:1|mysecret/);
  assert.match(redacted.message, /<private-ipv4>/);
  assert.match(redacted.message, /<private-ipv6>/);

  // Hex-encoded IPv4-mapped IPv6 in URL is redacted too
  assert.equal(safeDiagnosticUrl("https://[::ffff:a00:1]:8443/api/cluster/redeem"), "https://<private-ipv6>:8443/api/cluster/redeem");
  assert.equal(safeDiagnosticUrl("https://[::ffff:6448:a0b]:8443/api/cluster/redeem"), "https://<private-ipv6>:8443/api/cluster/redeem");

  // DNS error mentioning "tls" in the hostname stays classified as DNS, not TLS
  const dnsTlsHost = formatPeerError(
    new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND tls.example.com"), { code: "ENOTFOUND" }) }),
    { url: "https://tls.example.com/api/cluster/redeem" },
  );
  assert.equal(dnsTlsHost.diagnostic.category, "dns");
  assert.equal(dnsTlsHost.diagnostic.errorCode, "ENOTFOUND");

  // ECONNRESET and EHOSTUNREACH get accurate hints (not "Nothing answered on that port")
  const reset = formatPeerError(
    new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) }),
    { url: winUrl, addresses: dualStack },
  );
  assert.equal(reset.diagnostic.category, "network");
  assert.equal(reset.diagnostic.errorCode, "ECONNRESET");
  assert.match(reset.diagnostic.hint ?? "", /closed the connection unexpectedly/i);
  assert.doesNotMatch(reset.diagnostic.hint ?? "", /Nothing answered on that port/i);

  const unreach = formatPeerError(
    new TypeError("fetch failed", { cause: Object.assign(new Error("network unreachable"), { code: "ENETUNREACH" }) }),
    { url: winUrl, addresses: dualStack },
  );
  assert.equal(unreach.diagnostic.category, "network");
  assert.equal(unreach.diagnostic.errorCode, "ENETUNREACH");
  assert.match(unreach.diagnostic.hint ?? "", /route is unreachable/i);
  assert.doesNotMatch(unreach.diagnostic.hint ?? "", /Nothing answered on that port/i);

  // ERR_SOCKET_CONNECTION_TIMEOUT classifies as timeout
  const sockTimeout = formatPeerError(
    new TypeError("fetch failed", { cause: Object.assign(new Error("connect timeout"), { code: "ERR_SOCKET_CONNECTION_TIMEOUT" }) }),
    { url: winUrl, addresses: dualStack },
  );
  assert.equal(sockTimeout.diagnostic.category, "timeout");
  assert.equal(sockTimeout.diagnostic.errorCode, "ERR_SOCKET_CONNECTION_TIMEOUT");

  // Upstream HTTP 401 maps to gateway 502 while preserving diagnostic.httpStatus = 401
  const upstream401 = formatPeerHttpError({
    url: "https://win-pc.tail1234.ts.net:8443/api/cluster/manifest",
    response: new Response(null, { status: 401 }),
    serverError: "x".repeat(400),
    prefix: "Peer manifest failed",
  });
  assert.equal(upstream401.status, 502);
  assert.equal(upstream401.diagnostic.httpStatus, 401);
  assert.ok(upstream401.message.length < 360, "long peer serverError is truncated");

  // Plain Cloudflare CDN 403 (without Access headers/body) and 200 prose mentioning Cloudflare Access are not misclassified
  const plainCf403 = formatPeerHttpError({
    url: "https://win-pc.example.com/api/cluster/redeem",
    response: new Response("<html><title>403 Forbidden</title><body>WAF rule</body></html>", {
      status: 403,
      headers: { "content-type": "text/html", "cf-ray": "abc123", server: "cloudflare" },
    }),
    bodyText: "<html><title>403 Forbidden</title><body>WAF rule</body></html>",
  });
  assert.equal(plainCf403.diagnostic.category, "http_status");
  assert.equal(plainCf403.diagnostic.cloudflareAccess, undefined);

  const prose200 = formatPeerHttpError({
    url: "https://win-pc.example.com/api/cluster/redeem",
    response: new Response("<html><p>Set up Cloudflare Access in docs</p></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    }),
    bodyText: "<html><p>Set up Cloudflare Access in docs</p></html>",
    invalidJson: true,
  });
  assert.equal(prose200.diagnostic.category, "invalid_response");
  assert.equal(prose200.diagnostic.cloudflareAccess, undefined);
});

test("pinned peer requests fall back from a hung IPv4 attempt to IPv6 after attemptTimeoutMs", { timeout: 5000 }, async (t) => {
  const server = createServer((req, res) => res.end(req.headers.host)).listen(0, "::1");
  try {
    await once(server, "listening");
  } catch (error) {
    if (!["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    return t.skip("IPv6 loopback is unavailable");
  }
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = new URL(`http://peer.test:${address.port}/health`);
  // 192.0.2.1 (RFC 5737 TEST-NET-1) drops SYNs on standard networks; after attemptTimeoutMs, Happy Eyeballs connects to ::1.
  const response = await fetchPinnedPeer(
    url,
    { signal: AbortSignal.timeout(4000) },
    [{ address: "192.0.2.1", family: 4 }, { address: "::1", family: 6 }],
    { attemptTimeoutMs: 300 },
  );
  assert.equal(await response.text(), url.host);
});
