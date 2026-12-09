import { describe, expect, it, vi } from "vitest";
import {
  UNCAUGHT_EXCEPTION_EXIT_CODE,
  UNHANDLED_REJECTION_EXIT_CODE,
  handleFatalProcessError,
} from "../src/process-guards.js";

describe("process guards", () => {
  it("logs and exits with a distinct code", () => {
    const exit = vi.fn();
    const logError = vi.fn();
    handleFatalProcessError("unhandledRejection", new Error("boom"), {
      shuttingDown: false,
      exit,
      logError,
    });
    expect(exit).toHaveBeenCalledWith(UNHANDLED_REJECTION_EXIT_CODE);
    expect(String(logError.mock.calls[0]?.[0])).toContain("unhandledRejection: boom");

    exit.mockClear();
    handleFatalProcessError("uncaughtException", "plain", {
      shuttingDown: false,
      exit,
      logError,
    });
    expect(exit).toHaveBeenCalledWith(UNCAUGHT_EXCEPTION_EXIT_CODE);
  });

  it("does not exit again while shutting down", () => {
    const exit = vi.fn();
    handleFatalProcessError("uncaughtException", new Error("late"), {
      shuttingDown: true,
      exit,
      logError: () => undefined,
    });
    expect(exit).not.toHaveBeenCalled();
    expect(UNHANDLED_REJECTION_EXIT_CODE).not.toBe(75);
    expect(UNCAUGHT_EXCEPTION_EXIT_CODE).not.toBe(75);
  });
});
