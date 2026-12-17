/**
 * Configurable platform display name.
 * Defaults to "mouvAI" and can be overridden per deployment via PLATFORM_NAME.
 */
export function getPlatformName(): string {
  return process.env['PLATFORM_NAME']?.trim() || 'mouvAI';
}
