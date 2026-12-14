import type { RunnerStreamEvent, RunnerTurnRequest } from "@moyai/shared";
export type ApprovalResolver = (decision: {
    approved: boolean;
    reason?: string;
}) => void;
/**
 * Runs a single harness turn inside the sandbox:
 * - Launches the configured ACP v1 harness adapter over stdio when available.
 * - Negotiates ACP capabilities (initialize -> session/new or session/load -> session/prompt).
 * - Bridges permission requests and streaming updates back to the control plane.
 * - Falls back to direct LiteLLM OpenAI-compatible streaming when the binary is absent
 *   (used for lightweight sandbox images & gateway-direct smoke tests).
 */
export declare class AcpBridge {
    private pendingApprovals;
    resolveApproval(approvalId: string, approved: boolean, reason?: string): boolean;
    runTurn(req: RunnerTurnRequest, workspaceDir: string, signal: AbortSignal, emit: (event: RunnerStreamEvent) => void): Promise<void>;
    private runAcpStdio;
    private runGatewayDirect;
}
//# sourceMappingURL=acp-bridge.d.ts.map