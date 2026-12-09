export type HealthStatus = "ready" | "pending" | "failed";

export function judgeHealth(input: {
  serviceActive: boolean;
  logExcerpt: string;
  heartbeatMs?: number;
  startedAtMs: number;
  nowMs: number;
  timeoutMs: number;
  requireStream: "auto" | "on" | "off";
}): { status: HealthStatus; reason: string } {
  const timedOut = input.nowMs - input.startedAtMs >= input.timeoutMs;
  const started = /Authenticated as /.test(input.logExcerpt);
  const connected = /Connected to GET \/2\/activity\/stream/.test(input.logExcerpt);
  const watching = /watching the Activity stream/.test(input.logExcerpt);
  const streamIntent =
    /Activity stream will use/.test(input.logExcerpt) ||
    /Activity push is on/.test(input.logExcerpt) ||
    watching;
  const streamKnownOff =
    input.requireStream === "off" ||
    (input.requireStream === "auto" && /Hang watchdog:/.test(input.logExcerpt) && !watching);
  const streamRequired = input.requireStream === "on" || (input.requireStream === "auto" && streamIntent);
  const heartbeat =
    typeof input.heartbeatMs === "number" &&
    Number.isFinite(input.heartbeatMs) &&
    input.heartbeatMs >= input.startedAtMs - 1000;

  if (!input.serviceActive || !started) {
    return timedOut
      ? { status: "failed", reason: "The service did not finish starting." }
      : { status: "pending", reason: "Waiting for the service to start." };
  }
  if (connected || streamKnownOff) {
    return { status: "ready", reason: "The new version is up." };
  }
  if (streamRequired) {
    return timedOut
      ? { status: "failed", reason: "The service started but the live stream did not connect." }
      : { status: "pending", reason: "Waiting for the live stream." };
  }
  if (heartbeat) return { status: "ready", reason: "The new version is up." };
  return timedOut
    ? { status: "failed", reason: "The service did not become healthy." }
    : { status: "pending", reason: "Waiting for a health signal." };
}
