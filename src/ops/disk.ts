import { statfsSync } from "node:fs";

export interface DiskUsage {
  freeBytes: number;
  totalBytes: number;
  usedPercent: number;
}

type StatFs = (path: string) => { blocks: number; bavail: number; bsize: number };

/** Free space for the account that runs the process (`bavail`, not the root reserve). */
export function diskUsage(target: string, stat: StatFs = statfsSync): DiskUsage | undefined {
  try {
    const stats = stat(target);
    const total = stats.blocks * stats.bsize;
    if (!Number.isFinite(total) || total <= 0) return undefined;
    const free = Math.max(0, stats.bavail * stats.bsize);
    const usedPercent = ((total - free) / total) * 100;
    return { freeBytes: free, totalBytes: total, usedPercent };
  } catch {
    return undefined;
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "n/a";
  const gib = bytes / (1024 * 1024 * 1024);
  if (gib >= 1) return `${gib.toFixed(1)} GB`;
  const mib = bytes / (1024 * 1024);
  return `${mib.toFixed(0)} MB`;
}
