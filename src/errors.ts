import type { GitHubPolicyReport, QualityReport } from "./types";

export type PartialApplyReport = GitHubPolicyReport | QualityReport;

export class PartialApplyError extends Error {
  constructor(
    message: string,
    readonly report: PartialApplyReport,
  ) {
    super(message);
    this.name = "PartialApplyError";
  }
}
