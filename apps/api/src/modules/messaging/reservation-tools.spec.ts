import { describe, expect, it } from 'vitest';
import { DomainError } from '@mouvai/domain';
import { createReservationTools, PendingBookingStore, type Resident } from './reservation-tools.js';

// 1x1 transparent PNG, base64.
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const resident: Resident = {
  tenantId: 't1',
  waId: '593978770599',
  phoneNumberId: '1477735932087005',
  personId: 'p1',
  unitId: 'u1',
  fullName: 'Residente Prueba',
};

/** Future date in Ecuador local time, so the "already passed" rule does not fire. */
const FUTURE_DATE = '2099-01-15';

function fakes(opts: { simulateOk?: boolean; createdStatus?: string; createError?: Error; uploadFails?: boolean; noTicket?: boolean; totalCents?: number; bankAccounts?: unknown; upcoming?: unknown[]; owned?: unknown | null; policy?: unknown; cancelError?: Error } = {}) {
  const cancelled: string[] = [];
  const sent: Array<{ caption?: string; mediaId: string }> = [];
  const created: unknown[] = [];
  const amenity = { id: 'a-gym', name: 'Gimnasio' };
  const prisma = {
    tenant: { findUnique: async () => ({ bankAccounts: opts.bankAccounts ?? null }) },
    withTenant: async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        tenantSettings: { findUnique: async () => ({ cancellationPolicy: opts.policy ?? null }) },
        amenity: {
          findFirst: async ({ where }: { where: { code: string } }) =>
            where.code === 'GYM'
              ? amenity
              : where.code === 'BBQ'
                ? { id: 'a-bbq', name: 'Zona BBQ' }
                : null,
        },
        reservation: {
          findMany: async () => opts.upcoming ?? [],
          findFirst: async () => opts.owned ?? null,
        },
      }),
  };
  const reservations = {
    cancel: async (_ctx: unknown, id: string) => {
      if (opts.cancelError) throw opts.cancelError;
      cancelled.push(id);
      return { id, status: 'CANCELLED' };
    },
    simulate: async () =>
      opts.simulateOk === false
        ? { ok: false, message: 'Ya está reservado en ese horario.' }
        : { ok: true, totalCents: opts.totalCents ?? 0 },
    create: async (_ctx: unknown, input: unknown) => {
      if (opts.createError) throw opts.createError;
      created.push(input);
      return { id: 'r-1', status: opts.createdStatus ?? 'CONFIRMED' };
    },
  };
  const access = {
    getReservationTicket: async () => {
      if (opts.noTicket) throw new Error('ticket no disponible');
      return { qrDataUrl: `data:image/png;base64,${PNG_B64}`, passUrl: 'https://pases.example/p/abc' };
    },
  };
  const sender = {
    sendText: async () => 'wamid.T',
    uploadImage: async () => {
      if (opts.uploadFails) throw new Error('Meta caído');
      return 'media-9';
    },
    sendImage: async (m: { caption?: string; mediaId: string }) => {
      sent.push(m);
      return 'wamid.IMG';
    },
  };
  return { prisma, reservations, access, sender, pending: new PendingBookingStore(), sent, created, cancelled };
}

function toolsFor(f: ReturnType<typeof fakes>, turnId: string, now = new Date('2026-12-02T10:00:00Z')) {
  return createReservationTools(
    { prisma: f.prisma as never, reservations: f.reservations as never, access: f.access as never, sender: f.sender as never, pending: f.pending, now: () => now },
    resident,
    turnId,
  );
}

const slot = { amenity_code: 'gym', date: FUTURE_DATE, start_time: '18:00', duration_minutes: 60 };

describe('reservation tools', () => {
  it('check_availability reports availability without booking', async () => {
    const f = fakes();
    const out = await toolsFor(f, 'm1').run('check_availability', slot);
    expect(out).toMatch(/Disponible: Gimnasio/);
    expect(f.created).toHaveLength(0);
  });

  it('check_availability reports conflicts from the reservation rules', async () => {
    const f = fakes({ simulateOk: false });
    const out = await toolsFor(f, 'm1').run('check_availability', slot);
    expect(out).toMatch(/Ya está reservado/);
  });

  it('rejects malformed input before touching the database', async () => {
    const f = fakes();
    const tools = toolsFor(f, 'm1');
    expect(await tools.run('check_availability', { ...slot, date: '15/01/2099' })).toMatch(/YYYY-MM-DD/);
    expect(await tools.run('check_availability', { ...slot, start_time: '25:00' })).toMatch(/HH:MM/);
    expect(await tools.run('check_availability', { ...slot, duration_minutes: 0 })).toMatch(/mayor a 0/);
    expect(await tools.run('check_availability', { ...slot, duration_minutes: 360 })).toMatch(/Disponible: Gimnasio/);
    expect(await tools.run('check_availability', { ...slot, amenity_code: 'NOPE' })).toMatch(/No existe el área/);
  });

  it('supports combos (amenity_codes) and declared_attendees without hardcoding 1', async () => {
    const f = fakes();
    await toolsFor(f, 'm1').run('propose_booking', {
      amenity_codes: ['gym', 'bbq'],
      date: FUTURE_DATE,
      start_time: '18:00',
      duration_minutes: 360,
      declared_attendees: 10,
    });
    const out = await toolsFor(f, 'm2').run('confirm_booking', {});
    expect(out).toMatch(/Reserva confirmada/);
    expect(f.created[0]).toMatchObject({
      amenityIds: ['a-gym', 'a-bbq'],
      declaredAttendees: 10,
    });
  });

  it('refuses dates in the past', async () => {
    const f = fakes();
    const out = await toolsFor(f, 'm1').run('check_availability', { ...slot, date: '2020-01-01' });
    expect(out).toMatch(/ya pasó/);
  });

  it('confirm_booking without a proposal does nothing', async () => {
    const f = fakes();
    const out = await toolsFor(f, 'm2').run('confirm_booking', {});
    expect(out).toMatch(/No hay una propuesta pendiente/);
    expect(f.created).toHaveLength(0);
  });

  it('confirm_booking in the same message as the proposal is refused', async () => {
    const f = fakes();
    const tools = toolsFor(f, 'm1');
    await tools.run('propose_booking', slot);
    const out = await tools.run('confirm_booking', {});
    expect(out).toMatch(/mismo mensaje/);
    expect(f.created).toHaveLength(0);
  });

  it('confirm_booking in a later message creates the reservation and sends the QR image', async () => {
    const f = fakes();
    await toolsFor(f, 'm1').run('propose_booking', slot);
    const out = await toolsFor(f, 'm2').run('confirm_booking', {});

    expect(out).toMatch(/Reserva confirmada/);
    expect(f.created).toHaveLength(1);
    expect(f.created[0]).toMatchObject({ unitId: 'u1', personId: 'p1', amenityIds: ['a-gym'], declaredAttendees: 1 });
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.mediaId).toBe('media-9');
    expect(f.sent[0]!.caption).toMatch(/código QR/);
  });

  it('a confirmed proposal cannot be used twice', async () => {
    const f = fakes();
    await toolsFor(f, 'm1').run('propose_booking', slot);
    await toolsFor(f, 'm2').run('confirm_booking', {});
    const again = await toolsFor(f, 'm3').run('confirm_booking', {});
    expect(again).toMatch(/No hay una propuesta pendiente/);
    expect(f.created).toHaveLength(1);
  });

  it('a pending reservation tells the resident it is not confirmed and sends no QR', async () => {
    const f = fakes({ createdStatus: 'PENDING_PAYMENT' });
    await toolsFor(f, 'm1').run('propose_booking', slot);
    const out = await toolsFor(f, 'm2').run('confirm_booking', {});
    expect(out).toMatch(/pendiente de pago/);
    expect(f.sent).toHaveLength(0);
  });

  it('a proposal expires after 15 minutes', async () => {
    const store = new PendingBookingStore();
    store.set('t1', 'w1', { amenityIds: ['a'], amenityName: 'A', startsAt: '', endsAt: '', declaredAttendees: 1, proposedInTurn: 'm1', createdAt: 0, totalCents: 0 });
    expect(store.get('t1', 'w1', 14 * 60_000)).toBeDefined();
    expect(store.get('t1', 'w1', 16 * 60_000)).toBeUndefined();
  });

  it('preempt: a yes in a later message confirms the proposal in code', async () => {
    const f = fakes();
    await toolsFor(f, 'm1').run('propose_booking', slot);
    const out = await toolsFor(f, 'm2').preempt!('Sí');
    expect(out).toMatch(/Reserva confirmada/);
    expect(f.created).toHaveLength(1);
  });

  it('preempt: a no clears the proposal and books nothing', async () => {
    const f = fakes();
    await toolsFor(f, 'm1').run('propose_booking', slot);
    const out = await toolsFor(f, 'm2').preempt!('no');
    expect(out).toMatch(/no hice ninguna reserva/);
    expect(f.created).toHaveLength(0);
    expect(f.pending.get('t1', resident.waId)).toBeUndefined();
  });

  it('preempt: any other text goes to the model', async () => {
    const f = fakes();
    await toolsFor(f, 'm1').run('propose_booking', slot);
    expect(await toolsFor(f, 'm2').preempt!('mejor a las 7')).toBeNull();
    expect(f.created).toHaveLength(0);
  });

  it('preempt: a yes in the same message as the proposal does not confirm', async () => {
    const f = fakes();
    const tools = toolsFor(f, 'm1');
    await tools.run('propose_booking', slot);
    expect(await tools.preempt!('sí')).toBeNull();
    expect(f.created).toHaveLength(0);
  });

  it('a slot taken between proposal and yes reports it and clears the proposal', async () => {
    const f = fakes({ createError: new DomainError('SLOT_TAKEN', 'Ese horario ya fue reservado.', 409) });
    await toolsFor(f, 'm1').run('propose_booking', slot);
    const out = await toolsFor(f, 'm2').preempt!('sí');
    expect(out).toMatch(/Ese horario ya fue reservado/);
    expect(f.pending.get('t1', resident.waId)).toBeUndefined();
    expect(f.sent).toHaveLength(0);
  });

  it('an unexpected error during yes gets a friendly reply and keeps the proposal for a retry', async () => {
    const f = fakes({ createError: new Error('db caída') });
    await toolsFor(f, 'm1').run('propose_booking', slot);
    const out = await toolsFor(f, 'm2').preempt!('sí');
    expect(out).toMatch(/Tuvimos un problema/);
    expect(JSON.stringify(out)).not.toMatch(/db caída/);
  });

  it('if the QR image fails, the reservation stands and the resident gets the pass link as text', async () => {
    const f = fakes({ uploadFails: true });
    await toolsFor(f, 'm1').run('propose_booking', slot);
    const out = await toolsFor(f, 'm2').preempt!('sí');
    expect(f.created).toHaveLength(1);
    expect(out).toMatch(/Reserva confirmada/);
    expect(out).toMatch(/https:\/\/pases\.example\/p\/abc/);
    expect(f.sent).toHaveLength(0);
  });

  it('if the ticket cannot be built, the reservation still stands with an admin-follow-up message', async () => {
    const f = fakes({ noTicket: true });
    await toolsFor(f, 'm1').run('propose_booking', slot);
    const out = await toolsFor(f, 'm2').preempt!('sí');
    expect(f.created).toHaveLength(1);
    expect(out).toMatch(/Reserva confirmada/);
    expect(out).toMatch(/administración te lo hará llegar/);
  });

  it('shows the cleaning cost in the proposal before the yes', async () => {
    const f = fakes({ totalCents: 3500 });
    const out = await toolsFor(f, 'm1').run('propose_booking', slot);
    expect(out).toMatch(/Costo de limpieza: USD 35\.00/);
    expect(out).toMatch(/cuenta por pagar de tu unidad/);
  });

  it('confirmation with a cost names the unit account and the building bank accounts', async () => {
    const f = fakes({
      totalCents: 3500,
      bankAccounts: [{ bank: 'Banco Pichincha', accountType: 'Corriente', accountNumber: '2100123456', holder: 'INMOPROVIBAL S.A.' }],
    });
    await toolsFor(f, 'm1').run('propose_booking', slot);
    const out = await toolsFor(f, 'm2').preempt!('sí');
    expect(out).toMatch(/Se agregó USD 35\.00 a la cuenta de tu unidad/);
    expect(out).toMatch(/Banco Pichincha/);
    expect(f.created).toHaveLength(1);
  });

  it('confirmation without bank accounts says administration will send them', async () => {
    const f = fakes({ totalCents: 3500 });
    await toolsFor(f, 'm1').run('propose_booking', slot);
    const out = await toolsFor(f, 'm2').preempt!('sí');
    expect(out).toMatch(/Administración te enviará los datos para pagar/);
  });

  it.each(['confirmado', 'Si, claro', 'sí confirmo', 'claro que sí', 'ok perfecto', 'dale'])(
    'preempt: "%s" confirms the proposal',
    async (answer) => {
      const f = fakes();
      await toolsFor(f, 'm1').run('propose_booking', slot);
      const out = await toolsFor(f, 'm2').preempt!(answer);
      expect(out).toMatch(/Reserva confirmada/);
      expect(f.created).toHaveLength(1);
    },
  );

  it.each(['no, cancela', 'no gracias', 'cancelar'])('preempt: "%s" clears the proposal', async (answer) => {
    const f = fakes();
    await toolsFor(f, 'm1').run('propose_booking', slot);
    const out = await toolsFor(f, 'm2').preempt!(answer);
    expect(out).toMatch(/no hice ninguna reserva/);
    expect(f.created).toHaveLength(0);
  });

  it.each(['a las 7', 'mejor el domingo', 'sí pero a las 7', '¿hay piscina?', 'mañana no'])(
    'preempt: "%s" is a change or a question and goes to the model',
    async (answer) => {
      const f = fakes();
      await toolsFor(f, 'm1').run('propose_booking', slot);
      expect(await toolsFor(f, 'm2').preempt!(answer)).toBeNull();
      expect(f.created).toHaveLength(0);
    },
  );

  const REF = '11111111-2222-4333-8444-555555555555';
  const OWN = {
    id: REF,
    status: 'CONFIRMED',
    startsAt: new Date('2099-01-15T23:00:00Z'),
    endsAt: new Date('2099-01-16T00:00:00Z'),
    amenities: [{ amenity: { name: 'Gimnasio' } }],
  };

  it('list_my_reservations shows own upcoming reservations with an internal ref', async () => {
    const f = fakes({ upcoming: [OWN] });
    const out = await toolsFor(f, 'm1').run('list_my_reservations', {});
    expect(out).toMatch(/Gimnasio/);
    expect(out).toMatch(/ref=11111111/);
  });

  it('list_my_reservations says so when there is nothing upcoming', async () => {
    const out = await toolsFor(fakes(), 'm1').run('list_my_reservations', {});
    expect(out).toMatch(/No tiene reservas próximas/);
  });

  it('propose_cancellation refuses a reservation that is not the resident\'s', async () => {
    const f = fakes({ owned: null });
    const out = await toolsFor(f, 'm1').run('propose_cancellation', { reservation_ref: REF });
    expect(out).toMatch(/No encontré esa reserva/);
    expect(f.pending.getCancel('t1', resident.waId)).toBeUndefined();
  });

  it('propose_cancellation respects the minimum notice of the cancellation policy', async () => {
    const soon = { ...OWN, startsAt: new Date('2026-12-02T12:00:00Z'), endsAt: new Date('2026-12-02T13:00:00Z') };
    const f = fakes({ owned: soon, policy: { minHoursBefore: 24 } });
    const out = await toolsFor(f, 'm1').run('propose_cancellation', { reservation_ref: REF });
    expect(out).toMatch(/al menos 24 horas/);
    expect(f.pending.getCancel('t1', resident.waId)).toBeUndefined();
  });

  it('a yes in a later message cancels the proposed reservation', async () => {
    const f = fakes({ owned: OWN });
    await toolsFor(f, 'm1').run('propose_cancellation', { reservation_ref: REF });
    const out = await toolsFor(f, 'm2').preempt!('sí');
    expect(out).toMatch(/Reserva cancelada: Gimnasio/);
    expect(f.cancelled).toEqual([REF]);
  });

  it('a no keeps the reservation', async () => {
    const f = fakes({ owned: OWN });
    await toolsFor(f, 'm1').run('propose_cancellation', { reservation_ref: REF });
    const out = await toolsFor(f, 'm2').preempt!('no');
    expect(out).toMatch(/sigue activa/);
    expect(f.cancelled).toHaveLength(0);
  });

  it('a yes in the same message as the cancellation proposal does not cancel', async () => {
    const f = fakes({ owned: OWN });
    const tools = toolsFor(f, 'm1');
    await tools.run('propose_cancellation', { reservation_ref: REF });
    expect(await tools.preempt!('sí')).toBeNull();
    expect(f.cancelled).toHaveLength(0);
  });

  it('resend_pass sends the QR of an own confirmed reservation', async () => {
    const f = fakes({ owned: OWN });
    const out = await toolsFor(f, 'm1').run('resend_pass', { reservation_ref: REF });
    expect(out).toMatch(/Pase reenviado/);
    expect(f.sent).toHaveLength(1);
  });

  it('resend_pass refuses a reservation that is not confirmed', async () => {
    const f = fakes({ owned: { ...OWN, status: 'PENDING_PAYMENT' } });
    const out = await toolsFor(f, 'm1').run('resend_pass', { reservation_ref: REF });
    expect(out).toMatch(/Solo se puede reenviar/);
    expect(f.sent).toHaveLength(0);
  });
});
