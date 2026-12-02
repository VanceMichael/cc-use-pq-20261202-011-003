import { missing } from '../rules.js';
import type { State } from '../storage/journal.js';
import { reservedById } from './funding.js';
import { invoiceKey, latestAttempt, workById } from './work.js';
import { byCase, signedOffer } from '../referrals/case.js';
import { slotById } from '../appointments/calendar.js';

export function paymentDetail(state: State, receipt: string) {
    const link = state.receipts[receipt] ?? missing('receipt_missing', '没有查到该付款回单');
    const [caseId, invoiceId] = link.split('/');
    const record = byCase(state.cases, caseId);
    const delivery = workById(state.work, caseId);
    const settlement = reservedById(state.ledger, caseId);
    const offer = signedOffer(record);
    const slot = slotById(state.calendar, offer.slotId);
    const invoice = delivery.invoices.find(item => invoiceKey(delivery, item.id) === link
        && item.status === 'approved' && item.receipt === receipt);
    if (!invoice || settlement.paid !== invoice.amount || record.status !== 'settled') {
        throw new Error('回单索引与实际核销凭证不符');
    }
    const billedEvidence = new Set(invoice.evidence);
    const milestones = delivery.stages.flatMap(stage => {
        const latest = latestAttempt(stage);
        if (!latest || latest.decision !== 'accepted' || !billedEvidence.has(latest.evidence)) {
            return [];
        }
        return [{
            stage: stage.stage,
            priceLimit: stage.amount,
            evidence: latest.evidence,
            providedAt: latest.recordedAt,
            acceptedAt: latest.decidedAt,
        }];
    });
    if (milestones.length !== billedEvidence.size) {
        throw new Error('已核销事项与企业验收凭证不符');
    }
    return {
        receipt,
        programme: settlement.programId,
        referralId: caseId,
        invoiceId,
        enterprise: record.enterpriseId,
        executingProvider: offer.providerId,
        scope: record.capability,
        accreditation: offer.eligibility,
        serviceDate: { start: slot.start, end: slot.end },
        acceptedQuote: offer.quote,
        paid: settlement.paid,
        remainingReleased: settlement.quote - settlement.paid,
        paidAt: settlement.closedAt,
        milestones,
    };
}
