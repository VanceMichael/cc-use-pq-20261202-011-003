import { cap, conflict, missing, overlaps, type Instant } from '../rules.js';
import type { Capability } from '../providers/catalog.js';

export interface SlotInput {
    id: string;
    providerId: string;
    start: Instant;
    end: Instant;
    capacity: number;
    capabilities: Capability[];
}

export interface Slot extends SlotInput {
    status: 'available' | 'closed';
    closedAt?: Instant;
    closeReason?: string;
}

export interface Hold {
    id: string;
    slotId: string;
    referralId: string;
    expiresAt: Instant;
    state: 'held' | 'confirmed' | 'released' | 'fulfilled';
    changedAt: Instant;
    releaseReason?: string;
}

export interface Calendar {
    slots: Record<string, Slot>;
    holds: Record<string, Hold>;
}

export function slotById(calendar: Calendar, id: string): Slot {
    return calendar.slots[id] ?? missing('slot_missing', '没有查到服务时段');
}

export function holdById(calendar: Calendar, id: string): Hold {
    return calendar.holds[id] ?? missing('hold_missing', '没有查到预约占位');
}

export function addSlot(calendar: Calendar, input: SlotInput, now: Instant): Slot {
    if (calendar.slots[input.id]) {
        conflict('slot_exists', '该时段编号已登记');
    }
    const duration = (Date.parse(input.end) - Date.parse(input.start)) / 60_000;
    if (input.start <= now || duration < 15 || duration > 480) {
        cap('invalid_slot_window', '开放时段应在未来，单段为十五分钟到八小时');
    }
    if (!input.capabilities.length || new Set(input.capabilities).size !== input.capabilities.length) {
        cap('invalid_slot_capabilities', '服务时段须列出可办理事项且不能重复');
    }
    if (Object.values(calendar.slots).some(slot => slot.status === 'available'
        && slot.providerId === input.providerId
        && overlaps(slot.start, slot.end, input.start, input.end))) {
        conflict('provider_overlap', '同一机构的可用服务时段不可重叠，请调整现有容量');
    }
    const slot: Slot = { ...input, status: 'available' };
    calendar.slots[slot.id] = slot;
    return slot;
}

export function occupying(hold: Hold, now: Instant): boolean {
    return hold.state === 'confirmed' || (hold.state === 'held' && now < hold.expiresAt);
}

export function availability(calendar: Calendar, slot: Slot, now: Instant): number {
    if (slot.status !== 'available' || now >= slot.start) {
        return 0;
    }
    const used = Object.values(calendar.holds).filter(hold => hold.slotId === slot.id && occupying(hold, now)).length;
    return Math.max(0, slot.capacity - used);
}

export function occupy(
    calendar: Calendar,
    slotId: string,
    holdId: string,
    referralId: string,
    expiresAt: Instant,
    now: Instant,
): Hold {
    const slot = slotById(calendar, slotId);
    if (calendar.holds[holdId]) {
        conflict('hold_exists', '该占位编号已使用');
    }
    if (!availability(calendar, slot, now)) {
        conflict('slot_full', '该时段已经没有可承诺的名额');
    }
    if (expiresAt <= now || expiresAt > slot.start) {
        cap('hold_expiry', '保留期限须晚于当前时间且不可超过服务开始');
    }
    const hold: Hold = {
        id: holdId,
        slotId,
        referralId,
        expiresAt,
        state: 'held',
        changedAt: now,
    };
    calendar.holds[holdId] = hold;
    return hold;
}

export function confirm(calendar: Calendar, id: string, now: Instant): Hold {
    const hold = holdById(calendar, id);
    const slot = slotById(calendar, hold.slotId);
    if (hold.state !== 'held' || hold.expiresAt <= now
        || slot.status !== 'available' || slot.start <= now) {
        conflict('hold_not_confirmable', '该预约占位已失效，需重新办理邀约');
    }
    hold.state = 'confirmed';
    hold.changedAt = now;
    return hold;
}

export function release(calendar: Calendar, id: string, now: Instant, reason: string): void {
    const hold = holdById(calendar, id);
    if (hold.state === 'fulfilled') {
        conflict('hold_fulfilled', '已经出席的预约保留原有记录');
    }
    if (hold.state === 'released') {
        return;
    }
    hold.state = 'released';
    hold.changedAt = now;
    hold.releaseReason = reason;
}

/**
 * 改期确认时把保留新时段的占位转为正式预约占位，沿用原转介单/邀约的编号规则。
 * 旧的正式占位由调用方另行释放，保证同一时间两项承诺都可回查。
 */
export function convertHold(calendar: Calendar, fromId: string, toId: string, now: Instant): Hold {
    const hold = holdById(calendar, fromId);
    if (hold.state !== 'held' || hold.expiresAt <= now) {
        conflict('hold_not_confirmable', '待确认的新时段保留已失效，需重新发起改期');
    }
    if (calendar.holds[toId]) {
        conflict('hold_exists', '该预约编号已存在占位记录');
    }
    delete calendar.holds[fromId];
    hold.id = toId;
    hold.state = 'confirmed';
    hold.changedAt = now;
    delete hold.releaseReason;
    calendar.holds[toId] = hold;
    return hold;
}

export function fulfill(calendar: Calendar, id: string, now: Instant): void {
    const hold = holdById(calendar, id);
    const slot = slotById(calendar, hold.slotId);
    if (hold.state !== 'confirmed' || now < slot.start) {
        conflict('cannot_attend', '只可在已确认的服务时段开始后登记履约');
    }
    hold.state = 'fulfilled';
    hold.changedAt = now;
}

export function closeSlot(calendar: Calendar, id: string, now: Instant, reason: string): Slot {
    const slot = slotById(calendar, id);
    if (slot.status !== 'available' || slot.start <= now) {
        conflict('slot_not_closeable', '仅未来且开放的时段可关闭');
    }
    if (Object.values(calendar.holds).some(hold => hold.slotId === id && hold.state === 'confirmed')) {
        conflict('slot_has_booking', '该时段已有正式承诺，需要先按办事流程处理预约');
    }
    slot.status = 'closed';
    slot.closedAt = now;
    slot.closeReason = reason;
    return slot;
}

export function slotsInWindow(calendar: Calendar, from: Instant, to: Instant, now: Instant, providerId?: string) {
    if (from >= to) {
        cap('slot_query_window', '查询结束须晚于起始');
    }
    return Object.values(calendar.slots)
        .filter(slot => overlaps(from, to, slot.start, slot.end) && (!providerId || slot.providerId === providerId))
        .map(slot => ({ ...slot, remaining: availability(calendar, slot, now) }))
        .sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
}
