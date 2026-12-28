import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateUuidV7, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { isSlotOverlapViolation, SLOT_OVERLAP_CONSTRAINT } from './reservations.service.js';

describe('WS7/O5: restricción EXCLUDE anti doble reserva (BD)', () => {
  const prisma = new PrismaService();
  const suffix = generateUuidV7().slice(0, 8);
  const tenantId = generateUuidV7();
  const ctx: TenantContext = { tenantId, actorType: 'SYSTEM', actorId: 'test', channel: 'SYSTEM' };
  const exclusiveId = generateUuidV7();
  const sharedId = generateUuidV7();

  const at = (h: number) => new Date(Date.UTC(2027, 0, 10, h, 0, 0));

  async function book(amenityId: string, from: number, to: number, status = 'CONFIRMED') {
    const id = generateUuidV7();
    await prisma.withTenant(ctx, async (tx) => {
      await tx.$executeRaw`INSERT INTO reservations (id, tenant_id, starts_at, ends_at, status, updated_at)
        VALUES (${id}::uuid, ${tenantId}::uuid, ${at(from)}, ${at(to)}, ${status}::"ReservationStatus", now())`;
      await tx.$executeRaw`INSERT INTO reservation_amenities (id, tenant_id, reservation_id, amenity_id)
        VALUES (${generateUuidV7()}::uuid, ${tenantId}::uuid, ${id}::uuid, ${amenityId}::uuid)`;
    });
    return id;
  }

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.tenant.create({ data: { id: tenantId, code: `slot-${suffix}`, name: 'Slots' } });
    await prisma.withTenant(ctx, async (tx) => {
      await tx.$executeRaw`INSERT INTO amenities (id, tenant_id, code, name, capacity, mode, advance_policy, max_duration_minutes, updated_at)
        VALUES (${exclusiveId}::uuid, ${tenantId}::uuid, 'EXC', 'Exclusiva', 10, 'EXCLUSIVE'::"AmenityMode", 'GENERAL'::"AdvancePolicy", 600, now()),
               (${sharedId}::uuid, ${tenantId}::uuid, 'SHR', 'Compartida', 10, 'SHARED'::"AmenityMode", 'GENERAL'::"AdvancePolicy", 600, now())`;
    });
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.$disconnect();
  });

  it('rechaza un solape en un área EXCLUSIVE', async () => {
    await book(exclusiveId, 10, 12);
    const err = await book(exclusiveId, 11, 13).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(isSlotOverlapViolation(err)).toBe(true);
    expect(String((err as Error).message)).toContain(SLOT_OVERLAP_CONSTRAINT);
  });

  it('acepta reservas contiguas y reservas canceladas que se solapan', async () => {
    await book(exclusiveId, 12, 14); // contigua a 10-12
    await book(exclusiveId, 10, 12, 'CANCELLED');
    await expect(book(exclusiveId, 10, 11)).rejects.toBeTruthy(); // sigue chocando con la activa
  });

  it('libera el rango al cancelar y permite volver a reservar', async () => {
    const id = await book(exclusiveId, 16, 18);
    await prisma.withTenant(ctx, (tx) => tx.$executeRaw`UPDATE reservations SET status = 'CANCELLED' WHERE id = ${id}::uuid`);
    await expect(book(exclusiveId, 16, 18)).resolves.toBeTruthy();
  });

  it('no aplica a áreas SHARED (su capacidad la valida el motor de reglas)', async () => {
    await book(sharedId, 10, 12);
    await expect(book(sharedId, 10, 12)).resolves.toBeTruthy();
  });
});
