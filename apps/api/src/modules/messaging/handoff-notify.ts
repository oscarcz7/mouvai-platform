import { Logger } from '@nestjs/common';
import type { TenantContext } from '@mouvai/domain';
import type { IncidentsService } from '../incidents/incidents.service.js';

const logger = new Logger('WaHandoff');

export const HANDOFF_TICKET_CATEGORY = 'ATENCION_HUMANA';

/**
 * WS5/W6: warns staff that a WhatsApp chat needs a person. The alert is an open ticket (visible on
 * the incidents board) plus a structured log. It never throws: the handoff itself must not fail
 * because the notice failed. The description carries no phone number or resident message.
 */
export async function notifyStaffOfHandoff(
  incidents: Pick<IncidentsService, 'create'> | undefined,
  ctx: TenantContext,
  reason: string,
): Promise<boolean> {
  logger.warn(JSON.stringify({ event: 'wa.handoff_staff_alert', tenantId: ctx.tenantId }));
  if (!incidents) return false;
  try {
    await incidents.create(ctx, {
      category: HANDOFF_TICKET_CATEGORY,
      location: 'WhatsApp',
      description: `Un residente necesita atención humana en WhatsApp. Motivo: ${reason.slice(0, 300)}. Revisa el chat en Mensajería > Atención humana.`,
      urgency: 'MEDIUM',
    });
    return true;
  } catch (err) {
    logger.error(
      JSON.stringify({ event: 'wa.handoff_ticket_failed', tenantId: ctx.tenantId, error: err instanceof Error ? err.name : 'unknown' }),
    );
    return false;
  }
}
