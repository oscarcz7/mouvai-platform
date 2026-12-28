/**
 * WS8/P1: prueba de humo extremo a extremo, 100 % local.
 *
 *   pnpm smoke:e2e [-- --keep] [-- --verbose]
 *
 * Qué hace: usa el Postgres local (DATABASE_URL / DATABASE_MIGRATION_URL del entorno o de .env),
 * crea un edificio aislado `smoke-xxxxxx`, arranca la API real y el gateway real en modo `fake`
 * (con un archivo de escaneos simulados), y recorre por HTTP: login + 2FA, reserva, comprobante,
 * aprobación, credencial, QR, pull/ack, eventos del lector, apertura de puerta, revocación, visita
 * (check-in/out) y WhatsApp simulado. Al final borra lo que creó (salvo --keep).
 * No llama a servicios externos: sin ANTHROPIC_API_KEY ni WA_ACCESS_TOKEN en la API hija.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes, createHmac } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';

const HERE = dirname(fileURLToPath(import.meta.url));
const API_DIR = resolve(HERE, '../..');
const REPO = resolve(API_DIR, '../..');
const GATEWAY_DIR = resolve(REPO, 'apps/gateway');

const args = new Set(process.argv.slice(2));
const KEEP = args.has('--keep');
const VERBOSE = args.has('--verbose');

function readDotEnv(keys: string[]): Record<string, string> {
  const file = join(REPO, '.env');
  const out: Record<string, string> = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m && keys.includes(m[1]!)) out[m[1]!] = m[2]!.replace(/^"(.*)"$/, '$1');
  }
  return out;
}

const dbEnv = readDotEnv(['DATABASE_URL', 'DATABASE_MIGRATION_URL']);
const DATABASE_URL_RAW = process.env['DATABASE_URL'] ?? dbEnv['DATABASE_URL'];
const OWNER_URL_RAW = process.env['DATABASE_MIGRATION_URL'] ?? dbEnv['DATABASE_MIGRATION_URL'];
if (!DATABASE_URL_RAW || !OWNER_URL_RAW) {
  console.error('Faltan DATABASE_URL y DATABASE_MIGRATION_URL (entorno o .env). Levanta Postgres: docker compose up -d');
  process.exit(2);
}
const DATABASE_URL: string = DATABASE_URL_RAW;
const OWNER_URL: string = OWNER_URL_RAW;
const LOCAL_DB = /@(localhost|127\.0\.0\.1)[:/]/;
if (!LOCAL_DB.test(DATABASE_URL) || !LOCAL_DB.test(OWNER_URL)) {
  console.error('Por seguridad el smoke solo corre contra un Postgres local (localhost). Abortado.');
  process.exit(2);
}

// Secretos efímeros de esta corrida (la API hija y este proceso comparten los que necesitan).
const SECRETS = {
  JWT_SECRET: randomBytes(32).toString('hex'),
  FIELD_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  PASS_SIGNING_SECRET: randomBytes(32).toString('hex'),
  DOCUMENT_DOWNLOAD_SECRET: randomBytes(32).toString('hex'),
  WA_APP_SECRET: randomBytes(16).toString('hex'),
  WA_VERIFY_TOKEN: randomBytes(8).toString('hex'),
};
process.env['DATABASE_URL'] = DATABASE_URL;
process.env['FIELD_ENCRYPTION_KEY'] = SECRETS.FIELD_ENCRYPTION_KEY;
process.env['JWT_SECRET'] = SECRETS.JWT_SECRET;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => res(port));
    });
    s.on('error', rej);
  });
}

async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 30_000, everyMs = 500): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(everyMs);
  }
  throw new Error(`Tiempo agotado esperando: ${what}${last ? ` (${String(last)})` : ''}`);
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Aserción fallida: ${msg}`);
}

interface Res {
  status: number;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  headers: Headers;
}

const logs: string[] = [];
const children: ChildProcess[] = [];

function spawnLogged(label: string, cmd: string, argv: string[], cwd: string, env: Record<string, string>): ChildProcess {
  const child = spawn(cmd, argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const onData = (buf: Buffer) => {
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      if (!VERBOSE && /"(RouterExplorer|RoutesResolver|InstanceLoader)"|no decorator metadata/.test(line)) continue;
      logs.push(`[${label}] ${line}`);
      if (logs.length > 400) logs.shift();
      if (VERBOSE) console.log(`[${label}] ${line}`);
    }
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  children.push(child);
  return child;
}

function stop(child: ChildProcess | undefined): void {
  if (child && child.exitCode === null) child.kill('SIGTERM');
}

async function main(): Promise<number> {
  const results: Array<{ name: string; ok: boolean; ms: number; error?: string }> = [];
  let apiProc: ChildProcess | undefined;
  let gwProc: ChildProcess | undefined;
  const tmp = mkdtempSync(join(tmpdir(), 'mouvai-smoke-'));
  const suffix = randomBytes(3).toString('hex');
  const code = `smoke-${suffix}`;
  const waPhoneId = `smoke${suffix}${Date.now()}`;
  const readerIp = '10.77.0.11';
  const scanFile = join(tmp, 'scans.jsonl');
  writeFileSync(scanFile, '');
  const owner = new PrismaClient({ datasourceUrl: OWNER_URL });
  let tenantId = '';

  const step = async (name: string, fn: () => Promise<void>) => {
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, ok: true, ms: Date.now() - t0 });
      console.log(`  OK   ${name} (${Date.now() - t0} ms)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ name, ok: false, ms: Date.now() - t0, error: msg });
      console.log(`  FALLA ${name}\n        ${msg}`);
      throw err;
    }
  };

  try {
    console.log(`Smoke e2e mouvAI · edificio de prueba ${code}`);
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;

    // ---------- API ----------
    const apiEnv: Record<string, string> = {
      PATH: process.env['PATH'] ?? '',
      HOME: process.env['HOME'] ?? '',
      NODE_ENV: 'development',
      DATABASE_URL,
      ...SECRETS,
      API_PORT: String(port),
      PORT: String(port),
      WA_DEBOUNCE_SECONDS: '0',
      RATE_LIMIT_STORE: 'memory',
      PUBLIC_WEB_URL: 'http://localhost:3000',
      WEB_URL: 'http://localhost:3000',
      MAIL_DRIVER: 'console',
      STORAGE_DRIVER: 'local',
      // Sin ANTHROPIC_API_KEY ni WA_ACCESS_TOKEN: ninguna llamada externa.
    };
    if (!args.has('--no-build')) {
      // Se ejecuta el JS compilado (con metadatos de decoradores): igual que en producción.
      console.log('  Compilando la API (tsc)...');
      await new Promise<void>((res, rej) => {
        const b = spawn(join(API_DIR, 'node_modules/.bin/tsc'), ['-p', 'tsconfig.json'], { cwd: API_DIR, stdio: 'inherit' });
        b.on('exit', (c) => (c === 0 ? res() : rej(new Error(`tsc terminó con código ${c}`))));
      });
    }
    apiProc = spawnLogged('api', process.execPath, ['dist/main.js'], API_DIR, apiEnv);

    const call = async (
      method: string,
      path: string,
      o: { token?: string; tenant?: string; body?: unknown; headers?: Record<string, string>; raw?: string } = {},
    ): Promise<Res> => {
      const headers: Record<string, string> = { ...(o.headers ?? {}) };
      if (o.token) headers['authorization'] = `Bearer ${o.token}`;
      if (o.tenant) headers['x-tenant-id'] = o.tenant;
      let body: string | undefined;
      if (o.raw !== undefined) body = o.raw;
      else if (o.body !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(o.body);
      }
      const res = await fetch(`${base}${path}`, { method, headers, body });
      const text = await res.text();
      let json: unknown = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = text;
      }
      return { status: res.status, json, headers: res.headers };
    };

    await step('API arranca y /health responde', async () => {
      await until('API /health', async () => {
        if (apiProc!.exitCode !== null) throw new Error(`la API terminó (código ${apiProc!.exitCode})`);
        const r = await fetch(`${base}/health`).catch(() => null);
        return r?.ok;
      }, 60_000);
    });

    // ---------- Datos demo (P5) ----------
    const { PrismaService } = await import('../common/prisma/prisma.service.js');
    const { seedDemoTenant } = await import('./demo-data.js');
    const { TotpService } = await import('../modules/auth/crypto/totp.service.js');
    const totp = new TotpService();
    const prismaApp = new PrismaService();
    await prismaApp.$connect();
    const password = `Smoke-${randomBytes(9).toString('base64url')}`;
    let demo: Awaited<ReturnType<typeof seedDemoTenant>>;
    await step('Seed del edificio de prueba (unidades, residentes, usuarios, lector)', async () => {
      demo = await seedDemoTenant(prismaApp, {
        code,
        name: `Smoke ${suffix}`,
        whatsappPhoneNumberId: waPhoneId,
        emailDomain: `${code}.mouvai.test`,
        password,
        readerIp,
        shortNoticeAdvanceMinutes: 5,
      });
      tenantId = demo.tenantId;
      assert(demo.units.length === 2 && demo.persons.length === 2 && demo.readerId, 'seed incompleto');
    });
    await prismaApp.$disconnect();
    const lounge = demo!.amenityIds['LOUNGE']!;
    const unitA = demo!.units.find((u) => u.number === 'D101')!;
    const personA = demo!.persons.find((p) => p.unitNumber === 'D101')!;
    const emailOf = (role: string) => `${role.toLowerCase()}@${code}.mouvai.test`;

    // ---------- Login + 2FA ----------
    const tokens: Record<string, string> = {};
    const totpSecrets: Record<string, string> = {};
    await step('Login rechazado con contraseña incorrecta (401)', async () => {
      const r = await call('POST', '/auth/login', { body: { email: emailOf('ADMIN'), password: 'incorrecta-1234' } });
      assert(r.status === 401, `status ${r.status}`);
    });
    for (const role of ['ADMIN', 'ACCOUNTANT', 'GUARD']) {
      await step(`${role}: login -> configurar 2FA -> confirmar -> sesión`, async () => {
        const l = await call('POST', '/auth/login', { body: { email: emailOf(role), password } });
        assert(l.status === 200 && l.json.requires2faSetup && l.json.setupToken, `login ${l.status}`);
        const s = await call('POST', '/auth/2fa/setup', { token: l.json.setupToken });
        assert(s.status < 300 && s.json.secret, `setup ${s.status}`);
        totpSecrets[role] = s.json.secret;
        const c = await call('POST', '/auth/2fa/confirm', {
          token: l.json.setupToken,
          body: { code: totp.generateCode(s.json.secret) },
        });
        assert(c.status === 200 && c.json.accessToken && c.json.recoveryCodes?.length > 0, `confirm ${c.status}`);
        tokens[role] = c.json.accessToken;
        const me = await call('GET', '/auth/me', { token: tokens[role]! });
        assert(me.status === 200 && me.json.role === role, 'auth/me');
      });
    }
    await step('Login con 2FA: sin código -> 401 TOTP_REQUIRED; con código del paso siguiente -> 200', async () => {
      const r1 = await call('POST', '/auth/login', { body: { email: emailOf('ADMIN'), password } });
      assert(r1.status === 401 && r1.json.code === 'TOTP_REQUIRED', `sin código ${r1.status}`);
      // El paso actual ya se consumió al confirmar (anti-replay): se usa el siguiente.
      const next = totp.generateCode(totpSecrets['ADMIN']!, Date.now() + 30_000);
      const r2 = await call('POST', '/auth/login', {
        body: { email: emailOf('ADMIN'), password, totpCode: next },
      });
      assert(r2.status === 200 && r2.json.accessToken, `con código ${r2.status}`);
      const setCookie = r2.headers.get('set-cookie') ?? '';
      assert(/mouvai_refresh=/.test(setCookie), 'falta cookie de refresh');
      const refresh = await call('POST', '/auth/refresh', { headers: { cookie: setCookie.split(';')[0]! } });
      assert(refresh.status === 200 && refresh.json.accessToken, `refresh ${refresh.status}`);
      tokens['ADMIN'] = refresh.json.accessToken;
    });
    await step('Aislamiento: sin token 401, otro edificio 403, rol insuficiente 403', async () => {
      assert((await call('GET', '/visits', { tenant: tenantId })).status === 401, 'sin token');
      const other = '01936b2e-1234-7abc-8def-0123456789ab';
      assert((await call('GET', '/visits', { token: tokens['GUARD']!, tenant: other })).status === 403, 'otro edificio');
      const r = await call('GET', '/billing/payment-proofs', { token: tokens['GUARD']!, tenant: tenantId });
      assert(r.status === 403, `GUARD en billing ${r.status}`);
    });

    const A = (role: string) => ({ token: tokens[role]!, tenant: tenantId });

    // ---------- Gateway con fake-device ----------
    let gatewayToken = '';
    await step('Token del gateway (rotar) y arranque del gateway fake', async () => {
      const r = await call('POST', '/access/gateway/token/rotate', A('ADMIN'));
      assert(r.status === 200 && typeof r.json.token === 'string', `rotate ${r.status} ${JSON.stringify(r.json).slice(0, 120)}`);
      gatewayToken = r.json.token;
      const readersFile = join(tmp, 'readers.json');
      writeFileSync(readersFile, JSON.stringify([{ code: 'READER_DEMO', ip: readerIp, port: 80, protocol: 'http' }]));
      gwProc = spawnLogged('gateway', join(GATEWAY_DIR, 'node_modules/.bin/tsx'), ['src/index.ts'], GATEWAY_DIR, {
        PATH: process.env['PATH'] ?? '',
        HOME: process.env['HOME'] ?? '',
        GATEWAY_API_URL: base,
        GATEWAY_API_TOKEN: gatewayToken,
        GATEWAY_MODE: 'fake',
        GATEWAY_READERS_FILE: readersFile,
        GATEWAY_ALLOW_REMOTE_OPEN: 'true',
        GATEWAY_POLL_MS: '500',
        GATEWAY_HEARTBEAT_MS: '5000',
        GATEWAY_EVENTS_POLL_MS: '1000',
        GATEWAY_STATE_FILE: join(tmp, 'gateway-state.json'),
        GATEWAY_FAKE_SCAN_FILE: scanFile,
      });
      const bad = await call('GET', '/access/gateway/commands', { headers: { 'x-gateway-token': 'ngw_token-falso' } });
      assert(bad.status === 401 || bad.status === 403, `token falso ${bad.status}`);
    });
    await step('El gateway reporta heartbeat y el lector pasa a ONLINE', async () => {
      await until('lector ONLINE', async () => {
        const r = await call('GET', '/access/readers', A('ADMIN'));
        return Array.isArray(r.json) && r.json.some((x: { code: string; status: string }) => x.code === 'READER_DEMO' && x.status === 'ONLINE');
      }, 40_000);
    });

    // ---------- Reserva -> comprobante -> aprobación -> credencial ----------
    let reservationId = '';
    let totalCents = 0;
    await step('Reserva (ADMIN) queda PENDING_PAYMENT con total en centavos', async () => {
      const startsAt = new Date(Math.ceil((Date.now() + 8 * 60_000) / 60_000) * 60_000);
      const endsAt = new Date(startsAt.getTime() + 20 * 60_000);
      const localDay = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });
      if (localDay(startsAt) !== localDay(endsAt)) {
        throw new Error('La reserva de prueba cruzaría la medianoche (hora de Guayaquil). Vuelve a ejecutar el smoke después de las 00:00 (hora de Guayaquil; funciona de 00:00 a ~23:30).');
      }
      const r = await call('POST', '/reservations', {
        ...A('ADMIN'),
        body: {
          unitId: unitA.id,
          personId: personA.id,
          amenityIds: [lounge],
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
          declaredAttendees: 4,
        },
      });
      assert(r.status === 201 || r.status === 200, `crear reserva ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
      reservationId = r.json.id ?? r.json.reservation?.id;
      const status = r.json.status ?? r.json.reservation?.status;
      totalCents = r.json.totalCents ?? r.json.reservation?.totalCents;
      assert(reservationId, 'sin id de reserva');
      assert(status === 'PENDING_PAYMENT', `estado ${status}`);
      assert(Number.isInteger(totalCents) && totalCents > 0, `total ${totalCents}`);
    });
    let proofId = '';
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
    await step('Comprobante: archivo falso rechazado; PNG válido aceptado', async () => {
      const common = {
        unitId: unitA.id,
        reservationId,
        fileKey: 'smoke/comprobante.png',
        bank: 'Banco Demo',
        amountCents: totalCents,
        transferDate: new Date().toISOString(),
        reference: `SMK${suffix}${Date.now() % 100000}`,
        fileMimeType: 'image/png',
      };
      const bad = await call('POST', '/billing/payment-proofs', {
        ...A('ADMIN'),
        body: { ...common, fileBase64: Buffer.from('<html>no soy imagen</html>').toString('base64') },
      });
      assert(bad.status === 422 || bad.status === 400, `archivo falso ${bad.status}`);
      const ok = await call('POST', '/billing/payment-proofs', {
        ...A('ADMIN'),
        body: { ...common, fileBase64: png.toString('base64') },
      });
      assert(ok.status === 201 || ok.status === 200, `subir ${ok.status} ${JSON.stringify(ok.json).slice(0, 300)}`);
      proofId = ok.json.proof?.id ?? ok.json.id;
      assert(proofId, 'sin id de comprobante');
      const list = await call('GET', '/billing/payment-proofs?status=PENDING', A('ACCOUNTANT'));
      assert(list.status === 200 && JSON.stringify(list.json).includes(proofId), 'no aparece en pendientes');
    });
    await step('Segregación: ADMIN no aprueba (403); ACCOUNTANT aprueba -> reserva CONFIRMED', async () => {
      const denied = await call('POST', `/billing/payment-proofs/${proofId}/approve`, { ...A('ADMIN'), body: {} });
      assert(denied.status === 403, `ADMIN aprobó/otro ${denied.status}`);
      const ok = await call('POST', `/billing/payment-proofs/${proofId}/approve`, { ...A('ACCOUNTANT'), body: {} });
      assert(ok.status === 200, `aprobar ${ok.status} ${JSON.stringify(ok.json).slice(0, 300)}`);
      const list = await call('GET', '/reservations', A('ADMIN'));
      const arr = Array.isArray(list.json) ? list.json : (list.json.items ?? []);
      const res = arr.find((x: { id: string }) => x.id === reservationId);
      assert(res?.status === 'CONFIRMED', `estado tras aprobar: ${res?.status}`);
      const again = await call('POST', `/billing/payment-proofs/${proofId}/approve`, { ...A('ACCOUNTANT'), body: {} });
      assert(again.status === 409, `doble aprobación ${again.status}`);
    });
    let credentialCode = '';
    let passToken = '';
    await step('Ticket QR: ADMIN ve el código; GUARD no ve QR ni código completo', async () => {
      const t = await call('GET', `/access/reservations/${reservationId}/ticket`, A('ADMIN'));
      assert(t.status === 200 && t.json.credential?.code && t.json.qrDataUrl?.startsWith('data:image/png'), `ticket ${t.status}`);
      credentialCode = t.json.credential.code;
      passToken = t.json.passToken;
      const g = await call('GET', `/access/reservations/${reservationId}/ticket`, A('GUARD'));
      assert(g.status === 200, `ticket guard ${g.status}`);
      assert(!g.json.qrDataUrl && !g.json.passToken, 'GUARD recibió QR/pase');
      assert(!JSON.stringify(g.json).includes(credentialCode), 'GUARD recibió el código completo');
    });
    await step('El gateway hace pull del UPSERT y la credencial queda LOADED en el lector', async () => {
      await until('credencial LOADED', async () => {
        const t = await call('GET', `/access/reservations/${reservationId}/ticket`, A('ADMIN'));
        return t.json?.credential?.syncStatus === 'LOADED';
      }, 30_000);
    });
    await step('Pase público firmado: válido con QR; token manipulado rechazado', async () => {
      const ok = await call('GET', `/access/passes/${encodeURIComponent(passToken)}`);
      assert(ok.status === 200, `pase ${ok.status}`);
      const bad = await call('GET', `/access/passes/${encodeURIComponent(passToken.slice(0, -3) + 'xyz')}`);
      assert(bad.status >= 400 && bad.status < 500, `token manipulado ${bad.status}`);
    });
    await step('Garita verifica el QR de la reserva (válido) y rechaza uno inexistente', async () => {
      const v = await call('POST', '/access/verify', { ...A('GUARD'), body: { code: credentialCode } });
      assert(v.status === 200 && v.json.valid === true, `verify ${v.status} ${JSON.stringify(v.json).slice(0, 200)}`);
      const n = await call('POST', '/access/verify', { ...A('GUARD'), body: { code: '0000000000' } });
      assert(n.status === 200 && n.json.valid === false, 'código inexistente aceptado');
    });

    // ---------- Eventos del lector ----------
    await step('Escaneos simulados en el lector llegan a la API (GRANTED y DENIED) sin duplicarse', async () => {
      const at = new Date().toISOString();
      appendFileSync(scanFile, JSON.stringify({ reader: 'READER_DEMO', result: 'GRANTED', credentialCode, at }) + '\n');
      appendFileSync(scanFile, JSON.stringify({ reader: 'READER_DEMO', result: 'DENIED', credentialCode: '9999999999', at }) + '\n');
      const find = async () => {
        const r = await call('GET', '/access/events?limit=100', A('ADMIN'));
        const evs: Array<{ result: string; rawPayload?: { source?: string } }> = Array.isArray(r.json) ? r.json : (r.json.items ?? []);
        return evs.filter((e) => e.rawPayload?.source === 'fake-scan-file');
      };
      const evs = await until('eventos del lector', async () => {
        const e = await find();
        return e.length >= 2 ? e : null;
      }, 30_000, 1000);
      assert(evs.some((e) => e.result === 'GRANTED') && evs.some((e) => e.result === 'DENIED'), 'faltan GRANTED/DENIED');
      await sleep(3500); // el gateway relee con solapamiento de cursor: la API no debe duplicar
      assert((await find()).length === 2, 'eventos duplicados');
      const g = await call('GET', '/access/events?limit=100', A('GUARD'));
      assert(g.status === 200 && !JSON.stringify(g.json).includes(credentialCode), 'GUARD ve el código completo en eventos');
    });

    // ---------- Apertura de puerta ----------
    await step('Apertura remota (GUARD): comando ejecutado por el gateway y resultado visible', async () => {
      const r = await call('POST', `/access/readers/${demo.readerId}/open`, { ...A('GUARD'), body: { reason: 'Prueba de humo' } });
      assert(r.status === 200 && r.json.id, `abrir ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
      const done = await until('OPEN_DOOR resuelto', async () => {
        const s = await call('GET', `/access/commands/${r.json.id}`, A('GUARD'));
        return ['ACKED', 'FAILED', 'EXPIRED'].includes(s.json?.status) ? s.json : null;
      }, 20_000);
      assert(done.status === 'ACKED', `estado final ${done.status} ${done.lastError ?? ''}`);
    });

    // ---------- Revocación ----------
    await step('Cancelar la reserva encola REVOKE y el gateway lo ejecuta (credencial REVOKED)', async () => {
      const c = await call('POST', `/reservations/${reservationId}/cancel`, {
        ...A('ADMIN'),
        body: { reason: 'Cierre de la prueba de humo', waiveFee: true, waiveReason: 'Prueba' },
      });
      assert(c.status === 200, `cancelar ${c.status} ${JSON.stringify(c.json).slice(0, 300)}`);
      await until('REVOKE ejecutado', async () => {
        const r = await call('GET', '/access/commands?limit=100', A('ADMIN'));
        const cmds: Array<{ type: string; status: string }> = Array.isArray(r.json) ? r.json : (r.json.items ?? []);
        return cmds.some((x) => x.type === 'REVOKE_CREDENTIAL' && x.status === 'ACKED');
      }, 30_000);
      const cred = await owner.$queryRaw<Array<{ sync_status: string }>>`SELECT sync_status::text FROM credentials WHERE tenant_id = ${tenantId}::uuid`;
      assert(cred.length > 0 && cred.every((x) => x.sync_status === 'REVOKED'), `credenciales: ${JSON.stringify(cred)}`);
    });

    // ---------- Visitas ----------
    await step('Visita: registro, pase público con PII, check-in, check-out', async () => {
      const reg = await call('POST', '/visits', {
        ...A('GUARD'),
        body: {
          hostUnitId: unitA.id,
          visitorName: 'Visitante Smoke',
          nationalId: '1710009988',
          plate: 'SMK-1234',
          needsParking: true,
          expectedAt: new Date().toISOString(),
        },
      });
      assert(reg.status === 201 || reg.status === 200, `registrar ${reg.status} ${JSON.stringify(reg.json).slice(0, 200)}`);
      const visitId = reg.json.id;
      const vt = reg.json.passToken;
      assert(visitId && vt, 'sin id/token de visita');
      const pub = await call('GET', `/visits/passes/${encodeURIComponent(vt)}`);
      assert(pub.status === 200 && !JSON.stringify(pub.json).includes('1710009988'), 'pase público expone la cédula completa');
      const ci = await call('POST', `/visits/${visitId}/check-in`, { ...A('GUARD'), body: {} });
      assert(ci.status === 200, `check-in ${ci.status} ${JSON.stringify(ci.json).slice(0, 200)}`);
      const open = await call('GET', '/visits/open', A('GUARD'));
      assert(open.status === 200 && JSON.stringify(open.json).includes(visitId), 'visita no aparece abierta');
      const co = await call('POST', `/visits/${visitId}/check-out`, { ...A('GUARD'), body: {} });
      assert(co.status === 200, `check-out ${co.status} ${JSON.stringify(co.json).slice(0, 200)}`);
      const again = await call('POST', `/visits/${visitId}/check-in`, { ...A('GUARD'), body: {} });
      assert(again.status >= 400, 'check-in sobre visita cerrada aceptado');
    });

    // ---------- WhatsApp simulado ----------
    await step('WhatsApp: verificación del webhook, firma inválida 401, mensaje firmado guardado una sola vez', async () => {
      const v = await call('GET', `/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${SECRETS.WA_VERIFY_TOKEN}&hub.challenge=abc123`);
      assert(v.status === 200 && v.json === 'abc123', `verify ${v.status}`);
      const badV = await call('GET', '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=otro&hub.challenge=x');
      assert(badV.status === 403, `verify malo ${badV.status}`);
      const wamid = `wamid.SMOKE${suffix}${Date.now()}`;
      const payload = JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [{ changes: [{ value: {
          metadata: { phone_number_id: waPhoneId },
          messages: [{ id: wamid, from: personA.waPhone.replace(/\D/g, ''), type: 'text', timestamp: String(Math.floor(Date.now() / 1000)), text: { body: 'Hola, ¿cuál es el horario del lounge?' } }],
        } }] }],
      });
      const unsigned = await call('POST', '/webhooks/whatsapp', { raw: payload, headers: { 'content-type': 'application/json' } });
      assert(unsigned.status === 401, `sin firma ${unsigned.status}`);
      const sig = 'sha256=' + createHmac('sha256', SECRETS.WA_APP_SECRET).update(payload).digest('hex');
      const headers = { 'content-type': 'application/json', 'x-hub-signature-256': sig };
      assert((await call('POST', '/webhooks/whatsapp', { raw: payload, headers })).status === 200, 'firmado no devolvió 200');
      assert((await call('POST', '/webhooks/whatsapp', { raw: payload, headers })).status === 200, 'reintento no devolvió 200');
      const rows = await owner.$queryRaw<Array<{ n: bigint }>>`SELECT count(*)::bigint AS n FROM wa_messages WHERE tenant_id = ${tenantId}::uuid AND wa_message_id = ${wamid} AND direction = 'INBOUND'`;
      assert(Number(rows[0]!.n) === 1, `mensajes guardados: ${rows[0]!.n}`);
    });
  } catch (err) {
    // el detalle de un paso fallido ya se imprimió en step(); aquí se cubren los errores fuera de pasos
    if (!results.some((r) => !r.ok)) {
      results.push({ name: 'preparación', ok: false, ms: 0, error: err instanceof Error ? err.message : String(err) });
      console.log(`  FALLA preparación: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ---------- Limpieza ----------
  try {
    stop(gwProc);
    stop(apiProc);
    await sleep(800);
    if (!KEEP && tenantId) {
      await owner.$executeRaw`DELETE FROM staff_users WHERE email LIKE ${`%@${code}.mouvai.test`}`;
      await owner.tenant.delete({ where: { id: tenantId } });
      console.log('  Limpieza: edificio de prueba y usuarios eliminados.');
    } else if (KEEP) {
      console.log(`  --keep: se conserva el edificio ${code} (usuarios *@${code}.mouvai.test).`);
    }
  } catch (err) {
    console.log(`  Aviso de limpieza: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await owner.$disconnect();
    for (const c of children) stop(c);
    rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nResultado: ${results.length - failed.length}/${results.length} pasos OK`);
  if (failed.length > 0) {
    console.log('\nÚltimas líneas de log (api/gateway):');
    for (const l of logs.slice(-40)) console.log(`  ${l.slice(0, 300)}`);
    return 1;
  }
  console.log('SMOKE E2E: TODO OK');
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    for (const c of children) stop(c);
    process.exit(1);
  },
);
