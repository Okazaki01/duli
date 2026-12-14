export type ReviewModule='workflows'|'workforce'|'executions'|'sources'|'rules'|'content'|'planning'|'models'|'budgets';
export type ReviewCategory='risk'|'review'|'blocked'|'running'|'complete'|'info';
export type ReviewAction='cancel-workflow'|'stop-execution'|'disable-rule'|'pause-source'|'cancel-plan';
export type ReviewTarget=
 |{kind:'workflow';workflowId:string;runId:string;nodeId?:string}
 |{kind:'work-item';itemId:string;revision:number}
 |{kind:'execution';executionId:string;conversationId?:string}
 |{kind:'source';sourceId:string;eventId?:string;revision?:number}
 |{kind:'rule';ruleId:string;revision:number;candidateId?:string}
 |{kind:'document';documentId:string;revision:number}
 |{kind:'planner';planId:string}
 |{kind:'model';runId:string;providerId:string}
 |{kind:'budget';providerId:string}
 |{kind:'gap';module:ReviewModule};
export type ReviewSubject={key:string;module:ReviewModule;title:string;state:string;category:ReviewCategory;needsAction:boolean;summary:string;target:ReviewTarget;versionLabel:string;details:{label:string;value:string}[];riskFlags:string[];actions:ReviewAction[];facts:unknown;executionIds?:string[];modelRunIds?:string[]};
export type ReviewItem=Omit<ReviewSubject,'facts'|'executionIds'|'modelRunIds'>&{fingerprint:string;occurrence:number;unread:boolean;sequence:number;observedAt:string};
export type ReviewCoverage={module:ReviewModule;complete:boolean;rows:number;gaps:{id:string;message:string}[]};
export type ReviewProjection={items:ReviewSubject[];coverage:ReviewCoverage[]};
export type ReviewState={collectedAt:string;snapshotHash:string;items:ReviewItem[];offset:number;limit:number;filteredTotal:number;total:number;unread:number;needsAction:number;risk:number;running:number;complete:number;coverage:ReviewCoverage[];coverageComplete:boolean;notice:string;recentActions:ReviewActionReceipt[]};
export type ReviewActionPreview={id:string;key:string;fingerprint:string;occurrence:number;action:ReviewAction;title:string;effect:string;target:ReviewTarget;expiresAt:string;payloadHash:string};
export type ReviewActionReceipt={id:string;previewId:string;key:string;action:ReviewAction;target:ReviewTarget;requestedAt:string;status:'requested'|'returned'|'unconfirmed';message:string};
export type ReviewReport={id:string;createdAt:string;format:'md'|'json';filename:string;sha256:string;bytes:number;scope:'attention'|'all';items:number;coverageComplete:boolean};
export type ReviewAcknowledgement={key:string;fingerprint:string;occurrence:number};
