/**
 * WS8/P5: datos de demostración para ejercitar los flujos sin tocar datos reales.
 *
 * Crea (o completa) un edificio de prueba AISLADO (por defecto `demo`) con catálogo mínimo,
 * unidades, residentes y un usuario por rol. Es idempotente: ejecutarlo dos veces no duplica nada.
 * Lo usan `pnpm demo:seed` y `pnpm smoke:e2e`. Nunca toca el edificio real (noah).
 */
import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import { type PrismaClient } from '@prisma/client';
import { generateUuidV7, type StaffRole, type TenantContext } from '@mouvai/domain';
import { PrismaService } from '../common/prisma/prisma.service.js';
import { FieldEncryptionService } from '../modules/auth/crypto/field-encryption.service.js';
import { AccessService } from '../modules/access/access.service.js';
import { CadastreService } from '../modules/cadastre/cadastre.service.js';
import { CatalogService } from '../modules/catalog/catalog.service.js';

export interface DemoOptions {
  /** Código del edificio de prueba. Debe empezar por `demo` o `smoke-` para evitar tocar datos reales. */
  code?: string;
  name?: string;
  /** Si se indica, el edificio recibe mensajes de WhatsApp con ese phone_number_id (webhook simulado). */
  whatsappPhoneNumberId?: string;
  /** Prefijo de los correos del personal: `<rol>@<emailDomain>`. */
  emailDomain?: string;
  /** Contraseña de todos los usuarios demo. Si falta, se genera una por usuario y se devuelve. */
  password?: string;
  /** Lector demo (IP de la LAN). Si falta no se crea lector. */
  readerIp?: string;
  /** Antelación mínima (min) de reservas de aviso corto. Default 60; el smoke usa 5 para poder correr de noche. */
  shortNoticeAdvanceMinutes?: number;
}

export interface DemoResult {
  tenantId: string;
  code: string;
  staff: Array<{ role: StaffRole; email: string; password: string | null; created: boolean }>;
  units: Array<{ id: string; number: string }>;
  persons: Array<{ id: string; fullName: string; waPhone: string; unitNumber: string }>;
  amenityIds: Record<string, string>;
  readerId: string | null;
}

const ALLOWED_PREFIX = /^(demo|smoke-)[a-z0-9-]*$/;

export const DEMO_PERSONS = [
  { fullName: 'Ana Demo Propietaria', nationalId: '1700000011', waPhone: '0990000001', unit: 'D101' },
  { fullName: 'Luis Demo Inquilino', nationalId: '1700000029', waPhone: '0990000002', unit: 'D102' },
] as const;

export function assertDemoCode(code: string): void {
  if (!ALLOWED_PREFIX.test(code)) {
    throw new Error(
      `El código "${code}" no es de demostración: debe empezar por "demo" o "smoke-" (nunca el edificio real).`,
    );
  }
}

export async function seedDemoTenant(prisma: PrismaService, options: DemoOptions = {}): Promise<DemoResult> {
  const code = (options.code ?? 'demo').toLowerCase();
  assertDemoCode(code);
  const emailDomain = options.emailDomain ?? `${code}.mouvai.test`;

  const encryption = new FieldEncryptionService();
  const catalog = new CatalogService(prisma);
  const cadastre = new CadastreService(prisma, encryption, {
    releaseOccupancyInTx: async () => ({ cancelled: 0, revoked: 0 }),
  } as never);
  const access = new AccessService(prisma);

  const tenant = await prisma.tenant.upsert({
    where: { code },
    update: options.whatsappPhoneNumberId ? { whatsappPhoneNumberId: options.whatsappPhoneNumberId } : {},
    create: {
      id: generateUuidV7(),
      code,
      name: options.name ?? 'Edificio Demo (pruebas)',
      timezone: 'America/Guayaquil',
      ...(options.whatsappPhoneNumberId ? { whatsappPhoneNumberId: options.whatsappPhoneNumberId } : {}),
      bankAccounts: [
        { bank: 'Banco Demo', accountNumber: '000123456789', holder: 'Edificio Demo', type: 'CORRIENTE' },
      ],
    },
  });
  const ctx: TenantContext = {
    tenantId: tenant.id,
    actorType: 'SYSTEM',
    actorId: 'demo-seed',
    channel: 'DASHBOARD',
    role: 'SUPERADMIN',
  };

  await catalog.upsertSettings(ctx, {
    monthlyFeePerSqmCents: 200,
    depositRequiredCents: 0,
    arrearsToleranceMonths: 2,
    paymentProofDeadlineMinutes: 240,
    extraGuestDeclaredCents: 500,
    extraGuestUndeclaredCents: 1000,
    // Margen amplio: el QR de la reserva de prueba (que empieza en ~1 h) ya es válido al escanearlo.
    entryMarginMinutes: 120,
    generalAdvanceHours: 24,
    shortNoticeAdvanceMinutes: options.shortNoticeAdvanceMinutes ?? 60,
  });
  await catalog.upsertParkingConfig(ctx, {
    spots: 2,
    freeMinutes: 120,
    overtimeFeeCentsPerHour: 150,
    rounding: 'CEIL_HOUR',
    alertMarginMinutes: 15,
  });
  const unitType = await catalog.upsertUnitType(ctx, { code: 'DEPTO', name: 'Departamento', includedGuests: 3 });
  const lounge = await catalog.upsertAmenity(ctx, {
    code: 'LOUNGE',
    name: 'Lounge Demo',
    mode: 'EXCLUSIVE',
    capacity: 20,
    maxDurationMinutes: 240,
    schedule: Object.fromEntries(
      ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'].map((d) => [d, { open: '00:00', close: '23:59' }]),
    ),
    frequency: null,
    // Con limpieza (> 0) la reserva queda PENDING_PAYMENT: así se ejercita el flujo del comprobante.
    cleaningFeeCents: 2500,
    requiresDeposit: false,
    appliesGuestQuota: false,
    advancePolicy: 'SHORT_NOTICE_ALLOWED',
    hasReader: true,
  });
  for (const occupancyRole of ['OWNER_RESIDENT', 'LONG_TERM_TENANT'] as const) {
    await catalog.setAccessRule(ctx, { amenityId: lounge.id, occupancyRole, allowed: true });
  }
  const amenityIds: Record<string, string> = { LOUNGE: lounge.id };

  const units: DemoResult['units'] = [];
  const persons: DemoResult['persons'] = [];
  for (const p of DEMO_PERSONS) {
    const existingUnit = await prisma.withTenant(ctx, (tx) =>
      tx.unit.findFirst({ where: { tenantId: tenant.id, number: p.unit }, select: { id: true } }),
    );
    let unitId = existingUnit?.id;
    if (!unitId) {
      const created = await cadastre.createUnit(ctx, {
        number: p.unit,
        floor: 1,
        unitTypeId: unitType.id,
        areaSqm: 80,
        monthlyFeeMode: 'AUTO',
        initialOccupancies: [
          {
            newPerson: { fullName: p.fullName, nationalId: p.nationalId, waPhone: p.waPhone },
            role: p.unit === 'D101' ? 'OWNER_RESIDENT' : 'LONG_TERM_TENANT',
            validFrom: new Date(Date.now() - 30 * 86_400_000).toISOString(),
          },
        ],
      });
      unitId = created.id;
    }
    units.push({ id: unitId, number: p.unit });
  }
  const dbPersons = await prisma.withTenant(ctx, (tx) =>
    tx.person.findMany({ where: { tenantId: tenant.id }, select: { id: true, fullName: true, waPhone: true } }),
  );
  for (const p of DEMO_PERSONS) {
    const found = dbPersons.find((x) => x.fullName === p.fullName);
    if (found) persons.push({ id: found.id, fullName: found.fullName, waPhone: found.waPhone, unitNumber: p.unit });
  }

  let readerId: string | null = null;
  if (options.readerIp) {
    const reader = await access.upsertReader(ctx, {
      code: 'READER_DEMO',
      name: 'Lector Lounge (demo)',
      ip: options.readerIp,
      amenityIds: [lounge.id],
      isGuardhouse: true,
    });
    readerId = reader.id;
  }

  const roles: StaffRole[] = ['ADMIN', 'ACCOUNTANT', 'GUARD'];
  const staff: DemoResult['staff'] = [];
  for (const role of roles) {
    const email = `${role.toLowerCase()}@${emailDomain}`;
    const existing = await (prisma as PrismaClient).staffUser.findUnique({ where: { email } });
    if (existing) {
      staff.push({ role, email, password: null, created: false });
      continue;
    }
    const password = options.password ?? randomBytes(14).toString('base64url');
    await (prisma as PrismaClient).staffUser.create({
      data: {
        id: generateUuidV7(),
        email,
        fullName: `${role} Demo`,
        role,
        isActive: true,
        passwordHash: await argon2.hash(password, { type: argon2.argon2id }),
        tenants: { create: [{ tenantId: tenant.id }] },
      },
    });
    staff.push({ role, email, password, created: true });
  }

  return { tenantId: tenant.id, code, staff, units, persons, amenityIds, readerId };
}
