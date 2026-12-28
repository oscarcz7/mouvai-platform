/**
 * Límite de tamaño de cuerpo por ruta. El parser JSON global admite hasta 16 MB (cargas de archivos
 * en base64); este middleware, registrado antes del parser, rechaza con 413 cualquier otra ruta
 * cuyo Content-Length supere el límite pequeño por defecto.
 */
interface Req {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
}
interface Res {
  status(code: number): Res;
  json(body: unknown): void;
}

export const DEFAULT_BODY_LIMIT_BYTES = 256 * 1024;

/** Rutas que reciben archivos en base64 y pueden llegar hasta el límite del parser (16 MB). */
export const UPLOAD_ROUTES: RegExp[] = [
  /^\/documents\/?$/,
  /^\/documents\/[^/]+\/replace\/?$/,
  /^\/billing\/payment-proofs\/?$/,
];

export function bodyLimitMiddleware(
  smallLimit: number = DEFAULT_BODY_LIMIT_BYTES,
  uploadRoutes: RegExp[] = UPLOAD_ROUTES,
) {
  return (req: Req, res: Res, next: () => void): void => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    if (uploadRoutes.some((r) => r.test(req.path))) return next();
    const raw = req.headers['content-length'];
    const len = Number(Array.isArray(raw) ? raw[0] : raw);
    const chunked = String(req.headers['transfer-encoding'] ?? '').toLowerCase().includes('chunked');
    if ((Number.isFinite(len) && len > smallLimit) || (chunked && !Number.isFinite(len))) {
      res.status(413).json({
        code: 'PAYLOAD_TOO_LARGE',
        message: 'El contenido enviado es demasiado grande para esta operación.',
      });
      return;
    }
    next();
  };
}
