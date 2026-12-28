import { BadRequestException } from '@nestjs/common';
import {
  IsBoolean,
  IsIn,
  IsISO8601,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';

/** Any UUID version (ids are UUIDv7). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_MSG = 'Identificador inválido.';
const ISO_OPTS = { strict: true } as const;

export const DEPOSIT_MOVEMENT_TYPES = ['DEPOSIT', 'DEDUCTION', 'REFUND'] as const;
export type DepositMovementType = (typeof DEPOSIT_MOVEMENT_TYPES)[number];

export const PAYMENT_PROOF_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;
export type PaymentProofStatus = (typeof PAYMENT_PROOF_STATUSES)[number];

export const LEDGER_MANUAL_TYPES = [
  'MONTHLY_FEE',
  'CLEANING',
  'EXTRA_GUEST',
  'PARKING_OVERTIME',
  'DAMAGE',
  'PAYMENT',
  'ADJUSTMENT',
] as const;
export type LedgerManualType = (typeof LEDGER_MANUAL_TYPES)[number];

export class AddLedgerEntryDto {
  @Matches(UUID_RE, { message: ID_MSG })
  unitId!: string;

  @IsIn(LEDGER_MANUAL_TYPES)
  type!: LedgerManualType;

  @IsInt()
  amountCents!: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  description!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  reference?: string;

  @IsOptional()
  @IsISO8601(ISO_OPTS)
  dueDate?: string;
}

export class GenerateMonthlyFeesDto {
  /** YYYY-MM. Omitted = current month in the building's timezone. */
  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'billingMonth debe tener formato YYYY-MM.' })
  billingMonth?: string;

  /** Omitted = TenantSettings.monthlyFeeDueDay of the billing month at 23:59:59 (building timezone). */
  @IsOptional()
  @IsISO8601(ISO_OPTS)
  dueDate?: string;
}

export class RecordDepositMovementDto {
  @Matches(UUID_RE, { message: ID_MSG })
  unitId!: string;

  @IsIn(DEPOSIT_MOVEMENT_TYPES)
  type!: DepositMovementType;

  /** Always positive: the movement type decides the sign of the balance delta. */
  @IsInt()
  @Min(1)
  amountCents!: number;

  // Emptiness (after trim) is enforced by the service (REASON_REQUIRED).
  @IsString()
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  evidenceKey?: string;
}

export class SubmitPaymentProofDto {
  @Matches(UUID_RE, { message: ID_MSG })
  unitId!: string;

  @IsOptional()
  @Matches(UUID_RE, { message: ID_MSG })
  reservationId?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  fileKey!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  bank!: string;

  @IsInt()
  @Min(1)
  amountCents!: number;

  @IsISO8601(ISO_OPTS)
  transferDate!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  reference!: string;

  @IsOptional()
  @IsString()
  @MaxLength(8_500_000)
  fileBase64?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  fileMimeType?: string;

  /** Beneficiary account / name read from the proof (compared with the building's bank accounts). */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  recipientAccount?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  recipientName?: string;
}

export class ApprovePaymentProofDto {
  /** Explicit confirmation to approve a possible duplicate. */
  @IsOptional()
  @IsBoolean()
  confirmDuplicate?: boolean;

  /** SUPERADMIN justification to approve a proof they registered themselves. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  overrideReason?: string;
}

export class VoidMonthlyFeesDto {
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'billingMonth debe tener formato YYYY-MM.' })
  billingMonth!: string;

  // Length (after trim) is enforced by the service (VOID_REASON_REQUIRED).
  @IsString()
  @MaxLength(500)
  reason!: string;
}

export class RejectPaymentProofDto {
  // Emptiness (after trim) is enforced by the service (REJECTION_REASON_REQUIRED).
  @IsString()
  @MaxLength(500)
  reason!: string;
}

/** Validates the optional ?status= filter for payment proofs. */
export function parsePaymentProofStatus(raw: unknown): PaymentProofStatus | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string' || !(PAYMENT_PROOF_STATUSES as readonly string[]).includes(raw)) {
    throw new BadRequestException({
      code: 'INVALID_STATUS',
      message: `El parámetro status debe ser uno de: ${PAYMENT_PROOF_STATUSES.join(', ')}.`,
    });
  }
  return raw as PaymentProofStatus;
}
