import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { serve } from './server.js';
import type { Actor } from '../rules.js';

const directory = mkdtempSync(join(tmpdir(), 'referral-demo-'));
let current = '2026-12-07T09:00:00.000Z';
const server = serve({ directory, clock: () => current, onError: error => console.error(error) });
server.listen(0, '127.0.0.1');
try {
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const desk: Actor = { role: 'desk', id: 'coordinator' };
    const provider: Actor = { role: 'provider', id: 'service-station' };
    const enterprise: Actor = { role: 'enterprise', id: 'factory' };
    const finance: Actor = { role: 'finance', id: 'accountant' };
    let id = 0;
    async function call(actor: Actor, path: string, body?: object) {
        const response = await fetch(url + path, {
            method: body ? 'POST' : 'GET',
            headers: {
                'x-desk-role': actor.role,
                'x-desk-actor': actor.id,
                'content-type': 'application/json',
                'idempotency-key': 'demo-' + ++id,
            },
            body: body && JSON.stringify(body),
        });
        const data = await response.json();
        if (!response.ok) {
            throw new Error(JSON.stringify({ path, status: response.status, data }));
        }
        return data.result;
    }
    await call(desk, '/providers', {
        id: provider.id,
        label: '演示服务站',
        district: 'north',
        accreditations: [{
            id: 'certificate-19', capability: 'diagnostics', districts: ['north'],
            startsAt: '2026-12-01T00:00:00Z', endsAt: '2027-01-01T00:00:00Z', evidence: '演示资质记录',
        }],
    });
    const start = '2026-12-08T10:00:00.000Z';
    await call(provider, '/slots', {
        id: 'slots-a', providerId: provider.id, start, end: '2026-12-08T11:00:00Z',
        capabilities: ['diagnostics'], capacity: 1,
    });
    await call(provider, '/slots', {
        id: 'slots-b', providerId: provider.id, start: '2026-12-08T15:00:00Z', end: '2026-12-08T16:00:00Z',
        capabilities: ['diagnostics'], capacity: 1,
    });
    await call(finance, '/funds', { id: 'fund', district: 'north', year: 2026, budget: 10000, enterpriseLimit: 5000 });
    await call(enterprise, '/referrals', {
        id: 'check-production', enterpriseId: enterprise.id, district: 'north', capability: 'diagnostics',
        summary: '核对小批量交付与备件流程', openFrom: start, openUntil: '2026-12-09T00:00:00Z', maximumQuote: 5000,
    });
    const stages = ['intake', 'assessment', 'handoff'];
    await call(provider, '/referrals/check-production/offers', {
        id: 'offer', slotId: 'slots-a', minutesHeld: 60,
        scope: stages.map((stage, index) => ({ stage, amount: 1000, withinHours: 24 * (index + 1) })),
    });
    const booking = await call(enterprise, '/referrals/check-production/offers/offer/accept', {});
    // 企业发起带承诺的改期：旧预约仍有效，新时段保留到约定期限，随后确认更换正式预约
    await call(enterprise, '/referrals/check-production/reschedules', {
        id: 'move-afternoon', slotId: 'slots-b', minutesHeld: 120, reason: '企业上午临时停电，协商改到下午',
        scope: stages.map((stage, index) => ({ stage, amount: 1000, withinHours: 24 * (index + 1) })),
    });
    const moved = await call(enterprise, '/referrals/check-production/reschedules/move-afternoon/confirm', {});
    if (moved.appointment.slotId !== 'slots-b' || moved.previousAppointment.state !== 'released') {
        throw new Error('改期后正式预约未正确切换');
    }
    current = '2026-12-08T15:00:00.000Z';
    await call(provider, '/referrals/check-production/attend', {});
    for (const stage of stages) {
        await call(provider, '/referrals/check-production/stages/' + stage + '/report', { evidence: stage, note: '完成约定事项' });
        await call(enterprise, '/referrals/check-production/stages/' + stage + '/review', {
            evidence: stage, decision: 'accepted', note: '企业确认本项交付',
        });
    }
    await call(provider, '/referrals/check-production/invoices', { id: 'inv-1', amount: 2800, evidence: stages });
    await call(finance, '/referrals/check-production/invoices/inv-1/review', {
        decision: 'approved', note: '核对已接受的交付事项', receipt: 'payment-2026',
    });
    const payment = await call(finance, '/payments/payment-2026');
    const fund = await call(finance, '/funds/fund/reconcile');
    if (booking.appointment.state !== 'confirmed' || fund.paid !== 2800
        || fund.reserved !== 0 || !fund.balanced || payment.milestones.length !== 3) {
        throw new Error('预约、验收、核销和资金流水不一致');
    }
    console.log(JSON.stringify({
        referral: booking.referral.id,
        appointment: booking.appointment.state,
        receipt: payment.receipt,
        paid: fund.paid,
        available: fund.available,
        milestones: payment.milestones.map((stage: { stage: string }) => stage.stage),
        reconciled: fund.balanced,
    }, null, 2));
} finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
}
