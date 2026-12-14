export type PreauthIssue =
  | { status: "committed"; expiresAt: number }
  | { status: "not-started" | "rolled-back" | "unknown" };

export interface StudentPreauthStore {
  // Only a successful Primary read may return false. Failures throw.
  active(hash: string): Promise<boolean>;
  issue(hash: string): Promise<PreauthIssue>;
}
