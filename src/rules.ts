export type Instant = string;
export type Actor = { role: 'desk' | 'provider' | 'enterprise' | 'finance'; id: string };

export class ServiceError extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
        super(message);
        this.name = 'ServiceError';
    }
}

export function cap(code: string, message: string): never {
    throw new ServiceError(422, code, message);
}

export function missing(code: string, message: string): never {
    throw new ServiceError(404, code, message);
}

export function conflict(code: string, message: string): never {
    throw new ServiceError(409, code, message);
}

export function forbidden(): never {
    throw new ServiceError(403, 'role_forbidden', '当前办理人没有操作该业务记录的权限');
}

export function at(value: Date): Instant {
    return value.toISOString();
}

export function instant(value: unknown, field: string): Instant {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) {
        cap('bad_timestamp', `${field} 应为 UTC 时间`);
    }
    const date = new Date(value);
    const normalized = value.length === 20 ? value.replace('Z', '.000Z') : value;
    if (!Number.isFinite(date.getTime()) || at(date) !== normalized) {
        cap('bad_timestamp', `${field} 不是有效日期`);
    }
    return normalized;
}

export function addMinutes(value: Instant, minutes: number): Instant {
    return at(new Date(Date.parse(value) + minutes * 60_000));
}

export function yearOf(value: Instant): number {
    return Number(value.slice(0, 4));
}

export function keyFor(...parts: (string | number)[]): string {
    return parts.join('/');
}

export function overlaps(firstStart: Instant, firstEnd: Instant, secondStart: Instant, secondEnd: Instant): boolean {
    return firstStart < secondEnd && secondStart < firstEnd;
}

export function allow(actor: Actor, ...roles: Actor['role'][]): void {
    if (!roles.includes(actor.role)) {
        forbidden();
    }
}

export function owner(actor: Actor, role: 'provider' | 'enterprise', id: string): void {
    if (actor.role !== role || actor.id !== id) {
        forbidden();
    }
}

export function timestampOrder(previous: Instant, next: Instant): void {
    if (next < previous) {
        conflict('clock_reversed', '当前时间早于上次办理时间');
    }
}
