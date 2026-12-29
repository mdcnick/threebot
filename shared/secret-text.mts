// Recognizable secrets in free text, dropped before the text leaves the machine (a Bot archive, a
// catalog entry, or an external memory provider). High-confidence patterns only: this is not a
// guarantee that text has no secrets.

/**
 * A private key, whole. When its end was cut off, only the lines after the header that look like key
 * material go: text that merely mentions the header keeps everything after it.
 */
const PRIVATE_KEY = new RegExp(
  String.raw`-----BEGIN (?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY(?: BLOCK)?-----(?:` +
  String.raw`(?:(?!-----)[\s\S])*-----END (?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY(?: BLOCK)?-----|` +
  String.raw`(?:(?:\s|\\+[rn])+(?:[A-Za-z0-9+/=]{40,}|(?:Proc-Type|DEK-Info|Version|Comment):[^\r\n"\\]{0,200}|[A-Za-z0-9+/=]{8,}(?=[ \t]*(?:[\r\n"'${"`"}\\]|$))))+)`, "g");

/** Tokens known by their shape. */
const TOKENS = new RegExp([
  String.raw`\b(?:${[
    "sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}", "(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}", "whsec_[A-Za-z0-9+/]{20,}",
    "gh[pousr]_[A-Za-z0-9_]{20,}", "github_pat_[A-Za-z0-9_]{20,}", "glpat-[A-Za-z0-9_-]{20,}", "npm_[A-Za-z0-9]{36}", "hf_[A-Za-z0-9]{30,}",
    "(?:AKIA|ASIA)[A-Z0-9]{16}", "AIza[A-Za-z0-9_-]{35}", "xox[abprs]-[A-Za-z0-9-]{10,}", "xapp-[A-Za-z0-9-]{20,}", "ops_eyJ[A-Za-z0-9_-]{20,}", "tb_mcp_[a-f0-9]{32,}",
  ].join("|")})\b`,
  // The lookbehind lets only the start of a run begin a match; `\b` would try again after every dash.
  String.raw`(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`,
  String.raw`\b(?:Bearer|bearer|BEARER)\s+[A-Za-z0-9._~+\/=-]{20,}`,
].join("|"), "g");

/** `Authorization: Basic …`: the scheme stays. */
const BASIC = /(\bauthorization["']?\s*[:=]\s*["']?basic\s+)[A-Za-z0-9+/=_-]{6,}/gi;
/** The password in `scheme://user:password@host`: the rest of the address stays. An image digest (`name:tag@sha256:…`) isn't one. */
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]{1,30}:\/\/[^\s:/?#@"']{0,128}:)[^\s/?#@"']{1,256}(?=@(?!sha\d+:))/gi;

// `name: value` and its variants. Each rule keeps the name and the quotes, and a value it must not touch
// is refused by a lookahead, so what is inside that value is still scanned.
const NAME = String.raw`(?<![A-Za-z0-9])(?:password|passwd|pwd|passphrase|(?:client[_-]?)?secret|(?:api|access|private|secret|signing|encryption)[_-]?key|(?:access|auth|refresh|session|bearer|api|bot)[_-]?token)`;
/** After a name: its closing quote or emphasis, then `:` or `=` (`"name":`, `**Name:**`, `**Name**:`). */
const ASSIGN = String.raw`(?:\\?["'${"`"}]|\*\*|__)?\s*[:=](?:\*\*|__)?\s*`;
const OPEN = String.raw`\\?["'${"`"}“‘]?`;
/** Up to a space or a closing quote; an apostrophe or a backslash inside a word belongs to the value. */
const RUN = String.raw`(?:[^\s"'${"`"}“”‘’\\]|\\(?!["'${"`"}])|'(?=\w)){6,}`;
/** Where a whole value ends: a space, a quote, or a backtick that no more of the value follows. */
const END = String.raw`(?![^\s"'${"`"}]|${"`"}[^\s"']{0,256}\w)`;
/** After the name in `${TOKEN…}`: an error message (`:?`), or a default that is itself a reference. */
const FALLBACK = String.raw`(?::?\?|:?[-+]\$(?:\(|\{[A-Za-z_]\w*\}))`;
/** Right after a name: it isn't the one in `${PASSWORD:?…}`, which is being read there and not assigned. */
const NOT_READ = String.raw`(?<!\$\{\w{1,64}(?=${FALLBACK}))`;
/** Names where the secret lives instead of holding it: `$TOKEN`, `${TOKEN}`, `$(gh auth token)`, `process.env.TOKEN`. */
const REFERENCE = String.raw`(?:\$[A-Z_][A-Z0-9_]*${END}|\$\{[A-Za-z_]\w*(?:\}|${FALLBACK})|\$\(|\$?\{\{|process\.env\b|import\.meta\.env\b|os\.(?:environ|getenv)\b|\[REDACTED\]${END})`;
/** Has a digit, and isn't a call or an index (`parts[1]`): a random value rather than a word or code. */
const RANDOM = String.raw`(?=[^\s"${"`"}]{0,256}\d)(?![^\s"'${"`"}]{0,256}[(\[])`;

const ASSIGNED = [
  // A quoted value, spaces included. A phrase about passwords is a label ("password": "Your password").
  ...['"', "'", "`"].map((quote) => new RegExp(String.raw`(${NAME}${ASSIGN}${quote})(?!${REFERENCE}|(?=[^${quote}\r\n]{0,256}[ \t])[^${quote}\r\n]{0,256}\b(?:password|passphrase|secret|token|key)s?\b)(?:[^${quote}\\\r\n]|\\.){6,}(?=${quote})`, "gi")),
  new RegExp(String.raw`(${NAME}${ASSIGN}[“‘])(?!\[REDACTED\][”’])[^“”‘’\r\n]{6,}(?=[”’])`, "gi"),
  new RegExp(String.raw`(${NAME}${ASSIGN}${OPEN})(?!${REFERENCE})${RANDOM}${RUN}`, "gi"),
  // Environment variables, in capitals: DB_PASSWORD=…, DB_PASS=…. Code (`A_SECRET = compute()`) puts a space before `=`.
  new RegExp(String.raw`((?<=[A-Z0-9]_)(?:PASSWORD|PASSWD|PWD|PASS|PASSPHRASE|SECRET|(?:API|ACCESS|PRIVATE|SECRET|SIGNING|ENCRYPTION)_?KEY)${NOT_READ}["']?(?:=|:\s*|\s*=\s*(?=\\?["'${"`"}]))${OPEN})(?!${REFERENCE})${RUN}`, "g"),
  new RegExp(String.raw`((?<![A-Za-z0-9])TOKEN["']?\s*[:=]\s*${OPEN})(?!${REFERENCE})${RANDOM}${RUN}`, "g"),
  // `--password value`. Prose says "the --password option", so the value must look random.
  new RegExp(String.raw`(--(?:[a-z0-9]{1,32}-)?(?:password|passwd|pass|passphrase|secret|token|(?:api|access|secret)-key)[ \t]+${OPEN})(?!${REFERENCE})${RANDOM}${RUN}`, "gi"),
];
/** The plain rule's names in any case. Without the `i` flag, so that `$TOKEN` is a reference and the password `$ecretpass` isn't. */
const PLAIN_NAME = "(?:password|passwd|pwd|api[_-]?key|secret|access[_-]?token|auth[_-]?token|client[_-]?secret)".replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
/**
 * The plain rule, last: whatever the ones above left of `password: …` and `API_KEY=…` goes, up to a space or a quote.
 * A reference stays, but not `${NAME}` with more text joined on.
 */
const PLAIN = new RegExp(String.raw`\b(${PLAIN_NAME}${NOT_READ}["']?\s*[:=]\s*)(?![${"`"}“‘]\[REDACTED\][${"`"}”’](?![^\s"']))(["']?)` +
  String.raw`(?!(?!\$\{\w+\}[^\s"']{0,256}\w)${REFERENCE})[^\s"']{6,}\2`, "g");

export function redactSecrets(text: string): { text: string; redacted: boolean } {
  let redacted = false;
  const drop = (keep = "", after = "") => { redacted = true; return `${keep}[REDACTED]${after}`; };
  let cleaned = text.replace(PRIVATE_KEY, () => drop()).replace(TOKENS, () => drop());
  for (const rule of [BASIC, URL_PASSWORD, ...ASSIGNED]) cleaned = cleaned.replace(rule, (_match, name: string) => drop(name));
  cleaned = cleaned.replace(PLAIN, (_match, name: string, quote: string) => drop(name + quote, quote));
  return { text: cleaned, redacted };
}
