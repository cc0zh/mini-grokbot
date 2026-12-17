declare const EPOCH_FENCE_BRAND: unique symbol;

export interface EpochFenceToken {
  readonly [EPOCH_FENCE_BRAND]: true;
  readonly threadId: string;
  readonly expectedEpoch: number;
}

export function mintEpochFenceToken(threadId: string, expectedEpoch: number): EpochFenceToken {
  if (typeof threadId !== "string" || threadId.length === 0) {
    throw new RangeError("EpochFenceToken requires a non-empty threadId");
  }
  if (!Number.isInteger(expectedEpoch) || expectedEpoch < 0) {
    throw new RangeError(
      `EpochFenceToken requires non-negative integer epoch (got ${expectedEpoch})`,
    );
  }
  return Object.freeze({ threadId, expectedEpoch }) as EpochFenceToken;
}
