export type AssetAcceptancePolicy = { readonly name: 'asset-deadline-v1'; readonly version: 1 };
export const ASSET_ACCEPTANCE_POLICY: AssetAcceptancePolicy;
export type RootTrust = { rootId: string; publicKey: string };
export type AcceptanceBatch = { seq: number; hash: string; commandKey: string; requestHash: string; payload: { realm: string; [key: string]: unknown } };
export type AssetAcceptance = {
  version: 1; realm: string; rootId: string; seq: number; hash: string; commandKey: string; requestHash: string;
  policy: 'asset-deadline-v1'; acceptedAtMs: number;
};
export type AssetAcceptanceEnvelope = { value: AssetAcceptance; signature: string };
export function requiresAssetAcceptance(beforeState: unknown, batch: unknown): boolean;
/** Returns the verified value or throws WitnessError('ASSET_ACCEPTANCE_INVALID'). */
export function verifyAssetAcceptance(envelope: unknown, batch: AcceptanceBatch, trust: RootTrust): AssetAcceptance;
/** Verifies the exact request and strict deadline or throws WitnessError('ASSET_ACCEPTANCE_INVALID'). */
export function verifyAssetRequestAcceptance(envelope: unknown, expected: { realm: string; commandKey: string; requestHash: string; notAfterMs: number }, trust: RootTrust): AssetAcceptance;
