import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  prisma,
  OnboardingStage,
  Prisma,
  funnelEventForTransition,
  recordFunnelEvent,
} from '@cr-agentic/database';
import {
  classifyFunnelError,
  classifyTestAccount,
  funnelStepForStage,
  isClientFunnelEvent,
  isFunnelFailureReason,
  TestAccountTag,
  universityNameLooksLikeEmail,
} from '@cr-agentic/shared';
import { ClientFunnelEventDto, CancelOnboardingRequestDto } from './dto/onboarding.request.dto';
import { writeAuditLog } from '@cr-agentic/observability';
import { assertTransition, isTerminal } from './onboarding-state-machine';
import { hiddenPortalsFrom } from './portal-views';
import { CourseRepClient } from '../../integrations/course-rep/course-rep.client';
import { StartOnboardingRequestDto } from './dto/onboarding.request.dto';
import {
  demoSessionMetadata,
  resolveOnboardingUniversityName,
  sessionIsDemo,
  universityIsDemo as universityRecordIsDemo,
} from './reviewer-demo';
import { resolveDiscoveryCountry } from './school-country';

const ONBOARDING_TTL_MS = 24 * 60 * 60 * 1000;

/** Extra staff/test emails (comma separated) excluded from onboarding metrics. */
function extraTestEmails(): string[] {
  return (process.env.ONBOARDING_TEST_ACCOUNT_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
}

/** Client context the controller passes through (headers only, never the body). */
export interface StartClientContext {
  testAccountHint?: string;
}

@Injectable()
export class OnboardingService {
  private readonly logger = new Logger(OnboardingService.name);

  constructor(private readonly courseRep: CourseRepClient) {}

  async start(
    userId: string,
    dto: StartOnboardingRequestDto,
    client: StartClientContext = {},
  ) {
    const user = await this.courseRep.getUser(userId);

    const loaded = await this.lookupUniversity(dto.universityId);
    const resolved = {
      ...this.withUniversityName(dto, loaded),
      country: resolveDiscoveryCountry(dto.country, loaded, user),
    };
    if (universityRecordIsDemo(loaded)) {
      return this.startReviewerDemo(userId, resolved);
    }
    const testAccount = classifyTestAccount({
      clientHint: client.testAccountHint,
      email: (user as { email?: string } | null | undefined)?.email,
      extraEmails: extraTestEmails(),
    });

    const session = await prisma.onboardingSession.create({
      data: {
        userId,
        universityId: resolved.universityId,
        universityName: resolved.universityName,
        country: resolved.country,
        website: resolved.website,
        departmentName: resolved.departmentName,
        academicLevelName: resolved.academicLevelName,
        stage: 'UNIVERSITY_SELECTED',
        expiresAt: new Date(Date.now() + ONBOARDING_TTL_MS),
        ...(testAccount ? { metadata: testAccountMetadata(testAccount) } : {}),
      },
    });

    await this.recordAudit(session.id, null, 'UNIVERSITY_SELECTED', {
      universityName: resolved.universityName,
      ...(testAccount ? { testAccount: testAccount.reason } : {}),
    });

    await writeAuditLog({
      actorId: userId,
      action: 'onboarding_started',
      resourceType: 'onboarding_session',
      resourceId: session.id,
      metadata: { universityId: resolved.universityId, universityName: resolved.universityName },
    });

    return { onboardingSessionId: session.id, stage: session.stage };
  }

  /**
   * Demo universities skip portal discovery. The session is already waiting
   * for the fixed App Review credentials.
   */
  private async startReviewerDemo(
    userId: string,
    dto: StartOnboardingRequestDto & { universityName: string },
  ) {
    const session = await prisma.onboardingSession.create({
      data: {
        userId,
        universityId: dto.universityId,
        universityName: dto.universityName,
        country: dto.country,
        website: dto.website,
        departmentName: dto.departmentName,
        academicLevelName: dto.academicLevelName,
        stage: 'AWAITING_LOGIN',
        expiresAt: new Date(Date.now() + ONBOARDING_TTL_MS),
        metadata: demoSessionMetadata() as Prisma.InputJsonValue,
      },
    });

    await this.recordAudit(session.id, null, 'AWAITING_LOGIN', {
      universityName: dto.universityName,
      demo: true,
    });

    await writeAuditLog({
      actorId: userId,
      action: 'onboarding_started',
      resourceType: 'onboarding_session',
      resourceId: session.id,
      metadata: {
        universityId: dto.universityId,
        universityName: dto.universityName,
        demo: true,
      },
    });

    return {
      onboardingSessionId: session.id,
      stage: 'AWAITING_LOGIN' as const,
      demo: true as const,
    };
  }

  /**
   * Loads the university row used for `isDemo` and for filling a missing name.
   * A failed lookup is not a demo school. Callers that have no client-supplied
   * name turn that into a 400 instead of writing an empty session.
   */
  private async lookupUniversity(universityId?: string): Promise<unknown> {
    if (!universityId) return undefined;
    try {
      return await this.courseRep.getUniversity(universityId);
    } catch (err) {
      const status =
        err && typeof err === 'object' && 'status' in err
          ? (err as { status?: number }).status
          : undefined;
      this.logger.warn(
        `University ${universityId} lookup failed${status ? ` (${status})` : ''}; continuing without demo`,
      );
      return undefined;
    }
  }

  private withUniversityName(
    dto: StartOnboardingRequestDto,
    university: unknown,
  ): StartOnboardingRequestDto & { universityName: string } {
    const universityName = resolveOnboardingUniversityName(dto.universityName, university);
    if (!universityName) {
      throw new BadRequestException(
        'universityName is required when the university record cannot be loaded',
      );
    }
    // Defence in depth: the DTO already rejects this, but a name filled from
    // elsewhere must never start portal discovery for an email address.
    if (universityNameLooksLikeEmail(universityName)) {
      throw new BadRequestException('universityName must be a school name, not an email address');
    }
    return { ...dto, universityName };
  }

  /**
   * School-first entry: create an onboarding session without a Course Rep
   * account. Uses a provisional UUID as userId until claim-identity remaps it.
   */
  async startGuest(
    dto: StartOnboardingRequestDto,
    guest: { token: string; tokenHash: string; expiresAt: Date },
    client: StartClientContext = {},
  ) {
    const provisionalUserId = randomUUID();
    const needsName = !dto.universityName?.trim();
    const loaded =
      needsName || !dto.country?.trim() ? await this.lookupUniversity(dto.universityId) : undefined;
    const resolved = {
      ...this.withUniversityName(dto, loaded),
      country: resolveDiscoveryCountry(dto.country, loaded),
    };
    const testAccount = classifyTestAccount({ clientHint: client.testAccountHint });

    const session = await prisma.onboardingSession.create({
      data: {
        userId: provisionalUserId,
        universityId: resolved.universityId,
        universityName: resolved.universityName,
        country: resolved.country,
        website: resolved.website,
        departmentName: resolved.departmentName,
        academicLevelName: resolved.academicLevelName,
        stage: 'UNIVERSITY_SELECTED',
        expiresAt: new Date(Date.now() + ONBOARDING_TTL_MS),
        metadata: {
          isGuest: true,
          guestTokenHash: guest.tokenHash,
          guestTokenExpiresAt: guest.expiresAt.toISOString(),
          ...(testAccount ? testAccountMetadata(testAccount) : {}),
        },
      },
    });

    // Patch guest token hash now that we know the session id — recreate bound to session.
    // Caller should issue the token with the session id; we accept pre-created hash
    // only when the start flow creates token after insert. See controller.
    await this.recordAudit(session.id, null, 'UNIVERSITY_SELECTED', {
      universityName: resolved.universityName,
      guest: true,
      ...(testAccount ? { testAccount: testAccount.reason } : {}),
    });

    await writeAuditLog({
      actorId: provisionalUserId,
      action: 'onboarding_started_guest',
      resourceType: 'onboarding_session',
      resourceId: session.id,
      metadata: { universityId: resolved.universityId, universityName: resolved.universityName },
    });

    return {
      onboardingSessionId: session.id,
      stage: session.stage,
      provisionalUserId,
    };
  }

  async attachGuestToken(
    sessionId: string,
    guest: { tokenHash: string; expiresAt: Date },
  ) {
    const session = await prisma.onboardingSession.findUnique({ where: { id: sessionId } });
    if (!session) throw new NotFoundException('Onboarding session not found');
    await prisma.onboardingSession.update({
      where: { id: sessionId },
      data: {
        metadata: {
          ...((session.metadata as object) ?? {}),
          isGuest: true,
          guestTokenHash: guest.tokenHash,
          guestTokenExpiresAt: guest.expiresAt.toISOString(),
        },
      },
    });
  }

  async getStatus(userId: string, sessionId: string) {
    const session = await this.requireSession(userId, sessionId);
    const candidates = await prisma.portalCandidate.findMany({
      where: { onboardingSessionId: sessionId },
      orderBy: { confidence: 'desc' },
    });

    return {
      id: session.id,
      stage: session.stage,
      universityName: session.universityName,
      discoveryStatusByStage: {
        portalCandidates: candidates.length,
      },
      selectedCandidateId: session.selectedCandidateId,
      lastError: session.lastError,
      expiresAt: session.expiresAt,
      completedAt: session.completedAt,
      isTerminal: isTerminal(session.stage),
      demo: sessionIsDemo(session.metadata),
      hiddenPortals: hiddenPortalsFrom(session.metadata),
    };
  }

  async cancel(userId: string, sessionId: string, dto: CancelOnboardingRequestDto = {}) {
    const session = await this.requireSession(userId, sessionId);
    if (isTerminal(session.stage)) {
      return { stage: session.stage };
    }
    const updated = await this.transition(sessionId, session.stage, 'CANCELLED', {}, {
      // Client step names the screen the student was on when they cancelled
      // (falls back to the server stage). Never any credential material.
      step: dto.step?.slice(0, 40) ?? funnelStepForStage(session.stage),
      clientReason: dto.reason?.slice(0, 40),
      platform: dto.platform?.slice(0, 20),
      appVersion: dto.appVersion?.slice(0, 30),
    });

    await writeAuditLog({
      actorId: userId,
      action: 'onboarding_cancelled',
      resourceType: 'onboarding_session',
      resourceId: sessionId,
    });

    return { stage: updated.stage };
  }

  /** Loads a session scoped to the owning user, or throws 404. */
  async requireSession(userId: string, sessionId: string) {
    const session = await prisma.onboardingSession.findFirst({
      where: { id: sessionId, userId },
    });
    if (!session) throw new NotFoundException('Onboarding session not found');
    return session;
  }

  /**
   * Validates and applies a stage transition, persisting an audit row. Extra
   * fields (e.g. selectedCandidateId, lastError) can be set in the same write.
   */
  async transition(
    sessionId: string,
    from: OnboardingStage,
    to: OnboardingStage,
    data: Prisma.OnboardingSessionUpdateInput = {},
    detail?: Record<string, unknown>,
  ) {
    assertTransition(from, to);
    const updated = await prisma.onboardingSession.update({
      where: { id: sessionId },
      data: {
        stage: to,
        ...(to === 'ONBOARDING_COMPLETE' ? { completedAt: new Date() } : {}),
        ...data,
      },
    });
    await this.recordAudit(sessionId, from, to, detail);
    return updated;
  }

  private async recordAudit(
    sessionId: string,
    from: OnboardingStage | null,
    to: OnboardingStage,
    detail?: Record<string, unknown>,
  ) {
    await prisma.onboardingAuditEvent.create({
      data: {
        onboardingSessionId: sessionId,
        fromStage: from,
        toStage: to,
        detail: detail as Prisma.InputJsonValue | undefined,
      },
    });
    const funnel = funnelEventForTransition(sessionId, from, to, detail, 'server');
    if (to === 'CANCELLED') {
      funnel.platform = (detail?.platform as string | undefined) ?? null;
      funnel.appVersion = (detail?.appVersion as string | undefined) ?? null;
    }
    await recordFunnelEvent(funnel);
  }

  /**
   * Client-reported funnel step / failure (mobile, web). Session must belong
   * to the caller. Event names are allow-listed; message + metadata sanitised.
   */
  async recordClientEvent(actor: string, sessionId: string, dto: ClientFunnelEventDto) {
    const session = await this.requireSession(actor, sessionId);
    if (!isClientFunnelEvent(dto.event)) {
      throw new BadRequestException('Unknown funnel event');
    }
    const classified =
      dto.errorClass || dto.message || dto.httpStatus
        ? classifyFunnelError({ name: dto.errorClass, message: dto.message, status: dto.httpStatus })
        : undefined;
    const reason = isFunnelFailureReason(dto.reason)
      ? dto.reason
      : dto.event === 'start_failed' || dto.event === 'login_failed'
        ? classified && classified.reason !== 'unknown'
          ? classified.reason
          : dto.event === 'start_failed'
            ? 'start_failed'
            : 'unknown'
        : dto.event === 'login_poll_timeout'
          ? 'timeout'
          : dto.event === 'import_empty'
            ? 'import_empty'
            : null;
    await recordFunnelEvent({
      sessionId,
      event: reason ? 'failed' : 'client',
      step: dto.step ?? funnelStepForStage(session.stage),
      reason: reason ?? dto.event,
      rawReason: dto.event,
      errorClass: dto.errorClass ?? null,
      httpStatus: dto.httpStatus ?? null,
      message: classified?.message ?? null,
      source: dto.platform === 'web' ? 'web' : 'mobile',
      platform: dto.platform ?? null,
      appVersion: dto.appVersion ?? null,
      metadata: dto.metadata ?? null,
    });
    return { ok: true };
  }
}

/** Shape stored on onboarding_sessions.metadata for metrics exclusion. */
export function testAccountMetadata(tag: TestAccountTag): Prisma.InputJsonObject {
  return { testAccount: { isTest: true, reason: tag.reason } };
}
