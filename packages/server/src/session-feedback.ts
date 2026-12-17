import { createHash, randomUUID } from "node:crypto"
import {
  renderAtifTrajectory,
  type AtifStep,
  type AtifTrajectory,
  type FeedbackSurface,
  type Session,
  type SessionFeedback,
} from "@commit/shared"
import type { Store } from "./db/store.js"

export const FEEDBACK_ACK = "Thanks — this session is flagged for review. Admins can find it under Settings → Feedback."
export const FEEDBACK_USAGE = "Add what you expected: `/flag <what should have happened>`."

/**
 * Freezes the session up to its current event as an ATIF trajectory and files
 * it as a feedback row. The snapshot is rendered now so the report stays
 * intact if the session later continues, compacts, or is deleted.
 */
export async function captureSessionFeedback(
  store: Pick<Store, "listEvents" | "recordSessionFeedback">,
  session: Session,
  input: { expectations: string; reporter: string; surface: FeedbackSurface },
  slackDeliveryKey?: string,
): Promise<SessionFeedback> {
  const snapshotSeq = session.latestEventSeq
  const events = await store.listEvents(session.id, 0, undefined, snapshotSeq)
  const createdAt = new Date().toISOString()
  const trajectory = renderAtifTrajectory(session, events, { ...input, reportedAt: createdAt })
  return store.recordSessionFeedback({
    // A retried Slack delivery must keep the original snapshot, even if its acknowledgement failed.
    id: slackDeliveryKey ? `fb-${createHash("sha256").update(slackDeliveryKey).digest("hex")}` : `fb-${randomUUID()}`,
    sessionId: session.id,
    sessionTitle: session.title,
    reporter: input.reporter,
    surface: input.surface,
    expectations: input.expectations,
    snapshotSeq,
    trajectory: trajectory as unknown as Record<string, unknown>,
    status: "new",
    createdAt,
  })
}

/**
 * A Harbor task directory for one feedback row, as a path → contents map.
 * Written to disk it runs with `harbor run --path <dir>/task`; trajectory.json
 * is the recorded ground truth for trace-only judging. The verifier is a
 * template: it judges the trial against expectations.md with an LLM and
 * uses the configured LiteLLM gateway via [verifier.env].
 */
export function harborBundle(feedback: SessionFeedback): Record<string, string> {
  const trajectory = feedback.trajectory as unknown as Partial<AtifTrajectory>
  const steps = Array.isArray(trajectory.steps) ? trajectory.steps as AtifStep[] : []
  const asks = steps.filter(step => step.source === "user" && step.message.trim()).map(step => step.message.trim())
  const instruction = asks.length ? asks.join("\n\n---\n\n") : "(No user instruction was recorded for this session.)"
  const toml = `schema_version = "1.4"

[metadata]
source = "commit-feedback"
feedback_id = ${JSON.stringify(feedback.id)}
commit_session_id = ${JSON.stringify(feedback.sessionId)}
session_title = ${JSON.stringify(feedback.sessionTitle)}
reporter = ${JSON.stringify(feedback.reporter)}
surface = ${JSON.stringify(feedback.surface)}
reported_at = ${JSON.stringify(feedback.createdAt)}

[agent]
timeout_sec = 3600

[verifier]
timeout_sec = 900

[verifier.env]
LITELLM_PROXY_API_BASE = "\${LITELLM_PROXY_API_BASE}"
LITELLM_PROXY_API_KEY = "\${LITELLM_PROXY_API_KEY}"
`
  const test = `#!/bin/bash
# Judges the trial against expectations.md. Template: swap in your own
# verifier (tests, harbor-rewardkit judge, ...) for task-specific grading.
set -euo pipefail
mkdir -p /logs/verifier
if [ -z "\${LITELLM_PROXY_API_BASE:-}" ] || [ -z "\${LITELLM_PROXY_API_KEY:-}" ]; then
  echo "Configure the LiteLLM gateway for the judge" >&2
  exit 1
fi
python3 /tests/judge.py /tests/expectations.md > /logs/verifier/reward.txt
`
  const judge = `"""Did the trial meet the reporter's expectations?

A trial uses its own Harbor trajectory. To include tracked workspace changes,
set COMMIT_TRIAL_BASE to the starting commit in the verifier environment.
Only COMMIT_JUDGE_MODE=reference grades the session that produced this task.
"""
import json
import os
import re
import subprocess
import sys
import urllib.request

expectations = open(sys.argv[1], encoding="utf-8").read()
mode = os.environ.get("COMMIT_JUDGE_MODE", "trial")
if mode == "reference":
    with open("/tests/trajectory.json", encoding="utf-8") as trace:
        outcome = trace.read()
elif mode == "trial":
    evidence = []
    trial = "/logs/agent/trajectory.json"
    if os.path.isfile(trial):
        with open(trial, encoding="utf-8") as trace:
            evidence.append(trace.read())
    base = os.environ.get("COMMIT_TRIAL_BASE")
    if base:
        if not re.fullmatch(r"[0-9a-fA-F]{40}|[0-9a-fA-F]{64}", base):
            raise ValueError("COMMIT_TRIAL_BASE must be a full commit ID")
        evidence.append(subprocess.run(
            ["git", "-C", "/workspace", "diff", "--no-ext-diff", base, "--"],
            check=True, capture_output=True, text=True,
        ).stdout)
    outcome = "\\n\\n".join(evidence)
    if not outcome.strip():
        print(0)
        sys.exit(0)
else:
    raise ValueError("Unknown judge mode")

request = urllib.request.Request(
    os.environ["LITELLM_PROXY_API_BASE"].rstrip("/") + "/chat/completions",
    data=json.dumps({
        "model": "claude-sonnet-5-5",
        "messages": [{"role": "system", "content": "You grade agent work. Reply with exactly PASS or FAIL."},
                     {"role": "user", "content": "Expectations:\\n" + expectations
                      + "\\n\\nAgent outcome:\\n" + outcome[:100000]
                      + "\\n\\nDid the outcome meet the expectations? Reply PASS or FAIL."}],
    }).encode(),
    headers={"Authorization": "Bearer " + os.environ["LITELLM_PROXY_API_KEY"],
             "content-type": "application/json"},
)
with urllib.request.urlopen(request) as response:
    verdict = json.load(response)["choices"][0]["message"]["content"].strip().upper()
print(1 if re.match(r"^PASS\\b", verdict) else 0)
`
  return {
    "manifest.json": JSON.stringify({
      feedbackId: feedback.id,
      sessionId: feedback.sessionId,
      sessionTitle: feedback.sessionTitle,
      reporter: feedback.reporter,
      surface: feedback.surface,
      expectations: feedback.expectations,
      snapshotSeq: feedback.snapshotSeq,
      status: feedback.status,
      createdAt: feedback.createdAt,
    }, null, 2) + "\n",
    "trajectory.json": JSON.stringify(feedback.trajectory, null, 2) + "\n",
    "task/task.toml": toml,
    "task/instruction.md": instruction + "\n",
    "task/tests/expectations.md": feedback.expectations + "\n",
    "task/tests/trajectory.json": JSON.stringify(feedback.trajectory, null, 2) + "\n",
    "task/tests/test.sh": test,
    "task/tests/judge.py": judge,
  }
}
