import type { Scheduler } from "./src/engine";
export class OrdinaryTaskHost {
  readonly availableSlots: number;
  readonly runtimeReady: boolean;
  constructor(options: {
    engine: () => Promise<Scheduler>;
    workerPath: string;
    processScript: string;
    maxConcurrent?: number;
    journalDirectory?: string;
    journalKey?: Buffer;
  });
  start(owner: string, taskId: string): void;
  close(): Promise<void>;
}
export function ordinaryRetryId(
  owner: string,
  task: string,
  request: string,
): string;
