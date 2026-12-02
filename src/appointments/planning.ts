import { cap, conflict, overlaps, type Instant } from '../rules.js';
import { evidenceFor } from '../providers/catalog.js';
import { offerIsLive, type Case } from '../referrals/case.js';
import { totals } from '../delivery/funding.js';
import type { State } from '../storage/journal.js';
import { availability, occupying, slotById, type Calendar } from './calendar.js';

export function resize(calendar: Calendar, id: string, capacity: number, now: Instant) {
    const slot = slotById(calendar, id);
    if (slot.status !== 'available' || slot.start <= now) {
        conflict('slot_not_adjustable', '仅未来且开放的时段可以调整容量');
    }
    const claims = Object.values(calendar.holds).filter(hold => hold.slotId === id && occupying(hold, now));
    if (capacity < claims.length) {
        conflict('allocated_capacity', '调整后容量会低于已经承诺或仍在保留的名额');
    }
    slot.capacity = capacity;
    return { slot, remaining: capacity - claims.length };
}

type Bottleneck = 'no_accreditation' | 'no_open_hours' | 'no_capacity' | 'no_active_fund' | 'no_remaining_fund';

function barriers(state: State, record: Case, now: Instant) {
    const eligibility = Object.values(state.providers)
        .filter(provider => provider.status === 'active' && provider.accreditations.some(item =>
            item.capability === record.capability && item.districts.includes(record.district)
            && item.endsAt > now && overlaps(item.startsAt, item.endsAt, record.openFrom, record.openUntil)));
    if (!eligibility.length) {
        return ['no_accreditation'] as Bottleneck[];
    }
    const providers = new Map(eligibility.map(provider => [provider.id, provider]));
    const open = Object.values(state.calendar.slots)
        .filter(slot => slot.status === 'available' && slot.start > now
            && slot.start >= record.openFrom && slot.end <= record.openUntil
            && slot.capabilities.includes(record.capability)
            && providers.has(slot.providerId)
            && evidenceFor(providers.get(slot.providerId)!, {
                district: record.district,
                capability: record.capability,
                from: slot.start,
                to: slot.end,
            }));
    if (!open.length) {
        return ['no_open_hours'] as Bottleneck[];
    }
    const findings: Bottleneck[] = [];
    const years = new Set(open.map(slot => Number(slot.start.substring(0, 4))));
    const programs = Object.values(state.ledger.programs)
        .filter(program => program.district === record.district && years.has(program.year) && !program.archivedAt);
    if (!programs.length) {
        findings.push('no_active_fund');
    } else if (!programs.some(program => totals(state.ledger, program.id, record.enterpriseId).available > 0)) {
        findings.push('no_remaining_fund');
    }
    if (!open.some(slot => availability(state.calendar, slot, now))) {
        findings.push('no_capacity');
    }
    return findings;
}

export function outlook(state: State, from: Instant, to: Instant, now: Instant, district?: string) {
    if (from >= to || Date.parse(to) - Date.parse(from) > 45 * 86_400_000) {
        cap('outlook_window', '调度展望须限定在最多四十五天的正向时间段');
    }
    const pending = Object.values(state.cases)
        .filter(record => record.status === 'looking' && record.openUntil > now
            && (!district || record.district === district)
            && overlaps(from, to, record.openFrom, record.openUntil))
        .map(record => ({
            id: record.id,
            capability: record.capability,
            district: record.district,
            windowEnds: record.openUntil,
            pendingInvites: record.offers.filter(offer => offerIsLive(offer, now)).length,
            barriers: barriers(state, record, now),
        }))
        .sort((a, b) => a.windowEnds.localeCompare(b.windowEnds) || a.id.localeCompare(b.id));
    const regions = new Map<string, Map<string, { looking: number; withoutOffers: number; blocked: number }>>();
    for (const record of pending) {
        const counts = regions.get(record.district) ?? new Map();
        const summary = counts.get(record.capability) ?? { looking: 0, withoutOffers: 0, blocked: 0 };
        summary.looking += 1;
        summary.withoutOffers += Number(record.pendingInvites === 0);
        summary.blocked += Number(record.pendingInvites === 0 && record.barriers.length > 0);
        regions.set(record.district, counts);
        counts.set(record.capability, summary);
    }
    return {
        asOf: now,
        from,
        to,
        regions: [...regions].map(([district, counts]) => ({
            district,
            demands: [...counts].map(([capability, counters]) => ({ capability, ...counters }))
                .sort((a, b) => a.capability.localeCompare(b.capability)),
        })).sort((a, b) => a.district.localeCompare(b.district)),
        pending,
    };
}
