import type { KeyObject } from 'node:crypto';
export class WitnessError extends Error { code:string; constructor(code:string); }
export type ClientConfig={endpoint:string;audience:string;principal:string;privateKeyPath:string;serverPublicKey:string;caPath:string;timeoutMs?:number};
export function canonical(value:unknown):string;
export function digest(value:unknown):string;
export function signed<T>(value:T,key:KeyObject):{value:T;signature:string};
export function checked<T>(envelope:unknown,key:KeyObject):T;
export function privateKey(path:string):KeyObject;
export function publicKey(value:string):KeyObject;
export function safeCode(error:unknown):string;
export class WitnessClient {config:ClientConfig;constructor(config:ClientConfig);call<T=Record<string,unknown>>(action:string,body?:unknown,commandId?:string):Promise<T>;}
