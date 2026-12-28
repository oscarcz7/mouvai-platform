/**
 * WS8/P5: crea (o completa) el edificio de demostración `demo` con datos de prueba y un usuario por rol.
 *   pnpm demo:seed [-- --code demo --reader-ip 192.168.10.113]
 * Las contraseñas se muestran UNA sola vez; el primer ingreso exige configurar 2FA.
 * No toca el edificio real (el código debe empezar por "demo").
 */
import { parseArgs } from 'node:util';
import { PrismaService } from '../common/prisma/prisma.service.js';
import { seedDemoTenant } from './demo-data.js';

async function main() {
  if (process.env['NODE_ENV'] === 'production') {
    throw new Error('demo:seed no se ejecuta con NODE_ENV=production.');
  }
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== '--'),
    options: { code: { type: 'string' }, 'reader-ip': { type: 'string' }, 'wa-phone-id': { type: 'string' } },
    strict: true,
  });
  const prisma = new PrismaService();
  await prisma.$connect();
  try {
    const r = await seedDemoTenant(prisma, {
      code: values.code ?? 'demo',
      ...(values['reader-ip'] ? { readerIp: values['reader-ip'] } : {}),
      ...(values['wa-phone-id'] ? { whatsappPhoneNumberId: values['wa-phone-id'] } : {}),
    });
    process.stdout.write(`Edificio demo "${r.code}" listo (${r.units.length} unidades, ${r.persons.length} residentes).\n`);
    for (const s of r.staff) {
      process.stdout.write(
        s.created
          ? `  ${s.role}: ${s.email} · contraseña (solo se muestra ahora): ${s.password}\n`
          : `  ${s.role}: ${s.email} (ya existía)\n`,
      );
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
