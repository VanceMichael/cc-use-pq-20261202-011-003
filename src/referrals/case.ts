import { cap, conflict, missing, overlaps, type Instant } from '../rules.js';
import { availability, slotById, type Calendar } from '../appointments/calendar.js';
import { evidenceFor, type Capability, type Eligibility, type Provider } from '../providers/catalog.js';
import type { ScopeLine } from '../delivery/work.js';

export interface RequestInput {
    id: string;
    enterpriseId: string;
    district: string;
    capability: Capability;
    summary: string;
    openFrom: Instant;
    openUntil: Instant;
    maximumQuote: number;
}

export interface Offer {
    id: string;
    slotId: string;
    providerId: string;
    fundingId: string;
    eligibility: Eligibility;
    scope: ScopeLine[];
    quote: number;
    offeredAt: Instant;
    expiresAt: Instant;
    status: 'held' | 'accepted' | 'withdrawn' | 'expired';
    resolvedAt?: Instant;
    reason?: string;
}

export type RescheduleStatus = 'pending' | 'confirmed' | 'declined' | 'expired' | 'cancelled' | 'superseded';

export interface Reschedule {
    id: string;
    slotId: string;
    providerId: string;
    fundingId: string;
    eligibility: Eligibility;
    scope: ScopeLine[];
    quote: number;
    reason: string;
    requestedAt: Instant;
    expiresAt: Instant;
    previousOfferId: string;
    previousSlotId: string;
    status: RescheduleStatus;
    decidedAt?: Instant;
    decisionNote?: string;
}

export interface Case extends RequestInput {
    openedAt: Instant;
    status: 'looking' | 'booked' | 'in_service' | 'ended' | 'cancelled' | 'settled';
    offers: Offer[];
    reschedules: Reschedule[];
    acceptedOffer?: string;
    finalizedAt?: Instant;
    finalReason?: string;
}

export function openCase(cases: Record<string, Case>, input: RequestInput, now: Instant): Case {
    if (cases[input.id]) {
        conflict('referral_exists', '该转介请求编号已使用');
    }
    if (input.openFrom < now || input.openFrom >= input.openUntil) {
        cap('referral_window', '服务窗口应在现在或未来且结束须晚于起始');
    }
    if ((Date.parse(input.openUntil) - Date.parse(input.openFrom)) > 90 * 24 * 60 * 60_000) {
        cap('referral_window_long', '转介服务窗口不可超过九十天');
    }
    const record: Case = { ...input, openedAt: now, status: 'looking', offers: [], reschedules: [] };
    cases[record.id] = record;
    return record;
}

export function byCase(cases: Record<string, Case>, id: string): Case {
    return cases[id] ?? missing('referral_missing', '没有查到该转介请求');
}

export function requireLooking(record: Case, now: Instant): void {
    if (record.status !== 'looking' || record.openUntil <= now) {
        conflict('referral_not_looking', '该请求已关闭、已约定服务或超过服务期限');
    }
}

export function offerById(record: Case, id: string): Offer {
    return record.offers.find(offer => offer.id === id) ?? missing('offer_missing', '没有查到该邀约');
}

export function signedOffer(record: Case): Offer {
    if (!record.acceptedOffer) {
        conflict('referral_unbooked', '当前请求尚未确认机构和服务时段');
    }
    return offerById(record, record.acceptedOffer);
}

export function addOffer(record: Case, offer: Offer, now: Instant): Offer {
    requireLooking(record, now);
    if (record.offers.some(item => item.id === offer.id)) {
        conflict('offer_exists', '该邀约编号已在本转介单中使用');
    }
    if (offer.quote > record.maximumQuote) {
        cap('quote_ceiling', '报价超出企业愿意接受的上限');
    }
    if (record.offers.some(item => item.providerId === offer.providerId && offerIsLive(item, now))) {
        conflict('provider_has_offer', '同一机构已有该企业待处理的邀约');
    }
    if (record.offers.filter(item => offerIsLive(item, now)).length >= 3) {
        conflict('offer_limit', '一个转介单同时最多保留三个待确认时段');
    }
    record.offers.push(offer);
    return offer;
}

export function offerIsLive(offer: Offer, now: Instant): boolean {
    return offer.status === 'held' && offer.expiresAt > now;
}

export function resolveOffer(offer: Offer, resolution: 'withdrawn' | 'expired', now: Instant, reason: string): void {
    if (offer.status !== 'held') {
        conflict('offer_not_live', '已处理的邀约不能撤销');
    }
    offer.status = resolution;
    offer.resolvedAt = now;
    offer.reason = reason;
}

export function sign(record: Case, offer: Offer, now: Instant): Case {
    requireLooking(record, now);
    if (!offerIsLive(offer, now)) {
        conflict('offer_not_live', '邀约已处理或过期，请重新选择');
    }
    offer.status = 'accepted';
    offer.resolvedAt = now;
    record.acceptedOffer = offer.id;
    record.status = 'booked';
    return record;
}

export function canAttend(record: Case): void {
    if (record.status !== 'booked') {
        conflict('referral_not_booked', '只有已确认并未开始的预约可登记出席');
    }
}

export function startCase(record: Case): void {
    canAttend(record);
    record.status = 'in_service';
}

export function endCase(record: Case, now: Instant, reason: string): void {
    if (record.status !== 'looking' && record.status !== 'booked' && record.status !== 'in_service') {
        conflict('referral_finished', '该转介已结束');
    }
    record.status = record.status === 'in_service' ? 'ended' : 'cancelled';
    record.finalizedAt = now;
    record.finalReason = reason;
}

export function settleCase(record: Case, now: Instant): void {
    if (record.status !== 'in_service' && record.status !== 'ended') {
        conflict('referral_not_settleable', '当前转介状态不能结算');
    }
    record.status = 'settled';
    record.finalizedAt ??= now;
}

export function eligibilityFor(record: Case, provider: Provider, calendar: Calendar, slotId: string) {
    const slot = slotById(calendar, slotId);
    if (slot.providerId !== provider.id
        || slot.start < record.openFrom || slot.end > record.openUntil
        || !slot.capabilities.includes(record.capability)) {
        return undefined;
    }
    return evidenceFor(provider, {
        district: record.district,
        capability: record.capability,
        from: slot.start,
        to: slot.end,
    });
}

export function candidates(record: Case, directory: Record<string, Provider>, calendar: Calendar, now: Instant) {
    requireLooking(record, now);
    return Object.values(calendar.slots)
        .flatMap(slot => {
            const provider = directory[slot.providerId];
            if (!provider) {
                return [];
            }
            const eligibility = eligibilityFor(record, provider, calendar, slot.id);
            const remaining = availability(calendar, slot, now);
            if (!eligibility || remaining < 1) {
                return [];
            }
            return [{
                slotId: slot.id,
                providerId: provider.id,
                label: provider.label,
                start: slot.start,
                end: slot.end,
                remaining,
                ...eligibility,
            }];
        })
        .sort((a, b) => Number(b.local) - Number(a.local) || a.start.localeCompare(b.start) || a.slotId.localeCompare(b.slotId));
}

export function ensureNoOverlap(cases: Record<string, Case>, record: Case, calendar: Calendar, slotId: string): void {
    const slot = slotById(calendar, slotId);
    for (const other of Object.values(cases)) {
        if (other.id !== record.id && other.enterpriseId === record.enterpriseId && other.status === 'booked') {
            const promised = slotById(calendar, signedOffer(other).slotId);
            if (overlaps(slot.start, slot.end, promised.start, promised.end)) {
                conflict('enterprise_overlap', '企业在该时段已有一笔正式服务预约');
            }
        }
    }
}

export function rescheduleById(record: Case, id: string): Reschedule {
    return record.reschedules.find(item => item.id === id)
        ?? missing('reschedule_missing', '没有查到该改期承诺');
}

export function pendingReschedule(record: Case, now: Instant): Reschedule | undefined {
    return record.reschedules.find(item => item.status === 'pending' && item.expiresAt > now);
}

export function rescheduleIsLive(item: Reschedule, now: Instant): boolean {
    return item.status === 'pending' && item.expiresAt > now;
}

export function resolveReschedule(item: Reschedule, status: Exclude<RescheduleStatus, 'pending'>, now: Instant, note: string): void {
    if (item.status !== 'pending') {
        conflict('reschedule_not_pending', '该改期承诺已经处理，不能重复办理');
    }
    item.status = status;
    item.decidedAt = now;
    item.decisionNote = note;
}

export function rescheduleEffectiveStatus(item: Reschedule, now: Instant): RescheduleStatus {
    return item.status === 'pending' && item.expiresAt <= now ? 'expired' : item.status;
}

export function caseStatus(record: Case, now: Instant) {
    return {
        ...record,
        windowClosed: record.openUntil <= now,
        offers: record.offers.map(offer => ({
            ...offer,
            effectiveStatus: offer.status === 'held' && !offerIsLive(offer, now) ? 'expired' : offer.status,
        })),
        reschedules: record.reschedules.map(item => ({
            ...item,
            effectiveStatus: rescheduleEffectiveStatus(item, now),
        })),
    };
}
