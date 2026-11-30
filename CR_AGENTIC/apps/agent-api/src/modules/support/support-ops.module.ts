import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { OnboardingModule } from '../onboarding/onboarding.module';
import { SupportOpsController } from './support-ops.controller';
import { SupportAccessController } from './support-access.controller';
import { SupportAccessService } from './support-access.service';
import { SupportStudentController } from './support-student.controller';
import { SupportStudentService } from './support-student.service';
import { SupportOpsService } from './support-ops.service';
import { SupportAgentGuard } from './support-agent.guard';
import { SupportCallLogInterceptor } from './support-call-log.interceptor';
import { SupportWatchService } from './support-watch.service';

@Module({
  imports: [NotificationsModule, OnboardingModule],
  controllers: [SupportOpsController, SupportAccessController, SupportStudentController],
  providers: [SupportOpsService, SupportAccessService, SupportStudentService, SupportAgentGuard, SupportCallLogInterceptor, SupportWatchService],
})
export class SupportOpsModule {}
