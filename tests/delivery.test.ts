import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptStage, book, desk, e1, finance, harness, p1, p2, seed, start } from './support.js';

test('按服务顺序登记与复核交付，替换退回证据时保留历史', async t => {
    const h = await harness(t);
    await seed(h);
    await book(h);
    await h.denied('/referrals/r1/attend', p1, {}, 409, 'cannot_attend');
    h.setTime(start);
    await h.ok('/referrals/r1/attend', p1, {});
    await h.denied('/referrals/r1/stages/intake/report', p2, { evidence: 'a', note: '启动' }, 403, 'role_forbidden');
    await h.denied('/referrals/r1/stages/assessment/report', p1, { evidence: 'a', note: '跳过启动' }, 409, 'prior_stage_pending');
    await h.ok('/referrals/r1/stages/intake/report', p1, { evidence: 'a', note: '启动会议' });
    const pending = await h.get('/operations/pending');
    assert.deepEqual(pending.evidenceWaiting.map((entry: { evidence: string }) => entry.evidence), ['a']);
    await h.denied('/referrals/r1/terminate', e1, { reason: '仍然需要处理证据' }, 409, 'decision_pending');
    await h.ok('/referrals/r1/stages/intake/review', e1, { evidence: 'a', note: '缺工序附件', decision: 'returned' });
    await h.denied('/referrals/r1/stages/intake/report', p1, { evidence: 'a', note: '错误复用' }, 409, 'evidence_used');
    await h.ok('/referrals/r1/stages/intake/report', p1, { evidence: 'b', note: '已补工序附件' });
    await h.denied('/referrals/r1/stages/intake/review', e1, { evidence: 'a', note: '旧凭证', decision: 'accepted' }, 409, 'stage_attempt_changed');
    await h.ok('/referrals/r1/stages/intake/review', e1, { evidence: 'b', note: '启动确认', decision: 'accepted' });
    const view = await h.get('/referrals/r1', e1);
    assert.deepEqual(view.delivery.stages[0].attempts.map((attempt: { evidence: string; decision: string }) =>
        [attempt.evidence, attempt.decision]), [['a', 'returned'], ['b', 'accepted']]);
    assert.equal(view.delivery.invoiceable.maximum, 1000);
    assert.equal(view.delivery.invoiceable.delivered, false);
    h.setTime('2026-12-10T10:00:00.001Z');
    const late = await h.get('/operations/pending?district=north', finance);
    assert.deepEqual(late.milestonesLate.map((entry: { stage: string }) => entry.stage), ['assessment', 'handoff']);
    assert.deepEqual(late.evidenceWaiting, []);
});

test('完整核销读回已承诺报价、实付和许可依据', async t => {
    const h = await harness(t);
    await seed(h);
    await book(h);
    h.setTime(start);
    await h.ok('/referrals/r1/attend', p1, {});
    await acceptStage(h, 'intake', 'a');
    const invoice = { id: 'inv', amount: 5500, evidence: ['c', 'a', 'b'] };
    await h.denied('/referrals/r1/invoices', p1, invoice, 409, 'work_not_invoiceable');
    await acceptStage(h, 'assessment', 'b');
    await acceptStage(h, 'handoff', 'c');
    await h.denied('/referrals/r1/invoices', p1, { ...invoice, amount: 6001 }, 422, 'invoice_amount');
    await h.denied('/referrals/r1/invoices', p1, { ...invoice, evidence: ['a', 'b', 'b'] }, 422, 'invoice_evidence');
    const filed = await h.ok('/referrals/r1/invoices', p1, invoice);
    assert.equal(filed.result.status, 'filed');
    const { invoicesWaiting } = await h.get('/operations/pending');
    assert.deepEqual(invoicesWaiting.map((entry: { invoice: string; program: string }) => [entry.invoice, entry.program]),
        [['inv', 'fund']]);
    await h.denied('/referrals/r1/invoices/inv/review', finance, { decision: 'approved', note: '缺回单' }, 422, 'invoice_receipt');
    const review = { decision: 'approved', note: '金额符合承诺', receipt: 'receipt1' };
    const approved = await h.ok('/referrals/r1/invoices/inv/review', finance, review, 'approve-once');
    const again = await h.ok('/referrals/r1/invoices/inv/review', finance, review, 'approve-once');
    assert.equal(approved.revision, again.revision);
    assert.equal(again.replayed, true);
    const result = await h.get('/payments/receipt1', finance);
    assert.equal(result.executingProvider, p1.id);
    assert.equal(result.accreditation.accreditationId, 'p1-acc');
    assert.equal(result.paid, 5500);
    assert.equal(result.acceptedQuote, 6000);
    assert.equal(result.remainingReleased, 500);
    assert.deepEqual(result.milestones.map((stage: { evidence: string }) => stage.evidence), ['a', 'b', 'c']);
    assert.equal((await h.get('/referrals/r1')).status, 'settled');
    const rollup = await h.get('/funds/fund/reconcile', finance);
    assert.equal(rollup.paid, result.paid);
    assert.equal(rollup.reserved, 0);
    assert.equal(rollup.available, 44500);
    assert.equal(rollup.balanced, true);
    assert.deepEqual(rollup.entries.map((entry: { kind: string; amount: number }) => [entry.kind, entry.amount]),
        [['reserve', 6000], ['spend', 5500], ['release', 500]]);
    assert.equal((await h.get('/operations/pending')).invoicesWaiting.length, 0);
});

test('提前终止保留已验收凭证，退回后的请款可更正但不得重用旧编号', async t => {
    const h = await harness(t);
    await seed(h);
    await book(h);
    h.setTime(start);
    await h.ok('/referrals/r1/attend', p1, {});
    await acceptStage(h, 'intake', 'intake-ok');
    await h.ok('/referrals/r1/terminate', desk, { reason: '企业不再需要后续服务' });
    const ended = await h.get('/referrals/r1');
    assert.equal(ended.status, 'ended');
    assert.equal(ended.appointment.state, 'fulfilled');
    assert.equal(ended.funding.committed, 6000);
    assert.deepEqual(ended.delivery.invoiceable, { delivered: false, evidence: ['intake-ok'], maximum: 1000 });
    await h.denied('/funds/fund/archive', finance, {}, 409, 'fund_live_commitments');
    await h.denied('/referrals/r1/stages/assessment/report', p1, { evidence: 'later', note: '结束后上传' }, 409, 'referral_not_in_service');
    const invoice = { id: 'inv1', amount: 1000, evidence: ['intake-ok'] };
    await h.ok('/referrals/r1/invoices', p1, invoice);
    await h.denied('/referrals/r1/invoices/inv1/review', finance, {
        decision: 'declined',
        note: '不能退回并记录付款',
        receipt: 'r1-receipt',
    }, 422, 'unexpected_receipt');
    await h.ok('/referrals/r1/invoices/inv1/review', finance, { decision: 'declined', note: '议价后需修正金额' });
    await h.denied('/referrals/r1/invoices', p1, invoice, 409, 'active_invoice_exists');
    await h.ok('/referrals/r1/invoices', p1, { ...invoice, id: 'inv2', amount: 900 });
    await h.ok('/referrals/r1/invoices/inv2/review', finance, {
        decision: 'approved',
        note: '按协商金额',
        receipt: 'r1-receipt',
    });
    assert.equal((await h.get('/payments/r1-receipt', finance)).paid, 900);
    assert.equal((await h.get('/funds/fund', finance)).reserved, 0);
    const archive = await h.ok('/funds/fund/archive', finance, {});
    assert.equal(archive.result.archivedAt, start);
    const after = await h.get('/funds/fund', e1);
    assert.equal(after.available, 0);
    assert.equal(after.paid, 900);
});

test('未出席或无交付的事项释放额度，现场记录和未履约款项各自可追溯', async t => {
    const h = await harness(t);
    await seed(h);
    await book(h);
    h.setTime('2026-12-08T11:00:00.000Z');
    await h.denied('/referrals/r1/attend', p1, {}, 409, 'slot_ended');
    const pending = await h.get('/operations/pending');
    assert.equal(pending.bookingsMissing[0].id, 'r1');
    assert.equal(pending.bookingsMissing[0].provider, 'p1');
    await h.ok('/referrals/r1/terminate', desk, { reason: '未到场' });
    const view = await h.get('/referrals/r1', e1);
    assert.equal(view.appointment.state, 'released');
    assert.equal(view.funding.outcome, 'released');
    assert.equal(view.funding.committed, 0);
    assert.equal(view.funding.paid, 0);
    assert.equal((await h.get('/operations/pending')).bookingsMissing.length, 0);
    assert.equal((await h.get('/funds/fund/reconcile', finance)).balanced, true);
});
