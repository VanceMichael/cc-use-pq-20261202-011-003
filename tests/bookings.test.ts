import assert from 'node:assert/strict';
import test from 'node:test';
import { base, book, desk, e1, e2, end, finance, harness, offer, p1, p2, provider, referral, seed, slot, start } from './support.js';

const window = '?from=2026-12-07T09:00:00Z&to=2026-12-11T00:00:00Z';

test('资质窗口和地区决定候选，确认后撤销其他时段并落款', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/providers', desk, provider(p2.id, 'south', ['north']));
    await h.ok('/slots', p2, slot('slot2', p2.id));
    await h.ok('/referrals', desk, referral());
    const options = await h.get('/referrals/r1/candidates', e1);
    assert.deepEqual(options.map((candidate: { providerId: string }) => candidate.providerId), ['p1', 'p2']);
    assert.equal(options[1].local, false);
    await h.ok('/referrals/r1/offers', p1, offer());
    await h.ok('/referrals/r1/offers', p2, offer('o2', 'slot2'));
    const outcome = await h.ok('/referrals/r1/offers/o1/accept', e1, {});
    assert.equal(outcome.result.referral.status, 'booked');
    assert.equal(outcome.result.appointment.state, 'confirmed');
    assert.equal(outcome.result.work.stages[0].dueAt, '2026-12-08T12:00:00.000Z');
    assert.equal(outcome.result.referral.offers[1].status, 'withdrawn');
    assert.equal((await h.get('/slots' + window, p2))[0].remaining, 1);
    const view = await h.get('/referrals/r1', p2);
    assert.deepEqual(view.offers.map((entry: { id: string }) => entry.id), ['o2']);
    assert.equal(view.acceptedOffer, undefined);
    assert.equal(view.delivery, undefined);
    const fund = await h.get('/funds/fund', finance);
    assert.equal(fund.reserved, 6000);
    assert.equal(fund.paid, 0);
    assert.equal(fund.available, 44000);
    assert.equal((await h.get('/funds/fund/reconcile', finance)).balanced, true);
});

test('续期检查持有资质标识，失去服务范围时释放尚未签订的邀约', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 2 });
    await book(h);
    await h.ok('/referrals', e2, referral('r2', e2.id));
    await h.ok('/referrals/r2/offers', p1, offer());
    const prior = provider().accreditations;
    const nondisruptive = await h.ok('/providers/p1/accreditation', desk, {
        revision: 1,
        accreditations: [{ ...prior[0], evidence: '更新证明档案' }],
    });
    assert.deepEqual(nondisruptive.result.revoked, []);
    await h.denied('/providers/p1/suspend', desk, { revision: 1, reason: '旧资料' }, 409, 'stale_directory_revision');
    const changedScope = await h.ok('/providers/p1/accreditation', desk, {
        revision: 2,
        accreditations: [{ ...prior[0], districts: ['south'] }],
    });
    assert.deepEqual(changedScope.result.revoked, ['r2/o1']);
    const old = await h.get('/referrals/r1', e1);
    assert.equal(old.status, 'booked');
    assert.equal(old.funding.committed, 6000);
    assert.equal(old.offers[0].eligibility.directoryRevision, 1);
    const current = await h.get('/referrals/r2', e2);
    assert.equal(current.offers[0].status, 'withdrawn');
    assert.equal(current.offers[0].reason, '机构服务资质变更');
    assert.deepEqual(await h.get('/referrals/r2/candidates', e2), []);
});

test('同一时段并发占位只有一个成功，失败方不留下邀约', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/referrals', e1, referral());
    await h.ok('/referrals', e2, referral('r2', 'e2'));
    const results = await Promise.all([
        h.post('/referrals/r1/offers', p1, offer()),
        h.post('/referrals/r2/offers', p1, offer()),
    ]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    assert.equal(results.find(result => result.status === 409)?.data.error, 'slot_full');
    assert.equal((await h.get('/referrals/r1')).offers.length + (await h.get('/referrals/r2')).offers.length, 1);
    assert.equal((await h.get('/slots' + window))[0].remaining, 0);
    assert.equal((await h.get('/funds/fund')).reserved, 0);
    assert.equal((await h.get('/operations/audit')).head, 6);
});

test('资金在确认时重新核算，失败仍保留未决邀约与预约选择', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 2, budget: 8000, enterpriseLimit: 8000 });
    await h.ok('/referrals', e1, referral());
    await h.ok('/referrals', e2, referral('r2', e2.id));
    await h.ok('/referrals/r1/offers', p1, offer());
    await h.ok('/referrals/r2/offers', p1, offer());
    const outcomes = await Promise.all([
        h.post('/referrals/r1/offers/o1/accept', e1, {}),
        h.post('/referrals/r2/offers/o1/accept', e2, {}),
    ]);
    assert.deepEqual(outcomes.map(outcome => outcome.status).sort(), [200, 409]);
    const losing = outcomes.findIndex(outcome => outcome.status === 409);
    assert.equal(outcomes[losing].data.error, 'limit_exceeded');
    const kept = await h.get('/referrals/' + (losing === 0 ? 'r1' : 'r2'));
    assert.equal(kept.status, 'looking');
    assert.equal(kept.offers[0].status, 'held');
    assert.equal(kept.delivery, undefined);
    const fund = await h.get('/funds/fund', finance);
    assert.equal(fund.reserved, 6000);
    assert.equal(fund.available, 2000);
    assert.deepEqual(fund.entries.map((entry: { kind: string }) => entry.kind), ['reserve']);
});

test('企业时段冲突跨机构检查，并保留第二项未决报价', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/providers', desk, provider('p2'));
    await h.ok('/slots', p2, slot('slot2', 'p2'));
    await book(h);
    await h.ok('/referrals', e1, referral('r2'));
    await h.ok('/referrals/r2/offers', p2, offer('o2', 'slot2'));
    await h.denied('/referrals/r2/offers/o2/accept', e1, {}, 409, 'enterprise_overlap');
    assert.equal((await h.get('/referrals/r2')).offers[0].status, 'held');
    assert.equal((await h.get('/referrals/r1')).appointment.state, 'confirmed');
    await h.ok('/referrals/r1/terminate', e1, { reason: '企业改期' });
    const second = await h.ok('/referrals/r2/offers/o2/accept', e1, {});
    assert.equal(second.result.referral.status, 'booked');
    const first = await h.get('/referrals/r1');
    assert.equal(first.funding.outcome, 'released');
    assert.equal(first.appointment.state, 'released');
    assert.equal(first.delivery.status, 'closed');
});

test('邀约到期边界无须等待清理便可利用，显式清理保留原因', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/referrals', e1, referral());
    await h.ok('/referrals/r1/offers', p1, offer('o1', 'slot1', 30));
    h.setTime('2026-12-07T09:30:00.000Z');
    const first = await h.get('/referrals/r1');
    assert.equal(first.offers[0].status, 'held');
    assert.equal(first.offers[0].effectiveStatus, 'expired');
    await h.denied('/referrals/r1/offers/o1/accept', e1, {}, 409, 'offer_not_live');
    assert.equal((await h.get('/slots' + window))[0].remaining, 1);
    await h.ok('/referrals', e2, referral('r2', 'e2'));
    await h.ok('/referrals/r2/offers', p1, offer());
    const sweep = await h.ok('/operations/expire', desk, {});
    assert.deepEqual(sweep.result.offers, ['r1/o1']);
    assert.equal((await h.get('/referrals/r1')).offers[0].reason, '确认期限届满');
    assert.equal((await h.get('/slots' + window))[0].remaining, 0);
    h.setTime('2026-12-10T00:00:00.000Z');
    const final = await h.ok('/operations/expire', desk, {});
    assert.deepEqual(final.result.referralsClosed, ['r1', 'r2']);
});

test('缩减预约容量不能取消原有承诺，关闭空时段可释放未签邀约', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 3 });
    await book(h);
    await h.ok('/referrals', e2, referral('r2', 'e2'));
    await h.ok('/referrals/r2/offers', p1, offer());
    await h.denied('/slots/slot1/capacity', p1, { capacity: 1 }, 409, 'allocated_capacity');
    await h.denied('/slots/slot1/close', p1, { reason: '临时闭馆' }, 409, 'slot_has_booking');
    await h.denied('/slots/slot1/capacity', p2, { capacity: 3 }, 403, 'role_forbidden');
    assert.equal((await h.ok('/slots/slot1/capacity', p1, { capacity: 2 })).result.remaining, 0);
    await h.ok('/referrals/r1/terminate', e1, { reason: '无需服务' });
    const closed = await h.ok('/slots/slot1/close', p1, { reason: '安排调整' });
    assert.deepEqual(closed.result.released, ['r2/o1']);
    assert.equal((await h.get('/referrals/r2')).offers[0].reason, '安排调整');
    assert.deepEqual(await h.get('/referrals/r2/candidates'), []);
});

test('计划展望和资质覆盖处理时间交界，过滤后仍能准确显示未供给需求', async t => {
    const h = await harness(t);
    const item = provider();
    item.accreditations[0].endsAt = end;
    await h.ok('/providers', desk, item);
    await h.ok('/slots', p1, slot());
    await h.ok('/referrals', e1, referral());
    await h.ok('/referrals', e2, { ...referral('r2', 'e2'), district: 'south' });
    const covering = await h.get('/providers/coverage?district=north&capability=diagnostics&from=' + start + '&to=' + end);
    assert.equal(covering.length, 1);
    const scopes = await h.get('/providers/scopes?days=2&district=north');
    assert.equal(scopes[0].expiresSoon, true);
    const outlook = await h.get('/operations/outlook' + window);
    assert.equal(outlook.asOf, base);
    assert.deepEqual(outlook.pending.map((record: { barriers: string[] }) => record.barriers), [['no_active_fund'], ['no_accreditation']]);
    assert.deepEqual(outlook.regions.map((region: { district: string }) => region.district), ['north', 'south']);
    assert.deepEqual((await h.get('/providers/p1/leads', p1)).map((lead: { id: string }) => lead.id), ['r1']);
    assert.equal((await h.get('/operations/outlook' + window + '&district=east')).pending.length, 0);
});
