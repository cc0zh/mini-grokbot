export interface ProjectFileEditHunk {
  readonly oldText: string;
  readonly newText: string;
  readonly replaceAll?: boolean | undefined;
}

export interface EditProjectFileInput {
  readonly path: string;
  readonly oldText?: string | undefined;
  readonly newText?: string | undefined;
  readonly replaceAll?: boolean | undefined;
  readonly edits?: readonly ProjectFileEditHunk[] | undefined;
}
