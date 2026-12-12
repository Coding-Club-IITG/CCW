import { BlockList, isIP } from "node:net";

const reserved = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  reserved.addSubnet(network, bits);

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
reserved.addSubnet("2001::", 23, "ipv6");
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");
reserved.addSubnet("3fff::", 20, "ipv6");

export function publicAddress(ip: string) {
  if (isIP(ip) === 4) return !reserved.check(ip);
  return (
    isIP(ip) === 6 && globalV6.check(ip, "ipv6") && !reserved.check(ip, "ipv6")
  );
}

export function publicWebsite(input: string) {
  if (!/^https?:\/\//i.test(input) || /[\s\\]/.test(input)) return false;
  const url = URL.parse(input);
  if (!url || url.username || url.password || url.port) return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(host)) return publicAddress(host);
  return (
    host.includes(".") &&
    !/\.(localhost|local|internal)$/.test(host) &&
    host.length <= 253 &&
    host
      .split(".")
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}
