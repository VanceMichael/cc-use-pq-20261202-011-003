import { cap, conflict, keyFor, missing, type Instant } from '../rules.js';

export interface ProgramInput {
    id: string;
    year: number;
    district: string;
    budget: number;
    enterpriseLimit: number;
}

export interface Program extends ProgramInput {
    archivedAt?: Instant;
}

export interface Encumbrance {
    id: string;
    programId: string;
    enterpriseId: string;
    quote: number;
    committed: number;
    paid: number;
    openedAt: Instant;
    outcome: 'reserved' | 'released' | 'settled';
    closedAt?: Instant;
}

export type EntryKind = 'reserve' | 'release' | 'spend';
export interface Entry {
    key: string;
    seq: number;
    programId: string;
    enterpriseId: string;
    link: string;
    amount: number;
    kind: EntryKind;
    at: Instant;
    reason: string;
}

export interface Ledger {
    programs: Record<string, Program>;
    encumbrances: Record<string, Encumbrance>;
    entries: Entry[];
}

export interface LedgerTotals {
    reserved: number;
    paid: number;
    available: number;
}

export function createProgram(ledger: Ledger, input: ProgramInput): Program {
    if (ledger.programs[input.id]) {
        conflict('fund_exists', '资金计划编号已使用');
    }
    if (Object.values(ledger.programs).some(program => program.year === input.year && program.district === input.district)) {
        conflict('fund_period_exists', '同一地区同一年度只能有一个资金计划');
    }
    if (input.enterpriseLimit > input.budget) {
        cap('fund_limits', '单企业可用额度不能超过资金计划总额');
    }
    const program = { ...input };
    ledger.programs[program.id] = program;
    return program;
}

export function programById(ledger: Ledger, id: string): Program {
    return ledger.programs[id] ?? missing('fund_missing', '没有查到资金计划');
}

function usedAmounts(ledger: Ledger, programId: string, enterpriseId?: string): Omit<LedgerTotals, 'available'> {
    let reserved = 0;
    let paid = 0;
    for (const record of Object.values(ledger.encumbrances)) {
        if (record.programId !== programId || (enterpriseId && record.enterpriseId !== enterpriseId)) {
            continue;
        }
        reserved += record.committed;
        paid += record.paid;
    }
    return { reserved, paid };
}

export function totals(ledger: Ledger, programId: string, enterpriseId?: string): LedgerTotals {
    const program = programById(ledger, programId);
    const overall = usedAmounts(ledger, programId);
    const totalRemaining = program.budget - overall.reserved - overall.paid;
    if (!enterpriseId) {
        return { ...overall, available: program.archivedAt ? 0 : totalRemaining };
    }
    const personally = usedAmounts(ledger, programId, enterpriseId);
    const enterpriseRemaining = program.enterpriseLimit - personally.reserved - personally.paid;
    return {
        ...personally,
        available: program.archivedAt ? 0 : Math.min(enterpriseRemaining, totalRemaining),
    };
}

export function archiveProgram(ledger: Ledger, id: string, now: Instant): Program {
    const program = programById(ledger, id);
    if (program.archivedAt) {
        conflict('fund_archived', '该资金计划已经归档');
    }
    if (totals(ledger, id).reserved) {
        conflict('fund_live_commitments', '尚有资金占用，无法归档');
    }
    program.archivedAt = now;
    return program;
}

function post(ledger: Ledger, record: Encumbrance, kind: EntryKind, amount: number, now: Instant, reason: string, programId: string = record.programId) {
    if (!amount) {
        return;
    }
    ledger.entries.push({
        key: keyFor(record.id, kind),
        seq: ledger.entries.length + 1,
        programId,
        enterpriseId: record.enterpriseId,
        link: record.id,
        amount,
        kind,
        at: now,
        reason,
    });
}

export function locateProgram(ledger: Ledger, district: string, year: number): Program {
    const program = Object.values(ledger.programs).find(item => item.district === district && item.year === year);
    if (!program || program.archivedAt) {
        conflict('fund_unavailable', '该服务所属地区和年度没有可用资金计划');
    }
    return program;
}

export function quoteFunding(
    ledger: Ledger,
    district: string,
    year: number,
    enterpriseId: string,
    quote: number,
): { programId: string; available: number } {
    const program = Object.values(ledger.programs).find(item => item.district === district && item.year === year);
    if (!program || program.archivedAt) {
        conflict('fund_unavailable', '该服务所属地区和年度没有可用资金计划');
    }
    const { available } = totals(ledger, program.id, enterpriseId);
    if (quote > available) {
        conflict('limit_exceeded', '企业或地区可用额度不足，无法承诺该报价');
    }
    return { programId: program.id, available };
}

export function reserve(
    ledger: Ledger,
    id: string,
    programId: string,
    enterpriseId: string,
    quote: number,
    now: Instant,
): Encumbrance {
    if (ledger.encumbrances[id]) {
        conflict('fund_already_reserved', '该预约已有费用承诺');
    }
    if (quote > totals(ledger, programId, enterpriseId).available) {
        conflict('limit_exceeded', '资金计划或企业额度已被占用');
    }
    const record: Encumbrance = {
        id,
        programId,
        enterpriseId,
        quote,
        committed: quote,
        paid: 0,
        openedAt: now,
        outcome: 'reserved',
    };
    ledger.encumbrances[id] = record;
    post(ledger, record, 'reserve', quote, now, '确认服务报价占用额度');
    return record;
}

export function reservedById(ledger: Ledger, id: string): Encumbrance {
    return ledger.encumbrances[id] ?? missing('fund_hold_missing', '没有查到该办理的资金承诺');
}

/**
 * 改期确认时的资金重新承诺。
 * 同一资金计划：费用不变不要求企业重新拥有整笔可用额度；仅对增减差额校验并入账。
 * 跨资金计划（如跨资金年度）：先按新计划完成占用，成功后才释放旧计划额度，
 * 任一步失败都抛出且不改账，旧预约的资金承诺继续有效。
 */
export function recommit(
    ledger: Ledger,
    id: string,
    nextProgramId: string,
    nextQuote: number,
    now: Instant,
    reason: string,
): Encumbrance {
    const record = reservedById(ledger, id);
    if (record.outcome !== 'reserved') {
        conflict('fund_already_closed', '资金承诺已经结清或释放，不能随改期重新承诺');
    }
    if (nextProgramId === record.programId) {
        const delta = nextQuote - record.committed;
        if (delta > 0 && delta > totals(ledger, nextProgramId, record.enterpriseId).available) {
            conflict('limit_exceeded', '改期后报价增加的差额超出企业或地区可用额度');
        }
        if (delta > 0) {
            post(ledger, record, 'reserve', delta, now, reason);
        } else if (delta < 0) {
            post(ledger, record, 'release', -delta, now, reason);
        }
        record.quote = nextQuote;
        record.committed = nextQuote;
        return record;
    }
    const next = programById(ledger, nextProgramId);
    if (next.archivedAt) {
        conflict('fund_unavailable', '新时段所属年度的资金计划不可用，原预约继续有效');
    }
    if (nextQuote > totals(ledger, next.id, record.enterpriseId).available) {
        conflict('limit_exceeded', '新资金年度可用额度不足，原预约继续有效');
    }
    const previousProgramId = record.programId;
    const previousCommitted = record.committed;
    // 先完成新资金计划的占用，入账成功后才释放旧计划额度，保证新承诺失败时旧额度不动。
    post(ledger, record, 'reserve', nextQuote, now, reason, next.id);
    post(ledger, record, 'release', previousCommitted, now, reason, previousProgramId);
    record.programId = next.id;
    record.quote = nextQuote;
    record.committed = nextQuote;
    return record;
}

export function discard(ledger: Ledger, id: string, now: Instant, reason: string): Encumbrance {
    const record = reservedById(ledger, id);
    if (record.outcome !== 'reserved') {
        conflict('fund_already_closed', '资金承诺已经结清或释放');
    }
    post(ledger, record, 'release', record.committed, now, reason);
    record.committed = 0;
    record.closedAt = now;
    record.outcome = 'released';
    return record;
}

export function settle(ledger: Ledger, id: string, amount: number, now: Instant, receipt: string): Encumbrance {
    const record = reservedById(ledger, id);
    if (record.outcome !== 'reserved' || amount <= 0 || amount > record.committed) {
        conflict('fund_not_settleable', '该款项已结清或超出当前承诺额度');
    }
    post(ledger, record, 'spend', amount, now, receipt);
    post(ledger, record, 'release', record.committed - amount, now, '结算后释放未使用额度');
    record.paid = amount;
    record.committed = 0;
    record.closedAt = now;
    record.outcome = 'settled';
    return record;
}

export function statement(ledger: Ledger, id: string, enterpriseId?: string) {
    const program = programById(ledger, id);
    const entries = ledger.entries.filter(entry => entry.programId === id && (!enterpriseId || entry.enterpriseId === enterpriseId));
    return {
        programId: id,
        year: program.year,
        district: program.district,
        archivedAt: program.archivedAt,
        ...totals(ledger, id, enterpriseId),
        entries,
    };
}
