import {
    closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync,
    readdirSync, readFileSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { conflict, timestampOrder, type Actor, type Instant } from '../rules.js';
import type { Provider } from '../providers/catalog.js';
import type { Calendar } from '../appointments/calendar.js';
import type { Case } from '../referrals/case.js';
import type { Ledger } from '../delivery/funding.js';
import type { Work } from '../delivery/work.js';

export interface Audit {
    revision: number;
    operation: string;
    target: string;
    actor: Actor;
    at: Instant;
}

export interface State {
    providers: Record<string, Provider>;
    calendar: Calendar;
    cases: Record<string, Case>;
    ledger: Ledger;
    work: Record<string, Work>;
    receipts: Record<string, string>;
}

interface Envelope {
    version: 1;
    revision: number;
    previous: string;
    state: State;
    command: Audit;
    requestKey: string;
    fingerprint: string;
    result: unknown;
}

interface Revision {
    data: Envelope;
    hash: string;
}

export interface Command {
    operation: string;
    target: string;
    actor: Actor;
    at: Instant;
    requestKey: string;
    fingerprint: string;
}

export function stableJSON(value: unknown): string {
    return JSON.stringify(value, (_key, item: unknown) => {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
            return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
        }
        return item;
    });
}

export function digest(data: string): string {
    return createHash('sha256').update(data).digest('hex');
}

function emptyState(): State {
    return {
        providers: {},
        calendar: { slots: {}, holds: {} },
        cases: {},
        ledger: { programs: {}, encumbrances: {}, entries: [] },
        work: {},
        receipts: {},
    };
}

function revisionFile(revision: number): string {
    return String(revision).padStart(12, '0') + '.json';
}

export class Journal {
    constructor(readonly directory: string) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        this.history();
    }

    private directoryRevision(): number {
        const names = readdirSync(this.directory)
            .filter(name => /^\d{12}\.json$/.test(name))
            .sort();
        if (names.some((name, index) => name !== revisionFile(index + 1))) {
            throw new Error('办理日志的提交序号不连续');
        }
        return names.length;
    }

    private readRevision(revision: number): Revision {
        const text = readFileSync(join(this.directory, revisionFile(revision)), 'utf8');
        const boundary = text.indexOf('\n');
        const hash = text.slice(0, boundary);
        const body = text.slice(boundary + 1);
        if (boundary !== 64 || hash !== digest(body)) {
            throw new Error(`办理日志校验失败，序号 ${revision}`);
        }
        const data: Envelope = JSON.parse(body);
        if (data.version !== 1 || data.revision !== revision || data.command?.revision !== revision) {
            throw new Error(`办理日志格式不受支持，序号 ${revision}`);
        }
        return { data, hash };
    }

    private history(): Revision[] {
        const head = this.directoryRevision();
        const revisions: Revision[] = [];
        let previous = '';
        for (let index = 1; index <= head; index += 1) {
            const current = this.readRevision(index);
            if (current.data.previous !== previous) {
                throw new Error(`办理日志链断开，序号 ${index}`);
            }
            revisions.push(current);
            previous = current.hash;
        }
        return revisions;
    }

    read<T>(query: (state: State, revision: number) => T): T {
        const history = this.history();
        const head = history.at(-1)?.data;
        return query(head?.state ?? emptyState(), head?.revision ?? 0);
    }

    audit(after: number, limit: number, target?: string) {
        const history = this.history();
        const page = history.map(item => item.data.command)
            .filter(command => command.revision > after && (!target || command.target === target))
            .slice(0, limit + 1);
        const entries = page.slice(0, limit);
        return {
            entries,
            next: page.length > limit ? entries.at(-1)?.revision : null,
            head: history.length,
        };
    }

    change<T>(command: Command, mutate: (state: State) => T): { result: T; revision: number; replayed: boolean } {
        for (let attempt = 0; attempt < 8; attempt += 1) {
            const history = this.history();
            const original = history.find(item => item.data.requestKey === command.requestKey);
            if (original) {
                if (command.fingerprint !== original.data.fingerprint) {
                    conflict('idempotency_changed', '重复请求的内容与已办理记录不同');
                }
                return { result: original.data.result as T, revision: original.data.revision, replayed: true };
            }
            const head = history.at(-1);
            if (head) {
                timestampOrder(head.data.command.at, command.at);
            }
            const revision = history.length + 1;
            const state = head?.data.state ?? emptyState();
            const result = mutate(state);
            const introduced = this.append({
                version: 1,
                revision,
                previous: head?.hash ?? '',
                state,
                command: {
                    revision,
                    operation: command.operation,
                    target: command.target,
                    actor: command.actor,
                    at: command.at,
                },
                requestKey: command.requestKey,
                fingerprint: command.fingerprint,
                result,
            });
            if (introduced) {
                return { result, revision, replayed: false };
            }
        }
        conflict('journal_busy', '业务记录有并发更新，请保留原请求编号重试');
    }

    private append(entry: Envelope): boolean {
        const body = JSON.stringify(entry);
        const pending = join(this.directory, randomUUID() + '.pending');
        const final = join(this.directory, revisionFile(entry.revision));
        const handle = openSync(pending, 'wx', 0o600);
        try {
            try {
                writeFileSync(handle, digest(body) + '\n' + body);
                fsyncSync(handle);
            } finally {
                closeSync(handle);
            }
            try {
                linkSync(pending, final);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
                    return false;
                }
                throw error;
            }
            const directoryHandle = openSync(this.directory, 'r');
            try {
                fsyncSync(directoryHandle);
            } finally {
                closeSync(directoryHandle);
            }
            return true;
        } finally {
            if (existsSync(pending)) {
                unlinkSync(pending);
            }
        }
    }
}
