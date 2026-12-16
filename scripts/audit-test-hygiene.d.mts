export interface HygieneViolation {
  readonly rule:
    | "SRC_NO_TEST_IMPORT"
    | "SRC_NO_FAKE_TEST_BRANCH"
    | "NO_MODULE_MOCKING"
    | "NO_PROCESS_ASSERTION"
    | "NO_FOCUSED_OR_SKIPPED_TEST"
    | "NO_SUPPRESSION_COMMENT"
    | "NO_BARE_SLEEP_IN_FAST_TESTS"
    | "NO_SRC_TEXT_ASSERTION"
    | "NO_BLIND_PROCESS_KILL";
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export function auditHygieneSource(
  relPath: string,
  sourceText: string,
  options?: { readonly rootDir?: string },
): HygieneViolation[];

export function auditRepoTestHygiene(rootDir?: string): {
  readonly scannedCount: number;
  readonly violations: HygieneViolation[];
};
