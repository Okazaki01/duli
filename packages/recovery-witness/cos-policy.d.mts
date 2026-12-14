export type CosSessionScope = {bucket:string;region:string;prefix:string;versionInventory?:boolean};
export type CosSessionPolicy = {version:string;statement:Array<{effect:string;action:string[];resource:string[]}>};
export function cosObjectSessionPolicy(scope:CosSessionScope):CosSessionPolicy;
export function encodeCosFederationPolicy(policy:CosSessionPolicy):string;
