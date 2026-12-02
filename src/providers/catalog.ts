import { addMinutes, cap, conflict, keyFor, missing, type Instant } from '../rules.js';

export const capabilities = ['diagnostics', 'accounting', 'digitization', 'training', 'legal'] as const;
export type Capability = typeof capabilities[number];

export interface Accreditation {
    id: string;
    capability: Capability;
    districts: string[];
    startsAt: Instant;
    endsAt: Instant;
    evidence: string;
}

export interface ProviderInput {
    id: string;
    label: string;
    district: string;
    accreditations: Accreditation[];
}

export interface Provider extends ProviderInput {
    status: 'active' | 'suspended';
    revision: number;
    revisedAt: Instant;
    suspensionReason?: string;
}

export interface Eligibility {
    accreditationId: string;
    directoryRevision: number;
    local: boolean;
    usableUntil: Instant;
}

export interface CoverageQuery {
    district: string;
    capability: Capability;
    from: Instant;
    to: Instant;
}

export function register(directory: Record<string, Provider>, input: ProviderInput, now: Instant): Provider {
    if (directory[input.id]) {
        conflict('provider_exists', '该机构编号已登记');
    }
    validateAccreditations(input.accreditations);
    const provider: Provider = {
        ...input,
        status: 'active',
        revision: 1,
        revisedAt: now,
    };
    directory[provider.id] = provider;
    return provider;
}

export function byProvider(directory: Record<string, Provider>, id: string): Provider {
    return directory[id] ?? missing('provider_missing', '没有查到该服务机构');
}

export function reseal(provider: Provider, certificates: Accreditation[], revision: number, now: Instant): Provider {
    requireRevision(provider, revision);
    validateAccreditations(certificates);
    provider.accreditations = certificates;
    provider.revision += 1;
    provider.revisedAt = now;
    return provider;
}

export function suspend(provider: Provider, revision: number, reason: string, now: Instant): Provider {
    requireRevision(provider, revision);
    if (provider.status === 'suspended') {
        conflict('already_suspended', '机构已经暂停接收服务');
    }
    provider.status = 'suspended';
    provider.suspensionReason = reason;
    provider.revision += 1;
    provider.revisedAt = now;
    return provider;
}

export function resume(provider: Provider, revision: number, now: Instant): Provider {
    requireRevision(provider, revision);
    if (provider.status === 'active') {
        conflict('already_active', '机构已经开放服务');
    }
    if (!provider.accreditations.some(certificate => certificate.endsAt > now)) {
        conflict('no_current_or_future_scope', '恢复接单前需要登记尚未过期的资质');
    }
    provider.status = 'active';
    delete provider.suspensionReason;
    provider.revision += 1;
    provider.revisedAt = now;
    return provider;
}

function requireRevision(provider: Provider, revision: number): void {
    if (provider.revision !== revision) {
        conflict('stale_directory_revision', '机构资料已更新，请重新确认当前版本');
    }
}

function validateAccreditations(certificates: Accreditation[]): void {
    const ids = new Set<string>();
    for (const item of certificates) {
        if (item.startsAt >= item.endsAt) {
            cap('certificate_window', '资质的有效期结束须晚于起始');
        }
        if (ids.has(item.id)) {
            cap('certificate_duplicate', '同一机构下的资质证号不可重复');
        }
        if (!item.districts.length || new Set(item.districts).size !== item.districts.length) {
            cap('certificate_districts', '资质服务地区必须明确且不可重复');
        }
        ids.add(item.id);
    }
}

export function evidenceFor(
    provider: Provider,
    query: CoverageQuery,
): Eligibility | undefined {
    if (provider.status !== 'active') {
        return undefined;
    }
    const certificate = provider.accreditations
        .filter(item => item.capability === query.capability
            && item.districts.includes(query.district)
            && item.startsAt <= query.from
            && query.to <= item.endsAt)
        .sort((left, right) => right.endsAt.localeCompare(left.endsAt) || left.id.localeCompare(right.id))[0];

    if (!certificate) {
        return undefined;
    }
    return {
        accreditationId: certificate.id,
        directoryRevision: provider.revision,
        local: provider.district === query.district,
        usableUntil: certificate.endsAt,
    };
}

export function coverage(directory: Record<string, Provider>, query: CoverageQuery) {
    if (query.from >= query.to) {
        cap('coverage_window', '查询结束须晚于起始');
    }
    return Object.values(directory)
        .flatMap(provider => {
            const evidence = evidenceFor(provider, query);
            return evidence ? [{ id: provider.id, label: provider.label, district: provider.district, ...evidence }] : [];
        })
        .sort((a, b) => Number(b.local) - Number(a.local) || a.id.localeCompare(b.id));
}

export interface ScopeSummary {
    providerId: string;
    providerLabel: string;
    serviceKey: string;
    capability: Capability;
    district: string;
    active: boolean;
    expiresSoon: boolean;
}

export function summarize(directory: Record<string, Provider>, epoch: Instant, days: number): ScopeSummary[] {
    const horizon = addMinutes(epoch, days * 1440);
    const records = new Map<string, ScopeSummary>();
    for (const provider of Object.values(directory)) {
        for (const certificate of provider.accreditations) {
            for (const district of certificate.districts) {
                const serviceKey = keyFor(provider.id, district, certificate.capability);
                const active = provider.status === 'active' && certificate.startsAt <= epoch && epoch < certificate.endsAt;
                if (certificate.endsAt <= epoch) {
                    continue;
                }
                const expiresSoon = active && certificate.endsAt <= horizon;
                const prior = records.get(serviceKey);
                if (prior?.active && !active) {
                    continue;
                }
                records.set(serviceKey, {
                    providerId: provider.id,
                    providerLabel: provider.label,
                    serviceKey,
                    capability: certificate.capability,
                    district,
                    active,
                    expiresSoon: prior?.active ? prior.expiresSoon && expiresSoon : expiresSoon,
                });
            }
        }
    }
    return [...records.values()].sort((a, b) => a.serviceKey.localeCompare(b.serviceKey));
}
