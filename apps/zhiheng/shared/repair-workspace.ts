import {z} from 'zod';
export const repairValidatorVersion='json-pointer-scalar-v1' as const;

const uuid=z.string().uuid();
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const revision=z.number().int().positive();
const scalar=z.union([z.string().max(262144),z.number().finite(),z.boolean(),z.null()]);
const pointer=z.string().max(4096);

export const repairOperationSchema=z.strictObject({pointer,value:scalar});
export const repairAssertionSchema=z.discriminatedUnion('kind',[
 z.strictObject({pointer,kind:z.literal('exists')}),
 z.strictObject({pointer,kind:z.literal('equals'),expected:scalar}),
 z.strictObject({pointer,kind:z.literal('type'),expected:z.enum(['string','number','boolean','null','object','array'])}),
]);
export const repairCreateSchema=z.strictObject({
 operationId:uuid,proposalId:uuid,decisionRevision:revision,contentHash:hash,
 filename:z.string().min(6).max(180),contentBase64:z.string().max(349528),sourceHash:hash,
});
export const repairPreviewSchema=z.strictObject({
 operationId:uuid,revision,operations:z.array(repairOperationSchema).min(1).max(20),
 assertions:z.array(repairAssertionSchema).min(1).max(30),
});
export const repairConfirmSchema=z.strictObject({operationId:uuid,payloadHash:hash,acknowledge:z.literal(true)});
export const repairRollbackSchema=z.strictObject({operationId:uuid,acknowledge:z.literal(true),currentHash:hash});

export type RepairScalar=z.infer<typeof scalar>;
export type RepairOperation=z.infer<typeof repairOperationSchema>;
export type RepairAssertion=z.infer<typeof repairAssertionSchema>;
export type RepairWorkspace={
 id:string;revision:number;proposalId:string;ticketId:string;ticketRevision:number;decisionRevision:number;
 contentHash:string;filename:string;sourceHash:string;currentHash:string;createdAt:string;status?:'ready'|'unknown';fileError?:string;
};
export type RepairContract={
 id:string;workspaceId:string;proposalId:string;workspaceRevision:number;payloadHash:string;validatorVersion:typeof repairValidatorVersion;
 beforeHash:string;afterHash:string;beforeText:string;afterText:string;operations:RepairOperation[];
 assertions:RepairAssertion[];status:'preview'|'approved'|'revoked'|'consumed';expiresAt:string;createdAt:string;
};
export type RepairRun={
 id:string;contractId:string;workspaceId:string;proposalId:string;
 status:'preparing'|'writing'|'passed'|'failed'|'cancelled'|'unknown';applied:boolean|null;
 beforeHash:string;afterHash:string;createdAt:string;finishedAt?:string;
 tests:{pointer:string;kind:RepairAssertion['kind'];passed:boolean;message:string}[];
 error?:string;rollbackOf?:string;
};
export type RepairState={workspaces:RepairWorkspace[];contracts:RepairContract[];runs:RepairRun[]};
