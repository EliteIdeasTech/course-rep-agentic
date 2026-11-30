import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/public.decorator';
import { SupportAgentGuard } from './support-agent.guard';
import { SupportCallLogInterceptor } from './support-call-log.interceptor';
import { SupportStudentService } from './support-student.service';
import { SupportStudentEmailDto } from './support-student.dto';

/**
 * Full student record for the support agent. Base: /api/v1/agent/support.
 * `purpose` is required on every call and audited (main API
 * support_access_logs + audit_logs here). Passwords, hashes, portal
 * credentials, auth and push tokens are never returned.
 */
@ApiTags('support')
@ApiBearerAuth()
@Public()
@UseGuards(SupportAgentGuard)
@UseInterceptors(SupportCallLogInterceptor)
@Controller('support/students')
export class SupportStudentController {
  constructor(private readonly students: SupportStudentService) {}

  /** ?q=<id | id8 | email | phone | name>&by=(id|id8|email|phone|name)&limit=1-50&purpose=...&actor=support_agent */
  @Get()
  search(
    @Query('q') q?: string,
    @Query('by') by?: string,
    @Query('limit') limit?: string,
    @Query('purpose') purpose?: string,
    @Query('actor') actor?: string,
  ) {
    return this.students.search({ q, by, limit, purpose, actor });
  }

  /** :ref = user id or id8. ?purpose=...&actor=support_agent */
  @Get(':ref')
  profile(@Param('ref') ref: string, @Query('purpose') purpose?: string, @Query('actor') actor?: string) {
    return this.students.profile(ref, { purpose, actor });
  }

  /** Free-text email from Course Rep Support <support@courserep.org>. Live sends need `approval`. */
  @Post(':userId/email')
  email(@Param('userId', ParseUUIDPipe) userId: string, @Body() dto: SupportStudentEmailDto) {
    return this.students.email(userId, dto);
  }
}
