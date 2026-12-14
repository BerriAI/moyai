import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
const execFileAsync = promisify(execFile);
/**
 * Patterns excluded from durable workspace bundles so short-lived credentials
 * and secrets are never persisted to object storage (per Moyai v2 spec).
 */
export const SECRET_EXCLUDE_PATTERNS = [
    ".env",
    ".env.*",
    "*.pem",
    "*.key",
    "*.p12",
    "*credentials*",
    "*secret*",
    ".git/credentials",
    ".netrc",
    ".npmrc",
    "node_modules",
];
export async function createWorkspaceBundle(workspaceDir, extraPaths = []) {
    await mkdir(workspaceDir, { recursive: true });
    const outPath = join(tmpdir(), `moyai-checkpoint-${randomUUID()}.tar.gz`);
    const excludeArgs = SECRET_EXCLUDE_PATTERNS.flatMap((p) => ["--exclude", p]);
    const targets = [".", ...extraPaths.filter((p) => p && !p.startsWith("/") && !p.includes(".."))];
    try {
        await execFileAsync("tar", [
            "-czf",
            outPath,
            ...excludeArgs,
            "--ignore-failed-read",
            "-C",
            workspaceDir,
            ...new Set(targets),
        ]);
        return await readFile(outPath);
    }
    finally {
        await rm(outPath, { force: true });
    }
}
export async function extractWorkspaceBundle(workspaceDir, bundle) {
    await mkdir(workspaceDir, { recursive: true });
    const inPath = join(tmpdir(), `moyai-restore-${randomUUID()}.tar.gz`);
    try {
        await writeFile(inPath, bundle);
        await execFileAsync("tar", ["-xzf", inPath, "-C", workspaceDir]);
    }
    finally {
        await rm(inPath, { force: true });
    }
}
export async function uploadBundle(url, data) {
    if (url.startsWith("file://")) {
        const filePath = new URL(url).pathname;
        await mkdir(join(filePath, ".."), { recursive: true });
        await writeFile(filePath, data);
        return;
    }
    const res = await fetch(url, {
        method: "PUT",
        headers: { "content-type": "application/gzip" },
        body: new Uint8Array(data),
    });
    if (!res.ok) {
        throw new Error(`Checkpoint upload failed (${res.status}): ${await res.text()}`);
    }
}
export async function downloadBundle(url) {
    if (url.startsWith("file://")) {
        return await readFile(new URL(url).pathname);
    }
    const res = await fetch(url);
    if (!res.ok) {
        throw new Error(`Checkpoint download failed (${res.status}): ${await res.text()}`);
    }
    return Buffer.from(await res.arrayBuffer());
}
//# sourceMappingURL=workspace.js.map