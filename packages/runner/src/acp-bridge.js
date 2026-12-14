import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { PROTOCOL_VERSION, AGENT_METHODS, CLIENT_METHODS } from "@agentclientprotocol/sdk";
/**
 * Runs a single harness turn inside the sandbox:
 * - Launches the configured ACP v1 harness adapter over stdio when available.
 * - Negotiates ACP capabilities (initialize -> session/new or session/load -> session/prompt).
 * - Bridges permission requests and streaming updates back to the control plane.
 * - Falls back to direct LiteLLM OpenAI-compatible streaming when the binary is absent
 *   (used for lightweight sandbox images & gateway-direct smoke tests).
 */
export class AcpBridge {
    pendingApprovals = new Map();
    resolveApproval(approvalId, approved, reason) {
        const resolve = this.pendingApprovals.get(approvalId);
        if (!resolve)
            return false;
        this.pendingApprovals.delete(approvalId);
        resolve({ approved, reason });
        return true;
    }
    async runTurn(req, workspaceDir, signal, emit) {
        const hasBinary = await isCommandAvailable(req.harness.command);
        if (hasBinary) {
            await this.runAcpStdio(req, workspaceDir, signal, emit);
            return;
        }
        emit({
            type: "status",
            message: `Adapter '${req.harness.command}' not installed in sandbox; routing via LiteLLM gateway`,
        });
        await this.runGatewayDirect(req, signal, emit);
    }
    async runAcpStdio(req, workspaceDir, signal, emit) {
        const env = {
            ...process.env,
            ...req.env,
            OPENAI_BASE_URL: req.gatewayBaseUrl,
            OPENAI_API_KEY: req.gatewayApiKey,
            ANTHROPIC_BASE_URL: req.gatewayBaseUrl.replace(/\/v1\/?$/, ""),
            ANTHROPIC_API_KEY: req.gatewayApiKey,
            MOYAI_SESSION_ID: req.sessionId,
            MOYAI_RUN_ID: req.runId,
            MOYAI_MODEL_ID: req.modelId,
            ...(req.attribution.traceparent ? { TRACEPARENT: req.attribution.traceparent } : {}),
        };
        const child = spawn(req.harness.command, req.harness.args, {
            cwd: workspaceDir,
            env,
            stdio: ["pipe", "pipe", "pipe"],
        });
        let rpcId = 1;
        const pendingRpc = new Map();
        const sendRpc = (method, params) => {
            const id = rpcId++;
            const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
            child.stdin.write(payload);
            return new Promise((resolve, reject) => {
                pendingRpc.set(id, { resolve, reject });
            });
        };
        const sendResponse = (id, result) => {
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
        };
        let accumulatedText = "";
        let activeNativeSessionId = req.nativeSessionId;
        const onAbort = () => {
            if (activeNativeSessionId) {
                child.stdin.write(JSON.stringify({
                    jsonrpc: "2.0",
                    method: AGENT_METHODS.session_cancel,
                    params: { sessionId: activeNativeSessionId },
                }) + "\n");
            }
            child.kill("SIGINT");
        };
        signal.addEventListener("abort", onAbort, { once: true });
        const rl = createInterface({ input: child.stdout });
        rl.on("line", async (line) => {
            if (!line.trim())
                return;
            let msg;
            try {
                msg = JSON.parse(line);
            }
            catch {
                return;
            }
            // Response to our RPC request
            if ("id" in msg && !("method" in msg)) {
                const entry = pendingRpc.get(Number(msg.id));
                if (!entry)
                    return;
                pendingRpc.delete(Number(msg.id));
                if ("error" in msg && msg.error) {
                    const errObj = msg.error;
                    entry.reject(new Error(errObj.message ?? "ACP RPC error"));
                }
                else {
                    entry.resolve(msg.result);
                }
                return;
            }
            // Incoming notification or request from agent
            const method = String(msg.method ?? "");
            const params = (msg.params ?? {});
            if (method === CLIENT_METHODS.session_update) {
                const update = (params.update ?? params);
                const kind = String(update.sessionUpdate ?? update.type ?? "");
                if (kind === "agent_message_chunk" || kind === "text_delta") {
                    const content = update.content;
                    const text = content?.text ?? String(update.text ?? "");
                    if (text) {
                        accumulatedText += text;
                        emit({ type: "delta", text });
                    }
                }
                else if (kind === "tool_call") {
                    emit({
                        type: "tool_call",
                        callId: String(update.toolCallId ?? randomUUID()),
                        name: String(update.title ?? update.name ?? "tool"),
                        input: update.rawInput ?? {},
                    });
                }
                else if (kind === "tool_call_update" && update.status === "completed") {
                    emit({
                        type: "tool_result",
                        callId: String(update.toolCallId ?? ""),
                        output: JSON.stringify(update.rawOutput ?? update.content ?? ""),
                        isError: false,
                    });
                }
            }
            else if (method === CLIENT_METHODS.session_request_permission && "id" in msg) {
                const approvalId = randomUUID();
                const toolCall = (params.toolCall ?? {});
                emit({
                    type: "approval_request",
                    approvalId,
                    toolName: String(toolCall.title ?? "permission"),
                    summary: String(toolCall.kind ?? "Harness requested tool permission"),
                    input: toolCall,
                });
                const decision = await new Promise((resolve) => {
                    this.pendingApprovals.set(approvalId, resolve);
                });
                sendResponse(msg.id, {
                    outcome: decision.approved
                        ? { outcome: "selected", optionId: "allow_once" }
                        : { outcome: "cancelled" },
                });
            }
        });
        const exitPromise = new Promise((resolve, reject) => {
            child.on("error", reject);
            child.on("exit", () => resolve());
        });
        try {
            const initResult = (await sendRpc(AGENT_METHODS.initialize, {
                protocolVersion: PROTOCOL_VERSION,
                clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
                clientInfo: { name: "moyai-runner", version: "2.0.0" },
            }));
            const canLoad = Boolean(initResult?.agentCapabilities?.loadSession);
            if (req.nativeSessionId && canLoad) {
                await sendRpc(AGENT_METHODS.session_load, {
                    sessionId: req.nativeSessionId,
                    cwd: workspaceDir,
                    mcpServers: [],
                });
                activeNativeSessionId = req.nativeSessionId;
            }
            else {
                const created = (await sendRpc(AGENT_METHODS.session_new, {
                    cwd: workspaceDir,
                    mcpServers: [],
                }));
                activeNativeSessionId = created.sessionId;
                emit({ type: "native_session", nativeSessionId: activeNativeSessionId });
            }
            await sendRpc(AGENT_METHODS.session_prompt, {
                sessionId: activeNativeSessionId,
                prompt: [{ type: "text", text: req.prompt }],
            });
            emit({ type: "complete", text: accumulatedText });
        }
        finally {
            signal.removeEventListener("abort", onAbort);
            child.stdin.end();
            child.kill("SIGTERM");
            await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 500))]);
        }
    }
    async runGatewayDirect(req, signal, emit) {
        const url = `${req.gatewayBaseUrl.replace(/\/+$/, "")}/chat/completions`;
        const headers = {
            "content-type": "application/json",
            authorization: `Bearer ${req.gatewayApiKey}`,
            ...req.attribution,
        };
        const res = await fetch(url, {
            method: "POST",
            headers,
            signal,
            body: JSON.stringify({
                model: req.modelId,
                stream: true,
                messages: [
                    {
                        role: "system",
                        content: `You are running inside a Moyai v2 sandbox using the ${req.harness.name} harness.`,
                    },
                    { role: "user", content: req.prompt },
                ],
                user: req.attribution["x-moyai-user-id"],
                metadata: {
                    moyai_session_id: req.sessionId,
                    moyai_run_id: req.runId,
                    moyai_harness_id: req.harness.id,
                    ...(req.attribution["x-moyai-team-id"]
                        ? { moyai_team_id: req.attribution["x-moyai-team-id"] }
                        : {}),
                },
            }),
        });
        if (!res.ok || !res.body) {
            const text = await res.text().catch(() => "");
            throw new Error(`AI gateway error (${res.status}): ${text.slice(0, 300)}`);
        }
        if (!req.nativeSessionId) {
            emit({ type: "native_session", nativeSessionId: `native-${req.sessionId}` });
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let fullText = "";
        while (true) {
            const { value, done } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith("data:"))
                    continue;
                const payload = trimmed.slice(5).trim();
                if (payload === "[DONE]")
                    continue;
                try {
                    const chunk = JSON.parse(payload);
                    const delta = chunk.choices?.[0]?.delta?.content;
                    if (delta) {
                        fullText += delta;
                        emit({ type: "delta", text: delta });
                    }
                }
                catch {
                    // ignore malformed SSE keepalives
                }
            }
        }
        emit({ type: "complete", text: fullText });
    }
}
async function isCommandAvailable(cmd) {
    return new Promise((resolve) => {
        const child = spawn("sh", ["-c", `command -v ${cmd.replace(/[^a-zA-Z0-9._/-]/g, "")}`], {
            stdio: "ignore",
        });
        child.on("exit", (code) => resolve(code === 0));
        child.on("error", () => resolve(false));
    });
}
//# sourceMappingURL=acp-bridge.js.map