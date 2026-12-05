import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { serve } from '../src/http/server.js';
import type { Actor } from '../src/rules.js';

export const start = '2026-12-08T10:00:00.000Z';
export const end = '2026-12-08T11:00:00.000Z';
export const base = '2026-12-07T09:00:00.000Z';
export const desk: Actor = { role: 'desk', id: 'desk1' };
export const finance: Actor = { role: 'finance', id: 'finance1' };
export const p1: Actor = { role: 'provider', id: 'p1' };
export const p2: Actor = { role: 'provider', id: 'p2' };
export const e1: Actor = { role: 'enterprise', id: 'e1' };
export const e2: Actor = { role: 'enterprise', id: 'e2' };

export const scope = [
    { stage: 'intake', amount: 1000, withinHours: 2 },
    { stage: 'assessment', amount: 2000, withinHours: 24 },
    { stage: 'handoff', amount: 3000, withinHours: 48 },
];

export function provider(id = p1.id, home = 'north', covered = ['north']) {
    return {
        id,
        label: '合成服务站 ' + id,
        district: home,
        accreditations: [{
            id: id + '-acc',
            capability: 'diagnostics',
            districts: covered,
            startsAt: '2026-01-01T00:00:00.000Z',
            endsAt: '2027-03-01T00:00:00.000Z',
            evidence: '合成资质档案',
        }],
    };
}

export function slot(id = 'slot1', providerId = p1.id, capacity = 1) {
    return { id, providerId, capacity, start, end, capabilities: ['diagnostics'] };
}

export function timedSlot(id: string, startAt: string, endAt: string, providerId = p1.id, capacity = 1) {
    return { id, providerId, capacity, start: startAt, end: endAt, capabilities: ['diagnostics'] };
}

export function reschedule(id: string, slotId: string, extra: Partial<{ minutesHeld: number; reason: string; scope: typeof scope }> = {}) {
    return {
        id,
        slotId,
        minutesHeld: extra.minutesHeld ?? 120,
        reason: extra.reason ?? '企业生产排期调整，需要改期',
        scope: extra.scope ?? scope,
    };
}

export function referral(id = 'r1', enterpriseId = e1.id) {
    return {
        id,
        enterpriseId,
        district: 'north',
        capability: 'diagnostics',
        summary: '需要复核生产排期与交接过程',
        openFrom: '2026-12-08T00:00:00.000Z',
        openUntil: '2026-12-10T00:00:00.000Z',
        maximumQuote: 7000,
    };
}

export function offer(id = 'o1', slotId = 'slot1', minutesHeld = 120) {
    return { id, slotId, minutesHeld, scope };
}

export async function harness(t: TestContext, config?: { directory: string; now: string }) {
    const directory = config?.directory ?? mkdtempSync(join(tmpdir(), 'referrals-test-'));
    if (!config) {
        t.after(() => rmSync(directory, { recursive: true, force: true }));
    }
    let now = config?.now ?? base;
    let n = 0;
    const errors: unknown[] = [];
    const server = serve({ directory, clock: () => now, onError: error => errors.push(error) });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    async function close() {
        if (server.listening) {
            await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        }
    }
    t.after(close);
    async function call(method: string, path: string, who: Actor, body?: unknown, key?: string) {
        const response = await fetch(origin + path, {
            method,
            headers: {
                'x-desk-role': who.role,
                'x-desk-actor': who.id,
                'content-type': 'application/json',
                'idempotency-key': key ?? 'request-' + ++n,
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const data = await response.json();
        return { status: response.status, data };
    }
    return {
        origin,
        errors,
        directory,
        close,
        setTime(value: string) { now = value; },
        post(path: string, who: Actor, body: unknown, key?: string) { return call('POST', path, who, body, key); },
        async ok(path: string, who: Actor, body: unknown, key?: string) {
            const reply = await call('POST', path, who, body, key);
            assert.equal(reply.status, 200, JSON.stringify(reply.data));
            return reply.data;
        },
        async get(path: string, who: Actor = desk) {
            const reply = await call('GET', path, who);
            assert.equal(reply.status, 200, JSON.stringify(reply.data));
            return reply.data.result;
        },
        async denied(path: string, who: Actor, body: unknown, status: number, code: string) {
            const reply = await call('POST', path, who, body);
            assert.equal(reply.status, status, JSON.stringify(reply.data));
            assert.equal(reply.data.error, code);
        },
    };
}

export type Harness = Awaited<ReturnType<typeof harness>>;

export async function seed(h: Harness, input: { capacity?: number; enterpriseLimit?: number; budget?: number } = {}) {
    await h.ok('/providers', desk, provider());
    await h.ok('/slots', p1, slot('slot1', p1.id, input.capacity));
    await h.ok('/funds', finance, {
        id: 'fund',
        district: 'north',
        year: 2026,
        budget: input.budget ?? 50000,
        enterpriseLimit: input.enterpriseLimit ?? 20000,
    });
}

export async function book(h: Harness) {
    await h.ok('/referrals', e1, referral());
    await h.ok('/referrals/r1/offers', p1, offer());
    return h.ok('/referrals/r1/offers/o1/accept', e1, {});
}

export async function acceptStage(h: Harness, stage: string, evidence: string) {
    await h.ok('/referrals/r1/stages/' + stage + '/report', p1, { evidence, note: '交付凭证' });
    return h.ok('/referrals/r1/stages/' + stage + '/review', e1, { evidence, note: '企业核验', decision: 'accepted' });
}
