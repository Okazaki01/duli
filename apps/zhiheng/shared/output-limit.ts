import {z} from 'zod';
// null means no limit at this layer. A saved model limit can still be inherited.
export const outputLimitSchema=z.number().int().min(1).max(1000000).nullable();
export type OutputLimit=number|null;
export function resolveOutputLimit(override:number|null|undefined,configured?:number|null):OutputLimit{return override??configured??null;}
// The local SDK protocol requires an integer; this value never becomes the vendor request cap.
// It exceeds the independent bounded transport capacity and is not used to slice responses.
export const internalSdkOutputPlaceholder=1000000000;
export const sdkOutputLimit=(limit:OutputLimit)=>limit??internalSdkOutputPlaceholder;
