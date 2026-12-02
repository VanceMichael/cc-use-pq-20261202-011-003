import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import { ServiceError, at, keyFor, missing, type Instant } from '../rules.js';
import { Journal, digest, stableJSON } from '../storage/journal.js';
import { mutations } from './commands.js';
import { queries } from './queries.js';
import * as input from './inputs.js';

const MAX_BODY = 48 * 1024;

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
        throw new ServiceError(415, 'json_required', '业务写入需要 application/json');
    }
    if (Number(request.headers['content-length']) > MAX_BODY) {
        request.resume();
        throw new ServiceError(413, 'body_too_large', '请求超过内容大小限制');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size <= MAX_BODY) {
            chunks.push(buffer);
        }
    }
    if (size > MAX_BODY) {
        throw new ServiceError(413, 'body_too_large', '请求超过内容大小限制');
    }
    let data: unknown;
    try {
        data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
        throw new ServiceError(400, 'malformed_json', '请求体不是有效的 UTF-8 JSON');
    }
    return input.object(data);
}

function respond(response: ServerResponse, status: number, value: unknown) {
    const content = JSON.stringify(value);
    response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(content),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
    });
    response.end(content);
}

function identifiers(parts: RegExpMatchArray): string[] {
    try {
        return parts.slice(1).map(value => input.identifier(decodeURIComponent(value), '路径编号'));
    } catch (error) {
        if (error instanceof URIError) {
            throw new ServiceError(400, 'bad_path', '路径编码无效');
        }
        throw error;
    }
}

export interface Options {
    directory: string;
    clock?: () => Instant;
    onError?: (error: unknown) => void;
}

export function serve(options: Options) {
    const journal = new Journal(options.directory);
    const clock = options.clock ?? (() => at(new Date()));
    return createServer({ requestTimeout: 12_000, headersTimeout: 10_000 }, async (request, response) => {
        try {
            const url = new URL(request.url ?? '/', 'http://localhost');
            if (request.method === 'GET' && ['/', '/health', '/healthz'].includes(url.pathname)) {
                const revision = journal.read((_state, current) => current);
                respond(response, 200, { service: 'enterprise-service-referrals', revision, ok: true });
                return;
            }
            if (request.method !== 'GET' && request.method !== 'POST') {
                throw new ServiceError(405, 'method_not_allowed', '该服务仅支持 GET 与 POST');
            }
            if (request.headers.origin) {
                throw new ServiceError(403, 'origin_forbidden', '业务接口由可信办事端直接调用');
            }
            const actor = input.actor(request.headers);
            if (request.method === 'POST') {
                for (const route of mutations) {
                    const match = url.pathname.match(route.pattern);
                    if (!match) {
                        continue;
                    }
                    const ids = identifiers(match);
                    const idempotency = input.identifier(request.headers['idempotency-key'], '请求编号');
                    const body = await readBody(request);
                    const now = clock();
                    const fingerprint = digest(stableJSON({ operation: route.operation, ids, body }));
                    const result = journal.change({
                        operation: route.operation,
                        actor,
                        target: ids[0] ?? input.optional(body.id, item => input.identifier(item, '记录编号')) ?? 'system',
                        at: now,
                        requestKey: keyFor(actor.role, actor.id, idempotency),
                        fingerprint,
                    }, state => route.run({ state, actor, body, now, ids }));
                    respond(response, 200, result);
                    return;
                }
            } else {
                for (const route of queries) {
                    const match = url.pathname.match(route.pattern);
                    if (!match) {
                        continue;
                    }
                    const ids = identifiers(match);
                    const now = clock();
                    const result = journal.read((state, revision) => ({
                        result: route.run({ journal, state, actor, now, params: url.searchParams, ids }),
                        revision,
                    }));
                    respond(response, 200, result);
                    return;
                }
            }
            missing('route_missing', '没有该业务操作');
        } catch (error) {
            if (response.destroyed) {
                return;
            }
            if (error instanceof ServiceError) {
                respond(response, error.status, { error: error.code, message: error.message });
            } else {
                options.onError?.(error);
                respond(response, 500, { error: 'internal_error', message: '服务无法完成办理，请使用原请求编号重试' });
            }
        }
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const port = input.int(Number(process.env.PORT ?? 3000), '监听端口', 1, 65535);
    const server = serve({
        directory: process.env.JOURNAL_PATH ?? 'var/journal',
        onError: error => console.error(error),
    });
    server.listen(port, '127.0.0.1', () => console.log(`助企转介服务已启动，端口 ${port}`));
}
