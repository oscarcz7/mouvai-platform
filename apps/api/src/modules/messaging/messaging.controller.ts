import {
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Logger,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Public } from '../auth/decorators/roles.decorator.js';
import { verifyWhatsAppSignature } from './whatsapp-signature.js';
import { InboundService } from './inbound.service.js';

interface RawRequest {
  rawBody?: Buffer;
}

/**
 * Meta WhatsApp Cloud API webhook. Public by design: authentication is the verify token on GET
 * and the X-Hub-Signature-256 HMAC on POST. See docs/integrations/whatsapp.md.
 */
@Controller('webhooks/whatsapp')
export class MessagingController {
  private readonly logger = new Logger(MessagingController.name);

  constructor(private readonly inbound: InboundService) {}

  @Public()
  @Get()
  verify(
    @Query('hub.mode') mode?: string,
    @Query('hub.verify_token') token?: string,
    @Query('hub.challenge') challenge?: string,
  ): string {
    const expected = process.env['WA_VERIFY_TOKEN'];
    if (!expected) throw new ServiceUnavailableException('WA_VERIFY_TOKEN no configurado.');
    if (mode !== 'subscribe' || !token || token !== expected || !challenge) {
      throw new ForbiddenException('Verificación del webhook inválida.');
    }
    return challenge;
  }

  @Public()
  @Post()
  @HttpCode(200)
  async receive(
    @Req() req: RawRequest,
    @Headers('x-hub-signature-256') signature?: string,
  ): Promise<{ ok: true }> {
    const secret = process.env['WA_APP_SECRET'];
    if (!secret) throw new ServiceUnavailableException('WA_APP_SECRET no configurado.');
    if (!verifyWhatsAppSignature(req.rawBody, signature, secret)) {
      throw new UnauthorizedException('Firma del webhook inválida.');
    }
    // W8: the signature is valid, so a malformed body is Meta's problem, not ours: answer 200 so Meta
    // does not retry the same broken payload for days, and leave a trace without the body.
    let payload: unknown;
    try {
      payload = JSON.parse(req.rawBody?.toString('utf8') ?? '');
    } catch {
      this.logger.warn(JSON.stringify({ event: 'wa.invalid_json_payload', bytes: req.rawBody?.length ?? 0 }));
      return { ok: true };
    }
    await this.inbound.handlePayload(payload);
    return { ok: true };
  }
}
