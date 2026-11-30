import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/public.decorator';
import { SupportAgentGuard } from './support-agent.guard';
import { SupportCallLogInterceptor } from './support-call-log.interceptor';
import { SupportAccessService } from './support-access.service';
import { SupportOpsService } from './support-ops.service';
import {
  CreateIssueDto,
  CreatePortalOverrideDto,
  IssueCommentDto,
  RevertOverrideDto,
  UpdateIssueDto,
} from './support-access.dto';

/**
 * Support agent access to CR Agentic (same key + guard as SupportOpsController).
 * Base: /api/v1/agent/support. Every write takes `actor` and is audited.
 */
@ApiTags('support')
@ApiBearerAuth()
@Public()
@UseGuards(SupportAgentGuard)
@UseInterceptors(SupportCallLogInterceptor)
@Controller('support')
export class SupportAccessController {
  constructor(
    private readonly access: SupportAccessService,
    private readonly ops: SupportOpsService,
  ) {}

  /* ------------------------------ imports ------------------------------ */

  /** Connected portals with 0 imported courses or a failed import. ?days=7 (1-60) &limit=50 */
  @Get('imports/stalled')
  stalledImports(@Query('days') days?: string, @Query('limit') limit?: string) {
    return this.access.stalledImports(days, limit, (ids) => this.ops.testUserIds(ids));
  }

  /** Import status for one session + this student's retrigger budget. */
  @Get('sessions/:jobId/import')
  async importStatus(@Param('jobId', ParseUUIDPipe) jobId: string) {
    const status = await this.ops.connectStatus({ jobId });
    const history = await this.access.retryHistory(status.userId);
    return {
      userId: status.userId,
      session: status.sessions[0],
      retriggers: {
        last24h: history.user.map((r) => ({ at: r.createdAt, ...(r.metadata as Record<string, unknown>) })),
        globalLastHour: history.global.length,
        limits: history.limits,
      },
    };
  }

  /* ------------------------------ portals ------------------------------ */

  /** Everything known about a school's portal. ?universityId=<uuid> and/or ?name=<school name> */
  @Get('schools/portal')
  schoolPortal(@Query('universityId') universityId?: string, @Query('name') name?: string) {
    return this.access.schoolPortal({ universityId: universityId || undefined, name });
  }

  /** ?active=true|false &school=<substring> &limit=50 */
  @Get('portal-overrides')
  listOverrides(@Query('active') active?: string, @Query('school') school?: string, @Query('limit') limit?: string) {
    return this.access.listOverrides({ active, school, limit });
  }

  /** kind: pin | verified | bad. Reversible with POST portal-overrides/:id/revert. */
  @Post('portal-overrides')
  createOverride(@Body() dto: CreatePortalOverrideDto) {
    return this.access.createOverride(dto);
  }

  @Post('portal-overrides/:id/revert')
  revertOverride(@Param('id', ParseUUIDPipe) id: string, @Body() dto: RevertOverrideDto) {
    return this.access.revertOverride(id, dto);
  }

  /* ------------------------------- issues ------------------------------ */

  @Post('issues')
  createIssue(@Body() dto: CreateIssueDto) {
    return this.access.createIssue(dto);
  }

  /** ?status=open (default) | all | <status> &school= &userId= &universityId= &since=ISO &limit=50 */
  @Get('issues')
  listIssues(
    @Query('status') status?: string,
    @Query('school') school?: string,
    @Query('userId') userId?: string,
    @Query('universityId') universityId?: string,
    @Query('since') since?: string,
    @Query('limit') limit?: string,
  ) {
    return this.access.listIssues({ status, school, userId, universityId, since, limit });
  }

  @Get('issues/:id')
  getIssue(@Param('id', ParseUUIDPipe) id: string) {
    return this.access.getIssue(id);
  }

  @Patch('issues/:id')
  updateIssue(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateIssueDto) {
    return this.access.updateIssue(id, dto);
  }

  @Post('issues/:id/comments')
  comment(@Param('id', ParseUUIDPipe) id: string, @Body() dto: IssueCommentDto) {
    return this.access.commentIssue(id, dto);
  }

  /* ---------------------------- feedback loop -------------------------- */

  /** Shared timeline: issue events, overrides, failures, retriggers. ?since=ISO (default 24h, max 30d) &limit=100 */
  @Get('feed')
  feed(@Query('since') since?: string, @Query('limit') limit?: string) {
    return this.access.feed(since, limit);
  }

  /** Failure reasons by school and step, issues, overrides. ?period=day|week or ?days=1-30 */
  @Get('summary')
  summary(@Query('period') period?: string, @Query('days') days?: string) {
    return this.access.summary({ period, days });
  }
}
