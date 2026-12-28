import { describe, expect, it, vi } from 'vitest';
import type { TenantContext } from '@mouvai/domain';
import type { PrismaService } from '../../common/prisma/prisma.service.js';
import { AccessService } from './access.service.js';

const ctx: TenantContext = {
  tenantId: '01936b2e-1234-7abc-8def-0123456789ab',
  actorType: 'STAFF',
  actorId: 'admin-1',
  channel: 'DASHBOARD',
  role: 'ADMIN',
};

describe('AccessService.triggerOpenDoor reason', () => {
  it('rejects an empty or whitespace-only reason with OPEN_DOOR_REASON_REQUIRED (422) before touching the DB', async () => {
    const withTenant = vi.fn();
    const service = new AccessService({ withTenant } as unknown as PrismaService);
    for (const reason of ['', '   ']) {
      await expect(service.triggerOpenDoor(ctx, 'reader-1', reason)).rejects.toMatchObject({
        code: 'OPEN_DOOR_REASON_REQUIRED',
        statusCode: 422,
      });
    }
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('creates the command and audits the trimmed reason', async () => {
    const auditCreate = vi.fn().mockResolvedValue({});
    const tx = {
      reader: { findFirst: vi.fn().mockResolvedValue({ id: 'reader-1', doorNo: 1 }) },
      gatewayCommand: { create: vi.fn().mockImplementation(({ data }) => Promise.resolve({ ...data })) },
      auditLog: { create: auditCreate },
    };
    const prisma = { withTenant: (_c: TenantContext, fn: (t: typeof tx) => unknown) => fn(tx) };
    const service = new AccessService(prisma as unknown as PrismaService);
    const cmd = (await service.triggerOpenDoor(ctx, 'reader-1', '  Residente sin credencial  ')) as unknown as {
      payload: { reason: string };
    };
    expect(cmd.payload.reason).toBe('Residente sin credencial');
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'READER_REMOTE_OPEN',
          after: expect.objectContaining({ reason: 'Residente sin credencial' }),
        }),
      }),
    );
  });
});

describe('WS3 helpers', () => {
  it('maskCredentialCode deja solo los ultimos 4 caracteres', async () => {
    const { maskCredentialCode } = await import('./access.service.js');
    expect(maskCredentialCode('4829103847')).toBe('******3847');
    expect(maskCredentialCode('1234')).toBe('****');
    expect(maskCredentialCode(null)).toBeNull();
  });

  it('revokeBackoffMs crece exponencialmente con tope de 15 min', async () => {
    const { revokeBackoffMs } = await import('./access.service.js');
    expect(revokeBackoffMs(1)).toBe(30_000);
    expect(revokeBackoffMs(2)).toBe(60_000);
    expect(revokeBackoffMs(3)).toBe(120_000);
    expect(revokeBackoffMs(20)).toBe(15 * 60_000);
  });

  it('naturalEventKey es determinista y distingue resultado y hora', async () => {
    const { naturalEventKey } = await import('./access.service.js');
    const base = { reader: 'r1', employeeNo: 'NX1', credentialCode: 'c', result: 'GRANTED', occurredAtMs: 1 };
    expect(naturalEventKey(base)).toBe(naturalEventKey({ ...base }));
    expect(naturalEventKey(base)).not.toBe(naturalEventKey({ ...base, result: 'DENIED' }));
    expect(naturalEventKey(base)).not.toBe(naturalEventKey({ ...base, occurredAtMs: 2 }));
  });

  it('G9: rechaza abrir un lector OFFLINE y a GUARD en lectores que no son de garita', async () => {
    const guardCtx = { ...ctx, role: 'GUARD' as const };
    const make = (reader: Record<string, unknown>) => {
      const tx = {
        reader: { findFirst: vi.fn().mockResolvedValue(reader) },
        gatewayCommand: { create: vi.fn() },
        auditLog: { create: vi.fn() },
      };
      const prisma = { withTenant: (_c: TenantContext, fn: (t: typeof tx) => unknown) => fn(tx) };
      return { tx, service: new AccessService(prisma as unknown as PrismaService) };
    };
    const offline = make({ id: 'r', doorNo: 1, status: 'OFFLINE', isGuardhouse: true });
    await expect(offline.service.triggerOpenDoor(ctx, 'r', 'motivo')).rejects.toMatchObject({
      code: 'READER_OFFLINE',
      statusCode: 409,
    });
    expect(offline.tx.gatewayCommand.create).not.toHaveBeenCalled();

    const notGate = make({ id: 'r', doorNo: 1, status: 'ONLINE', isGuardhouse: false });
    await expect(notGate.service.triggerOpenDoor(guardCtx, 'r', 'motivo')).rejects.toMatchObject({
      code: 'READER_NOT_ALLOWED',
      statusCode: 403,
    });
    expect(notGate.tx.gatewayCommand.create).not.toHaveBeenCalled();
  });
});
