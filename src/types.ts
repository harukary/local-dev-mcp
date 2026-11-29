export type ProjectId = string;

export type SandboxType = "host";

export type NetworkPolicy = "deny" | "ask" | "allow";

export type WritePolicy = "deny" | "confirm" | "allow";

export type ApprovalMode = "policy" | "catastrophic_only" | "never";

export type RedactionProfile = "default" | "strict";

export type CredentialScope = "bitwarden";

export interface ProjectConfig {
  projectId: ProjectId;
  displayName: string;
  hostRoot: string;
  policyRoot?: string;
  sandboxRoot: string;
  sandboxType: SandboxType;
  defaultShell: string;
  defaultTimeoutSeconds: number;
  maxTimeoutSeconds: number;
  networkPolicy: NetworkPolicy;
  writePolicy: WritePolicy;
  approvalMode: ApprovalMode;
  /** Host-owned opt-in for credentialed shell commands; defaults to separate approval. */
  credentialApprovalMode?: "always" | "project_policy";
  /** Host-owned fingerprints of permitted credentialed read Repository Actions. */
  credentialedReadActions?: Record<string, string>;
  tmuxSession?: string;
  deniedPaths: string[];
  redactionProfile: RedactionProfile;
}

export interface ChatContext {
  chatContextId: string;
  currentProjectId?: ProjectId;
  workingDirectory?: string;
  mobileDeviceId?: string;
  selectedAt?: string;
  selectedBy?: string;
  lastShellRunAt?: string;
  claudeOwnerHash?: string;
}

export interface ShellRunInput {
  command: string;
  timeoutSeconds?: number;
  purpose?: string;
  credentialScope?: CredentialScope;
  env?: Record<string, string>;
}

export interface ShellArgvRunInput {
  executable: string;
  args: string[];
  riskCommand: string;
  timeoutSeconds?: number;
  purpose?: string;
  credentialScope?: CredentialScope;
  env?: Record<string, string>;
}

export type RiskLevel =
  | "read_only"
  | "local_compute"
  | "workspace_write"
  | "network_or_dependency"
  | "destructive_or_process_control"
  | "forbidden";

export interface ShellRunResult {
  projectId: ProjectId;
  cwd: string;
  command: string;
  purpose?: string;
  credentialScope?: CredentialScope;
  riskLevel: RiskLevel;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  redactions: Redaction[];
}

export interface Redaction {
  type: string;
  count: number;
}

export interface AuditLogEntry {
  timestamp: string;
  chatContextId: string;
  tool: string;
  event?: string;
  turnKeyHash?: string;
  turnElapsedMs?: number;
  turnLimitMs?: number;
  turnMilestoneMinutes?: number;
  clientProfile?: "chatgpt" | "cloudflare" | "muse";
  changedPaths?: string[];
  projectId?: string;
  cwd?: string;
  command?: string;
  purpose?: string;
  credentialScope?: CredentialScope;
  riskLevel?: RiskLevel;
  riskReasons?: string[];
  enforcement?: "audit_only" | "blocked" | "approval_required";
  enforcementReason?: string;
  openAiSubjectPresent?: boolean;
  openAiSubjectHash?: string;
  openAiSubjectAuthorized?: boolean;
  openAiAuthorizationBasis?: "owner_subject" | "scheduled_task_meta" | "tunnel_only" | "rejected";
  requestMetaKeys?: string[];
  requestMetaUnknownKeyCount?: number;
  approvalRequestId?: string;
  approvalPolicy?: "ask" | "deny";
  approval?: {
    required: boolean;
    approved: boolean | null;
  };
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
  redactions?: Redaction[];
  error?: string;
}
