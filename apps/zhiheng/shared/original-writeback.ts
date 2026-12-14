export type FileIdentity={volumeSerialNumber:string;fileId:string};
export type FileParent={path:string;identity:FileIdentity};
export type OriginalContract={
 id:string;workRunId:string;mode:'apply'|'restore';recoveryOf?:string;
 targetPath:string;identity:FileIdentity;beforeHash:string;afterHash:string;
 beforeText:string|null;afterText:string|null;beforeBase64:string;afterBase64:string;
 observation?:'matches-before'|'matches-after'|'diverged';
 payloadHash:string;status:'preview'|'revoked'|'consumed';createdAt:string;expiresAt:string;
};
export type OriginalOperation={
 id:string;contractId:string;workRunId:string;mode:'apply'|'restore';recoveryOf?:string;groupId:string;
 targetPath:string;identity:FileIdentity;beforeHash:string;afterHash:string;
 status:'preparing'|'writing'|'succeeded'|'failed'|'cancelled'|'unknown';
 applied:boolean|null;createdAt:string;finishedAt?:string;error?:string;backupAvailable:boolean;
};
export type OriginalState={available:boolean;reason:string;canPreview:boolean;contracts:OriginalContract[];operations:OriginalOperation[]};
export type WritebackCandidate={workRunId:string;workspaceId:string;workspaceRevision:number;proposalId:string;ticketId:string;ticketRevision:number;decisionRevision:number;contentHash:string;filename:string;sourceHash:string;afterHash:string;afterBase64:string;validatorVersion:string};
