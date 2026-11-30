import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  ImportCoursesFromAgentRequest,
  ImportCoursesFromAgentResponse,
} from './import-courses.payload';
import {
  httpStatusOf,
  internalUniversityPath,
  publicUniversityPath,
  shouldFallbackUniversityLookup,
} from './university-record';

export interface CourseRepUser {
  id: string;
  email?: string;
  universityId?: string;
  departmentId?: string;
  /** Profile country, when the main API returns it. */
  country?: string | null;
  /** ISO-2 country seen at signup (e.g. "GH"), when the main API returns it. */
  signupCountry?: string | null;
}

@Injectable()
export class CourseRepClient {
  private readonly baseUrl: string;
  private readonly secret: string;
  private readonly timeoutMs: number;

  constructor(private readonly config: ConfigService) {
    this.baseUrl = config.get<string>('COURSE_REP_API_URL', 'http://localhost:3000');
    this.secret = config.get<string>('INTERNAL_API_SECRET', '');
    this.timeoutMs = Number(config.get<string>('COURSE_REP_HTTP_TIMEOUT_MS', '12000'));
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'X-Internal-Secret': this.secret,
    };
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          ...this.headers(),
          ...(init.headers ?? {}),
        },
        signal: controller.signal,
      });

      if (!res.ok) {
        let body = '';
        try {
          body = (await res.text()).slice(0, 500);
        } catch {
          body = '';
        }
        const err = new Error(
          `Course Rep API ${path} failed: ${res.status}${body ? ` — ${body}` : ''}`,
        ) as Error & { status?: number; body?: string };
        err.status = res.status;
        err.body = body;
        throw err;
      }

      if (res.status === 204) {
        return undefined as T;
      }

      return unwrapEnvelope<T>(await res.json());
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'name' in error &&
        (error as { name?: string }).name === 'AbortError'
      ) {
        throw new Error(
          `Request timed out after ${this.timeoutMs}ms: ${this.baseUrl}${path}`,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async getUser(userId: string): Promise<CourseRepUser> {
    return this.request<CourseRepUser>(`/internal/users/${userId}`);
  }

  /**
   * University row including demo schools. Tries
   * `GET /internal/universities/:id` (header `X-Internal-Secret`, same secret
   * as import-from-agent). That route is not on the main API yet; a 404 falls
   * back to public `GET /universities/:id`. Both responses may be the
   * `{ success, data }` envelope. Callers read `isDemo` from the row inside
   * `data` (see university-record.ts).
   */
  async getUniversity(universityId: string): Promise<unknown> {
    const internalPath = internalUniversityPath(universityId);
    try {
      return await this.request<unknown>(internalPath);
    } catch (error) {
      if (!shouldFallbackUniversityLookup(httpStatusOf(error))) {
        throw error;
      }
      return this.request<unknown>(publicUniversityPath(universityId));
    }
  }

  /**
   * Seeds the JWT user on a demo university. Same `X-Internal-Secret` header
   * as import-from-agent. Full URL is `/api/internal/reviewer-demo/provision`
   * when `COURSE_REP_API_URL` includes the Nest `/api` prefix.
   */
  async provisionReviewerDemo(payload: {
    userId: string;
    universityId: string;
  }): Promise<{ courses?: Array<{
    code?: string | null;
    title?: string | null;
    units?: number | null;
    instructor?: string | null;
    offered?: boolean;
  }> }> {
    return this.request('/internal/reviewer-demo/provision', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async importMaterial(payload: Record<string, unknown>): Promise<{ materialId: string }> {
    return this.request<{ materialId: string }>(
      '/internal/materials/import-from-agent',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  }

  async createStudyPlanEvent(payload: Record<string, unknown>): Promise<void> {
    await this.request<void>('/internal/study-plan/events', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  /**
   * Upserts the full scraped catalog. Each course carries `offered` so the
   * main API can offer the selection and leave the rest unoffered.
   * Requires the backend import contract that accepts `offered` (see
   * import-courses.payload.ts). The current main API rejects unknown fields.
   */
  async importCourses(
    payload: ImportCoursesFromAgentRequest,
  ): Promise<ImportCoursesFromAgentResponse> {
    return this.request<ImportCoursesFromAgentResponse>(
      '/internal/courses/import-from-agent',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  }

  async upsertUserFromPortal(payload: {
    email: string;
    displayName?: string;
    universityId?: string;
    universityName?: string;
    departmentName?: string;
    academicLevelName?: string;
    studentId?: string;
  }): Promise<{
    userId: string;
    email: string;
    username?: string;
    universityId?: string;
    departmentId?: string;
    academicLevelId?: string;
    refreshToken?: string;
    created: boolean;
  }> {
    return this.request('/internal/users/upsert-from-portal', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async updateUniversityPortal(payload: Record<string, unknown>): Promise<void> {
    await this.request<void>('/internal/universities/portal', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async recomputeStudyPlan(userId: string): Promise<{ jobId?: string }> {
    return this.request<{ jobId?: string }>('/internal/study-plan/recompute', {
      method: 'POST',
      body: JSON.stringify({ userId }),
    });
  }

  async createNotification(payload: Record<string, unknown>): Promise<{ notificationId: string }> {
    return this.request<{ notificationId: string }>('/internal/notifications', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  /** Support agent: signup date, contact channels and outreach eligibility per user. */
  async supportContactInfo(userIds: string[]): Promise<SupportContactInfo[]> {
    return this.request<SupportContactInfo[]>('/internal/support/users/contact-info', {
      method: 'POST',
      body: JSON.stringify({ userIds }),
    });
  }

  /** Support agent: eligible users who picked a school but have no course offerings. */
  async supportUnconnectedUsers(days: number, limit: number): Promise<SupportContactInfo[]> {
    return this.request<SupportContactInfo[]>(
      `/internal/support/unconnected-users?days=${encodeURIComponent(String(days))}&limit=${encodeURIComponent(String(limit))}`,
    );
  }

  /**
   * Support agent: student lookup / profile / free-text email (main API audits
   * every read with actor + purpose). Errors drop the request path so the
   * search text (an email or phone) never lands in a log line.
   */
  async supportStudentSearch(q: {
    q: string;
    by?: string;
    limit?: string;
    actor: string;
    purpose: string;
  }): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') qs.set(k, String(v));
    return this.scrubbed(() => this.request<Record<string, unknown>>(`/internal/support/students?${qs.toString()}`));
  }

  async supportStudentProfile(ref: string, ctx: { actor: string; purpose: string }): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({ actor: ctx.actor, purpose: ctx.purpose });
    return this.scrubbed(() =>
      this.request<Record<string, unknown>>(
        `/internal/support/students/${encodeURIComponent(ref)}/profile?${qs.toString()}`,
      ),
    );
  }

  async supportStudentEmail(userId: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.scrubbed(() =>
      this.request<Record<string, unknown>>(`/internal/support/students/${encodeURIComponent(userId)}/email`, {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    );
  }

  private async scrubbed<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const e = err as Error & { status?: number; body?: string };
      const clean = new Error(`Course Rep API support students call failed: ${e.status ?? 'network'}`) as Error & {
        status?: number;
        body?: string;
      };
      clean.status = e.status;
      clean.body = e.body;
      throw clean;
    }
  }

  /** Support agent: templated outreach (email or push). Rate limit + log live in the main API. */
  async supportOutreach(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('/internal/support/outreach', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }
}

export interface SupportContactInfo {
  userId: string;
  signupAt: string | null;
  hasEmail: boolean;
  hasPushToken: boolean;
  universityId: string | null;
  universityName: string | null;
  hasCourseOfferings: boolean;
  eligibleForOutreach: boolean;
  excludedReason: string | null;
  lastOutreachAt: string | null;
}

/**
 * The main API wraps every response as `{ success, data, ... }` (global
 * response interceptor). Callers expect the inner payload, e.g. `userId` from
 * upsert-from-portal. Without this, claim-identity got `userId: undefined`.
 * Plain (unwrapped) bodies pass through unchanged.
 */
export function unwrapEnvelope<T>(body: unknown): T {
  if (
    body &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    'success' in body &&
    'data' in body
  ) {
    return (body as { data: T }).data;
  }
  return body as T;
}
