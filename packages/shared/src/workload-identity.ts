/** Identity claims that can form a workload identity token subject. */
export const WORKLOAD_SUBJECT_KEYS = ["user_id", "user_email", "team_id", "session_id"] as const
export type WorkloadSubjectKey = (typeof WORKLOAD_SUBJECT_KEYS)[number]
export const DEFAULT_WORKLOAD_SUBJECT_KEYS: readonly WorkloadSubjectKey[] = ["user_id"]

export const WORKLOAD_IDENTITY_DENIALS = {
  not_session_owner: "Workload identity grant withheld: the session owner must start the cloud operation, or you can start your own session.",
  unavailable_for_turn: "No workload identity grant was issued for this turn.",
} as const
export type WorkloadIdentityDenial = keyof typeof WORKLOAD_IDENTITY_DENIALS

export const WORKLOAD_TARGET_PROVIDERS = ["aws", "gcp", "vault", "custom"] as const
export type WorkloadTargetProvider = (typeof WORKLOAD_TARGET_PROVIDERS)[number]

/** Role ARNs STS would refuse are rejected before they ever reach a sandbox prompt. */
export const AWS_ROLE_ARN_PATTERN = /^arn:[a-zA-Z-]+:iam::\d{12}:role\/[\w+=,.@/-]+$/

/** A cloud role or audience admins configured; sessions learn about it automatically. */
export interface WorkloadIdentityTarget {
  id: string
  name: string
  provider: WorkloadTargetProvider
  /** Token audience the relying party expects, e.g. sts.amazonaws.com. */
  audience: string
  /** AWS IAM role to assume with AssumeRoleWithWebIdentity (provider "aws"). */
  roleArn?: string
  /** AWS region for the STS call (provider "aws"). */
  region?: string
  /** Claims forming the token subject, in WORKLOAD_SUBJECT_KEYS order. */
  subjectKeys?: WorkloadSubjectKey[]
  /** Only sessions of this team are told about the target; null means every team. */
  teamId?: string | null
  /** Shown to agents so they know what the access is for. */
  notes?: string
}

export interface WorkloadIdentitySettingsView {
  enabled: boolean
  /** Why the feature cannot be turned on for this deployment, when it cannot. */
  requirement: string | null
  issuer: string
  discoveryUrl: string
  jwksUrl: string
  subjectKeys: readonly WorkloadSubjectKey[]
  defaultSubjectKeys: readonly WorkloadSubjectKey[]
  targets: WorkloadIdentityTarget[]
  updatedAt: string | null
}

export interface WorkloadIdentitySettingsInput {
  enabled: boolean
  targets: Array<Omit<WorkloadIdentityTarget, "id"> & { id?: string }>
}
