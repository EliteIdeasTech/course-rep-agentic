import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { supportKeyMatches } from './support-ops.logic';

/**
 * `Authorization: Bearer <SUPPORT_AGENT_API_KEY>`. Unset / short key (< 24
 * chars) disables the whole support API (every call is 401).
 */
@Injectable()
export class SupportAgentGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{ headers: Record<string, string | undefined> }>();
    if (!supportKeyMatches(req.headers.authorization, this.config.get<string>('SUPPORT_AGENT_API_KEY'))) {
      throw new UnauthorizedException('Invalid support agent key');
    }
    return true;
  }
}
