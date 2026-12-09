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

export function sessionPath(source, ctx = null) {
    const session = currentSession(source);
    if (typeof session?.workspacePath === "string" && session.workspacePath) {
        return session.workspacePath;
    }
    const id = resolveSessionId(session, ctx);
    if (!id) return null;
    const dir = join(copilotHome(), "session-state", id);
    return existsSync(dir) ? dir : null;
}

export function companionOptions(contextPath, source, extra = {}) {
    const { ctx = null, ...rest } = extra;
    const identity = sessionIdentity({
        sessionId: resolveSessionId(source, ctx),
        sessionPath: sessionPath(source, ctx),
    });
    return {
        contextPath,
        ...identity,
        ...rest,
    };
}
