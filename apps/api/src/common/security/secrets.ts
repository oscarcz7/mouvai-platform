/**
 * Resolución de secretos de firma. En producción son obligatorios (sin valores de respaldo
 * conocidos). En desarrollo/pruebas se usa un literal local para no exigir configuración.
 */
const INSECURE_DEFAULTS = new Set([
  'dev-mouvai-pass-signing-secret-change-me',
  'dev-document-download-secret',
  'cambiar-por-secreto-hmac-pases-qr',
  'cambiar-por-secreto-descarga-documentos',
  'cambiar-por-un-valor-largo-aleatorio',
]);

export const DEV_PASS_SIGNING_SECRET = 'dev-mouvai-pass-signing-secret-change-me';
export const DEV_DOCUMENT_DOWNLOAD_SECRET = 'dev-document-download-secret';

export function isProduction(): boolean {
  return process.env['NODE_ENV'] === 'production';
}

function resolveSecret(name: string, devFallback: string): string {
  const value = process.env[name];
  if (isProduction()) {
    if (!value || value.length < 16 || INSECURE_DEFAULTS.has(value)) {
      throw new Error(`${name} es obligatorio en producción (mínimo 16 caracteres y no puede ser un valor por defecto).`);
    }
    return value;
  }
  return value || devFallback;
}

export function getPassSigningSecret(): string {
  return resolveSecret('PASS_SIGNING_SECRET', DEV_PASS_SIGNING_SECRET);
}

export function getDocumentDownloadSecret(): string {
  return resolveSecret('DOCUMENT_DOWNLOAD_SECRET', DEV_DOCUMENT_DOWNLOAD_SECRET);
}

/**
 * WS7/O1: lista de problemas de configuración crítica (sin valores secretos). Pura y probable:
 * recibe el entorno explícitamente. Solo se exige en producción.
 */
export function collectSecretProblems(env: NodeJS.ProcessEnv): string[] {
  const problems: string[] = [];
  const strong = (name: string): void => {
    const v = env[name];
    if (!v || v.length < 16 || INSECURE_DEFAULTS.has(v)) {
      problems.push(`${name} es obligatorio (mínimo 16 caracteres y no puede ser un valor por defecto).`);
    }
  };
  strong('PASS_SIGNING_SECRET');
  strong('DOCUMENT_DOWNLOAD_SECRET');
  strong('JWT_SECRET');
  const key = env['FIELD_ENCRYPTION_KEY'];
  if (!key) problems.push('FIELD_ENCRYPTION_KEY es obligatorio (32 bytes en base64: openssl rand -base64 32).');
  else if (Buffer.from(key, 'base64').length !== 32) problems.push('FIELD_ENCRYPTION_KEY debe decodificar a 32 bytes (base64).');
  if (!env['DATABASE_URL']) problems.push('DATABASE_URL es obligatorio.');
  return problems;
}

/** Falla temprano al arrancar si falta algún secreto crítico en producción. */
export function assertRequiredSecrets(): void {
  if (!isProduction()) return;
  const problems = collectSecretProblems(process.env);
  if (problems.length > 0) {
    throw new Error(`Configuración de producción inválida:\n- ${problems.join('\n- ')}`);
  }
}
