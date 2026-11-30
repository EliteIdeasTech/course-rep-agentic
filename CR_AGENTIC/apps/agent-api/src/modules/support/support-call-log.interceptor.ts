import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, tap } from 'rxjs';
import { createLogger, writeAuditLog } from '@cr-agentic/observability';
import { keyFingerprint } from './support-ops.logic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Logs every support API call (success or failure) to the service log and the
 * audit_logs table. Never logs the key (8-char sha256 fingerprint only) and
 * never logs the agent's free-text note (length only).
 */
@Injectable()
export class SupportCallLogInterceptor implements NestInterceptor {
  private readonly logger = createLogger('support-api');

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<{
      method: string;
      originalUrl?: string;
      url: string;
      params?: Record<string, string>;
      query?: Record<string, string>;
      body?: Record<string, unknown>;
      headers: Record<string, string | undefined>;
      ip?: string;
    }>();
    const started = Date.now();
    const handler = context.getHandler().name;
    const userId = req.params?.userId ?? req.query?.userId ?? (req.params?.ref && UUID.test(req.params.ref) ? req.params.ref : undefined);
    const jobId = req.query?.jobId ?? (req.body?.sessionId as string | undefined);
    const body = req.body ?? {};
    const meta = {
      method: req.method,
      path: (req.originalUrl ?? req.url).split('?')[0].slice(0, 120),
      // Search text (q) can be an email, phone or name: log its length only.
      query: req.query
        ? Object.fromEntries(
            Object.entries(req.query).map(([k, v]) =>
              k === 'q' ? ['qLength', String(String(v).length)] : [k, String(v).slice(0, 60)],
            ),
          )
        : undefined,
      purpose: typeof body.purpose === 'string' ? body.purpose.slice(0, 200) : undefined,
      textLength: typeof body.text === 'string' ? body.text.length : undefined,
      template: typeof body.template === 'string' ? body.template : undefined,
      channel: typeof body.channel === 'string' ? body.channel : undefined,
      dryRun: body.dryRun === true ? true : undefined,
      idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey.slice(0, 100) : undefined,
      noteLength: typeof body.note === 'string' ? body.note.length : undefined,
      actor: typeof body.actor === 'string' ? body.actor.slice(0, 60) : undefined,
      kind: typeof body.kind === 'string' ? body.kind.slice(0, 20) : undefined,
      resourceIdParam: req.params?.id ?? req.params?.jobId ?? undefined,
      keyFp: keyFingerprint(req.headers.authorization),
    };
    const write = (status: number, error?: string) => {
      const entry = { ...meta, handler, userId, jobId, status, ms: Date.now() - started, error };
      this.logger.info(entry, 'support api call');
      void writeAuditLog({
        action: `support_api.${handler}`,
        resourceType: 'support_api',
        resourceId: userId ?? jobId ?? undefined,
        actorId: undefined,
        ip: req.ip,
        metadata: { ...entry, userId: userId && UUID.test(userId) ? userId : undefined },
      }).catch(() => undefined);
    };
    return next.handle().pipe(
      tap({
        next: () => write(200),
        error: (err: { status?: number; getStatus?: () => number; name?: string }) =>
          write(typeof err?.getStatus === 'function' ? err.getStatus() : (err?.status ?? 500), err?.name ?? 'Error'),
      }),
    );
  }
}
