import { addMinutes, cap, conflict, keyFor, missing, type Instant } from '../rules.js';

export const stageNames = ['intake', 'assessment', 'handoff'] as const;
export type StageName = typeof stageNames[number];

export interface ScopeLine {
    stage: StageName;
    amount: number;
    withinHours: number;
}

export interface Attempt {
    evidence: string;
    note: string;
    recordedAt: Instant;
    decision?: 'accepted' | 'returned';
    decidedAt?: Instant;
    decisionNote?: string;
}

export interface Stage extends ScopeLine {
    dueAt: Instant;
    attempts: Attempt[];
}

export interface Invoice {
    id: string;
    amount: number;
    evidence: string[];
    filedAt: Instant;
    status: 'filed' | 'approved' | 'declined';
    decidedAt?: Instant;
    decisionNote?: string;
    receipt?: string;
}

export interface Work {
    referralId: string;
    start: Instant;
    stages: Stage[];
    invoices: Invoice[];
    status: 'open' | 'closed' | 'settled';
    closedAt?: Instant;
    closedReason?: string;
}

export function validateScope(lines: ScopeLine[]) {
    if (lines.length !== stageNames.length || lines.some((line, index) => stageNames[index] !== line.stage)) {
        cap('scope_stage_order', '报价应依次包含启动、评估和交接三个阶段');
    }
    for (const [index, line] of lines.entries()) {
        if (index > 0 && lines[index - 1].withinHours >= line.withinHours) {
            cap('scope_due_order', '后续阶段的交付期限须晚于前一阶段');
        }
    }
    return lines.reduce((sum, line) => sum + line.amount, 0);
}

export function openWork(referralId: string, start: Instant, lines: ScopeLine[]): Work {
    return {
        referralId,
        start,
        stages: lines.map(line => ({
            ...line,
            dueAt: addMinutes(start, line.withinHours * 60),
            attempts: [],
        })),
        invoices: [],
        status: 'open',
    };
}

export function workById(allWork: Record<string, Work>, id: string): Work {
    return allWork[id] ?? missing('work_missing', '找不到履约单，企业应先确认预约');
}

/**
 * 改期成功后在同一张履约单上重新计算尚未开始的履约事项期限：
 * 已经登记或验收的事项保留原期限与凭证，其余事项按新服务开始时间重新计算。
 */
export function rebaseWork(work: Work, start: Instant, now: Instant): Work {
    if (work.status !== 'open') {
        conflict('work_closed', '已结束的履约单不能随改期重算期限');
    }
    work.start = start;
    for (const stage of work.stages) {
        if (stage.attempts.length) {
            continue;
        }
        stage.dueAt = addMinutes(start, stage.withinHours * 60);
    }
    work.closedAt = undefined;
    work.closedReason = undefined;
    return work;
}

export function latestAttempt(stage: Stage): Attempt | undefined {
    return stage.attempts.at(-1);
}

function byStage(work: Work, name: StageName): Stage {
    return work.stages.find(stage => stage.stage === name) ?? missing('stage_missing', '没有该交付阶段');
}

export function reportStage(
    work: Work,
    name: StageName,
    evidence: string,
    note: string,
    now: Instant,
): Stage {
    if (work.status !== 'open' || now < work.start) {
        conflict('work_not_reportable', '履约单已结束或尚未开始服务');
    }
    const stage = byStage(work, name);
    const previous = work.stages.slice(0, work.stages.indexOf(stage));
    if (!previous.every(item => latestAttempt(item)?.decision === 'accepted')) {
        conflict('prior_stage_pending', '须先完成前面阶段并由企业验收');
    }
    const latest = latestAttempt(stage);
    if (latest && latest.decision !== 'returned') {
        conflict('stage_current_evidence', '已有待验收或已接受的交付凭证');
    }
    if (work.stages.some(item => item.attempts.some(attempt => attempt.evidence === evidence))) {
        conflict('evidence_used', '该凭证已在本服务单中登记');
    }
    stage.attempts.push({ evidence, note, recordedAt: now });
    return stage;
}

export function decideStage(
    work: Work,
    name: StageName,
    evidence: string,
    decision: NonNullable<Attempt['decision']>,
    note: string,
    now: Instant,
): Stage {
    if (work.status !== 'open') {
        conflict('work_closed', '已结束的履约阶段不能重做验收');
    }
    const stage = byStage(work, name);
    const attempt = latestAttempt(stage);
    if (!attempt || attempt.evidence !== evidence || attempt.decision) {
        conflict('stage_attempt_changed', '当前待验收凭证已变更，请回读后确认');
    }
    attempt.decision = decision;
    attempt.decidedAt = now;
    attempt.decisionNote = note;
    return stage;
}

function acceptedStages(work: Work): { stage: Stage; attempt: Attempt }[] {
    return work.stages.flatMap(stage => {
        const attempt = latestAttempt(stage);
        return attempt?.decision === 'accepted' ? [{ stage, attempt }] : [];
    });
}

export function closeWork(work: Work, now: Instant, reason: string): Work {
    if (work.status !== 'open') {
        conflict('work_closed', '该履约单已结束');
    }
    if (work.stages.some(stage => {
        const attempt = latestAttempt(stage);
        return attempt && !attempt.decision;
    })) {
        conflict('decision_pending', '仍有未审查的交付凭证，应由企业给出结论');
    }
    work.closedAt = now;
    work.closedReason = reason;
    work.status = 'closed';
    return work;
}

export function invoiceable(work: Work) {
    const accepted = acceptedStages(work);
    return {
        maximum: accepted.reduce((sum, item) => sum + item.stage.amount, 0),
        evidence: accepted.map(item => item.attempt.evidence),
        delivered: accepted.length === work.stages.length,
    };
}

export function fileInvoice(work: Work, id: string, amount: number, evidence: string[], now: Instant): Invoice {
    const limits = invoiceable(work);
    if (work.status === 'settled' || (work.status === 'open' && !limits.delivered)) {
        conflict('work_not_invoiceable', '只有整单验收或提前结束的履约可以请款');
    }
    if (work.invoices.some(invoice => invoice.id === id || invoice.status !== 'declined')) {
        conflict('active_invoice_exists', '请款编号已使用或本单已经有待审核款项');
    }
    if (amount <= 0 || amount > limits.maximum) {
        cap('invoice_amount', '请款金额须为正数且不超过已验收部分的报价');
    }
    if (new Set(evidence).size !== evidence.length
        || [...evidence].sort().join('/') !== [...limits.evidence].sort().join('/')) {
        cap('invoice_evidence', '申请凭证须与全部已验收事项一致');
    }
    const invoice: Invoice = { id, amount, evidence, filedAt: now, status: 'filed' };
    work.invoices.push(invoice);
    return invoice;
}

export function invoiceKey(work: Work, id: string): string {
    return keyFor(work.referralId, id);
}

export function decideInvoice(
    work: Work,
    id: string,
    decision: 'approved' | 'declined',
    note: string,
    receipt: string | undefined,
    now: Instant,
): Invoice {
    const invoice = work.invoices.find(item => item.id === id);
    if (work.status === 'settled' || !invoice || invoice.status !== 'filed') {
        conflict('invoice_not_pending', '没有该笔待审核的请款');
    }
    if (decision === 'approved' && !receipt) {
        cap('invoice_receipt', '通过审核时需要付款回单编号');
    }
    invoice.status = decision;
    invoice.decidedAt = now;
    invoice.decisionNote = note;
    if (decision === 'approved') {
        invoice.receipt = receipt;
        work.status = 'settled';
        work.closedAt ??= now;
    }
    return invoice;
}

export function workStatus(work: Work, now: Instant) {
    return {
        ...work,
        invoiceable: invoiceable(work),
        stages: work.stages.map(stage => ({
            ...stage,
            overdue: work.status === 'open' && stage.dueAt < now && latestAttempt(stage)?.decision !== 'accepted',
        })),
    };
}
