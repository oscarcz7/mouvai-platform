import { BadRequestException, Controller, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { type TenantContext } from '@mouvai/domain';
import { CurrentTenant, Roles } from '../auth/decorators/roles.decorator.js';
import { ConversationStateService } from './conversation-state.service.js';

function requireTenant(ctx: TenantContext | undefined): TenantContext {
  if (!ctx) {
    throw new BadRequestException({
      code: 'TENANT_HEADER_REQUIRED',
      message: 'Debes indicar el edificio activo en la cabecera x-tenant-id.',
    });
  }
  return ctx;
}

@Controller('messaging/handoffs')
export class HandoffsController {
  constructor(
    @Inject(ConversationStateService) private readonly state: ConversationStateService,
  ) {}

  @Roles('SUPERADMIN', 'ADMIN')
  @Get()
  list(@CurrentTenant() ctx?: TenantContext) {
    return this.state.listActiveHandoffs(requireTenant(ctx));
  }

  @Roles('SUPERADMIN', 'ADMIN')
  @Post(':waId/resume')
  @HttpCode(200)
  resume(@CurrentTenant() ctx: TenantContext | undefined, @Param('waId') waId: string) {
    return this.state.clearHandoff(requireTenant(ctx), waId);
  }
}
