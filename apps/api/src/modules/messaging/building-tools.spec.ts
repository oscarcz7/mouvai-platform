import { describe, expect, it } from 'vitest';
import { CANCEL_BUTTON_ID, CONFIRM_BUTTON_ID, confirmCancelButtons, createBuildingTools } from './building-tools.js';
import { ConversationStateService } from './conversation-state.service.js';
import { chunkManualText } from './manual-search.service.js';
import { PendingBookingStore, type Resident } from './reservation-tools.js';
import { extractInboundMessages } from './whatsapp-payload.js';
import { WhatsAppClient } from './whatsapp-client.js';

const resident: Resident = {
  tenantId: 't1',
  waId: '593978770599',
  phoneNumberId: 'pn-1',
  personId: 'p1',
  unitId: 'u1',
  fullName: 'Carlos Pérez',
};

function makeDeps() {
  const visitsCreated: unknown[] = [];
  const ticketsCreated: unknown[] = [];
  const prisma = {
    tenant: {
      findUnique: async () => ({
        bankAccounts: [{ bank: 'Banco Pichincha', account: '2200123456', type: 'Corriente' }],
      }),
    },
    withTenant: async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        paymentProof: {
          findMany: async () => [{ bank: 'Pichincha', amountCents: 15000, status: 'PENDING', transferDate: new Date() }],
        },
        visit: {
          findMany: async () => [],
        },
      }),
  };
  const billing = {
    getUnitStatement: async () => ({
      unitId: 'u1',
      balanceCents: 12500,
      arrearsMonths: 1,
      depositBalanceCents: 20000,
      depositRequiredCents: 20000,
      entries: [{ type: 'MONTHLY_FEE', amountCents: 12500 }],
      depositMovements: [],
    }),
  };
  const visits = {
    registerVisit: async (_ctx: unknown, input: unknown) => {
      visitsCreated.push(input);
      return { id: 'v1', passUrl: 'http://localhost:3000/passes/visit/sample-token' };
    },
  };
  const incidents = {
    list: async () => [{ urgency: 'HIGH', category: 'ascensor', location: 'Torre A', description: 'Puerta lenta' }],
    create: async (_ctx: unknown, input: { location: string }) => {
      ticketsCreated.push(input);
      return { ticket: { id: 'tk1', location: input.location }, possibleDuplicates: [] };
    },
  };
  const manual = {
    search: async (_tenantId: string, query: string) =>
      query.includes('mascota')
        ? [{ documentName: 'Reglamento', sectionTitle: 'Mascotas', content: 'Se permiten mascotas con correa en áreas comunes.' }]
        : [],
  };
  const state = new ConversationStateService({ withTenant: async () => undefined } as never);
  return {
    visitsCreated,
    ticketsCreated,
    deps: {
      prisma: prisma as never,
      reservations: {} as never,
      access: {} as never,
      sender: {} as never,
      pending: new PendingBookingStore(),
      billing: billing as never,
      visits: visits as never,
      incidents: incidents as never,
      manual: manual as never,
      state,
    },
  };
}

describe('createBuildingTools', () => {
  it('returns compact account statement, bank accounts, and payment proof status', async () => {
    const { deps } = makeDeps();
    const tools = createBuildingTools(deps, resident, 'm1');

    const stmt = await tools.run('get_account_statement', {});
    expect(stmt).toContain('Saldo por pagar: USD 125.00');
    expect(stmt).toContain('Mora: 1 mes(es)');
    expect(stmt).toContain('Garantía: USD 200.00 de USD 200.00 (completa)');

    const banks = await tools.run('get_bank_accounts', {});
    expect(banks).toContain('Banco Pichincha');

    const proofs = await tools.run('get_payment_proof_status', {});
    expect(proofs).toContain('en revisión');
  });

  it('proposes a visit with interactive buttons and confirms it via button id with 0 LLM tokens', async () => {
    const { deps, visitsCreated } = makeDeps();
    const tools1 = createBuildingTools(deps, resident, 'm1');

    const proposal = await tools1.run('propose_visit', {
      visitor_name: 'Ana López',
      national_id: '1712345678',
      date: '2026-12-03',
      time: '15:00',
      needs_parking: true,
      plate: 'PBA-1234',
    });
    expect(proposal).toContain('Ana López');
    expect(tools1.consumeReplyButtons?.()).toEqual(confirmCancelButtons('m1'));
    expect(confirmCancelButtons('m1')).toEqual([
      { id: `${CONFIRM_BUTTON_ID}:m1`, title: 'Confirmar' },
      { id: `${CANCEL_BUTTON_ID}:m1`, title: 'Cancelar' },
    ]);

    const tools2 = createBuildingTools(deps, resident, 'm2');
    const confirmed = await tools2.preempt!('Confirmar', `${CONFIRM_BUTTON_ID}:m1`);
    expect(confirmed).toContain('¡Listo, Carlos!');
    expect(confirmed).toContain('Ana López');
    expect(confirmed).toContain('http://localhost:3000/passes/visit/sample-token');
    expect(visitsCreated).toHaveLength(1);
  });

  it('creates an urgent emergency ticket immediately without confirmation', async () => {
    const { deps, ticketsCreated } = makeDeps();
    const tools = createBuildingTools(deps, resident, 'm1');

    const out = await tools.run('send_urgent_alert', {
      location: 'Subsuelo 2',
      description: 'Fuga grande de agua en tubería principal',
    });
    expect(out).toContain('emergencia registrada');
    expect(ticketsCreated).toEqual([
      {
        category: 'EMERGENCIA',
        location: 'Subsuelo 2',
        description: 'Fuga grande de agua en tubería principal',
        urgency: 'EMERGENCY',
      },
    ]);
  });

  it('searches the building manual via PostgreSQL FTS service and pauses bot on handoff', async () => {
    const { deps } = makeDeps();
    const tools = createBuildingTools(deps, resident, 'm1');

    const hit = await tools.run('search_manual', { query: 'mascotas' });
    expect(hit).toContain('[Reglamento · Mascotas]');
    expect(hit).toContain('correa');

    await tools.run('handoff_to_human', { reason: 'Consulta compleja de administración' });
    expect(await deps.state.isHandedOff('t1', '593978770599')).toBe(true);
  });
});

describe('chunkManualText (zero-cost RAG ingestion)', () => {
  it('groups paragraphs under markdown headings and splits long sections', () => {
    const md = [
      '# Mascotas',
      'Las mascotas deben circular con correa.',
      '',
      '## Horarios de Mudanza',
      'De lunes a viernes de 09:00 a 17:00.',
    ].join('\n');
    const chunks = chunkManualText(md);
    expect(chunks).toEqual([
      { sectionTitle: 'Mascotas', content: 'Las mascotas deben circular con correa.' },
      { sectionTitle: 'Horarios de Mudanza', content: 'De lunes a viernes de 09:00 a 17:00.' },
    ]);
  });
});

describe('WhatsApp interactive payloads & sender', () => {
  it('extracts interactive button_reply id and title from Meta webhook payload', () => {
    const msgs = extractInboundMessages({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: 'pn-1' },
                messages: [
                  {
                    id: 'wamid.BTN1',
                    from: '593978770599',
                    timestamp: '1700000000',
                    type: 'interactive',
                    interactive: {
                      type: 'button_reply',
                      button_reply: { id: CONFIRM_BUTTON_ID, title: 'Confirmar' },
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      messageType: 'interactive',
      bodyText: 'Confirmar',
      interactiveId: CONFIRM_BUTTON_ID,
    });
  });

  it('posts an interactive buttons message inside the free 24h window', async () => {
    const bodies: unknown[] = [];
    const client = new WhatsAppClient('tok', async (_url, init) => {
      bodies.push(JSON.parse(init.body as string));
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.INT1' }] }) };
    });

    const id = await client.sendInteractiveButtons({
      phoneNumberId: 'pn-1',
      to: '593978770599',
      body: '¿Confirmas tu reserva?',
      buttons: [
        { id: CONFIRM_BUTTON_ID, title: 'Confirmar' },
        { id: CANCEL_BUTTON_ID, title: 'Cancelar' },
      ],
    });

    expect(id).toBe('wamid.INT1');
    expect(bodies[0]).toMatchObject({
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: '¿Confirmas tu reserva?' },
        action: {
          buttons: [
            { type: 'reply', reply: { id: CONFIRM_BUTTON_ID, title: 'Confirmar' } },
            { type: 'reply', reply: { id: CANCEL_BUTTON_ID, title: 'Cancelar' } },
          ],
        },
      },
    });
  });

  it('downloadMedia sends GET requests without a body (undici-compatible)', async () => {
    const seenInits: Array<Record<string, unknown>> = [];
    const client = new WhatsAppClient('tok', async (url, init) => {
      seenInits.push(init as unknown as Record<string, unknown>);
      if (url.includes('/media-123')) {
        return { ok: true, status: 200, json: async () => ({ url: 'https://cdn.example/f.jpg', mime_type: 'image/jpeg' }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      } as never;
    });

    const media = await client.downloadMedia('media-123');
    expect(media.mimeType).toBe('image/jpeg');
    expect(media.data.length).toBe(3);
    expect(seenInits).toHaveLength(2);
    for (const init of seenInits) {
      expect(init.method).toBe('GET');
      expect(init.body).toBeUndefined();
    }
  });

  it('splits oversized single paragraphs in chunkManualText so PDF/DOCX never collapse to 1 chunk', () => {
    const bigParagraph = Array.from({ length: 700 }, (_, i) => `palabra${i}`).join(' ');
    const chunks = chunkManualText(bigParagraph, 200);
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    for (const c of chunks) {
      expect(c.content.split(/\s+/).length).toBeLessThanOrEqual(200);
    }
  });
});
