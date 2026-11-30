import { IsBoolean, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class SupportStudentEmailDto {
  @ApiProperty({ description: 'Subject, 3-150 chars' })
  @IsString()
  @MinLength(3)
  @MaxLength(150)
  subject!: string;

  @ApiProperty({ description: 'Plain text, 10-5000 chars. Blank line = new paragraph; https links become clickable. No HTML.' })
  @IsString()
  @MinLength(10)
  @MaxLength(5000)
  text!: string;

  @ApiProperty({ description: 'Same key = same send, never a second email. 8-100 chars [A-Za-z0-9:_.-]' })
  @IsString()
  @Matches(/^[A-Za-z0-9:_.-]{8,100}$/)
  idempotencyKey!: string;

  @ApiProperty({ description: 'Why this email is being sent (audited)' })
  @IsString()
  @MinLength(5)
  @MaxLength(200)
  purpose!: string;

  @ApiPropertyOptional({ description: "Who approved this exact wording and where. Required unless dryRun." })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  approval?: string;

  @ApiPropertyOptional({ default: 'support_agent' })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  actor?: string;

  @ApiPropertyOptional({ description: 'Render + check only; nothing is sent' })
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}
