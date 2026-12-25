import { lookup as dnsLookup } from "node:dns/promises";
import https from "node:https";
import { containsBannedAgeTerm } from "./adult-filter.js";

const MAX_IMAGE_BYTES = 5_000_000;
const MAX_REDIRECTS = 5;
const ALLOWED_MIME = new Set(["image/jpeg", "image/jpg", "image/pjpeg", "image/png", "image/gif", "image/webp"]);

export interface FetchedImage {
  bytes: Uint8Array;
  mimeType: string;
}

export type HostLookup = (hostname: string) => Promise<readonly string[]>;

export async function defaultHostLookup(hostname: string): Promise<readonly string[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

export function isBlockedAddress(address: string): boolean {
  const raw = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = ipv4FromMapped(raw);
  if (mapped) return isBlockedIpv4(mapped);
  const v4 = parseIpv4(raw);
  if (v4) return isBlockedIpv4(v4);
  const v6 = expandIpv6(raw);
  if (!v6) return false;
  return isBlockedIpv6(v6);
}

function parseIpv4(ip: string): number[] | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return undefined;
    nums.push(value);
  }
  return nums;
}

function ipv4FromMapped(ip: string): number[] | undefined {
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (dotted) return parseIpv4(dotted[1]!);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (!hex) return undefined;
  const hi = Number.parseInt(hex[1]!, 16);
  const lo = Number.parseInt(hex[2]!, 16);
  if (!Number.isFinite(hi) || !Number.isFinite(lo)) return undefined;
  return [(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255];
}

function isBlockedIpv4(parts: readonly number[]): boolean {
  const a = parts[0] ?? 0;
  const b = parts[1] ?? 0;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function expandIpv6(ip: string): number[] | undefined {
  if (ip.includes(".")) return undefined;
  const halves = ip.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return undefined;
  const parts = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (parts.length !== 8) return undefined;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return undefined;
    nums.push(Number.parseInt(part, 16));
  }
  return nums;
}

function isBlockedIpv6(nums: readonly number[]): boolean {
  if (nums.every((n) => n === 0)) return true;
  if (nums.slice(0, 7).every((n) => n === 0) && nums[7] === 1) return true;
  const first = nums[0] ?? 0;
  if ((first & 0xffc0) === 0xfe80) return true;
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xff00) === 0xff00) return true;
  if (nums[0] === 0 && nums[1] === 0 && nums[2] === 0 && nums[3] === 0 && nums[4] === 0 && nums[5] === 0xffff) {
    return isBlockedIpv4([(nums[6]! >> 8) & 255, nums[6]! & 255, (nums[7]! >> 8) & 255, nums[7]! & 255]);
  }
  return false;
}

function decimalIpv4(hostname: string): number[] | undefined {
  if (!/^\d+$/.test(hostname)) return undefined;
  const value = Number(hostname);
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) return undefined;
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
}

/** Hostnames and address literals that must not be fetched. */
export function isBlockedImageHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host === "metadata.google.internal") return true;
  if (/^0x[0-9a-f]+$/i.test(host)) return true;
  if (/^\d{1,3}(\.\d{1,3}){1,2}$/.test(host)) return true;
  const decimal = decimalIpv4(host);
  if (decimal) return isBlockedIpv4(decimal);
  if (parseIpv4(host) || host.includes(":")) return isBlockedAddress(host);
  return false;
}

async function destinationAllowed(
  url: URL,
  lookup: HostLookup,
): Promise<{ ok: true; address?: string } | { ok: false }> {
  if (url.protocol !== "https:") return { ok: false };
  if (containsBannedAgeTerm(`${url.hostname}${url.pathname}`)) return { ok: false };
  if (isBlockedImageHost(url.hostname)) return { ok: false };
  const literal = url.hostname.replace(/^\[|\]$/g, "");
  if (parseIpv4(literal) || literal.includes(":")) {
    return isBlockedAddress(literal) ? { ok: false } : { ok: true, address: literal };
  }
  let addresses: readonly string[];
  try {
    addresses = await lookup(url.hostname);
  } catch {
    return { ok: false };
  }
  if (addresses.length === 0) return { ok: false };
  if (!addresses.every((address) => !isBlockedAddress(address))) return { ok: false };
  return { ok: true, address: addresses[0] };
}

/** Connect to the address that already passed the private-range check. */
function pinnedFetch(url: string, address: string, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = https.request(
      {
        protocol: "https:",
        hostname: address,
        servername: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers: {
          Host: target.host,
          Accept: "image/jpeg,image/png,image/gif,image/webp",
          "User-Agent": "x-combot/1.0 (adult image command)",
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (typeof value === "string") headers.set(key, value);
          else if (Array.isArray(value)) headers.set(key, value.join(", "));
        }
        const advertised = Number(res.headers["content-length"] ?? "");
        if (Number.isFinite(advertised) && advertised > MAX_IMAGE_BYTES) {
          res.resume();
          resolve(new Response(null, { status, headers }));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_IMAGE_BYTES) {
            res.destroy();
            req.destroy();
            resolve(new Response(null, { status: 413, headers }));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => {
          try {
            const bodyless = status === 204 || status === 205 || status === 304;
            resolve(
              new Response(bodyless ? null : Buffer.concat(chunks), {
                status,
                headers,
              }),
            );
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    const signal = init.signal;
    const onAbort = () => {
      req.destroy(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", reject);
    req.setTimeout(15_000, () => req.destroy(new Error("timeout")));
    req.end();
  });
}

async function readCapped(response: Response): Promise<Uint8Array | undefined> {
  const advertised = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(advertised) && advertised > MAX_IMAGE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) return undefined;
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      const value = step.value;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return undefined;
  }
  if (total === 0) return undefined;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Download a direct https image for classic-DM upload.
 * Returns undefined when the response is not a small public image.
 * Does not log the URL. Private, loopback, and link-local targets are refused,
 * including addresses discovered by DNS and targets named by redirects.
 */
export async function fetchAdultImage(
  url: string,
  fetchImpl: typeof fetch = fetch,
  options?: { lookup?: HostLookup },
): Promise<FetchedImage | undefined> {
  const lookup = options?.lookup ?? defaultHostLookup;
  let current: URL;
  try {
    current = new URL(url);
  } catch {
    return undefined;
  }

  let response: Response | undefined;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const allowed = await destinationAllowed(current, lookup);
    if (!allowed.ok) return undefined;
    const init: RequestInit = {
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
      headers: {
        Accept: "image/jpeg,image/png,image/gif,image/webp",
        "User-Agent": "x-combot/1.0 (adult image command)",
      },
    };
    try {
      response =
        fetchImpl === fetch && allowed.address
          ? await pinnedFetch(current.toString(), allowed.address, init)
          : await fetchImpl(current.toString(), init);
    } catch {
      return undefined;
    }
    if (response.status < 300 || response.status >= 400) break;
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location || hop === MAX_REDIRECTS) return undefined;
    try {
      current = new URL(location, current);
    } catch {
      return undefined;
    }
    response = undefined;
  }
  if (!response || !response.ok) return undefined;
  const mime = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!ALLOWED_MIME.has(mime)) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const bytes = await readCapped(response);
  if (!bytes) return undefined;
  return { bytes, mimeType: mime === "image/jpg" || mime === "image/pjpeg" ? "image/jpeg" : mime };
}
