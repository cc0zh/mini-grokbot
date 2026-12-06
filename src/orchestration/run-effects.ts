import type { MemoryWriteResult, PageChange } from "../contracts/index.js";

export class RunEffects {
  private _pageChange: PageChange | undefined;
  private _memoryWrite: string | undefined;

  get pageChange(): PageChange | undefined {
    return this._pageChange;
  }

  get memoryWrite(): string | undefined {
    return this._memoryWrite;
  }

  hasPageChange(): boolean {
    return this._pageChange !== undefined;
  }

  hasMemoryWrite(): boolean {
    return this._memoryWrite !== undefined;
  }

  stagePageChange(change: PageChange): void {
    this._pageChange = change;
  }

  stageMemoryWrite(content: string): MemoryWriteResult {
    if (this._memoryWrite !== undefined) return { accepted: false, code: "memory_already_staged" };
    this._memoryWrite = content;
    return { accepted: true };
  }
}
