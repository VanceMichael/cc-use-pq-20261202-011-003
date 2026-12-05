import { allow, conflict, owner, type Actor, type Instant } from '../rules.js';
import * as catalog from '../providers/catalog.js';
import * as calendar from '../appointments/calendar.js';
import { resize } from '../appointments/planning.js';
import * as funding from '../delivery/funding.js';
import * as work from '../delivery/work.js';
import * as referrals from '../referrals/case.js';
import * as transfers from '../referrals/transfers.js';
import * as rescheduleFlow from '../referrals/reschedule.js';
import type { State } from '../storage/journal.js';
import * as input from './inputs.js';

type Body = Record<string, unknown>;
export interface Context {
    state: State;
    actor: Actor;
    body: Body;
    now: Instant;
    ids: string[];
}

export interface MutationRoute {
    pattern: RegExp;
    operation: string;
    run: (context: Context) => unknown;
}

function provider({ state, ids }: Context) {
    return catalog.byProvider(state.providers, ids[0]);
}

function referral({ state, ids }: Context) {
    return referrals.byCase(state.cases, ids[0]);
}

function ownDelivery(context: Context, role: 'provider' | 'enterprise') {
    const record = referral(context);
    const actorId = role === 'provider' ? referrals.signedOffer(record).providerId : record.enterpriseId;
    owner(context.actor, role, actorId);
    return record;
}

function stageInput(context: Context) {
    const stage = input.choice(context.ids[1], '阶段', work.stageNames);
    if (referral(context).status !== 'in_service') {
        conflict('referral_not_in_service', '只有办理中的预约可登记或验收交付');
    }
    return {
        stage,
        evidence: input.identifier(context.body.evidence, '交付凭证'),
        note: input.text(context.body.note, '交付说明', 500),
    };
}

export const mutations: MutationRoute[] = [
    {
        pattern: /^\/providers$/,
        operation: 'register_provider',
        run: ({ state, actor, body, now }) => {
            allow(actor, 'desk');
            return catalog.register(state.providers, input.providerInput(body), now);
        },
    },
    {
        pattern: /^\/providers\/([^/]+)\/accreditation$/,
        operation: 'replace_accreditation',
        run: context => {
            const { state, actor, body, now } = context;
            allow(actor, 'desk');
            const record = catalog.reseal(provider(context), input.certificateList(body.accreditations),
                input.int(body.revision, '当前版本', 1, Number.MAX_SAFE_INTEGER), now);
            return { provider: record, revoked: transfers.updateProviderOffers(state, record, now) };
        },
    },
    {
        pattern: /^\/providers\/([^/]+)\/suspend$/,
        operation: 'suspend_provider',
        run: context => {
            const { state, actor, body, now } = context;
            allow(actor, 'desk');
            const record = catalog.suspend(provider(context), input.int(body.revision, '当前版本', 1, Number.MAX_SAFE_INTEGER),
                input.text(body.reason, '暂停理由', 500), now);
            return { provider: record, revoked: transfers.updateProviderOffers(state, record, now) };
        },
    },
    {
        pattern: /^\/providers\/([^/]+)\/resume$/,
        operation: 'resume_provider',
        run: context => {
            allow(context.actor, 'desk');
            const revision = input.int(context.body.revision, '当前版本', 1, Number.MAX_SAFE_INTEGER);
            return catalog.resume(provider(context), revision, context.now);
        },
    },
    {
        pattern: /^\/slots$/,
        operation: 'publish_slot',
        run: ({ state, actor, body, now }) => {
            const request = input.slotInput(body);
            owner(actor, 'provider', request.providerId);
            const record = catalog.byProvider(state.providers, request.providerId);
            if (record.status !== 'active' || request.capabilities.some(cap => !record.accreditations.some(item =>
                item.capability === cap && item.startsAt <= request.start && request.end <= item.endsAt))) {
                conflict('provider_slot_scope', '开放时段内需要具有相应服务事项的有效资质');
            }
            return calendar.addSlot(state.calendar, request, now);
        },
    },
    {
        pattern: /^\/slots\/([^/]+)\/capacity$/,
        operation: 'resize_slot',
        run: ({ state, actor, body, now, ids }) => {
            const slot = calendar.slotById(state.calendar, ids[0]);
            owner(actor, 'provider', slot.providerId);
            return resize(state.calendar, slot.id, input.int(body.capacity, '可预约名额', 1, 32), now);
        },
    },
    {
        pattern: /^\/slots\/([^/]+)\/close$/,
        operation: 'close_slot',
        run: ({ state, actor, body, now, ids }) => {
            const slot = calendar.slotById(state.calendar, ids[0]);
            owner(actor, 'provider', slot.providerId);
            return transfers.shutSlot(state, slot.id, now, input.text(body.reason, '关闭理由', 500));
        },
    },
    {
        pattern: /^\/funds$/,
        operation: 'open_fund',
        run: ({ state, actor, body }) => {
            allow(actor, 'finance');
            return funding.createProgram(state.ledger, input.programInput(body));
        },
    },
    {
        pattern: /^\/funds\/([^/]+)\/archive$/,
        operation: 'archive_fund',
        run: ({ state, actor, ids, now }) => {
            allow(actor, 'finance');
            return funding.archiveProgram(state.ledger, ids[0], now);
        },
    },
    {
        pattern: /^\/referrals$/,
        operation: 'open_referral',
        run: ({ state, actor, body, now }) => {
            const request = input.requestInput(body);
            if (actor.role !== 'desk') {
                owner(actor, 'enterprise', request.enterpriseId);
            }
            return referrals.openCase(state.cases, request, now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/offers$/,
        operation: 'issue_offer',
        run: context => {
            const { state, actor, body, now } = context;
            allow(actor, 'provider');
            const source = catalog.byProvider(state.providers, actor.id);
            return transfers.issue(state, referral(context), source, input.offerInput(body), now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/offers\/([^/]+)\/withdraw$/,
        operation: 'withdraw_offer',
        run: context => {
            const record = referral(context);
            const offer = referrals.offerById(record, context.ids[1]);
            owner(context.actor, 'provider', offer.providerId);
            return transfers.revoke(context.state, record, offer, context.now, input.text(context.body.reason, '撤回理由', 500));
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/offers\/([^/]+)\/accept$/,
        operation: 'accept_offer',
        run: context => {
            const record = referral(context);
            owner(context.actor, 'enterprise', record.enterpriseId);
            return transfers.accept(context.state, record, referrals.offerById(record, context.ids[1]), context.now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/reschedules$/,
        operation: 'request_reschedule',
        run: context => {
            const record = referral(context);
            if (context.actor.role !== 'desk') {
                owner(context.actor, 'enterprise', record.enterpriseId);
            }
            return rescheduleFlow.request(context.state, record, input.rescheduleInput(context.body), context.now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/reschedules\/([^/]+)\/confirm$/,
        operation: 'confirm_reschedule',
        run: context => {
            const record = referral(context);
            if (context.actor.role !== 'desk') {
                owner(context.actor, 'enterprise', record.enterpriseId);
            }
            return rescheduleFlow.confirm(
                context.state, record,
                referrals.rescheduleById(record, context.ids[1]), context.now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/reschedules\/([^/]+)\/decline$/,
        operation: 'decline_reschedule',
        run: context => {
            const record = referral(context);
            if (context.actor.role !== 'desk') {
                owner(context.actor, 'enterprise', record.enterpriseId);
            }
            return rescheduleFlow.decline(
                context.state, record,
                referrals.rescheduleById(record, context.ids[1]), context.now,
                input.text(context.body.reason, '放弃改期理由', 500));
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/attend$/,
        operation: 'register_attendance',
        run: context => {
            const record = ownDelivery(context, 'provider');
            return transfers.attend(context.state, record, context.now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/terminate$/,
        operation: 'terminate_referral',
        run: context => {
            const record = referral(context);
            if (context.actor.role !== 'desk') {
                owner(context.actor, 'enterprise', record.enterpriseId);
            }
            return transfers.terminate(context.state, record, input.text(context.body.reason, '结束理由', 500), context.now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/stages\/([^/]+)\/report$/,
        operation: 'report_stage',
        run: context => {
            const record = ownDelivery(context, 'provider');
            const { stage, evidence, note } = stageInput(context);
            return work.reportStage(work.workById(context.state.work, record.id), stage, evidence, note, context.now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/stages\/([^/]+)\/review$/,
        operation: 'review_stage',
        run: context => {
            const record = ownDelivery(context, 'enterprise');
            const { stage, evidence, note } = stageInput(context);
            const decision = input.choice(context.body.decision, '验收结论', ['accepted', 'returned']);
            return work.decideStage(work.workById(context.state.work, record.id), stage, evidence, decision, note, context.now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/invoices$/,
        operation: 'file_invoice',
        run: context => {
            const record = ownDelivery(context, 'provider');
            const { body, state, now } = context;
            return work.fileInvoice(work.workById(state.work, record.id), input.identifier(body.id, '请款编号'),
                input.money(body.amount, '申请金额'),
                input.list(body.evidence, '已验收事项凭证', 1, 3, item => input.identifier(item, '凭证编号')), now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/invoices\/([^/]+)\/review$/,
        operation: 'review_invoice',
        run: context => {
            const { state, actor, now, ids, body } = context;
            allow(actor, 'finance');
            return transfers.finishInvoice(state, referral(context), ids[1],
                input.choice(body.decision, '审核结论', ['approved', 'declined']),
                input.text(body.note, '审核说明', 500),
                input.optional(body.receipt, item => input.identifier(item, '付款回单')), now);
        },
    },
    {
        pattern: /^\/operations\/expire$/,
        operation: 'expire_offers',
        run: ({ state, actor, now }) => {
            allow(actor, 'desk');
            return transfers.expire(state, now);
        },
    },
];
