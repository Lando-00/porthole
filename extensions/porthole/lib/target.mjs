import { existsSync } from "node:fs";
import { basename, join } from "node:path";

import { copilotHome } from "./config.mjs";
import { sessionIdentity } from "./ownership.mjs";

export function currentSession(source) {
    return typeof source === "function" ? source() : source || null;
}

export function resolveSessionId(source, ctx = null) {
    if (typeof ctx?.sessionId === "string" && ctx.sessionId) return ctx.sessionId;
    const session = currentSession(source);
    if (typeof session?.sessionId === "string" && session.sessionId) return session.sessionId;
    const dir = session?.workspacePath;
    if (typeof dir === "string" && dir) return basename(dir);
    return null;
}

export function hasSessionIdentityConflict(source, ctx = null) {
    const session = currentSession(source);
    const rawWorkspacePath =
        typeof session?.workspacePath === "string" && session.workspacePath
            ? session.workspacePath
            : null;
    const id = resolveSessionId(session, ctx);
    return Boolean(
        rawWorkspacePath &&
            id &&
            basename(rawWorkspacePath).toLowerCase() !== id.toLowerCase(),
    );
}

export function sessionPath(source, ctx = null) {
    const session = currentSession(source);
    if (hasSessionIdentityConflict(session, ctx)) return null;
    if (typeof session?.workspacePath === "string" && session.workspacePath) {
        return session.workspacePath;
    }
    const id = resolveSessionId(session, ctx);
    if (!id) return null;
    const dir = join(copilotHome(), "session-state", id);
    return existsSync(dir) ? dir : null;
}

export function sessionWithContext(source, ctx = null) {
    const session = currentSession(source);
    if (!session || hasSessionIdentityConflict(session, ctx)) return null;
    const id = resolveSessionId(session, ctx);
    if (!id || session.sessionId === id) return session;
    return Object.assign(Object.create(session), { sessionId: id });
}

export function companionOptions(contextPath, source, extra = {}) {
    const { ctx = null, ...rest } = extra;
    const session = currentSession(source);
    const rawWorkspacePath =
        typeof session?.workspacePath === "string" && session.workspacePath
            ? session.workspacePath
            : null;
    const identity = sessionIdentity({
        sessionId: resolveSessionId(session, ctx),
        sessionPath: rawWorkspacePath || sessionPath(session, ctx),
    });
    return {
        contextPath,
        ...identity,
        ...rest,
    };
}
