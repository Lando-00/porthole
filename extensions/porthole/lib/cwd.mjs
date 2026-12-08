// Live Copilot session working-directory resolution.
//
// A Copilot CLI session can `/cd` after the extension loads while the extension
// host's own `process.cwd()` stays pinned to its startup directory. Every
// invocation resolves the live directory fresh rather than caching at startup.

import { readFileSync, realpathSync } from "node:fs";
import { join, posix, win32 } from "node:path";

import { copilotHome } from "./config.mjs";
import { currentSession } from "./target.mjs";

const DEFAULT_RPC_TIMEOUT_MS = 500;
const WIN_ABS_PATTERN = /^[a-z]:[\\/]|^\\\\/i;
const UNC_PATH_PATTERN = /^\\\\/;

let watchedBySession = new WeakMap();

/**
 * Strips Windows verbatim prefixes (`\\?\`, `\\?\UNC\`, `//?/`, `//?/UNC/`),
 * normalizes separators, and removes redundant trailing slashes while keeping
 * drive, UNC, and POSIX roots intact.
 */
export function normalizeCwd(value) {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed) return null;

    let stripped = trimmed;
    const uncMatch = /^(?:\\\\\?\\|\/\/\?\/)UNC[\\/](.+)$/i.exec(stripped);
    if (uncMatch) {
        stripped = `\\\\${uncMatch[1]}`;
    } else {
        const driveMatch = /^(?:\\\\\?\\|\/\/\?\/)([a-z]:[\\/].*)$/i.exec(stripped);
        if (driveMatch) stripped = driveMatch[1];
    }

    const isWin =
        WIN_ABS_PATTERN.test(stripped) ||
        (!stripped.startsWith("/") && process.platform === "win32");
    const rules = isWin ? win32 : posix;

    const normalized = rules.normalize(stripped);
    const root = rules.parse(normalized).root;
    if (root && normalized === root) return normalized;

    const cleaned = normalized.replace(/[\\/]+$/, "");
    return cleaned || normalized;
}

/**
 * Resolves a local path to its canonical on-disk form when it exists, falling
 * back to `normalizeCwd` when it does not. Skips `realpathSync` on UNC paths
 * so unreachable network shares never stall synchronously on Windows.
 */
export function canonicalPath(value) {
    const normalized = normalizeCwd(value);
    if (!normalized) return null;
    if (UNC_PATH_PATTERN.test(normalized)) return normalized;
    try {
        return normalizeCwd(realpathSync.native(normalized)) || normalized;
    } catch {
        return normalized;
    }
}

function pathsEqual(a, b) {
    const caseInsensitive =
        process.platform === "win32" ||
        WIN_ABS_PATTERN.test(a) ||
        WIN_ABS_PATTERN.test(b);
    return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Compares two paths after normalization and canonicalization.
 * Case-insensitive on Windows paths, exact on POSIX paths.
 */
export function samePath(left, right) {
    const normA = normalizeCwd(left);
    const normB = normalizeCwd(right);
    if (!normA || !normB) return false;
    if (pathsEqual(normA, normB)) return true;

    const a = canonicalPath(normA);
    const b = canonicalPath(normB);
    if (!a || !b) return false;
    return pathsEqual(a, b);
}

function unquoteYamlScalar(raw) {
    const value = raw.trim();
    if (!value) return null;

    if (value.startsWith("'")) {
        const single = /^'((?:''|[^'])*)'(?:\s*(?:#.*)?)?$/.exec(value);
        if (single) return single[1].replace(/''/g, "'");
        return value.slice(1, value.endsWith("'") ? -1 : undefined).replace(/''/g, "'");
    }

    if (value.startsWith('"')) {
        const dbl = /^"((?:\\.|[^"\\])*)"(?:\s*(?:#.*)?)?$/.exec(value);
        if (dbl) {
            try {
                return JSON.parse(`"${dbl[1]}"`);
            } catch {
                return dbl[1];
            }
        }
        return value.slice(1, value.endsWith('"') ? -1 : undefined);
    }

    const unquoted = value.replace(/\s+#.*$/, "").trim();
    if (!unquoted || /^(?:null|~)$/i.test(unquoted)) return null;
    return unquoted;
}

/**
 * Reads `cwd` from `<sessionDir>/workspace.yaml` synchronously with zero caching.
 */
export function readWorkspaceCwdSync(sessionOrDir, ctx = null) {
    let dir = null;
    if (typeof sessionOrDir === "string") {
        dir = normalizeCwd(sessionOrDir);
    } else {
        const session = currentSession(sessionOrDir);
        dir =
            normalizeCwd(session?.workspacePath) ||
            (ctx?.sessionId ? join(copilotHome(), "session-state", ctx.sessionId) : null);
    }
    if (!dir) return null;

    let text;
    try {
        text = readFileSync(join(dir, "workspace.yaml"), "utf8");
    } catch {
        return null;
    }

    const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
    for (const line of lines) {
        if (/^\s*$/.test(line)) continue;
        const match = /^cwd\s*:\s*(.*)$/.exec(line);
        if (!match) continue;
        const parsed = unquoteYamlScalar(match[1]);
        return normalizeCwd(parsed);
    }
    return null;
}

function extractContextCwd(event) {
    return normalizeCwd(
        event?.data?.cwd ??
            event?.data?.workingDirectory ??
            event?.data?.context?.cwd ??
            event?.cwd ??
            event?.workingDirectory,
    );
}

/**
 * Subscribes to `session.context_changed` so live `/cd` updates are tracked per
 * session and optionally forwarded to `onChange`.
 */
export function watchSessionCwd(sessionSource, onChange = null) {
    const session = currentSession(sessionSource);
    if (!session || typeof session.on !== "function") return () => {};

    const previous = watchedBySession.get(session);
    if (previous) previous.unsubscribe();

    const entry = { cwd: null, unsubscribe: () => {} };

    const listener = (event) => {
        const cwd = extractContextCwd(event);
        if (!cwd) return;
        entry.cwd = cwd;
        if (typeof onChange === "function") {
            try {
                const res = onChange(cwd, event);
                if (res && typeof res.catch === "function") res.catch(() => {});
            } catch {
                // Keep watcher failures isolated from the session event loop.
            }
        }
    };

    const off = session.on("session.context_changed", listener);

    let disposed = false;
    const unsubscribe = () => {
        if (disposed) return;
        disposed = true;
        try {
            if (typeof off === "function") off();
            else if (typeof session.off === "function") {
                session.off("session.context_changed", listener);
            }
        } catch {
            // ignore
        }
        if (watchedBySession.get(session) === entry) {
            watchedBySession.delete(session);
        }
    };

    entry.unsubscribe = unsubscribe;
    watchedBySession.set(session, entry);
    return unsubscribe;
}

/**
 * Test helper to clear watched session state.
 */
export function resetWatchedSessionCwd(sessionSource = null) {
    if (sessionSource) {
        const session = currentSession(sessionSource);
        if (session) watchedBySession.get(session)?.unsubscribe();
        return;
    }
    watchedBySession = new WeakMap();
}

/**
 * Synchronous live working directory resolution (tiers 3-5):
 *   3. watched `session.context_changed`
 *   4. fresh `workspace.yaml` read
 *   5. `fallbackCwd` or `process.cwd()`
 */
export function resolveSessionCwdSync(sessionSource, options = {}) {
    const session = currentSession(sessionSource);
    const watched = session ? watchedBySession.get(session)?.cwd : null;
    if (watched) return watched;

    const fromWorkspace = readWorkspaceCwdSync(session, options.ctx ?? null);
    if (fromWorkspace) return fromWorkspace;

    return normalizeCwd(options.fallbackCwd ?? process.cwd()) || process.cwd();
}

async function callRpcWithTimeout(invoke, timeoutMs) {
    let timer = null;
    const pending = Promise.resolve().then(invoke);
    // Attach a no-op rejection handler so a rejection arriving after a timeout
    // never surfaces as an unhandledRejection.
    pending.catch(() => {});
    try {
        return await Promise.race([
            pending,
            new Promise((resolveTimeout) => {
                timer = setTimeout(() => resolveTimeout(null), timeoutMs);
                timer.unref?.();
            }),
        ]);
    } catch {
        return null;
    } finally {
        if (timer !== null) clearTimeout(timer);
    }
}

/**
 * Live working directory resolution (5-tier priority, zero startup caching):
 *   1. `session.rpc.metadata.snapshot()` -> `workingDirectory`
 *   2. `session.rpc.workspaces.getWorkspace()` -> `workspace.cwd`
 *   3. watched `session.context_changed`
 *   4. fresh `workspace.yaml` read
 *   5. `fallbackCwd` or `process.cwd()`
 */
export async function resolveSessionCwd(sessionSource, options = {}) {
    const session = currentSession(sessionSource);
    const timeoutMs =
        Number(options.rpcTimeoutMs) > 0 ? Number(options.rpcTimeoutMs) : DEFAULT_RPC_TIMEOUT_MS;

    if (typeof session?.rpc?.metadata?.snapshot === "function") {
        const result = await callRpcWithTimeout(() => session.rpc.metadata.snapshot(), timeoutMs);
        const fromSnapshot = normalizeCwd(result?.workingDirectory);
        if (fromSnapshot) return fromSnapshot;
    }

    if (typeof session?.rpc?.workspaces?.getWorkspace === "function") {
        const result = await callRpcWithTimeout(
            () => session.rpc.workspaces.getWorkspace(),
            timeoutMs,
        );
        const fromWorkspace = normalizeCwd(result?.workspace?.cwd);
        if (fromWorkspace) return fromWorkspace;
    }

    return resolveSessionCwdSync(session, options);
}
