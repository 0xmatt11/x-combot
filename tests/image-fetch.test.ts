import { describe, expect, it, vi } from "vitest";
import { fetchAdultImage, isBlockedAddress, isBlockedImageHost } from "../src/bot/image-fetch.js";

const lookup = async (hostname: string) => {
  if (hostname === "example.com") return ["203.0.113.10"];
  if (hostname === "cdn.example") return ["203.0.113.20"];
  return ["10.0.0.5"];
};

function jpeg(bytes: Uint8Array, init?: { status?: number; headers?: Record<string, string> }): Response {
  return new Response(Buffer.from(bytes), {
    status: init?.status ?? 200,
    headers: { "content-type": "image/jpeg", ...init?.headers },
  });
}

describe("image fetch destination checks", () => {
  it("blocks loopback, private, and link-local addresses", () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "192.168.1.9", "172.16.0.4", "169.254.1.1", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1"]) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
    expect(isBlockedAddress("203.0.113.10")).toBe(false);
    expect(isBlockedAddress("192.0.2.1")).toBe(false);
    expect(isBlockedImageHost("localhost")).toBe(true);
    expect(isBlockedImageHost("printer.local")).toBe(true);
    expect(isBlockedImageHost("2130706433")).toBe(true);
    expect(isBlockedImageHost("metadata.google.internal")).toBe(true);
    expect(isBlockedImageHost("example.com")).toBe(false);
  });

  it("does not fetch a private target or a redirect onto one", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const href = String(input);
      if (href.includes("example.com")) {
        return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/a.jpg" } });
      }
      return jpeg(Uint8Array.from([1, 2, 3]));
    }) as typeof fetch;
    expect(await fetchAdultImage("https://10.0.0.8/a.jpg", fetchImpl, { lookup })).toBeUndefined();
    expect(await fetchAdultImage("https://example.com/a.jpg", fetchImpl, { lookup })).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("follows a public redirect and stops reading a chunked body past the cap", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const href = String(input);
      if (href.includes("example.com")) {
        return new Response(null, { status: 302, headers: { location: "https://cdn.example/pic.jpg" } });
      }
      return jpeg(Uint8Array.from([9, 8, 7]));
    }) as typeof fetch;
    const image = await fetchAdultImage("https://example.com/start", fetchImpl, { lookup });
    expect(image?.bytes).toEqual(Uint8Array.from([9, 8, 7]));
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 8) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(1_000_000));
      },
    });
    const huge = vi.fn(async () => new Response(stream, { status: 200, headers: { "content-type": "image/jpeg" } })) as typeof fetch;
    expect(await fetchAdultImage("https://cdn.example/huge.jpg", huge, { lookup })).toBeUndefined();
    expect(pulled).toBeGreaterThan(1);
    expect(pulled).toBeLessThan(8);
  });
});
