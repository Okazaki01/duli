/** P1.3.15 unaccepted capabilities. No environment/configuration override. */
export const ACCOUNT_TASK_FREEZE = 'ACCOUNT_TASK_RECOVERY_FROZEN';
export const ARCHIVE_FREEZE = 'TASK_ARCHIVE_SAFETY_FROZEN';
export const EXTERNAL_EFFECT_FREEZE = 'EXTERNAL_EFFECT_SAFETY_FROZEN';
export function assertAccountTasksOpen(): void { throw new Error(ACCOUNT_TASK_FREEZE); }
export function assertTaskArchiveOpen(): void { throw new Error(ARCHIVE_FREEZE); }
export function assertExternalEffectsOpen(): void { throw new Error(EXTERNAL_EFFECT_FREEZE); }
