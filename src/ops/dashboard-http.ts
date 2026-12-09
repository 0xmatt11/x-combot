import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { DASHBOARD_TOKEN_MIN } from "./config.js";

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

export function authorizeDashboard(header: string | undefined, token: string): boolean {
  if (!header || !token) return false;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  const presented = match?.[1];
  if (!presented) return false;
  const left = Buffer.from(presented);
  const right = Buffer.from(token);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export interface DashboardHttp {
  port: number;
  close(): Promise<void>;
}

/**
 * Local status page. Does not listen unless `token` is long enough.
 * Refuses any host that is not loopback, so a config typo cannot publish it.
 */
export function listenDashboard(options: {
  host: string;
  port: number;
  token: string | undefined;
  render: () => string;
}): Promise<DashboardHttp | undefined> {
  if (!options.token || options.token.length < DASHBOARD_TOKEN_MIN) return Promise.resolve(undefined);
  if (!isLoopbackHost(options.host)) {
    return Promise.reject(new Error("Status dashboard HTTP must bind to localhost"));
  }
  const host = options.host.trim().toLowerCase() === "localhost" ? "127.0.0.1" : options.host.trim();
  const token = options.token;
  const server = http.createServer((req, res) => {
    if (!authorizeDashboard(req.headers.authorization, token)) {
      res.writeHead(401, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end("Unauthorized\n");
      return;
    }
    const pathOnly = (req.url ?? "/").split("?")[0];
    if (req.method !== "GET" || (pathOnly !== "/" && pathOnly !== "/status")) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Not found\n");
      return;
    }
    res.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(options.render());
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : options.port;
      resolve({
        port,
        close: () =>
          new Promise((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
          }),
      });
    });
  });
}
