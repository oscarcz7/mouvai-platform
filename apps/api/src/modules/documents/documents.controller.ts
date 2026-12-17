import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Res,
} from '@nestjs/common';
import { type TenantContext } from '@mouvai/domain';
import { ParseIdPipe } from '../../common/pipes/parse-id.pipe.js';

interface DownloadResponse {
  setHeader(name: string, value: string): void;
  send(body: Buffer): void;
}
import { CurrentTenant, Public, Roles } from '../auth/decorators/roles.decorator.js';
import { DocumentsService } from './documents.service.js';
import { ReplaceDocumentDto, UpdateDocumentDto, UploadDocumentDto } from './dto/documents.dto.js';

function requireTenant(ctx: TenantContext | undefined): TenantContext {
  if (!ctx) {
    throw new BadRequestException({
      code: 'TENANT_HEADER_REQUIRED',
      message: 'Debes indicar el edificio activo en la cabecera x-tenant-id.',
    });
  }
  return ctx;
}

@Controller('documents')
export class DocumentsController {
  constructor(@Inject(DocumentsService) private readonly documentsService: DocumentsService) {}

  @Roles('SUPERADMIN', 'ADMIN', 'ACCOUNTANT', 'GUARD')
  @Get()
  list(@CurrentTenant() ctx?: TenantContext) {
    return this.documentsService.list(requireTenant(ctx));
  }

  @Roles('SUPERADMIN', 'ADMIN')
  @Post()
  upload(@CurrentTenant() ctx: TenantContext | undefined, @Body() body: UploadDocumentDto) {
    return this.documentsService.upload(requireTenant(ctx), body);
  }

  @Roles('SUPERADMIN', 'ADMIN')
  @Post(':id/replace')
  replace(
    @CurrentTenant() ctx: TenantContext | undefined,
    @Param('id', ParseIdPipe) id: string,
    @Body() body: ReplaceDocumentDto,
  ) {
    return this.documentsService.replace(requireTenant(ctx), id, body);
  }

  @Roles('SUPERADMIN', 'ADMIN')
  @Patch(':id')
  update(
    @CurrentTenant() ctx: TenantContext | undefined,
    @Param('id', ParseIdPipe) id: string,
    @Body() body: UpdateDocumentDto,
  ) {
    return this.documentsService.update(requireTenant(ctx), id, body);
  }

  @Roles('SUPERADMIN', 'ADMIN', 'ACCOUNTANT', 'GUARD')
  @Get(':id/download-url')
  getDownloadUrl(
    @CurrentTenant() ctx: TenantContext | undefined,
    @Param('id', ParseIdPipe) id: string,
  ) {
    return this.documentsService.createDownloadUrl(requireTenant(ctx), id);
  }

  /** Short-lived HMAC-signed download endpoint (Constitution VIII). */
  @Public()
  @Get('download/:token')
  async downloadByToken(@Param('token') token: string, @Res() res: DownloadResponse) {
    const file = await this.documentsService.downloadByToken(token);
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${file.fileName.replace(/["\r\n]/g, '_')}"`,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.send(file.bytes);
  }

  @Roles('SUPERADMIN', 'ADMIN')
  @Delete(':id')
  delete(@CurrentTenant() ctx: TenantContext | undefined, @Param('id', ParseIdPipe) id: string) {
    return this.documentsService.delete(requireTenant(ctx), id);
  }
}
