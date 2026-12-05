import { allow, forbidden, instant, type Actor, type Instant } from '../rules.js';
import * as catalog from '../providers/catalog.js';
import * as calendar from '../appointments/calendar.js';
import { outlook } from '../appointments/planning.js';
import * as funding from '../delivery/funding.js';
import { paymentDetail } from '../delivery/payment-audit.js';
import * as referrals from '../referrals/case.js';
import * as views from '../referrals/views.js';
import type { Journal, State } from '../storage/journal.js';
import * as input from './inputs.js';

interface Query {
    journal: Journal;
    state: State;
    actor: Actor;
    now: Instant;
    params: URLSearchParams;
    ids: string[];
}

interface QueryRoute {
    pattern: RegExp;
    run: (query: Query) => unknown;
}

function parameter(params: URLSearchParams, key: string) {
    return params.get(key) ?? undefined;
}

function districtFilter(params: URLSearchParams) {
    return input.optional(parameter(params, 'district'), item => input.identifier(item, '地区'));
}

export const queries: QueryRoute[] = [
    {
        pattern: /^\/providers\/coverage$/,
        run: ({ state, params }) => catalog.coverage(state.providers, {
            district: input.identifier(parameter(params, 'district'), '服务地区'),
            capability: input.choice(parameter(params, 'capability'), '服务事项', catalog.capabilities),
            from: instant(parameter(params, 'from'), '起始'),
            to: instant(parameter(params, 'to'), '结束'),
        }),
    },
    {
        pattern: /^\/providers\/scopes$/,
        run: ({ state, actor, params, now }) => {
            allow(actor, 'desk');
            const days = input.queryNumber(params, 'days', 30, 1, 180);
            const district = districtFilter(params);
            return catalog.summarize(state.providers, now, days).filter(scope => !district || scope.district === district);
        },
    },
    {
        pattern: /^\/providers\/([^/]+)$/,
        run: ({ state, actor, ids }) => {
            if (actor.role !== 'desk' && (actor.role !== 'provider' || actor.id !== ids[0])) {
                forbidden();
            }
            return catalog.byProvider(state.providers, ids[0]);
        },
    },
    {
        pattern: /^\/providers\/([^/]+)\/leads$/,
        run: ({ state, actor, ids, now }) => {
            if (actor.role !== 'desk' && (actor.role !== 'provider' || actor.id !== ids[0])) {
                forbidden();
            }
            catalog.byProvider(state.providers, ids[0]);
            return Object.values(state.cases)
                .filter(record => record.status === 'looking' && record.openUntil > now)
                .flatMap(record => {
                    const options = referrals.candidates(record, state.providers, state.calendar, now)
                        .filter(candidate => candidate.providerId === ids[0]);
                    return options.length ? [{ id: record.id, capability: record.capability, district: record.district,
                        maximumQuote: record.maximumQuote, openUntil: record.openUntil, options }] : [];
                })
                .sort((a, b) => a.openUntil.localeCompare(b.openUntil) || a.id.localeCompare(b.id));
        },
    },
    {
        pattern: /^\/slots$/,
        run: ({ state, actor, params, now }) => {
            allow(actor, 'desk', 'provider');
            const providerId = actor.role === 'provider' ? actor.id : input.optional(parameter(params, 'provider'), item => input.identifier(item, '机构'));
            return calendar.slotsInWindow(state.calendar, instant(parameter(params, 'from'), '起始'),
                instant(parameter(params, 'to'), '结束'), now, providerId);
        },
    },
    {
        pattern: /^\/referrals$/,
        run: ({ state, actor, params, now }) => {
            const district = districtFilter(params);
            const status = input.optional(parameter(params, 'status'), item => input.choice(item, '办理状态',
                ['looking', 'booked', 'in_service', 'ended', 'cancelled', 'settled']));
            return Object.values(state.cases)
                .filter(record => (!district || record.district === district) && (!status || record.status === status)
                    && (actor.role !== 'enterprise' || actor.id === record.enterpriseId)
                    && (actor.role !== 'provider'
                        || record.offers.some(offer => offer.providerId === actor.id)
                        || record.reschedules.some(item => item.providerId === actor.id)))
                .sort((a, b) => b.openedAt.localeCompare(a.openedAt) || a.id.localeCompare(b.id))
                .map(record => {
                    if (actor.role === 'provider') {
                        return { id: record.id, district: record.district, capability: record.capability,
                            offers: referrals.caseStatus(record, now).offers.filter(offer => offer.providerId === actor.id) };
                    }
                    return { id: record.id, district: record.district, capability: record.capability,
                        status: record.status, openUntil: record.openUntil, enterpriseId: record.enterpriseId };
                });
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/candidates$/,
        run: ({ state, actor, ids, now }) => {
            allow(actor, 'desk', 'enterprise');
            const record = referrals.byCase(state.cases, ids[0]);
            views.readable(record, actor);
            return referrals.candidates(record, state.providers, state.calendar, now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)$/,
        run: ({ state, actor, ids, now }) => views.referralView(state, referrals.byCase(state.cases, ids[0]), actor, now),
    },
    {
        pattern: /^\/funds\/([^/]+)$/,
        run: ({ state, actor, ids, params }) => {
            allow(actor, 'enterprise', 'finance', 'desk');
            const enterpriseId = actor.role === 'enterprise' ? actor.id
                : input.optional(parameter(params, 'enterprise'), item => input.identifier(item, '企业编号'));
            return funding.statement(state.ledger, ids[0], enterpriseId);
        },
    },
    {
        pattern: /^\/funds\/([^/]+)\/reconcile$/,
        run: ({ state, actor, ids }) => {
            allow(actor, 'finance');
            return views.reconcile(state, ids[0]);
        },
    },
    {
        pattern: /^\/payments\/([^/]+)$/,
        run: ({ state, actor, ids }) => {
            allow(actor, 'finance');
            return paymentDetail(state, ids[0]);
        },
    },
    {
        pattern: /^\/operations\/outlook$/,
        run: ({ state, actor, params, now }) => {
            allow(actor, 'desk');
            return outlook(state, instant(parameter(params, 'from'), '展望起始'),
                instant(parameter(params, 'to'), '展望结束'), now, districtFilter(params));
        },
    },
    {
        pattern: /^\/operations\/pending$/,
        run: ({ state, actor, params, now }) => views.pendingWork(state, actor, now, districtFilter(params)),
    },
    {
        pattern: /^\/operations\/audit$/,
        run: ({ journal, actor, params }) => {
            allow(actor, 'desk', 'finance');
            return journal.audit(input.queryNumber(params, 'after', 0, 0, Number.MAX_SAFE_INTEGER),
                input.queryNumber(params, 'limit', 20, 1, 100),
                input.optional(parameter(params, 'target'), item => input.identifier(item, '记录编号')));
        },
    },
];
