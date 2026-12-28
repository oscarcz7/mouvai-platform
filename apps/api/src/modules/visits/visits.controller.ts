import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { type TenantContext } from '@mouvai/domain';
import { CurrentTenant, Public, Roles } from '../auth/decorators/roles.decorator.js';
import { ParseIdPipe } from '../../common/pipes/parse-id.pipe.js';
import {
  AddBlacklistDto,
  CancelVisitDto,
  CheckInVisitDto,
  CheckOutVisitDto,
  RegisterAndCheckInDto,
  RegisterUndeclaredGuestsDto,
  RegisterVisitDto,
  parseSearchQuery,
} from './dto/visits.dto.js';
import { VisitsService } from './visits.service.js';

function requireTenant(ctx: TenantContext | undefined): TenantContext {
  if (!ctx) {
    throw new BadRequestException({
      code: 'TENANT_HEADER_REQUIRED',
      message: 'Debes indicar el edificio activo en la cabecera x-tenant-id.',
    });
  }
  return ctx;
}

@Controller('visits')
export class VisitsController {
  constructor(@Inject(VisitsService) private readonly visitsService: VisitsService) {}

  @Roles('SUPERADMIN', 'ADMIN', 'GUARD')
  @Get()
  list(@CurrentTenant() ctx: TenantContext | undefined, @Query('search') search?: string) {
    return this.visitsService.list(requireTenant(ctx), parseSearchQuery(search));
  }

  @Roles('SUPERADMIN', 'ADMIN', 'GUARD')
  @Get('parking-status')
  parkingStatus(@CurrentTenant() ctx?: TenantContext) {
    return this.visitsService.getParkingStatus(requireTenant(ctx));
  }

  @Roles('SUPERADMIN', 'ADMIN', 'GUARD')
  @Get('open')
  listOpen(@CurrentTenant() ctx?: TenantContext) {
    return this.visitsService.listOpen(requireTenant(ctx));
  }

  @Roles('SUPERADMIN', 'ADMIN')
  @Get('blacklist')
  listBlacklist(@CurrentTenant() ctx?: TenantContext) {
    return this.visitsService.listBlacklist(requireTenant(ctx));
  }

  @Roles('SUPERADMIN', 'ADMIN')
  @Post('blacklist')
  addBlacklist(@CurrentTenant() ctx: TenantContext | undefined, @Body() body: AddBlacklistDto) {
    return this.visitsService.addToBlacklist(requireTenant(ctx), body);
  }

  @Roles('SUPERADMIN', 'ADMIN')
  @Delete('blacklist/:id')
  removeBlacklist(@CurrentTenant() ctx: TenantContext | undefined, @Param('id', ParseIdPipe) id: string) {
    return this.visitsService.removeFromBlacklist(requireTenant(ctx), id);
  }

  @Public()
  @Get('passes/:token')
  getPublicPass(@Param('token') token: string) {
    if (typeof token !== 'string' || token.length === 0 || token.length > 2048) {
      throw new BadRequestException({ code: 'INVALID_PASS_TOKEN', message: 'Pase de visita inválido.' });
    }
    return this.visitsService.getPublicVisitPass(token);
  }

  @Roles('SUPERADMIN', 'ADMIN', 'GUARD')
  @Get(':id/pass')
  getVisitPass(
    @CurrentTenant() ctx: TenantContext | undefined,
    @Param('id', ParseIdPipe) id: string,
  ) {
    return this.visitsService.getVisitPass(requireTenant(ctx), id);
  }

  @Roles('SUPERADMIN', 'ADMIN', 'GUARD')
  @Post()
  register(
    @CurrentTenant() ctx: TenantContext | undefined,
    @Body() body: RegisterVisitDto,
  ) {
    return this.visitsService.registerVisit(requireTenant(ctx), body);
  }

  @Roles('SUPERADMIN', 'ADMIN', 'GUARD')
  @Post('register-and-check-in')
  @HttpCode(200)
  registerAndCheckIn(@CurrentTenant() ctx: TenantContext | undefined, @Body() body: RegisterAndCheckInDto) {
    return this.visitsService.registerAndCheckIn(requireTenant(ctx), body);
  }

  @Roles('SUPERADMIN', 'ADMIN', 'GUARD')
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(
    @CurrentTenant() ctx: TenantContext | undefined,
    @Param('id', ParseIdPipe) id: string,
    @Body() body: CancelVisitDto,
  ) {
    return this.visitsService.cancelVisit(requireTenant(ctx), id, body.reason);
  }

  @Roles('SUPERADMIN', 'ADMIN', 'GUARD')
  @Post(':id/check-in')
  @HttpCode(200)
  checkIn(
    @CurrentTenant() ctx: TenantContext | undefined,
    @Param('id', ParseIdPipe) id: string,
    @Body() body: CheckInVisitDto,
  ) {
    return this.visitsService.checkIn(requireTenant(ctx), id, body.parkingSpot, new Date(), {
      ...(body.skipParking !== undefined ? { skipParking: body.skipParking } : {}),
      ...(body.overrideReason !== undefined ? { overrideReason: body.overrideReason } : {}),
      source: 'MANUAL',
    });
  }

  @Roles('SUPERADMIN', 'ADMIN', 'GUARD')
  @Post(':id/check-out')
  @HttpCode(200)
  checkOut(
    @CurrentTenant() ctx: TenantContext | undefined,
    @Param('id', ParseIdPipe) id: string,
    @Body() body: CheckOutVisitDto,
  ) {
    return this.visitsService.checkOut(requireTenant(ctx), id, new Date(), {
      ...(body?.confirmFullCharge !== undefined ? { confirmFullCharge: body.confirmFullCharge } : {}),
    });
  }

  @Roles('SUPERADMIN', 'ADMIN', 'GUARD')
  @Get('undeclared-guests/quote')
  quoteUndeclaredGuests(@CurrentTenant() ctx: TenantContext | undefined, @Query('count') count?: string) {
    return this.visitsService.quoteUndeclaredGuests(requireTenant(ctx), Number(count));
  }

  @Roles('SUPERADMIN', 'ADMIN', 'GUARD')
  @Post('undeclared-guests')
  registerUndeclaredGuests(
    @CurrentTenant() ctx: TenantContext | undefined,
    @Body() body: RegisterUndeclaredGuestsDto,
  ) {
    return this.visitsService.registerUndeclaredGuests(requireTenant(ctx), body);
  }
}
