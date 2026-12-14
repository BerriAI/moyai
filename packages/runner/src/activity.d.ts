import type { RunnerActivity } from "@moyai/shared";
export declare class ActivityTracker {
    private sessionId;
    private writerEpoch;
    private activeRuns;
    private backgroundProcesses;
    bind(sessionId: string, writerEpoch: number): void;
    assertEpoch(sessionId: string, writerEpoch: number): void;
    startRun(runId: string): AbortController;
    finishRun(runId: string): void;
    interruptRun(runId: string): boolean;
    trackBackgroundPid(pid: number): void;
    untrackBackgroundPid(pid: number): void;
    getActivity(): RunnerActivity;
}
export declare class StaleWriterError extends Error {
    readonly statusCode = 409;
    constructor(message: string);
}
//# sourceMappingURL=activity.d.ts.map