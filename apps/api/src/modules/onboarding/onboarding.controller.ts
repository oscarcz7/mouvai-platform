import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { type TenantContext } from '@mouvai/domain';
import { ParseIdPipe } from '../../common/pipes/parse-id.pipe.js';
import { CurrentTenant, Roles } from '../auth/decorators/roles.decorator.js';
import { ExtractDraftDto, UpdateDraftDto } from './dto/onboarding.dto.js';
import { OnboardingService } from './onboarding.service.js';

function requireTenant(ctx: TenantContext | undefined): TenantContext {
  if (!ctx) {
    throw new BadRequestException({
      code: 'TENANT_HEADER_REQUIRED',
      message: 'Debes indicar el edificio activo en la cabecera x-tenant-id.',
    });
  }
  return ctx;
}

@Controller('onboarding')
export class OnboardingController {
  constructor(@Inject(OnboardingService) private readonly onboardingService: OnboardingService) {}

  @Roles('SUPERADMIN', 'ADMIN')
  @Post('extract')
  extract(@CurrentTenant() ctx: TenantContext | undefined, @Body() body: ExtractDraftDto) {
    return this.onboardingService.extractDraft(requireTenant(ctx), body);
  }

  @Roles('SUPERADMIN', 'ADMIN')
  @Get('drafts')
  listDrafts(@CurrentTenant() ctx?: TenantContext) {
    return this.onboardingService.listDrafts(requireTenant(ctx));
  }

  @Roles('SUPERADMIN', 'ADMIN')
  @Get('drafts/:id')
  getDraft(@CurrentTenant() ctx: TenantContext | undefined, @Param('id', ParseIdPipe) id: string) {
    return this.onboardingService.getDraft(requireTenant(ctx), id);
  }

  @Roles('SUPERADMIN', 'ADMIN')
  @Patch('drafts/:id')
  updateDraft(
    @CurrentTenant() ctx: TenantContext | undefined,
    @Param('id', ParseIdPipe) id: string,
    @Body() body: UpdateDraftDto,
  ) {
    return this.onboardingService.updateDraft(requireTenant(ctx), id, body);
  }

  @Roles('SUPERADMIN', 'ADMIN')
  @Post('drafts/:id/apply')
  @HttpCode(200)
  applyDraft(
    @CurrentTenant() ctx: TenantContext | undefined,
    @Param('id', ParseIdPipe) id: string,
  ) {
    return this.onboardingService.applyDraft(requireTenant(ctx), id);
  }
}
