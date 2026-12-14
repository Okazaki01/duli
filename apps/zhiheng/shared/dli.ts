import type { ReadGrant, ReadGrantInput, ReadGrantPreview } from './local-tools';

export type DliState = {
  available: boolean;
  executablePath: string | null;
  pipeName: string;
  message: string;
  grant: ReadGrant | null;
};

export type DliPreview = ReadGrantPreview;
export type DliGrantInput = ReadGrantInput;
