export class ActivityTracker {
    sessionId = null;
    writerEpoch = 0;
    activeRuns = new Map();
    backgroundProcesses = new Set();
    bind(sessionId, writerEpoch) {
        if (this.sessionId && this.sessionId !== sessionId) {
            throw new Error(`Sandbox already bound to session ${this.sessionId}`);
        }
        if (writerEpoch < this.writerEpoch) {
            throw new StaleWriterError(`Stale writer epoch ${writerEpoch}; current authoritative epoch is ${this.writerEpoch}`);
        }
        this.sessionId = sessionId;
        this.writerEpoch = writerEpoch;
    }
    assertEpoch(sessionId, writerEpoch) {
        if (this.sessionId && this.sessionId !== sessionId) {
            throw new StaleWriterError(`Sandbox bound to session ${this.sessionId}, not ${sessionId}`);
        }
        if (writerEpoch < this.writerEpoch) {
            throw new StaleWriterError(`Stale writer epoch ${writerEpoch}; current authoritative epoch is ${this.writerEpoch}`);
        }
        this.sessionId = sessionId;
        this.writerEpoch = writerEpoch;
    }
    startRun(runId) {
        const controller = new AbortController();
        this.activeRuns.set(runId, controller);
        return controller;
    }
    finishRun(runId) {
        this.activeRuns.delete(runId);
    }
    interruptRun(runId) {
        const controller = this.activeRuns.get(runId);
        if (!controller)
            return false;
        controller.abort();
        return true;
    }
    trackBackgroundPid(pid) {
        this.backgroundProcesses.add(pid);
    }
    untrackBackgroundPid(pid) {
        this.backgroundProcesses.delete(pid);
    }
    getActivity() {
        const activeTurns = this.activeRuns.size;
        const bgCount = this.backgroundProcesses.size;
        const canRelease = activeTurns === 0 && bgCount === 0;
        return {
            activeTurns,
            backgroundProcesses: bgCount,
            canRelease,
            writerEpoch: this.writerEpoch,
            sessionId: this.sessionId,
            reason: canRelease
                ? undefined
                : `Active work in progress (${activeTurns} turns, ${bgCount} background processes)`,
        };
    }
}
export class StaleWriterError extends Error {
    statusCode = 409;
    constructor(message) {
        super(message);
        this.name = "StaleWriterError";
    }
}
//# sourceMappingURL=activity.js.map