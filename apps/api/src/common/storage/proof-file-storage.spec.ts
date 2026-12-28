import { describe, expect, it, vi } from 'vitest';
import { createProofFileStorage, DbProofFileStorage } from './proof-file-storage.js';

describe('ProofFileStorage (WS7/O7)', () => {
  it('el driver por defecto es db y uno desconocido falla de forma explícita', () => {
    expect(createProofFileStorage(undefined)).toBeInstanceOf(DbProofFileStorage);
    expect(createProofFileStorage('DB')).toBeInstanceOf(DbProofFileStorage);
    expect(() => createProofFileStorage('s3')).toThrow(/PROOF_STORAGE_DRIVER/);
  });

  it('la implementación DB escribe, lee y lista tipos filtrando por tenant', async () => {
    const create = vi.fn().mockResolvedValue({});
    const findFirst = vi.fn().mockResolvedValue({ mimeType: 'image/png', content: new Uint8Array([1, 2]) });
    const findMany = vi.fn().mockResolvedValue([{ paymentProofId: 'p1', mimeType: 'image/png' }]);
    const tx = { paymentProofFile: { create, findFirst, findMany } } as never;
    const st = new DbProofFileStorage();
    await st.put(tx, { id: 'i', tenantId: 't', proofId: 'p1', mimeType: 'image/png', content: Buffer.from([1]) });
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ tenantId: 't', paymentProofId: 'p1' }) });
    expect((await st.get(tx, 't', 'p1'))!.content).toEqual(Buffer.from([1, 2]));
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: 't', paymentProofId: 'p1' } }));
    expect((await st.mimeTypes(tx, 't', ['p1'])).get('p1')).toBe('image/png');
    expect((await st.mimeTypes(tx, 't', [])).size).toBe(0);
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});
