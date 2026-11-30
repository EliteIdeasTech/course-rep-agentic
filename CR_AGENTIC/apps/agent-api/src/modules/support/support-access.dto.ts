import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { SUPPORT_OVERRIDE_KINDS, type SupportOverrideKind } from '@cr-agentic/shared';
import {
  ACTOR_PATTERN,
  ISSUE_SEVERITIES,
  ISSUE_SOURCES,
  ISSUE_STATUSES,
  ISSUE_TEXT_MAX,
  NOTE_MAX,
  STEP_PATTERN,
  STUDENT_NOTES_MAX,
  SYMPTOM_PATTERN,
} from './support-access.logic';

const LMS_TYPES = ['GENERIC', 'CANVAS', 'MOODLE', 'BLACKBOARD', 'BRIGHTSPACE', 'GOOGLE_CLASSROOM'] as const;

class ActorDto {
  @ApiProperty({ description: 'Who is acting, e.g. support_agent, builder, buchi, cr_agentic', example: 'support_agent' })
  @IsString()
  @Matches(ACTOR_PATTERN, { message: 'actor must be a lowercase slug (2-60 chars)' })
  actor!: string;
}

export class ScreenshotRefDto {
  @ApiProperty({ description: 'https link to a screenshot (query strings are dropped)' })
  @IsString()
  @MaxLength(500)
  url!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  caption?: string;
}

export class StudentInfoDto {
  @ApiPropertyOptional({ description: 'Portal address the student says they use' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  portalUrl?: string;

  @ApiPropertyOptional({ type: [ScreenshotRefDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => ScreenshotRefDto)
  screenshots?: ScreenshotRefDto[];

  @ApiPropertyOptional({ description: 'Opaque references, e.g. zoho message ids / attachment names', type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  attachmentRefs?: string[];

  @ApiPropertyOptional({ description: `Max ${STUDENT_NOTES_MAX} chars. Never passwords / OTPs.` })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

export class CreateIssueDto extends ActorDto {
  @ApiPropertyOptional() @IsOptional() @IsUUID() userId?: string;
  @ApiPropertyOptional({ description: 'Onboarding session (job) id' }) @IsOptional() @IsUUID() jobId?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() universityId?: string;

  @ApiPropertyOptional({ description: 'Required unless userId/jobId lets the server find it' })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(200)
  universityName?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) portalUrl?: string;

  @ApiPropertyOptional({ example: 'login' })
  @IsOptional()
  @Matches(STEP_PATTERN)
  step?: string;

  @ApiProperty({ example: 'wrong_portal', description: 'Lowercase slug; see SUGGESTED_SYMPTOMS' })
  @Matches(SYMPTOM_PATTERN)
  symptom!: string;

  @ApiPropertyOptional({ description: `Max ${ISSUE_TEXT_MAX} chars, no credentials` })
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  details?: string;

  @ApiPropertyOptional({ type: StudentInfoDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => StudentInfoDto)
  studentInfo?: StudentInfoDto;

  @ApiPropertyOptional({ enum: ISSUE_SEVERITIES }) @IsOptional() @IsIn(ISSUE_SEVERITIES as unknown as string[]) severity?: string;
  @ApiPropertyOptional({ enum: ISSUE_SOURCES }) @IsOptional() @IsIn(ISSUE_SOURCES as unknown as string[]) source?: string;

  @ApiPropertyOptional({ description: 'Caller key; same key returns the existing issue instead of a duplicate' })
  @IsOptional()
  @Matches(/^[A-Za-z0-9:_.-]{8,100}$/)
  idempotencyKey?: string;
}

export class UpdateIssueDto extends ActorDto {
  @ApiPropertyOptional({ enum: ISSUE_STATUSES }) @IsOptional() @IsIn(ISSUE_STATUSES as unknown as string[]) status?: string;
  @ApiPropertyOptional({ enum: ISSUE_SEVERITIES }) @IsOptional() @IsIn(ISSUE_SEVERITIES as unknown as string[]) severity?: string;
  @ApiPropertyOptional() @IsOptional() @Matches(ACTOR_PATTERN) assignee?: string;

  @ApiPropertyOptional({ description: 'Add a PR link (github.com/EliteIdeasTech/... or cursor.com/codebase/...)' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  linkPr?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(NOTE_MAX) resolution?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(NOTE_MAX) note?: string;

  @ApiPropertyOptional({ type: StudentInfoDto, description: 'Merged into the stored student info' })
  @IsOptional()
  @ValidateNested()
  @Type(() => StudentInfoDto)
  studentInfo?: StudentInfoDto;
}

export class IssueCommentDto extends ActorDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(NOTE_MAX) note!: string;
}

export class CreatePortalOverrideDto extends ActorDto {
  @ApiPropertyOptional() @IsOptional() @IsUUID() universityId?: string;

  @ApiProperty() @IsString() @MinLength(2) @MaxLength(200) universityName!: string;

  @ApiProperty({ enum: SUPPORT_OVERRIDE_KINDS, description: 'pin = make this THE portal for the school; verified = always offer; bad = never suggest' })
  @IsIn(SUPPORT_OVERRIDE_KINDS as unknown as string[])
  kind!: SupportOverrideKind;

  @ApiProperty() @IsString() @MaxLength(500) loginUrl!: string;

  @ApiPropertyOptional({ enum: LMS_TYPES, description: 'Adapter / LMS type (pin and verified)' })
  @IsOptional()
  @IsIn(LMS_TYPES as unknown as string[])
  lmsType?: string;

  @ApiProperty({ description: 'Evidence, e.g. "student confirmed login works; screenshot in issue"' })
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;

  @ApiPropertyOptional() @IsOptional() @IsUUID() issueId?: string;
}

export class RevertOverrideDto extends ActorDto {
  @ApiProperty() @IsString() @MinLength(3) @MaxLength(500) reason!: string;
}

export class SupportRetryAccessDto {
  @ApiPropertyOptional({ description: 'Onboarding session (job) id; default = latest non-cancelled' })
  @IsOptional()
  @IsUUID()
  sessionId?: string;

  @ApiPropertyOptional({ description: 'Who asked; default support_agent' })
  @IsOptional()
  @Matches(ACTOR_PATTERN)
  actor?: string;

  @ApiPropertyOptional({ description: 'Issue to log the retry on' })
  @IsOptional()
  @IsUUID()
  issueId?: string;
}
