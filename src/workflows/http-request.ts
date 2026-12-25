import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { networkInterfaces } from "node:os";

/** The most of a response Hub reads and keeps. */
export const MAX_RESPONSE_BYTES = 64 * 1024;

export interface OutboundRequest {
  method: string;
  url: URL;
  headers: Readonly<Record<string, string>>;
  body?: string | undefined;
  signal: AbortSignal;
  /** Replaces MAX_RESPONSE_BYTES for a request whose answer is read whole. */
  maxResponseBytes?: number | undefined;
}

export interface OutboundResponse {
  status: number;
  contentType: string;
  body: string;
  truncated: boolean;
}

export type SendRequest = (request: OutboundRequest) => Promise<OutboundResponse>;

/** A request Hub refused to send. The message names no header, query or body. */
export class OutboundRequestRefused extends Error {}

const BLOCKED_V4 = new BlockList();
for (const [address, prefix] of [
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
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  BLOCKED_V4.addSubnet(address, prefix, "ipv4");
}

// IPv6 is allowed only inside global unicast, which leaves out loopback, link-local, unique-local,
// mapped IPv4 and NAT64. The tunnels and documentation ranges inside it are refused too.
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
const BLOCKED_V6 = new BlockList();
BLOCKED_V6.addSubnet("2001::", 32, "ipv6");
BLOCKED_V6.addSubnet("2001:db8::", 32, "ipv6");
BLOCKED_V6.addSubnet("2002::", 16, "ipv6");

/** Whether an address is on the public internet and is not one of this host's own. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  if (family === 4) {
    if (BLOCKED_V4.check(address, "ipv4")) return false;
  } else if (!GLOBAL_V6.check(address, "ipv6") || BLOCKED_V6.check(address, "ipv6")) {
    return false;
  }
  return !ownAddresses().check(address, family === 4 ? "ipv4" : "ipv6");
}

function ownAddresses(): BlockList {
  const own = new BlockList();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      own.addAddress(entry.address, entry.family === "IPv4" ? "ipv4" : "ipv6");
    }
  }
  return own;
}

/** Every address a name has. */
export type Lookup = (
  hostname: string,
  options: LookupOptions & { all: true },
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

export type Request = (
  url: URL,
  options: RequestOptions,
  callback: (response: IncomingMessage) => void,
) => ClientRequest;

export interface SenderOptions {
  isAllowedAddress?: (address: string) => boolean;
  /** Replaces DNS and the transport in tests. */
  lookup?: Lookup;
  request?: Request;
}

/**
 * Sends one HTTPS request to a public address. The address is checked as the socket resolves it,
 * so a name cannot resolve to one address for the check and another for the connection. Redirects
 * are not followed: a 3xx response is returned as it is.
 */
export function createRequestSender(options: SenderOptions = {}): SendRequest {
  const allowed = options.isAllowedAddress ?? isPublicAddress;
  const lookup = guardedLookup(options.lookup ?? dnsLookup, allowed);
  const send: Request = options.request ?? httpsRequest;
  return (outbound) =>
    new Promise((resolve, reject) => {
      const { url } = outbound;
      if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
        reject(new OutboundRequestRefused("only https URLs without credentials are allowed"));
        return;
      }
      // An address written in the URL is connected to without a lookup, so check it here.
      const host = url.hostname.replace(/^\[|\]$/gu, "");
      if (isIP(host) !== 0 && !allowed(host)) {
        reject(new OutboundRequestRefused(`${url.host} is not a public address`));
        return;
      }
      const requestOptions: RequestOptions = {
        method: outbound.method,
        headers: requestHeaders(outbound),
        signal: outbound.signal,
        // A pooled socket would skip the lookup, so each request opens its own.
        agent: false,
        lookup,
      };
      const clientRequest = send(url, requestOptions, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const limit = outbound.maxResponseBytes ?? MAX_RESPONSE_BYTES;
        const finish = (truncated: boolean) => {
          resolve({
            status: response.statusCode ?? 0,
            contentType: response.headers["content-type"] ?? "",
            body: Buffer.concat(chunks).subarray(0, limit).toString("utf8"),
            truncated,
          });
        };
        response.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size <= limit) return;
          finish(true);
          clientRequest.destroy();
        });
        response.on("end", () => finish(false));
        response.on("error", reject);
      });
      clientRequest.on("error", reject);
      clientRequest.end(outbound.body);
    });
}

function requestHeaders(outbound: OutboundRequest): Record<string, string> {
  const headers: Record<string, string> = {
    "user-agent": "paseo-hub",
    ...outbound.headers,
  };
  if (outbound.body !== undefined) {
    headers["content-length"] = String(Buffer.byteLength(outbound.body));
  }
  return headers;
}

function guardedLookup(lookup: Lookup, allowed: (address: string) => boolean): LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error !== null) {
        callback(error, "", 0);
        return;
      }
      const [first] = addresses;
      if (first === undefined || !addresses.every(({ address }) => allowed(address))) {
        callback(new OutboundRequestRefused(`${hostname} is not a public address`), "", 0);
        return;
      }
      if (options.all === true) callback(null, addresses);
      else callback(null, first.address, first.family);
    });
  };
}
