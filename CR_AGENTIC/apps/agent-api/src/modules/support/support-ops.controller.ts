import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/public.decorator';
import { SupportAgentGuard } from './support-agent.guard';
import { SupportCallLogInterceptor } from './support-call-log.interceptor';
import { SupportOpsService } from './support-ops.service';
import { SupportOutreachDto, SupportPushDto } from './support-ops.dto';
import { SupportRetryAccessDto } from './support-access.dto';

/**
 * Narrow ops API for the "Course Rep School Portal Connect Support" agent.
 * Base: /api/v1/agent/support. Auth: Authorization: Bearer SUPPORT_AGENT_API_KEY.
 * (Public() only skips the student JWT guard; SupportAgentGuard still applies.)
 */
@ApiTags('support')
@ApiBearerAuth()
@Public()
@UseGuards(SupportAgentGuard)
@UseInterceptors(SupportCallLogInterceptor)
@Controller('support')
export class SupportOpsController {
  constructor(private readonly ops: SupportOpsService) {}

  /** ?userId=<uuid> (latest 5 sessions) or ?jobId=<onboarding session uuid> */
  @Get('connect-status')
  connectStatus(@Query('userId') userId?: string, @Query('jobId') jobId?: string) {
    return this.ops.connectStatus({ userId, jobId });
  }

  /** ?hours=24 (1-72) */
  @Get('failures')
  failures(@Query('hours') hours?: string) {
    return this.ops.recentFailures(hours);
  }

  /** ?days=30 (1-120, never before 2026-10-01) &limit=50 (1-200) */
  @Get('unconnected')
  unconnected(@Query('days') days?: string, @Query('limit') limit?: string) {
    return this.ops.unconnected(days, limit);
  }

  /** Retrigger deep scrape / portal discovery. Rate limited (429 + retryAfterSec). */
  @Post('users/:userId/retry-import')
  retry(@Param('userId', ParseUUIDPipe) userId: string, @Body() dto: SupportRetryAccessDto) {
    return this.ops.retryImport(userId, dto.sessionId, { actor: dto.actor, issueId: dto.issueId });
  }

  /** courses_imported | portal_found only. 1 per template per user per day. */
  @Post('users/:userId/push')
  push(@Param('userId', ParseUUIDPipe) userId: string, @Body() dto: SupportPushDto) {
    return this.ops.sendTemplatePush(userId, dto.template, dto.sessionId);
  }

  /** Templated email/push to an unconnected student. 1 per user per 7 days. dryRun renders only. */
  @Post('users/:userId/outreach')
  outreach(@Param('userId', ParseUUIDPipe) userId: string, @Body() dto: SupportOutreachDto) {
    return this.ops.outreach(userId, dto);
  }
}
