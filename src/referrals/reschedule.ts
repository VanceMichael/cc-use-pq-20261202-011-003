import { addMinutes, cap, conflict, keyFor, yearOf, type Instant } from '../rules.js';
import * as calendar from '../appointments/calendar.js';
import * as catalog from '../providers/catalog.js';
import * as funding from '../delivery/funding.js';
import * as work from '../delivery/work.js';
import * as referrals from './case.js';
import type { State } from '../storage/journal.js';

export interface RescheduleInput {
    id: string;
    slotId: string;
    minutesHeld: number;
    scope: work.ScopeLine[];
    reason: string;
}

export function rescheduleHoldKey(record: referrals.Case, item: { id: string }): string {
    return keyFor(record.id, 'reschedule', item.id);
}

// 改期仅适用于已确认且尚未登记出席的预约；已出席后旧服务单不视为重新开始。
function requireBookedAndUnattended(record: referrals.Case, state: State, now: Instant): referrals.Offer {
    if (record.status !== 'booked' && record.status !== 'in_service') {
        conflict('referral_not_booked', '只有已确认且未登记出席的预约可以办理改期');
    }
    const signed = referrals.signedOffer(record);
    const hold = calendar.holdById(state.calendar, keyFor(record.id, signed.id));
    if (hold.state === 'fulfilled' || record.status === 'in_service') {
        conflict('attendance_recorded', '原时段已经登记出席，不再接受待确认的改期');
    }
    void now;
    return signed;
}

/**
 * 发起带承诺的改期：
 * 旧预约保持正式有效，企业仍可按原安排到场；新时段以真实名额占位保留到约定期限。
 * 已有的待确认改期会被本次请求取代，但记录保留可查。
 */
export function request(
    state: State,
    record: referrals.Case,
    input: RescheduleInput,
    now: Instant,
): { reschedule: referrals.Reschedule; superseded: string[] } {
    const signed = requireBookedAndUnattended(record, state, now);
    if (record.reschedules.some(item => item.id === input.id)) {
        conflict('reschedule_exists', '该改期编号已在本转介单中使用');
    }
    const slot = calendar.slotById(state.calendar, input.slotId);
    if (input.slotId === signed.slotId) {
        cap('reschedule_same_slot', '改期目标时段不能与当前正式预约相同');
    }
    if (slot.status !== 'available' || slot.start <= now) {
        conflict('slot_not_open', '目标时段已关闭或已经开始，无法承诺改期');
    }
    if (!slot.capabilities.includes(record.capability)) {
        conflict('candidate_ineligible', '目标时段不办理该服务事项');
    }
    const provider = catalog.byProvider(state.providers, slot.providerId);
    const eligibility = referrals.eligibilityFor(record, provider, state.calendar, slot.id);
    if (!eligibility) {
        conflict('candidate_ineligible', '该机构在目标时段的资质或服务范围无法覆盖请求');
    }
    const quote = work.validateScope(input.scope);
    if (quote > record.maximumQuote) {
        cap('quote_ceiling', '报价超出企业愿意接受的上限');
    }
    const targetYear = yearOf(slot.start);
    // 只确认目标年度存在可用资金计划；同一年度不要求企业重新拥有整笔可用额度。
    const program = funding.locateProgram(state.ledger, record.district, targetYear);
    const programId = program.id;
    const sameProgram = programId === signed.fundingId;
    if (sameProgram) {
        // 同一年度、费用不变（或更低）时不重新占用整笔额度；
        // 仅当报价提高时核对差额，实际入账留到最终确认。
        if (quote > signed.quote) {
            const { available } = funding.totals(state.ledger, programId, record.enterpriseId);
            if (quote - signed.quote > available) {
                conflict('limit_exceeded', '改期后报价差额超出企业可用额度，原预约继续有效');
            }
        }
    } else {
        // 跨资金年度：新承诺在确认时才入账，这里先核对新年度是否足以承诺整笔报价。
        const { available } = funding.totals(state.ledger, programId, record.enterpriseId);
        if (quote > available) {
            conflict('limit_exceeded', '新资金年度可用额度不足，原预约继续有效');
        }
    }
    // 企业在该目标时段不能已有其他正式预约（旧预约本身与不同时段不重叠则放行）
    referrals.ensureNoOverlap(state.cases, record, state.calendar, slot.id);

    const superseded: string[] = [];
    for (const previous of record.reschedules.filter(item => referrals.rescheduleIsLive(item, now))) {
        referrals.resolveReschedule(previous, 'superseded', now, '企业发起了新的改期协商');
        calendar.release(state.calendar, rescheduleHoldKey(record, previous), now, '被更新的改期请求取代');
        superseded.push(previous.id);
    }

    const expiresAt = addMinutes(now, input.minutesHeld);
    const item: referrals.Reschedule = {
        id: input.id,
        slotId: slot.id,
        providerId: provider.id,
        fundingId: programId,
        eligibility,
        scope: input.scope,
        quote,
        reason: input.reason,
        requestedAt: now,
        expiresAt,
        previousOfferId: signed.id,
        previousSlotId: signed.slotId,
        status: 'pending',
    };
    record.reschedules.push(item);
    calendar.occupy(state.calendar, slot.id, rescheduleHoldKey(record, item), record.id, expiresAt, now);
    return { reschedule: item, superseded: superseded.sort() };
}

/**
 * 最终确认改期：只有本步骤成功才更换正式预约。
 * 资质、名额或资金任一不满足时整体失败，旧预约继续有效，企业仍可登记出席。
 */
export function confirm(
    state: State,
    record: referrals.Case,
    item: referrals.Reschedule,
    now: Instant,
) {
    requireBookedAndUnattended(record, state, now);
    if (item.status !== 'pending') {
        conflict('reschedule_not_pending', '该改期承诺已经处理，不能重复确认');
    }
    if (item.expiresAt <= now) {
        conflict('reschedule_expired', '改期确认期限已届满，请重新发起改期');
    }
    const signed = referrals.signedOffer(record);
    if (item.previousOfferId !== signed.id || item.previousSlotId !== signed.slotId) {
        conflict('reschedule_outdated', '改期依据的原预约已变化，请回读后重新办理');
    }
    const slot = calendar.slotById(state.calendar, item.slotId);
    if (slot.status !== 'available' || slot.start <= now) {
        conflict('slot_not_open', '目标时段已关闭或已经开始，原预约继续有效');
    }
    const provider = catalog.byProvider(state.providers, item.providerId);
    const eligibility = referrals.eligibilityFor(record, provider, state.calendar, item.slotId);
    if (!eligibility || eligibility.accreditationId !== item.eligibility.accreditationId) {
        conflict('offer_evidence_changed', '机构资质已变化，无法按原依据改期，原预约继续有效');
    }
    referrals.ensureNoOverlap(state.cases, record, state.calendar, item.slotId);

    // 资金重新承诺：跨资金年度先占用新计划，成功后才释放旧额度；同计划仅处理差额。
    funding.recommit(
        state.ledger, record.id, item.fundingId, item.quote, now,
        item.fundingId === signed.fundingId ? '同年度改期调整费用承诺' : '改期跨资金年度重新承诺',
    );

    const offerId = 'reschedule-' + item.id;
    if (record.offers.some(offer => offer.id === offerId)) {
        conflict('offer_exists', '该改期生成的邀约编号已存在');
    }
    const offer: referrals.Offer = {
        id: offerId,
        slotId: slot.id,
        providerId: provider.id,
        fundingId: item.fundingId,
        eligibility,
        scope: item.scope,
        quote: item.quote,
        offeredAt: now,
        expiresAt: item.expiresAt,
        status: 'accepted',
        resolvedAt: now,
        reason: '改期确认：' + item.reason,
    };
    record.offers.push(offer);

    // 先把新时段的保留占位转成正式占位，再释放旧时段，两项承诺在记录上各自留痕。
    calendar.convertHold(
        state.calendar,
        rescheduleHoldKey(record, item),
        keyFor(record.id, offer.id),
        now,
    );
    calendar.release(state.calendar, keyFor(record.id, signed.id), now, '改期确认后释放原时段');

    record.acceptedOffer = offer.id;
    referrals.resolveReschedule(item, 'confirmed', now, '企业最终确认改期');
    work.rebaseWork(work.workById(state.work, record.id), slot.start, now);

    return {
        referral: record,
        reschedule: item,
        appointment: calendar.holdById(state.calendar, keyFor(record.id, offer.id)),
        previousAppointment: calendar.holdById(state.calendar, keyFor(record.id, signed.id)),
        work: state.work[record.id],
    };
}

/** 企业或办事员放弃待确认改期，新时段名额释放，原预约不受影响。 */
export function decline(
    state: State,
    record: referrals.Case,
    item: referrals.Reschedule,
    now: Instant,
    note: string,
): referrals.Reschedule {
    requireBookedAndUnattended(record, state, now);
    const expired = item.status === 'pending' && item.expiresAt <= now;
    referrals.resolveReschedule(item, expired ? 'expired' : 'declined', now, note);
    calendar.release(state.calendar, rescheduleHoldKey(record, item), now, expired ? '改期确认期限届满' : note);
    return item;
}

/** 内部清理：出席、终止、时段关闭、资质变化等场景取消仍保留的改期承诺。 */
export function cancel(
    state: State,
    record: referrals.Case,
    item: referrals.Reschedule,
    now: Instant,
    status: 'cancelled' | 'expired' | 'superseded',
    note: string,
): void {
    if (item.status !== 'pending') {
        return;
    }
    referrals.resolveReschedule(item, status, now, note);
    calendar.release(state.calendar, rescheduleHoldKey(record, item), now, note);
}

/** 落盘清理已过确认期限的改期承诺，原预约不动。 */
export function sweepExpired(state: State, now: Instant): string[] {
    const expired: string[] = [];
    for (const record of Object.values(state.cases)) {
        for (const item of record.reschedules.filter(candidate =>
            candidate.status === 'pending' && candidate.expiresAt <= now)) {
            cancel(state, record, item, now, 'expired', '改期确认期限届满');
            expired.push(rescheduleHoldKey(record, item));
        }
    }
    return expired.sort();
}
