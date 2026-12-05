import assert from 'node:assert/strict';
import test from 'node:test';
import {
    base, book, desk, e1, e2, end, finance, harness, offer, p1, p2, referral, reschedule,
    scope, seed, start, timedSlot,
} from './support.js';

const window = '?from=2026-12-07T09:00:00Z&to=2026-12-11T00:00:00Z';
const altStart = '2026-12-09T10:00:00.000Z';
const altEnd = '2026-12-09T11:00:00.000Z';

async function seedAlternativeSlot(h: Awaited<ReturnType<typeof harness>>, id = 'slot2', capacity = 1) {
    await h.ok('/slots', p1, timedSlot(id, altStart, altEnd, p1.id, capacity));
}

test('改期协商期间两项承诺并列，确认才更换正式预约并重算未开始期限', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 2 });
    await book(h);
    await seedAlternativeSlot(h);
    const requested = await h.ok('/referrals/r1/reschedules', e1, reschedule('rs1', 'slot2'));
    assert.equal(requested.result.reschedule.status, 'pending');
    assert.equal(requested.result.superseded.length, 0);

    // 新时段被真实占位保留，旧时段仍为正式确认
    const slots = await h.get('/slots' + window, p1);
    assert.equal(slots.find((item: { id: string }) => item.id === 'slot2').remaining, 0);
    assert.equal(slots.find((item: { id: string }) => item.id === 'slot1').remaining, 1);
    let view = await h.get('/referrals/r1', e1);
    assert.equal(view.status, 'booked');
    assert.equal(view.activeRescheduleId, 'rs1');
    assert.equal(view.reschedules[0].effectiveStatus, 'pending');
    assert.equal(view.reschedules[0].live, true);
    assert.equal(view.reschedules[0].hold.state, 'held');
    assert.equal(view.appointment.state, 'confirmed');
    assert.equal(view.appointment.slotId, 'slot1');

    // 协商期间企业仍可按原安排出席；一旦出席，待确认改期终止
    h.setTime(start);
    await h.ok('/referrals/r1/attend', p1, {});
    view = await h.get('/referrals/r1', e1);
    assert.equal(view.status, 'in_service');
    assert.equal(view.activeRescheduleId, undefined);
    assert.equal(view.reschedules[0].effectiveStatus, 'cancelled');
    await h.denied('/referrals/r1/reschedules/rs1/confirm', e1, {}, 409, 'attendance_recorded');
    // 新时段名额已释放
    h.setTime(base);
    const afterAttend = await h.get('/slots' + window, p1);
    assert.equal(afterAttend.find((item: { id: string }) => item.id === 'slot2').remaining, 1);
});

test('确认改期生成新正式预约，旧确认与改期理由保留，旧服务单不重新开始', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 2 });
    await book(h);
    await seedAlternativeSlot(h);
    await h.ok('/referrals/r1/reschedules', e1, reschedule('rs1', 'slot2', { reason: '客户验厂改期' }));
    const outcome = await h.ok('/referrals/r1/reschedules/rs1/confirm', e1, {});
    assert.equal(outcome.result.reschedule.status, 'confirmed');
    assert.equal(outcome.result.appointment.state, 'confirmed');
    assert.equal(outcome.result.appointment.slotId, 'slot2');
    assert.equal(outcome.result.previousAppointment.state, 'released');
    assert.equal(outcome.result.previousAppointment.releaseReason, '改期确认后释放原时段');
    // 未开始的履约事项按新时段重算（intake withinHours=2）
    assert.equal(outcome.result.work.stages[0].dueAt, '2026-12-09T12:00:00.000Z');
    assert.equal(outcome.result.work.start, altStart);

    const view = await h.get('/referrals/r1', e1);
    assert.equal(view.status, 'booked');
    assert.equal(view.acceptedOffer, 'reschedule-rs1');
    assert.equal(view.activeRescheduleId, undefined);
    // 历史可查：原邀约仍是 accepted，改期理由保留在新邀约与改期记录上
    const original = view.offers.find((entry: { id: string }) => entry.id === 'o1');
    const replacement = view.offers.find((entry: { id: string }) => entry.id === 'reschedule-rs1');
    assert.equal(original.status, 'accepted');
    assert.equal(replacement.reason, '改期确认：客户验厂改期');
    assert.equal(view.reschedules[0].decisionNote, '企业最终确认改期');
    assert.equal(view.reschedules[0].previousSlotId, 'slot1');
    // 资金承诺仍是同一笔，同年度同费用不产生新流水
    const fund = await h.get('/funds/fund', finance);
    assert.deepEqual(fund.entries.map((entry: { kind: string }) => entry.kind), ['reserve']);
    assert.equal(fund.reserved, 6000);
    assert.equal((await h.get('/funds/fund/reconcile', finance)).balanced, true);

    // 新时段可以正常登记出席，履约单沿用
    h.setTime(altStart);
    await h.ok('/referrals/r1/attend', p1, {});
    const attended = await h.get('/referrals/r1', e1);
    assert.equal(attended.status, 'in_service');
    assert.equal(attended.delivery.stages[0].attempts.length, 0);
});

test('同年度费用不变不要求重新拥有整笔额度，费用差额仅按差额校验', async t => {
    const h = await harness(t);
    // 企业额度上限就是 6000，确认预约后可用为 0
    await seed(h, { capacity: 2, budget: 50000, enterpriseLimit: 6000 });
    await book(h);
    await seedAlternativeSlot(h);
    // 同费用改期：即使企业已无整笔可用额度，仍可发起并确认
    await h.ok('/referrals/r1/reschedules', e1, reschedule('rs1', 'slot2'));
    const confirmed = await h.ok('/referrals/r1/reschedules/rs1/confirm', e1, {});
    assert.equal(confirmed.result.reschedule.status, 'confirmed');
    const fund = await h.get('/funds/fund', finance);
    assert.equal(fund.reserved, 6000);
    assert.deepEqual(fund.entries.map((entry: { kind: string }) => entry.kind), ['reserve']);

    // 提高费用的改期：差额超出可用额度时在发起阶段即被拒绝，旧预约有效
    const bigger = scope.map((line, index) => index === 2 ? { ...line, amount: 3100 } : line);
    // 当前正式预约已在 slot2，另开一个目标时段承载提高报价的改期
    await h.ok('/slots', p1, timedSlot('slot3', '2026-12-09T14:00:00.000Z', '2026-12-09T15:00:00.000Z', p1.id, 1));
    await h.denied('/referrals/r1/reschedules', e1, reschedule('rs2', 'slot3', { scope: bigger }),
        409, 'limit_exceeded');
    const view = await h.get('/referrals/r1', e1);
    assert.equal(view.reschedules.length, 1);
    assert.equal(view.appointment.slotId, 'slot2');
});

test('跨资金年度按新年度重新承诺，新承诺成功后释放旧额度', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 2 });
    await h.ok('/funds', finance, {
        id: 'fund27', district: 'north', year: 2027, budget: 9000, enterpriseLimit: 9000,
    });
    await h.ok('/slots', p1, timedSlot('slotNext', '2027-01-05T10:00:00.000Z', '2027-01-05T11:00:00.000Z', p1.id, 1));
    // 转介单服务窗口覆盖到新年度（资质截止 2027-03-01，窗口最长九十天）
    await h.ok('/referrals', e1, {
        ...referral(), openFrom: '2026-12-08T00:00:00.000Z', openUntil: '2027-01-10T00:00:00.000Z',
    });
    await h.ok('/referrals/r1/offers', p1, offer());
    await h.ok('/referrals/r1/offers/o1/accept', e1, {});
    await h.ok('/referrals/r1/reschedules', e1, reschedule('rs1', 'slotNext', { minutesHeld: 240 }));

    // 协商期间旧年度额度仍占用，新年度尚未入账
    let fund26 = await h.get('/funds/fund', finance);
    let fund27 = await h.get('/funds/fund27', finance);
    assert.equal(fund26.reserved, 6000);
    assert.equal(fund27.reserved, 0);

    const outcome = await h.ok('/referrals/r1/reschedules/rs1/confirm', e1, {});
    assert.equal(outcome.result.reschedule.fundingId, 'fund27');
    fund26 = await h.get('/funds/fund', finance);
    fund27 = await h.get('/funds/fund27', finance);
    // 旧年度：占用已释放；新年度：完成承诺
    assert.equal(fund26.reserved, 0);
    assert.equal(fund27.reserved, 6000);
    assert.deepEqual(fund26.entries.map((entry: { kind: string }) => entry.kind), ['reserve', 'release']);
    assert.deepEqual(fund27.entries.map((entry: { kind: string }) => entry.kind), ['reserve']);
    // 流水顺序保证先新后旧（新年度 reserve 入账后才登记旧年度 release）
    const ordered = [...fund26.entries, ...fund27.entries]
        .sort((left: { seq: number }, right: { seq: number }) => left.seq - right.seq);
    assert.deepEqual(ordered.map((entry: { programId: string; kind: string }) => `${entry.programId}:${entry.kind}`),
        ['fund:reserve', 'fund27:reserve', 'fund:release']);
    assert.equal((await h.get('/funds/fund/reconcile', finance)).balanced, true);
    assert.equal((await h.get('/funds/fund27/reconcile', finance)).balanced, true);

    const view = await h.get('/referrals/r1', e1);
    assert.equal(view.funding.programId, 'fund27');
    assert.equal(view.appointment.slotId, 'slotNext');
});

test('新年度额度不足时确认失败，旧预约继续有效且仍可出席', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 2 });
    await h.ok('/funds', finance, {
        id: 'fund27', district: 'north', year: 2027, budget: 5000, enterpriseLimit: 5000,
    });
    await h.ok('/slots', p1, timedSlot('slotNext', '2027-01-05T10:00:00.000Z', '2027-01-05T11:00:00.000Z', p1.id, 1));
    await h.ok('/referrals', e1, {
        ...referral(), openFrom: '2026-12-08T00:00:00.000Z', openUntil: '2027-01-10T00:00:00.000Z',
    });
    await h.ok('/referrals/r1/offers', p1, offer());
    await h.ok('/referrals/r1/offers/o1/accept', e1, {});
    await h.denied('/referrals/r1/reschedules', e1, reschedule('rs1', 'slotNext'), 409, 'limit_exceeded');

    const view = await h.get('/referrals/r1', e1);
    assert.equal(view.status, 'booked');
    assert.equal(view.appointment.slotId, 'slot1');
    assert.equal(view.appointment.state, 'confirmed');
    assert.equal(view.reschedules.length, 0);
    assert.equal(view.funding.programId, 'fund');
    assert.equal(view.funding.committed, 6000);
    // 旧预约照常出席
    h.setTime(start);
    await h.ok('/referrals/r1/attend', p1, {});
    assert.equal((await h.get('/referrals/r1', e1)).status, 'in_service');
});

test('资质或名额在协商期间失效时确认被拒，旧预约保持有效', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 2 });
    await book(h);
    await seedAlternativeSlot(h);
    await h.ok('/referrals/r1/reschedules', e1, reschedule('rs1', 'slot2'));
    // 机构资质改到不再覆盖 north，待确认改期被取消
    const prior = (await h.get('/providers/p1', desk)).accreditations;
    await h.ok('/providers/p1/accreditation', desk, {
        revision: 1,
        accreditations: [{ ...prior[0], id: 'p1-acc2', districts: ['south'] }],
    });
    const view = await h.get('/referrals/r1', e1);
    assert.equal(view.reschedules[0].effectiveStatus, 'cancelled');
    assert.equal(view.reschedules[0].decisionNote, '机构服务资质变更');
    assert.equal(view.appointment.state, 'confirmed');
    await h.denied('/referrals/r1/reschedules/rs1/confirm', e1, {}, 409, 'reschedule_not_pending');
});

test('原预约届期不可履行时两项承诺分别列清，不显示为已经改期', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 2 });
    await book(h);
    await seedAlternativeSlot(h);
    await h.ok('/referrals/r1/reschedules', e1, reschedule('rs1', 'slot2', { minutesHeld: 2880 }));
    // 时间越过原时段结束：原预约已不可履行，但状态仍是 booked，绝不标记为已改期
    h.setTime(end);
    const pending = await h.get('/operations/pending', desk);
    const entry = pending.bookingsMissing.find((item: { id: string }) => item.id === 'r1');
    assert.equal(entry.rescheduleId, 'rs1');
    assert.equal(entry.rescheduleSlotEnd, altEnd);
    const view = await h.get('/referrals/r1', e1);
    assert.equal(view.status, 'booked');
    assert.equal(view.appointmentUnperformable, true);
    assert.equal(view.appointment.slotId, 'slot1');
    assert.equal(view.activeRescheduleId, 'rs1');
    assert.equal(view.reschedules[0].effectiveStatus, 'pending');
    // 办事员仍可关闭原服务单，待确认改期一并取消
    await h.ok('/referrals/r1/terminate', desk, { reason: '原时段届期未到场，关闭原预约' });
    const closed = await h.get('/referrals/r1', e1);
    assert.equal(closed.status, 'cancelled');
    assert.equal(closed.reschedules[0].effectiveStatus, 'cancelled');
    assert.equal(closed.appointment.state, 'released');
});

test('重复确认与两次先后改期请求能区分生效的是哪一次', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 3 });
    await book(h);
    await seedAlternativeSlot(h, 'slot2', 1);
    await h.ok('/slots', p1, timedSlot('slot3', '2026-12-09T14:00:00.000Z', '2026-12-09T15:00:00.000Z', p1.id, 1));
    await h.ok('/referrals/r1/reschedules', e1, reschedule('rs1', 'slot2'));
    // 第二次请求取代第一次：第一次的名额释放、记录保留为 superseded
    const second = await h.ok('/referrals/r1/reschedules', e1, reschedule('rs2', 'slot3'));
    assert.deepEqual(second.result.superseded, ['rs1']);
    const view = await h.get('/referrals/r1', e1);
    assert.equal(view.reschedules.find((item: { id: string }) => item.id === 'rs1').effectiveStatus, 'superseded');
    assert.equal(view.activeRescheduleId, 'rs2');
    const slots = await h.get('/slots' + window, p1);
    assert.equal(slots.find((item: { id: string }) => item.id === 'slot2').remaining, 1);
    assert.equal(slots.find((item: { id: string }) => item.id === 'slot3').remaining, 0);
    // 确认已被取代的第一次请求被拒
    await h.denied('/referrals/r1/reschedules/rs1/confirm', e1, {}, 409, 'reschedule_not_pending');

    // 重复确认同一请求：相同请求编号重放，只占一个事务结果
    const first = await h.ok('/referrals/r1/reschedules/rs2/confirm', e1, {}, 'confirm-rs2');
    const replay = await h.ok('/referrals/r1/reschedules/rs2/confirm', e1, {}, 'confirm-rs2');
    assert.equal(replay.replayed, true);
    assert.equal(first.revision, replay.revision);
    const after = await h.get('/referrals/r1', e1);
    assert.equal(after.acceptedOffer, 'reschedule-rs2');
    assert.equal(after.appointment.slotId, 'slot3');
    // 再确认一次（新编号）被告知该改期已处理
    await h.denied('/referrals/r1/reschedules/rs2/confirm', e1, {}, 409, 'reschedule_not_pending');
});

test('放弃改期、期限届满和时段关闭都会释放保留名额，原预约不动', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 2 });
    await book(h);
    await seedAlternativeSlot(h);
    // 放弃
    await h.ok('/referrals/r1/reschedules', e1, reschedule('rs1', 'slot2'));
    await h.ok('/referrals/r1/reschedules/rs1/decline', e1, { reason: '企业暂不改期' });
    let view = await h.get('/referrals/r1', e1);
    assert.equal(view.reschedules[0].effectiveStatus, 'declined');
    assert.equal(view.appointment.state, 'confirmed');
    let slots = await h.get('/slots' + window, p1);
    assert.equal(slots.find((item: { id: string }) => item.id === 'slot2').remaining, 1);

    // 期限届满：显式清理落盘
    await h.ok('/referrals/r1/reschedules', e1, reschedule('rs2', 'slot2', { minutesHeld: 30 }));
    h.setTime('2026-12-07T09:31:00.000Z');
    assert.equal((await h.get('/referrals/r1', e1)).reschedules[1].effectiveStatus, 'expired');
    const sweep = await h.ok('/operations/expire', desk, {});
    assert.deepEqual(sweep.result.reschedulesExpired, ['r1/reschedule/rs2']);
    slots = await h.get('/slots' + window, p1);
    assert.equal(slots.find((item: { id: string }) => item.id === 'slot2').remaining, 1);

    // 时段关闭会取消指向它的待确认改期
    h.setTime('2026-12-07T09:32:00.000Z');
    await h.ok('/referrals/r1/reschedules', e1, reschedule('rs3', 'slot2'));
    const closed = await h.ok('/slots/slot2/close', p1, { reason: '场地维护' });
    assert.deepEqual(closed.result.released, ['r1/reschedule/rs3']);
    view = await h.get('/referrals/r1', e1);
    assert.equal(view.reschedules[2].effectiveStatus, 'cancelled');
    assert.equal(view.status, 'booked');
});

test('企业目标时段冲突与已出席拦截，跨企业不互相占用判断', async t => {
    const h = await harness(t);
    await seed(h);
    await book(h);
    // 另一家企业正式约走了 slot2（容量 1）
    await h.ok('/providers', desk, {
        id: 'p2', label: '第二服务站', district: 'north',
        accreditations: [{
            id: 'p2-acc', capability: 'diagnostics', districts: ['north'],
            startsAt: '2026-01-01T00:00:00.000Z', endsAt: '2027-03-01T00:00:00.000Z', evidence: '档案',
        }],
    });
    await h.ok('/slots', p2, timedSlot('slot2', altStart, altEnd, 'p2', 1));
    await h.ok('/referrals', e2, referral('r2', 'e2'));
    await h.ok('/referrals/r2/offers', p2, offer('o2', 'slot2'));
    await h.ok('/referrals/r2/offers/o2/accept', e2, {});
    // 名额已被占，改期占位失败且不影响原预约
    await h.denied('/referrals/r1/reschedules', e1, reschedule('rs1', 'slot2'), 409, 'slot_full');
    const view = await h.get('/referrals/r1', e1);
    assert.equal(view.reschedules.length, 0);
    assert.equal(view.appointment.slotId, 'slot1');
    // 已出席后不能再发起改期
    h.setTime(start);
    await h.ok('/referrals/r1/attend', p1, {});
    await h.denied('/referrals/r1/reschedules', e1, reschedule('rs2', 'slot1'), 409, 'attendance_recorded');
});

test('机构与企业都能看清哪次时间有效，办事员也可代发改期', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 2 });
    await book(h);
    await seedAlternativeSlot(h);
    // 办事员代为发起带承诺的改期
    await h.ok('/referrals/r1/reschedules', desk, reschedule('rs1', 'slot2', { reason: '企业来电申请改期' }));
    const providerView = await h.get('/referrals/r1', p1);
    assert.equal(providerView.acceptedOffer, 'o1');
    assert.equal(providerView.appointment.slotId, 'slot1');
    assert.equal(providerView.activeRescheduleId, 'rs1');
    assert.equal(providerView.reschedules[0].slot.id, 'slot2');
    assert.equal(providerView.reschedules[0].hold.state, 'held');
    // 机构看不到资金细节
    assert.equal(providerView.funding, undefined);
    const enterpriseView = await h.get('/referrals/r1', e1);
    assert.equal(enterpriseView.funding.committed, 6000);
    assert.equal(enterpriseView.reschedules[0].reason, '企业来电申请改期');
    // 无关机构无权查看
    await h.ok('/providers', desk, {
        id: 'p2', label: '第二服务站', district: 'south',
        accreditations: [{
            id: 'p2-acc', capability: 'diagnostics', districts: ['south'],
            startsAt: '2026-01-01T00:00:00.000Z', endsAt: '2027-03-01T00:00:00.000Z', evidence: '档案',
        }],
    });
    const denied = await fetch(h.origin + '/referrals/r1', {
        headers: { 'x-desk-role': 'provider', 'x-desk-actor': 'p2' },
    });
    assert.equal(denied.status, 403);
    // 确认后机构看到正式预约已切到新时段，旧邀约与改期历史仍在
    await h.ok('/referrals/r1/reschedules/rs1/confirm', e1, {});
    const after = await h.get('/referrals/r1', p1);
    assert.equal(after.appointment.slotId, 'slot2');
    assert.equal(after.activeRescheduleId, undefined);
    assert.equal(after.reschedules[0].effectiveStatus, 'confirmed');
});
