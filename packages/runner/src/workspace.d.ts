/**
 * Patterns excluded from durable workspace bundles so short-lived credentials
 * and secrets are never persisted to object storage (per Moyai v2 spec).
 */
export declare const SECRET_EXCLUDE_PATTERNS: string[];
export declare function createWorkspaceBundle(workspaceDir: string, extraPaths?: string[]): Promise<Buffer>;
export declare function extractWorkspaceBundle(workspaceDir: string, bundle: Buffer): Promise<void>;
export declare function uploadBundle(url: string, data: Buffer): Promise<void>;
export declare function downloadBundle(url: string): Promise<Buffer>;
//# sourceMappingURL=workspace.d.ts.map