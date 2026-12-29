/** Direct HTTPS reads for opt-in, operator-trusted public download hosts. */
import dns from "node:dns";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { isMediaType } from "./blobs.js";
import { AutofileError, type Autofile } from "./index.js";

const maxBytes = 64 * 1024 * 1024;
// Use IPv4 only: no IPv6 scope IDs, translation prefixes or mapped addresses.
const nonPublic = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["168.63.129.16", 32], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) nonPublic.addSubnet(address, prefix);

// Validate the address used by the socket, not a separate preflight lookup.
const publicLookup: LookupFunction = (name, _, callback) => {
  dns.lookup(name, { family: 4 }, (error, address) => {
    if (error || isIP(address) !== 4 || nonPublic.check(address)) {
      callback(new Error("No public download address"), "", 4);
    } else callback(null, address, 4);
  });
};

function request(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    https.get(url, {
      agent: false, family: 4, lookup: publicLookup, signal, rejectUnauthorized: true,
      headers: { "Accept-Encoding": "identity" },
    }, resolve).once("error", reject);
  });
}

function refuse(message: string): never { throw new AutofileError([{ message }]); }

export async function uploadRemote(store: Autofile, source: string, mediaType?: string): Promise<{ uri: string }> {
  const hosts = (process.env.AUTOFILE_UPLOAD_HOSTS ?? "").split(",").map(h => h.trim().toLowerCase());
  const signal = AbortSignal.timeout(120_000);
  try {
    let url = new URL(source);
    for (let redirects = 0; ; redirects++) {
      if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash ||
          !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(url.hostname) || isIP(url.hostname) ||
          !hosts.some(h => url.hostname === h || (h.startsWith("*.") && url.hostname.endsWith(h.slice(1))))) {
        refuse("URL must use a trusted HTTPS download host on port 443 without credentials or fragment");
      }
      const response = await request(url, signal);
      try {
        if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
          if (redirects >= 3 || !response.headers.location) refuse("invalid download redirect");
          url = new URL(response.headers.location, url);
          continue;
        }
        if (response.statusCode !== 200 || (response.headers["content-encoding"] ?? "identity") !== "identity") {
          refuse("expected an unencoded, complete download response");
        }
        if (Number(response.headers["content-length"]) > maxBytes) refuse("URL upload exceeds 64 MiB");
        async function* chunks() {
          let total = 0;
          for await (const chunk of response) {
            total += chunk.length;
            if (total > maxBytes) refuse("URL upload exceeds 64 MiB");
            yield chunk as Buffer;
          }
          if (!response.complete) refuse("incomplete URL upload");
        }
        const type = response.headers["content-type"]?.split(";", 1)[0].trim();
        return { uri: await store.blobs.putStream(chunks(), mediaType ?? (isMediaType(type) ? type : "application/octet-stream")) };
      } finally { response.destroy(); }
    }
  } catch (error) {
    // URL parsing, DNS, TLS and HTTP errors must not disclose signed links.
    if (error instanceof AutofileError) throw error;
    return refuse("URL upload failed");
  }
}
