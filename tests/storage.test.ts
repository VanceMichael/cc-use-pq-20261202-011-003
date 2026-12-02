import assert from 'node:assert/strict';
import test from 'node:test';
import { appendFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Journal } from '../src/storage/journal.js';
import { base, desk, e1, finance, harness, p1, provider, referral, seed } from './support.js';

test('重启和残留临时文件后能按请求编号读回原结果', async t => {
    const h = await harness(t);
    const first = await h.ok('/providers', desk, provider(), 'create-provider');
    await h.close();
    writeFileSync(join(h.directory, 'interrupted.pending'), 'a partial operation');
    const restored = await harness(t, { directory: h.directory, now: base });
    const replay = await restored.ok('/providers', desk, {
        ...provider(),
        district: 'north',
    }, 'create-provider');
    assert.equal(replay.revision, first.revision);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, first.result);
    const changed = await restored.post('/providers', desk, { ...provider(), label: '另一家' }, 'create-provider');
    assert.equal(changed.status, 409);
    assert.equal(changed.data.error, 'idempotency_changed');
    assert.equal((await restored.get('/providers/p1')).label, '合成服务站 p1');
    assert.equal((await restored.get('/operations/audit')).head, 1);
    assert.equal(readdirSync(h.directory).filter(name => name.endsWith('.json')).length, 1);
});

test('两个服务实例共享本地日志时成功承诺仅占一个提交序号', async t => {
    const h = await harness(t);
    const other = await harness(t, { directory: h.directory, now: base });
    const results = await Promise.all([
        h.ok('/providers', desk, provider(), 'same-ui-click'),
        other.ok('/providers', desk, provider(), 'same-ui-click'),
    ]);
    assert.equal(results.filter(item => item.replayed).length, 1);
    assert.equal(results[0].revision, results[1].revision);
    assert.equal((await other.get('/operations/audit')).head, 1);
    assert.deepEqual(await other.get('/providers/p1'), await h.get('/providers/p1'));
    assert.deepEqual(h.errors, []);
    assert.deepEqual(other.errors, []);
});

test('日志损坏和回拨分别暴露，原先已处理请求仍可重放', async t => {
    const h = await harness(t);
    await seed(h);
    const first = await h.ok('/referrals', e1, referral(), 'original-referral');
    h.setTime('2026-12-06T00:00:00.000Z');
    assert.equal((await h.ok('/referrals', e1, referral(), 'original-referral')).revision, first.revision);
    await h.denied('/referrals', e1, referral('other1'), 409, 'clock_reversed');
    assert.equal((await h.get('/operations/audit')).head, 4);
    await h.close();
    appendFileSync(join(h.directory, '000000000002.json'), '\nwrong');
    assert.throws(() => new Journal(h.directory), /办理日志校验失败，序号 2/);
});

test('审计游标只返回后续事务，失败命令和原样重试不会新增日志', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/referrals', e1, referral(), 'r1');
    await h.ok('/referrals', e1, referral(), 'r1');
    await h.denied('/referrals', p1, referral('r2'), 403, 'role_forbidden');
    const audit = await h.get('/operations/audit?limit=2', finance);
    assert.deepEqual(audit.entries.map((entry: { operation: string }) => entry.operation), ['register_provider', 'publish_slot']);
    assert.equal(audit.next, 2);
    const rest = await h.get('/operations/audit?limit=2&after=2', finance);
    assert.deepEqual(rest.entries.map((entry: { revision: number }) => entry.revision), [3, 4]);
    assert.equal(rest.entries[1].actor.id, 'e1');
    assert.equal(rest.next, null);
    assert.equal(rest.head, 4);
    assert.equal((await h.get('/operations/audit?target=r1')).entries.length, 1);
});

test('缺角色、错误方法、无效日期和畸形正文不落盘', async t => {
    const h = await harness(t);
    const response = await fetch(h.origin + '/referrals');
    assert.equal(response.status, 401);
    const unsupported = await fetch(h.origin + '/referrals', { method: 'DELETE' });
    assert.equal(unsupported.status, 405);
    const malformed = await fetch(h.origin + '/referrals', {
        method: 'POST',
        headers: { 'x-desk-role': 'enterprise', 'x-desk-actor': 'e1', 'content-type': 'application/json', 'idempotency-key': 'bad-json' },
        body: '{',
    });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).error, 'malformed_json');
    await h.denied('/referrals', e1, { ...referral(), openFrom: '2026-02-30T00:00:00Z' }, 422, 'bad_timestamp');
    const large = await fetch(h.origin + '/referrals', {
        method: 'POST',
        headers: { 'x-desk-role': 'enterprise', 'x-desk-actor': 'e1', 'content-type': 'application/json', 'idempotency-key': 'oversize' },
        body: JSON.stringify({ summary: 'x'.repeat(52 * 1024) }),
    });
    assert.equal(large.status, 413);
    await h.denied('/providers', desk, { ...provider(), id: 'constructor' }, 422, 'invalid_identifier');
    const health = await (await fetch(h.origin + '/health')).json();
    assert.equal(health.revision, 0);
    assert.equal((await h.get('/operations/audit')).head, 0);
});
