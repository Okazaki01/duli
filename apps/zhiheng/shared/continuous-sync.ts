export const syncDomains = ['profile', 'plan', 'reading', 'history'] as const;
export type SyncDomain = (typeof syncDomains)[number];
export type SyncPhase = 'PAUSED' | 'SYNCED' | 'CHECKING' | 'OFFLINE' | 'CONFLICT' | 'CLOUD_DELETED' | 'UNKNOWN' | 'RECOVERY_PAUSED' | 'LOCAL_INVALID';
export type SyncState = {
  domain: SyncDomain; enabled: boolean; revision: number; phase: SyncPhase; message: string;
  origin: string; accountId: string; generation?: string; lastCheckedAt?: string;
  base?: { localHash: string; remoteHash: string; cloudRevision: number; safety?:{signature:string;facts:string[]} };
};
export type SyncEnablePreview = { id: string; fingerprint: string; domain: SyncDomain; origin: string; accountId: string;
  generation: string; cloudRevision: number; bytes: number; expiresAt: string };
