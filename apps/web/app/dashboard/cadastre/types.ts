import type { SelectOption } from '../../../components/habitat-ui';

export interface UnitTypeRow {
  id: string;
  code: string;
  name: string;
  bedrooms: number;
}

export interface UnitOccupancyRow {
  id: string;
  role: string;
  validFrom?: string;
  validTo?: string | null;
  person: {
    id: string;
    fullName: string;
    waPhone?: string;
  };
}

export interface UnitRow {
  id: string;
  number: string;
  floor: number;
  unitTypeId: string;
  areaSqm: number | null;
  bedrooms: number;
  monthlyFeeCents: number;
  /** Set by the API: true when the fee was entered manually. */
  monthlyFeeIsManual: boolean;
  /** Computed by the API: area × building rate (0 without area or rate). */
  autoMonthlyFeeCents: number;
  suspendedUntil?: string | null;
  isActive: boolean;
  unitType: { name: string };
  occupancies: UnitOccupancyRow[];
}

export interface PersonOccupancyRow {
  id: string;
  role: string;
  validFrom?: string;
  validTo?: string | null;
  unit: {
    id: string;
    number: string;
    floor: number;
  };
}

export interface PersonRow {
  id: string;
  fullName: string;
  nationalId: string;
  waPhone: string;
  email?: string | null;
  isActive: boolean;
  occupancies?: PersonOccupancyRow[];
}

export interface SettingsSnippet {
  monthlyFeePerSqmCents: number;
}

export interface FeePreviewResponse {
  areaSqm: number | null;
  feePerSqmCents: number;
  autoMonthlyFeeCents: number;
}

export interface CadastreImportPreview {
  total: number;
  validCount: number;
  errorCount: number;
  rows: Array<{ row: number; valid: boolean; errors: string[] }>;
}

export interface NewPersonDraft {
  fullName: string;
  nationalId: string;
  waPhone: string;
  email: string;
}

export interface QueuedOccupancyDraft {
  localId: string;
  mode: 'existing' | 'new';
  personId: string;
  personLabel: string;
  newPerson?: NewPersonDraft;
  role: string;
  validFrom: string;
  validTo: string;
}

export const OCCUPANCY_ROLE_OPTIONS: SelectOption[] = [
  {
    value: 'OWNER_RESIDENT',
    label: 'Propietario residente',
    description: 'Vive en la unidad · acceso completo a áreas comunales',
    keywords: 'dueño propietario residente vive',
  },
  {
    value: 'LONG_TERM_TENANT',
    label: 'Arrendatario fijo',
    description: 'Inquilino de largo plazo · acceso completo a áreas comunales',
    keywords: 'inquilino arrendatario renta larga',
  },
  {
    value: 'OWNER_LANDLORD',
    label: 'Propietario arrendador',
    description: 'Dueño que alquila su unidad a un inquilino fijo',
    keywords: 'dueño propietario arrendador alquila',
  },
  {
    value: 'AIRBNB_HOST',
    label: 'Anfitrión renta corta',
    description: 'Administra estadías cortas (Airbnb) en esta unidad',
    keywords: 'anfitrion host airbnb renta corta',
  },
  {
    value: 'AIRBNB_GUEST',
    label: 'Huésped renta corta',
    description: 'Estancia temporal · indica fecha de salida para cierre automático',
    keywords: 'huesped guest airbnb temporal turista',
  },
];

export function getRoleHelperNote(role: string): string | null {
  switch (role) {
    case 'LONG_TERM_TENANT':
      return 'Mientras exista un arrendatario fijo vigente, el propietario de la unidad queda automáticamente como arrendador según la política del edificio.';
    case 'AIRBNB_GUEST':
      return 'Recomendado indicar «Vigente hasta» (check-out) para revocar accesos QR y reservas al finalizar la estadía.';
    case 'OWNER_LANDLORD':
      return 'Ideal cuando el dueño no reside en la unidad y la tiene arrendada.';
    default:
      return null;
  }
}

export function formatShortDate(iso?: string | null): string {
  if (!iso) return 'Sin fecha fin';
  return iso.slice(0, 10);
}
