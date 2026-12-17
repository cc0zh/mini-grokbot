import type { Schedule, Topic } from "../../shared/domain.js";

export type ScheduleExternalDigests = Readonly<Record<string, string | null | undefined>>;

export interface ScheduleExternalProbeInput {
  readonly schedule: Schedule;
  readonly topic: Topic | null;
  readonly signal?: AbortSignal;
}

export interface ScheduleExternalProbePort {
  probe(
    input: ScheduleExternalProbeInput,
  ):
    | Promise<ScheduleExternalDigests | null | undefined>
    | ScheduleExternalDigests
    | null
    | undefined;
}
