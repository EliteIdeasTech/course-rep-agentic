import { BadRequestException, HttpException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createLogger } from '@cr-agentic/observability';
import { CourseRepClient } from '../../integrations/course-rep/course-rep.client';
import { SupportOpsService } from './support-ops.service';
import { SupportAccessService } from './support-access.service';
import { forbiddenKeys, portalSummary, studentAccessContext } from './support-student.logic';
import type { SupportStudentEmailDto } from './support-student.dto';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Support agent's full read access to a student. Personal data comes from the
 * main API (which writes support_access_logs with actor + purpose before it
 * answers); portal history comes from this service's own tables. Every call is
 * also in audit_logs via SupportCallLogInterceptor.
 */
@Injectable()
export class SupportStudentService {
  private readonly logger = createLogger('support-students');

  constructor(
    private readonly courseRep: CourseRepClient,
    private readonly ops: SupportOpsService,
    private readonly access: SupportAccessService,
  ) {}

  private ctx(actor: unknown, purpose: unknown) {
    const c = studentAccessContext(actor, purpose);
    if ('error' in c) throw new BadRequestException({ reason: c.error });
    return c;
  }

  async search(q: { q?: string; by?: string; limit?: string; actor?: string; purpose?: string }) {
    const ctx = this.ctx(q.actor, q.purpose);
    if (!q.q || q.q.trim().length < 2) throw new BadRequestException({ reason: 'q_required' });
    return this.guard(
      await this.passThrough(() => this.courseRep.supportStudentSearch({ q: q.q!, by: q.by, limit: q.limit, ...ctx })),
    );
  }

  async profile(ref: string, q: { actor?: string; purpose?: string }) {
    const ctx = this.ctx(q.actor, q.purpose);
    const main = await this.passThrough(() => this.courseRep.supportStudentProfile(ref, ctx));
    const userId = String((main as { userId?: unknown }).userId ?? '');
    if (!UUID.test(userId)) throw new ServiceUnavailableException({ reason: 'bad_main_api_profile' });

    const [status, issues, retries] = await Promise.all([
      this.ops.connectStatus({ userId }).catch((e) => {
        if (e instanceof NotFoundException) return { userId, attemptCount: 0, sessions: [] };
        throw e;
      }),
      this.access.listIssues({ userId, status: 'all', limit: '50' }),
      this.access.retryHistory(userId),
    ]);
    const sessions = (status as { sessions: Array<Record<string, unknown>> }).sessions;
    const portal = portalSummary(sessions as never);
    const mainErrors = ((main as { recentErrors?: unknown[] }).recentErrors ?? []) as unknown[];
    return this.guard({
      ...main,
      portal: {
        ...portal,
        attemptCount: (status as { attemptCount: number }).attemptCount,
        sessions,
        retriesLast24h: retries.user.map((r) => ({ at: r.createdAt })),
      },
      issues: issues.items,
      recentErrors: [...portal.recentErrors, ...mainErrors].slice(0, 20),
      notes: {
        rules:
          'Read-only. Any message to the student needs Buchi to approve the exact wording; never contact anyone who signed up before 1 Oct 2026; never ask for portal passwords or codes.',
      },
    });
  }

  async email(userId: string, dto: SupportStudentEmailDto) {
    const ctx = this.ctx(dto.actor, dto.purpose);
    return this.passThrough(() =>
      this.courseRep.supportStudentEmail(userId, {
        subject: dto.subject,
        text: dto.text,
        idempotencyKey: dto.idempotencyKey,
        approval: dto.approval,
        dryRun: dto.dryRun === true,
        ...ctx,
      }),
    );
  }

  private guard<T>(v: T): T {
    const bad = forbiddenKeys(v);
    if (bad.length) {
      this.logger.error({ bad }, 'support student view blocked: forbidden keys');
      throw new ServiceUnavailableException({ reason: 'unsafe_view' });
    }
    return v;
  }

  /** Main API 4xx/5xx come back with the main API's reason body. */
  private async passThrough<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const e = err as { status?: number; body?: string };
      if (e.status && e.status >= 400) {
        let body: unknown = e.body;
        try {
          body = JSON.parse(e.body ?? '');
        } catch {
          /* keep text */
        }
        throw new HttpException(body ?? { message: 'Main API rejected the request' }, e.status);
      }
      throw err;
    }
  }
}
