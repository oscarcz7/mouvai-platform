import { BadRequestException, Body, Controller, Get, HttpCode, Inject, Optional, Param, Post } from '@nestjs/common';
import { type TenantContext } from '@mouvai/domain';
import { CurrentTenant, Roles } from '../auth/decorators/roles.decorator.js';
import { ConversationStateService } from './conversation-state.service.js';
import { WHATSAPP_SENDER, type WhatsAppSender } from './whatsapp-client.js';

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
    @Optional() @Inject(WHATSAPP_SENDER) private readonly sender?: WhatsAppSender,
  ) {}

  @Roles('SUPERADMIN', 'ADMIN')
  @Get()
  list(@CurrentTenant() ctx?: TenantContext) {
    return this.state.listActiveHandoffs(requireTenant(ctx));
  }

  @Roles('SUPERADMIN', 'ADMIN')
  @Get(':waId/messages')
  messages(@CurrentTenant() ctx: TenantContext | undefined, @Param('waId') waId: string) {
    return this.state.getHandoffMessages(requireTenant(ctx), waId);
  }

  @Roles('SUPERADMIN', 'ADMIN')
  @Post(':waId/reply')
  @HttpCode(200)
  reply(
    @CurrentTenant() ctx: TenantContext | undefined,
    @Param('waId') waId: string,
    @Body() body: { text?: string },
  ) {
    return this.state.sendStaffReply(requireTenant(ctx), waId, body?.text ?? '', this.sender);
  }

  @Roles('SUPERADMIN', 'ADMIN')
  @Post(':waId/resume')
  @HttpCode(200)
  resume(@CurrentTenant() ctx: TenantContext | undefined, @Param('waId') waId: string) {
    return this.state.clearHandoff(requireTenant(ctx), waId);
  }
}
