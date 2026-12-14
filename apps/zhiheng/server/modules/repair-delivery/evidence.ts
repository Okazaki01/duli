import type { feedbackService } from '../feedback';
import type { codeWorkspaceService } from '../code-workspace';
import type { repairWorkspaceService } from '../repair-workspace';
import type { sourceCandidateService } from '../source-candidates';
import type { FeedbackProposal } from '../../../shared/feedback';
import type { DeliveryEvidence, DeliveryFacts, DeliveryOption } from '../../../shared/repair-delivery';

export function deliveryEvidenceProvider(ports: {
  feedback: ReturnType<typeof feedbackService>;
  code: ReturnType<typeof codeWorkspaceService>;
  repairs: ReturnType<typeof repairWorkspaceService>;
  sources: ReturnType<typeof sourceCandidateService>;
}) {
  function approved(proposalId: string) {
    const proposal = ports.feedback.executionProposal(proposalId);
    const detail = ports.feedback.detail(proposal.ticketId);
    const ticket = detail.ticket;
    const latestVerification = detail.history.find(row => row.entity === 'proposal' && row.action === 'verification' &&
      (row.value as FeedbackProposal).ticketRevision === proposal.ticketRevision)?.value as FeedbackProposal | undefined;
    const sameOpenIssue = ticket.status === 'open' && ticket.revision === proposal.ticketRevision;
    const sameResolvedIssue = ticket.status === 'resolved' && ticket.revision === proposal.ticketRevision + 1 &&
      detail.history.find(row => row.entity === 'ticket')?.action === 'resolve';
    if ((!sameOpenIssue && !sameResolvedIssue) || proposal.decision !== 'approved' ||
      proposal.verification?.result !== 'passed' || latestVerification?.id !== proposal.id ||
      latestVerification.decisionRevision !== proposal.decisionRevision) throw Error('DELIVERY_VERIFICATION_REQUIRED');
    return proposal;
  }

  function capture(proposalId: string, evidence: DeliveryEvidence): DeliveryFacts {
    const proposal = approved(proposalId);
    if (evidence.kind === 'source') {
      const candidate = ports.sources.deliveryRows(proposalId).find(row => row.id === evidence.candidateId);
      const verification = candidate?.verifications.at(-1);
      if (!candidate?.adoptedContractId || verification?.result !== 'passed' || verification.runId !== evidence.runId ||
        verification.proposalDecisionRevision !== proposal.decisionRevision) throw Error('DELIVERY_VERIFICATION_REQUIRED');
      const { run, workspace, contract } = ports.code.deliveryEvidence(evidence.runId);
      if (run.proposalId !== proposalId || contract.id !== candidate.adoptedContractId || workspace.contentHash !== proposal.contentHash ||
        workspace.ticketRevision !== proposal.ticketRevision) throw Error('DELIVERY_EVIDENCE_CHANGED');
      return {
        evidence, proposalId, ticketId: proposal.ticketId, ticketRevision: proposal.ticketRevision,
        proposalRevision: proposal.decisionRevision, contentHash: proposal.contentHash, workspaceId: workspace.id,
        workspaceRevision: workspace.revision, contractId: contract.id, beforeHash: run.beforeHash, afterHash: run.afterHash,
        verification: { ...proposal.verification!, result: 'passed' }, testSummary: '固定编译和测试完成，副本应用与资源停止已核对',
      };
    }
    const { run, workspace, contract } = ports.repairs.deliveryEvidence(evidence.runId);
    if (run.proposalId !== proposalId || workspace.contentHash !== proposal.contentHash ||
      workspace.ticketRevision !== proposal.ticketRevision) throw Error('DELIVERY_EVIDENCE_CHANGED');
    return {
      evidence, proposalId, ticketId: proposal.ticketId, ticketRevision: proposal.ticketRevision,
      proposalRevision: proposal.decisionRevision, contentHash: proposal.contentHash, workspaceId: workspace.id,
      workspaceRevision: workspace.revision, contractId: contract.id, beforeHash: run.beforeHash, afterHash: run.afterHash,
      verification: { ...proposal.verification!, result: 'passed' }, testSummary: run.tests.length + '项JSON固定断言通过，用户选择关联此运行',
    };
  }

  function options(proposalId: string): DeliveryOption[] {
    const entries: { evidence: DeliveryEvidence; title: string }[] = [];
    for (const candidate of ports.sources.deliveryRows(proposalId)) {
      if (!candidate.adoptedContractId) continue;
      for (const run of ports.code.candidateRuns(candidate.adoptedContractId)) {
        if (run.kind === 'rollback') continue;
        entries.push({ evidence: { kind: 'source', candidateId: candidate.id, runId: run.id }, title: candidate.title + ' · ' + run.id.slice(0, 8) });
      }
    }
    for (const run of ports.repairs.deliveryRuns(proposalId))
      entries.push({ evidence: { kind: 'json', runId: run.id }, title: 'JSON工作副本 · ' + run.id.slice(0, 8) });
    return entries.map(entry => {
      try { capture(proposalId, entry.evidence); return { ...entry, eligible: true }; }
      catch (error) { return { ...entry, eligible: false, reason: /^[A-Z_]+$/.test((error as Error).message) ? (error as Error).message : 'DELIVERY_EVIDENCE_UNAVAILABLE' }; }
    });
  }
  function observe(facts: DeliveryFacts) {
    const proposal = ports.feedback.executionProposal(facts.proposalId);
    const detail = ports.feedback.detail(facts.ticketId);
    const lastVerification = detail.history.find(row => row.entity === 'proposal' && row.action === 'verification')?.value;
    const execution = facts.evidence.kind === 'source'
      ? ports.code.deliveryObservation(facts.evidence.runId) : ports.repairs.deliveryObservation(facts.evidence.runId);
    return { ticketRevision: detail.ticket.revision, ticketStatus: detail.ticket.status,
      proposalRevision: proposal.decisionRevision, decision: proposal.decision, contentHash: proposal.contentHash,
      verification: proposal.verification, lastVerification, execution };
  }
  return { capture, options, observe };
}
