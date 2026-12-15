import os from "node:os";
import path from "node:path";

/**
 * Temp homes for tools the updater and the test command run.
 * These stay outside the checkout, including when HOME is the install directory.
 */
export function updaterToolDirs() {
  const base = path.join(os.tmpdir(), "x-combot-xdg");
  return {
    data: path.join(base, "data"),
    state: path.join(base, "state"),
    cache: path.join(base, "cache"),
    config: path.join(base, "config"),
  };
}

/**
 * Vitest 5 writes `.vitest-secret-token` to `$XDG_DATA_HOME/vitest`, or to
 * `$HOME/.local/share/vitest` when `XDG_DATA_HOME` is unset (`os.homedir()`).
 * The updater unit sets HOME to the install directory, so an unset variable
 * creates that file in the live checkout. Test runs always use these temp dirs.
 */
export function withUpdaterToolDirs(env) {
  const dirs = updaterToolDirs();
  return {
    ...env,
    XDG_DATA_HOME: dirs.data,
    XDG_STATE_HOME: dirs.state,
    XDG_CACHE_HOME: dirs.cache,
    XDG_CONFIG_HOME: dirs.config,
  };
}
