import { CanActivate, ExecutionContext, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config';

/** Minimal protection for admin routes: `x-admin-key` must match ADMIN_API_KEY when it is set. */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}
  canActivate(ctx: ExecutionContext): boolean {
    if (!this.config.adminApiKey) return true;
    const req = ctx.switchToHttp().getRequest();
    if (req.headers['x-admin-key'] !== this.config.adminApiKey) throw new UnauthorizedException();
    return true;
  }
}
