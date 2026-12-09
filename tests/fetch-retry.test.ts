import { describe, expect, it, vi } from "vitest";
import {
  API_FETCH_ATTEMPTS,
  fetchWithTransientRetry,
  isTransientHttpStatus,
  retryBackoffMs,
} from "../src/x/fetch-retry.js";

describe("fetchWithTransientRetry", () => {
  it("retries a 503 and then returns the success", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls < 3) return new Response("unavailable", { status: 503 });
      return new Response("ok", { status: 200 });
    });
    const response = await fetchWithTransientRetry(
      "https://example.com/2/chat",
      { method: "GET" },
      {
        fetchImpl,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        random: () => 0.5,
      },
    );
    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleeps.length).toBe(2);
    expect(isTransientHttpStatus(503)).toBe(true);
    expect(isTransientHttpStatus(429)).toBe(false);
    expect(isTransientHttpStatus(401)).toBe(false);
  });

  it("does not retry 401 or 429", async () => {
    const fetchImpl = vi.fn(async () => new Response("no", { status: 429 }));
    const response = await fetchWithTransientRetry("https://example.com/x", {}, { fetchImpl });
    expect(response.status).toBe(429);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries a timeout on GET and not on POST", async () => {
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const getFetch = vi.fn(async () => {
      throw timeout;
    });
    await expect(
      fetchWithTransientRetry(
        "https://example.com/x",
        { method: "GET" },
        { fetchImpl: getFetch, attempts: 2, sleep: async () => undefined },
      ),
    ).rejects.toThrow(/timed out/);
    expect(getFetch).toHaveBeenCalledTimes(2);

    const postFetch = vi.fn(async () => {
      throw timeout;
    });
    await expect(
      fetchWithTransientRetry(
        "https://example.com/oauth",
        { method: "POST" },
        { fetchImpl: postFetch, attempts: API_FETCH_ATTEMPTS, sleep: async () => undefined },
      ),
    ).rejects.toThrow(/timed out/);
    expect(postFetch).toHaveBeenCalledTimes(1);
  });

  it("retries a POST when the server answers 503", async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response("down", { status: 503 });
      return new Response("{}", { status: 200 });
    });
    const response = await fetchWithTransientRetry(
      "https://example.com/oauth",
      { method: "POST" },
      { fetchImpl, sleep: async () => undefined, random: () => 0.5 },
    );
    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("spreads backoff with jitter", () => {
    expect(retryBackoffMs(1, () => 0.5)).toBe(200);
    expect(retryBackoffMs(2, () => 0)).toBe(320);
    expect(retryBackoffMs(2, () => 1)).toBe(480);
  });
});
