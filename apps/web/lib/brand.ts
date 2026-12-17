/**
 * Configurable platform display name for the web dashboard.
 * Defaults to "mouvAI" and can be overridden via NEXT_PUBLIC_PLATFORM_NAME.
 */
export const PLATFORM_NAME = process.env['NEXT_PUBLIC_PLATFORM_NAME']?.trim() || 'mouvAI';

export const PLATFORM_SLUG =
  PLATFORM_NAME.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'mouvai';
