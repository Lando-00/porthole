// Reading the editor's Problems panel from the CLI.
//
// The agent otherwise has to infer compile and lint errors from the source,
// which means guessing at exactly the thing the language server already knows.
// This asks it.

import { callCompanion, explain } from "./companion.mjs";
import { resolveSessionCwd } from "./cwd.mjs";
import { bindToolSubset, loadManifest } from "./manifest.mjs";
import { companionOptions } from "./target.mjs";
import { withDeliveryNotes } from "./delivery-notes.mjs";

const SEVERITIES = ["error", "warning", "info", "hint"];

function shorten(file, root) {
    if (!root) return file;
    const lower = String(file).toLowerCase();
    return lower.startsWith(root.toLowerCase()) ? file.slice(root.length).replace(/^[\\/]/, "") : file;
}

/**
 * Formats the diagnostics for the model.
 *
 * Grouped by file with a leading summary, because the counts alone often
 * answer the question ("is it clean yet?") without reading any of the detail.
 */
function format(result, root) {
    const { files, counts, truncated, annotations, scanned } = result;

    const total = SEVERITIES.reduce((sum, s) => sum + (counts[s] || 0), 0);
    if (total === 0) {
        const note = annotations
            ? ` (${annotations} porthole annotation(s) are on screen but are not problems)`
            : "";
        return `No problems reported in ${scanned} file(s)${note}.`;
    }

    const summary = SEVERITIES.filter((s) => counts[s]).map((s) => `${counts[s]} ${s}`).join(", ");
    const lines = [`${summary} across ${files.length} file(s):`, ""];

    for (const entry of files) {
        lines.push(shorten(entry.file, root));
        for (const d of entry.diagnostics) {
            const where = d.startLine === d.endLine ? `${d.startLine}` : `${d.startLine}-${d.endLine}`;
            const tag = d.source ? ` [${d.source}${d.code ? ` ${d.code}` : ""}]` : "";
            lines.push(`  ${d.severity.padEnd(7)} line ${where}${tag}  ${d.message}`);
        }
        lines.push("");
    }

    if (truncated) lines.push("(truncated - raise `limit` to see more)");
    return lines.join("\n").trim();
}

export async function problems(args = {}, sessionSource = null, ctx = null) {
    const root = await resolveSessionCwd(sessionSource, { ctx });
    const result = await callCompanion(
        "diagnostics",
        {
            scope: args.scope || "open",
            file: args.file,
            severities: Array.isArray(args.severities) ? args.severities : undefined,
            limit: args.limit,
        },
        companionOptions(root, sessionSource, { ctx }),
    );

    if (!result.ok) return withDeliveryNotes(result, `porthole: ${explain(result)}`);
    return withDeliveryNotes(result, format(result.result, root));
}

export function toolHandlers(getSession = null) {
    return {
        porthole_problems: async (args, invocation) =>
            problems(args, getSession, invocation ?? null),
    };
}

export function tools(getSession = null) {
    return bindToolSubset(loadManifest(), toolHandlers(getSession));
}
