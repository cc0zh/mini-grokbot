import { createStoreCell, type StoreCell } from "./store-cell.js";
import type { KernelLiveStream } from "./web-projection-kernel.js";

export type LiveThreadStream = KernelLiveStream;
export type LiveStreamMap = Readonly<Record<string, KernelLiveStream>>;

export function createLiveStreamStore(): StoreCell<LiveStreamMap> {
  return createStoreCell<LiveStreamMap>({});
}
