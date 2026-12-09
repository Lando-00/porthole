import { existsSync } from "node:fs";
import { join } from "node:path";

import { copilotHome } from "./config.mjs";
import { sessionIdentity } from "./ownership.mjs";

export function currentSession(source) {
    return typeof source === "function" ? source() : source || null;
}

export function sessionId(source, ctx = null) {
    if (typeof ctx?.sessionId === "string" && ctx.sessionId) return ctx.sessionId;
    const session = currentSession(source);
    return typeof session?.sessionId === "string" && session.sessionId
        ? session.sessionId
        : null;
}

export function sessionPath(source, ctx = null) {
    const session = currentSession(source);
    if (typeof session?.workspacePath === "string" && session.workspacePath) {
        return session.workspacePath;
    }
    const id = sessionId(session, ctx);
    if (!id) return null;
    const dir = join(copilotHome(), "session-state", id);
    return existsSync(dir) ? dir : null;
}

export function companionOptions(contextPath, source, extra = {}) {
    const identity = sessionIdentity({
        sessionId: sessionId(source),
        sessionPath: sessionPath(source),
    });
    return {
        contextPath,
        ...identity,
        ...extra,
    };
}
