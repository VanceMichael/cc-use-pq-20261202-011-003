import { allow, forbidden, keyFor, type Actor, type Instant } from '../rules.js';
import * as calendar from '../appointments/calendar.js';
import * as funding from '../delivery/funding.js';
import * as work from '../delivery/work.js';
import * as referrals from './case.js';
import type { State } from '../storage/journal.js';

export function readable(record: referrals.Case, actor: Actor) {
    if (actor.role === 'enterprise' && actor.id !== record.enterpriseId) {
        forbidden();
    }
    if (actor.role === 'provider' && !record.offers.some(offer => offer.providerId === actor.id)
        && !record.reschedules.some(item => item.providerId === actor.id)) {
        forbidden();
    }
}

export function referralView(state: State, record: referrals.Case, actor: Actor, now: Instant) {
    readable(record, actor);
    const status = referrals.caseStatus(record, now);
    const providerOnly = actor.role === 'provider';
    const onlyOwn = providerOnly
        ? status.offers.filter(offer => offer.providerId === actor.id)
        : status.offers;
    const appointed = record.offers.find(offer => offer.id === record.acceptedOffer);
    const visibleAppointment = appointed && (!providerOnly || appointed.providerId === actor.id);
    const delivery = visibleAppointment ? state.work[record.id] : undefined;
    const reschedules = status.reschedules
        .filter(item => !providerOnly || item.providerId === actor.id || appointed?.providerId === actor.id)
        .map(item => {
            const holdId = keyFor(record.id, 'reschedule', item.id);
            const hold = state.calendar.holds[holdId];
            return {
                ...item,
                slot: state.calendar.slots[item.slotId],
                hold,
                live: referrals.rescheduleIsLive(item, now),
            };
        });
    const activeReschedule = record.reschedules.find(item => referrals.rescheduleIsLive(item, now));
    const activeRescheduleVisible = activeReschedule
        && (!providerOnly || activeReschedule.providerId === actor.id || appointed?.providerId === actor.id);
    const currentSlot = visibleAppointment ? state.calendar.slots[appointed.slotId] : undefined;
    return {
        ...status,
        acceptedOffer: visibleAppointment ? appointed.id : undefined,
        offers: onlyOwn,
        appointment: visibleAppointment ? calendar.holdById(state.calendar, record.id + '/' + appointed.id) : undefined,
        appointmentUnperformable: Boolean(visibleAppointment && currentSlot && currentSlot.end <= now),
        activeRescheduleId: activeRescheduleVisible ? activeReschedule.id : undefined,
        reschedules,
        delivery: delivery ? work.workStatus(delivery, now) : undefined,
        funding: visibleAppointment && actor.role !== 'provider'
            ? funding.reservedById(state.ledger, record.id)
            : undefined,
    };
}

export function pendingWork(state: State, actor: Actor, now: Instant, district?: string) {
    allow(actor, 'desk', 'finance');
    const referralsWaiting: { id: string; district: string; expiresAt: Instant; offers: number }[] = [];
    const bookingsMissing: {
        id: string; provider: string; slotEnd: Instant;
        rescheduleId?: string; rescheduleExpiresAt?: Instant; rescheduleSlotEnd?: Instant;
    }[] = [];
    const evidenceWaiting: { id: string; stage: string; evidence: string; reportedAt: Instant }[] = [];
    const milestonesLate: { id: string; stage: string; dueAt: Instant }[] = [];
    const invoicesWaiting: { id: string; invoice: string; filedAt: Instant; amount: number; program: string }[] = [];
    for (const record of Object.values(state.cases)) {
        if (district && record.district !== district) {
            continue;
        }
        const delivery = state.work[record.id];
        if (record.status === 'looking' && record.openUntil > now) {
            referralsWaiting.push({
                id: record.id,
                district: record.district,
                expiresAt: record.openUntil,
                offers: record.offers.filter(offer => referrals.offerIsLive(offer, now)).length,
            });
        }
        if (record.status === 'booked') {
            const offer = referrals.signedOffer(record);
            const slot = calendar.slotById(state.calendar, offer.slotId);
            if (slot.end <= now) {
                const pending = referrals.pendingReschedule(record, now);
                bookingsMissing.push({
                    id: record.id,
                    provider: offer.providerId,
                    slotEnd: slot.end,
                    rescheduleId: pending?.id,
                    rescheduleExpiresAt: pending?.expiresAt,
                    rescheduleSlotEnd: pending ? state.calendar.slots[pending.slotId]?.end : undefined,
                });
            }
        }
        if (!delivery) {
            continue;
        }
        for (const stage of delivery.stages) {
            const latest = work.latestAttempt(stage);
            if (delivery.status === 'open' && latest && !latest.decision) {
                evidenceWaiting.push({ id: record.id, stage: stage.stage, evidence: latest.evidence, reportedAt: latest.recordedAt });
            }
            if (record.status === 'in_service' && stage.dueAt < now && latest?.decision !== 'accepted') {
                milestonesLate.push({ id: record.id, stage: stage.stage, dueAt: stage.dueAt });
            }
        }
        for (const invoice of delivery.invoices.filter(item => item.status === 'filed')) {
            invoicesWaiting.push({
                id: record.id,
                invoice: invoice.id,
                filedAt: invoice.filedAt,
                amount: invoice.amount,
                program: funding.reservedById(state.ledger, record.id).programId,
            });
        }
    }
    return {
        referralsWaiting: referralsWaiting.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt) || a.id.localeCompare(b.id)),
        bookingsMissing: bookingsMissing.sort((a, b) => a.slotEnd.localeCompare(b.slotEnd) || a.id.localeCompare(b.id)),
        evidenceWaiting: evidenceWaiting.sort((a, b) => a.reportedAt.localeCompare(b.reportedAt) || a.id.localeCompare(b.id)),
        milestonesLate: milestonesLate.sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.id.localeCompare(b.id)),
        invoicesWaiting: invoicesWaiting.sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.id.localeCompare(b.id)),
    };
}

export function reconcile(state: State, id: string) {
    const summary = funding.statement(state.ledger, id);
    const commitments = Object.values(state.ledger.encumbrances).filter(item => item.programId === id);
    const problems: { referral: string; code: string }[] = [];
    // 改期跨资金年度会把同一转介单的流水留在两个计划下，因此按流水里出现过的转介单逐个核对。
    const links = new Set(summary.entries.map(entry => entry.link));
    for (const commitment of commitments) {
        links.add(commitment.id);
    }
    for (const link of links) {
        const commitment = state.ledger.encumbrances[link];
        if (!commitment) {
            problems.push({ referral: link, code: 'unknown_commitment' });
            continue;
        }
        const allEntries = state.ledger.entries.filter(entry => entry.link === link);
        const posted = allEntries.reduce((counts, entry) => {
            counts[entry.kind] += entry.amount;
            return counts;
        }, { reserve: 0, release: 0, spend: 0 });
        if (posted.spend !== commitment.paid
            || posted.reserve !== posted.release + posted.spend + commitment.committed) {
            problems.push({ referral: link, code: 'ledger_unbalanced' });
        }
        // 本资金计划下的净额：承诺仍在本计划时等于在途占用，已随改期迁走时必须为零。
        const subtotal = summary.entries.filter(entry => entry.link === link).reduce((counts, entry) => {
            counts[entry.kind] += entry.amount;
            return counts;
        }, { reserve: 0, release: 0, spend: 0 });
        const remainingHere = subtotal.reserve - subtotal.release - subtotal.spend;
        const expectedHere = commitment.programId === id ? commitment.committed : 0;
        if (remainingHere < 0 || remainingHere !== expectedHere) {
            problems.push({ referral: link, code: 'ledger_unbalanced' });
        }
        const record = state.cases[link];
        if (!record || record.enterpriseId !== commitment.enterpriseId) {
            problems.push({ referral: link, code: 'owner_mismatch' });
            continue;
        }
        if (commitment.outcome === 'settled') {
            const invoice = state.work[record.id]?.invoices.find(item => item.status === 'approved');
            if (record.status !== 'settled' || !invoice?.receipt || commitment.paid !== invoice.amount
                || state.receipts[invoice.receipt] !== work.invoiceKey(state.work[record.id], invoice.id)) {
                problems.push({ referral: link, code: 'receipt_mismatch' });
            }
        }
    }
    return { ...summary, commitments: commitments.length, balanced: !problems.length, problems };
}
