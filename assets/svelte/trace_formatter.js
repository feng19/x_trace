// Frontend formatter backed by the Popcorn WASM runtime.
//
// The `x_trace_fe_formater` project (Popcorn 1.0.1) decodes a base64-encoded Erlang term
// (`trace_info`) and pretty-prints it as Elixir code fully in the browser, so the
// term never needs to round-trip through LiveView. This module is the x_trace
// counterpart of `XTrace.Formatter` but on the client, using the service API that
// the pre-built WASM app exposes (a GenServer registered as `:main`):
//
//   * `["format", type, trace_info]`      -> `format_details/2`
//   * `["format_recall_cli", trace_info]` -> `format_recall_cli/1`
//
// The runtime artifacts are served from `/popcorn/` (the self-contained JS bridge
// plus the emulator) and `/otp/` (the BEAM boot + app tarballs). They are copied
// into `priv/static` by `assets/build.js` from the tracked `priv/popcorn_runtime`
// source dir.
//
// Loading the bridge through a runtime `import()` of a computed URL keeps esbuild
// from bundling it (it is a static asset, and the WASM worker/otp assets are
// resolved at runtime anyway).

const POPCORN_BRIDGE_URL = "/popcorn/index.mjs";
const POPCORN_WORKER_URL = "/popcorn/worker.mjs";
const POPCORN_OTP_ROOT = "/otp/";
const CALL_TIMEOUT_MS = 10_000;

// The WASM VM boots with a single scheduler (`schedulers({ base: 1, ... })`), so
// firing many `genserver.call`s at once (e.g. a 50-item "expand all" batch) can
// blow past a WASM table and abort the VM with a `RuntimeError: table index is
// out of bounds`. Serialize calls so the VM formats one term at a time.
const MAX_ACTIVE_CALLS = 1;
let activeCalls = 0;
const callWaiters = [];

async function acquireSlot() {
  if (activeCalls < MAX_ACTIVE_CALLS) {
    activeCalls += 1;
    return;
  }
  await new Promise((resolve) => callWaiters.push(resolve));
  activeCalls += 1;
}

function releaseSlot() {
  activeCalls -= 1;
  const next = callWaiters.shift();
  if (next) next();
}

// A crashed WASM VM cannot be reused, so we drop the instance and re-boot it on a
// later request. Re-booting is expensive (it re-fetches the OTP tarballs), and a
// crash often repeats on the same oversized term, so throttle re-boots to one per
// window. While the window is active callers fall back to the server formatter.
const REINIT_COOLDOWN_MS = 3_000;
let popcornInstance = null;
let popcornInitPromise = null;
let lastCrashAt = 0;

// Detect a VM we can no longer use. `vm:exited` / `bridge:not-started` /
// `bridge:unserializable` mean the bridge or VM is genuinely unusable. A single
// call timeout is NOT treated as a crash (it can just be a slow term), so a slow
// term doesn't reset the VM and push the rest of an expand-all to the server —
// only repeated consecutive timeouts do (see `call`), which is when the worker is
// actually wedged after a WASM trap.
const TIMEOUT_CRASH_THRESHOLD = 2;
let consecutiveTimeouts = 0;

function isVmGone(err) {
  return (
    Boolean(err) &&
    (err.t === "vm:exited" ||
      err.t === "bridge:not-started" ||
      err.t === "bridge:unserializable")
  );
}

function markCrashed() {
  lastCrashAt = Date.now();
  popcornInstance = null;
  popcornInitPromise = null;
}

function canReboot() {
  return Date.now() - lastCrashAt >= REINIT_COOLDOWN_MS;
}

async function loadPopcorn() {
  if (popcornInstance) return popcornInstance;

  if (!canReboot()) {
    // Too soon after a crash to re-boot the VM — let the caller use the server
    // formatter this round.
    throw new Error("popcorn VM recently exited; retrying after cooldown");
  }

  if (!popcornInitPromise) {
    popcornInitPromise = (async () => {
      // Computed specifier so esbuild does not try to resolve it at build time.
      const bridgePath = POPCORN_BRIDGE_URL;
      const mod = await import(bridgePath);
      // Popcorn 1.0: `init` resolves to the instance and rejects on failure.
      popcornInstance = await mod.Popcorn.init({
        workerUrl: POPCORN_WORKER_URL,
        beam: { otpAssetsRoot: POPCORN_OTP_ROOT },
        onStdout: (text) => console.debug("[popcorn vm]", text),
        onStderr: (text) => console.warn("[popcorn vm]", text),
        // Fired when the VM aborts/exits (e.g. the WASM table overflow) or when
        // it fails to boot. If the VM had already booted, drop it so the next
        // request re-boots it; boot failures are throttled the same way.
        onError: (payload) => {
          if (popcornInstance) markCrashed();
        },
      });
      return popcornInstance;
    })();
    // Boot failure (e.g. no SharedArrayBuffer/WASM) is persistent rather than a
    // one-off crash, so throttle retries and let the caller fall back meanwhile.
    popcornInitPromise = popcornInitPromise.catch((err) => {
      markCrashed();
      throw err;
    });
  }
  return popcornInitPromise;
}

async function call(method, args) {
  const popcorn = await loadPopcorn();
  await acquireSlot();
  try {
    const result = await popcorn.tryCall("main", [method, ...args], {
      timeoutMs: CALL_TIMEOUT_MS,
    });
    if (!result.ok) {
      const err = result.error;
      if (err?.t === "timeout") {
        // A single timeout could just be a slow term; only a repeated timeout
        // means the worker is wedged after a WASM trap. Drop & re-boot then.
        consecutiveTimeouts += 1;
        if (consecutiveTimeouts >= TIMEOUT_CRASH_THRESHOLD) markCrashed();
      } else if (isVmGone(err)) {
        markCrashed();
      }
      throw err;
    }
    if (result.data && result.data.error) throw new Error(result.data.error);
    // A successful reply proves the VM is responsive; reset the timeout streak.
    consecutiveTimeouts = 0;
    return result.data ? result.data.code : undefined;
  } finally {
    releaseSlot();
  }
}

/**
 * Pretty-print a base64 trace_info for a given trace type (e.g. "call", "send").
 * Rejects if the WASM runtime is unavailable so the caller can fall back.
 */
export function formatDetails(type, traceInfo) {
  return call("format", [type, traceInfo]);
}

/**
 * Render a compact recall of a call (`Module.fun/arity` or `Module.fun(args)`).
 */
export function formatRecallCli(traceInfo) {
  return call("format_recall_cli", [traceInfo]);
}
