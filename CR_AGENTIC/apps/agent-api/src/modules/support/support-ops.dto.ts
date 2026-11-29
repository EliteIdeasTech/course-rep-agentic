import { IsBoolean, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { SUPPORT_PUSH_TEMPLATES, type SupportPushTemplate } from '@cr-agentic/shared';
import {
  OUTREACH_CHANNELS,
  OUTREACH_NOTE_MAX,
  OUTREACH_TEMPLATES,
  PORTAL_STATUSES,
  type OutreachChannel,
  type OutreachTemplate,
  type PortalStatus,
} from './support-ops.logic';

export class SupportRetryDto {
  @ApiPropertyOptional({ description: 'Onboarding session (job) id; default = latest non-cancelled' })
  @IsOptional()
  @IsUUID()
  sessionId?: string;
}

export class SupportPushDto {
  @ApiProperty({ enum: SUPPORT_PUSH_TEMPLATES })
  @IsIn(SUPPORT_PUSH_TEMPLATES as unknown as string[])
  template!: SupportPushTemplate;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  sessionId?: string;
}

export class SupportOutreachDto {
  @ApiProperty({ enum: OUTREACH_CHANNELS })
  @IsIn(OUTREACH_CHANNELS as unknown as string[])
  channel!: OutreachChannel;

  @ApiProperty({ enum: OUTREACH_TEMPLATES })
  @IsIn(OUTREACH_TEMPLATES as unknown as string[])
  template!: OutreachTemplate;

  @ApiProperty({ description: 'Caller-chosen key; same key = same send (no duplicate). 8-100 chars [A-Za-z0-9:_.-]' })
  @IsString()
  @Matches(/^[A-Za-z0-9:_.-]{8,100}$/)
  idempotencyKey!: string;

  @ApiPropertyOptional({ description: `Optional plain-text note from the agent, max ${OUTREACH_NOTE_MAX} chars. No links.` })
  @IsOptional()
  @IsString()
  @MaxLength(OUTREACH_NOTE_MAX)
  note?: string;

  @ApiPropertyOptional({ description: 'Render only; nothing is sent or rate-limited' })
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  sessionId?: string;

  @ApiPropertyOptional({ enum: PORTAL_STATUSES, description: 'Override the derived portal status (e.g. fixed)' })
  @IsOptional()
  @IsIn(PORTAL_STATUSES as unknown as string[])
  portalStatus?: PortalStatus;
}
