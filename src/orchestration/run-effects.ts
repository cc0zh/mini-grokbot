import type { BotId, MemoryWriteResult, PageChange } from "../contracts/index.js";

export interface StagedHandoff {
  botId: BotId;
  handoffNote?: string | undefined;
}

export class RunEffects {
  private _pageChange: PageChange | undefined;
  private _handoff: StagedHandoff | undefined;
  private _memoryWrite: string | undefined;

  get pageChange(): PageChange | undefined {
    return this._pageChange;
  }

  get handoff(): StagedHandoff | undefined {
    return this._handoff;
  }

  get memoryWrite(): string | undefined {
    return this._memoryWrite;
  }

  hasPageChange(): boolean {
    return this._pageChange !== undefined;
  }

  hasHandoff(): boolean {
    return this._handoff !== undefined;
  }

  hasMemoryWrite(): boolean {
    return this._memoryWrite !== undefined;
  }

  stagePageChange(change: PageChange): void {
    this._pageChange = change;
  }

  stageHandoff(botId: BotId, handoffNote?: string): void {
    this._handoff = { botId, handoffNote };
  }

  stageMemoryWrite(content: string): MemoryWriteResult {
    if (this._handoff) return { accepted: false, code: "handoff_staged" };
    if (this._memoryWrite !== undefined) return { accepted: false, code: "memory_already_staged" };
    this._memoryWrite = content;
    return { accepted: true };
  }
}
