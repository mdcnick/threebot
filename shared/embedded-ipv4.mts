// The IPv4 address inside an IPv6 one, for the settings check (which also runs in the browser) and the
// gateway's socket guard, so both judge an address the same way.

/** The 8 groups of an IPv6 address as `URL` spells it, with `::` written out. Null when it isn't one. */
function hextets(address: string): number[] | null {
  if (!/^[0-9a-f:]*:[0-9a-f:]*$/.test(address)) return null;
  const [head = [], tail] = address.split("::").map((side) => side ? side.split(":").map((group) => parseInt(group, 16)) : []);
  const groups = tail ? [...head, ...Array<number>(Math.max(0, 8 - head.length - tail.length)).fill(0), ...tail] : head;
  return groups.length === 8 ? groups : null;
}

/**
 * The IPv4 address an IPv6 address stands for: mapped (`::ffff:a9fe:a9fe`), compatible (`::a9fe:a9fe`),
 * NAT64 (`64:ff9b::/96`) or 6to4 (`2002::/16`). Read from the written-out groups, because a zero half of
 * the IPv4 address disappears into `::` (`2002:a9fe::1` is 169.254.0.0). Takes the spelling `URL` gives,
 * without brackets; null for any other address, `::` and `::1` included.
 *
 * `mapped` is another spelling of the IPv4 address itself. The others are routes to it, which only ever
 * lead to a public one.
 */
export function embeddedIpv4(address: string): { address: string; mapped: boolean } | null {
  const groups = hextets(address);
  if (!groups) return null;
  const prefix = groups.slice(0, 6).map((group) => group.toString(16)).join(":");
  const mapped = prefix === "0:0:0:0:0:ffff";
  const compatible = prefix === "0:0:0:0:0:0" && (groups[6]! > 0 || groups[7]! > 1);
  const sixToFour = groups[0] === 0x2002;
  if (!mapped && !compatible && !sixToFour && prefix !== "64:ff9b:0:0:0:0") return null;
  const [high, low] = sixToFour ? [groups[1]!, groups[2]!] : [groups[6]!, groups[7]!];
  return { address: [high >> 8, high & 255, low >> 8, low & 255].join("."), mapped };
}
