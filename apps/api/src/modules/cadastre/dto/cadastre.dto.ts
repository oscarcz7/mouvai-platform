import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { type OccupancyRole } from '@mouvai/domain';
import { type ImportRowInput } from '../cadastre.service.js';

/** Any UUID version (platform ids are UUIDv7). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const OCCUPANCY_ROLES: OccupancyRole[] = [
  'OWNER_RESIDENT',
  'OWNER_LANDLORD',
  'LONG_TERM_TENANT',
  'AIRBNB_HOST',
  'AIRBNB_GUEST',
];

const MONTHLY_FEE_MODES = ['AUTO', 'MANUAL'] as const;

/** Optional, but when present must not be null (the service would crash or write invalid data on null). */
const IsOptionalNotNull = (): PropertyDecorator => ValidateIf((_o, v) => v !== undefined);

export class CreatePersonDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  fullName!: string;

  /** Min length (5) is enforced by the service (422). */
  @IsString()
  @MaxLength(30)
  nationalId!: string;

  /** Normalized/validated by `normalizeEcuadorPhone` in the service. */
  @IsString()
  @MaxLength(30)
  waPhone!: string;

  @IsOptionalNotNull()
  @IsEmail()
  @MaxLength(254)
  email?: string;

  @IsOptionalNotNull()
  @IsISO8601()
  consentAt?: string;
}

export class InitialOccupancyDto {
  @ValidateIf((o: InitialOccupancyDto) => o.newPerson === undefined || o.personId !== undefined)
  @Matches(UUID_RE, { message: 'personId debe ser un UUID' })
  personId?: string;

  @IsOptionalNotNull()
  @ValidateNested()
  @Type(() => CreatePersonDto)
  newPerson?: CreatePersonDto;

  @IsIn(OCCUPANCY_ROLES)
  role!: OccupancyRole;

  @IsISO8601()
  validFrom!: string;

  /** null/undefined = ocupación vigente sin fecha de fin. */
  @IsOptional()
  @IsISO8601()
  validTo?: string | null;
}

export class CreateUnitDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  number!: string;

  @IsInt()
  floor!: number;

  @Matches(UUID_RE, { message: 'unitTypeId debe ser un UUID' })
  unitTypeId!: string;

  /** null = sin metraje. */
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  areaSqm?: number | null;

  @IsOptionalNotNull()
  @IsInt()
  @Min(0)
  bedrooms?: number;

  @IsOptionalNotNull()
  @IsInt()
  @Min(0)
  monthlyFeeCents?: number;

  /** 'AUTO' = area × building rate (clears the manual flag); 'MANUAL' = use monthlyFeeCents. */
  @IsOptionalNotNull()
  @IsIn(MONTHLY_FEE_MODES)
  monthlyFeeMode?: 'AUTO' | 'MANUAL';

  /** Optional occupancies (with existing or new persons) created atomically with the unit. */
  @IsOptionalNotNull()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => InitialOccupancyDto)
  initialOccupancies?: InitialOccupancyDto[];
}

export class UpdateUnitDto {
  @IsOptionalNotNull()
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  number?: string;

  @IsOptionalNotNull()
  @IsInt()
  floor?: number;

  @IsOptionalNotNull()
  @Matches(UUID_RE, { message: 'unitTypeId debe ser un UUID' })
  unitTypeId?: string;

  /** null clears the area. */
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  areaSqm?: number | null;

  @IsOptionalNotNull()
  @IsInt()
  @Min(0)
  bedrooms?: number;

  @IsOptionalNotNull()
  @IsInt()
  @Min(0)
  monthlyFeeCents?: number;

  /** 'AUTO' = area × building rate (clears the manual flag); 'MANUAL' = use monthlyFeeCents. */
  @IsOptionalNotNull()
  @IsIn(MONTHLY_FEE_MODES)
  monthlyFeeMode?: 'AUTO' | 'MANUAL';

  @IsOptionalNotNull()
  @IsBoolean()
  isActive?: boolean;

  /** null lifts any active suspension. */
  @IsOptional()
  @IsISO8601()
  suspendedUntil?: string | null;
}

export class UpdatePersonDto {
  @IsOptionalNotNull()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  fullName?: string;

  @IsOptionalNotNull()
  @IsString()
  @MaxLength(30)
  nationalId?: string;

  @IsOptionalNotNull()
  @IsString()
  @MaxLength(30)
  waPhone?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  email?: string | null;

  @IsOptional()
  @IsISO8601()
  consentAt?: string | null;

  @IsOptionalNotNull()
  @IsBoolean()
  isActive?: boolean;
}

export class CreateOccupancyDto {
  @ValidateIf((o: CreateOccupancyDto) => o.newPerson === undefined || o.personId !== undefined)
  @Matches(UUID_RE, { message: 'personId debe ser un UUID' })
  personId?: string;

  @IsOptionalNotNull()
  @ValidateNested()
  @Type(() => CreatePersonDto)
  newPerson?: CreatePersonDto;

  @Matches(UUID_RE, { message: 'unitId debe ser un UUID' })
  unitId!: string;

  @IsIn(OCCUPANCY_ROLES)
  role!: OccupancyRole;

  @IsISO8601()
  validFrom!: string;

  /** null/undefined = ocupación vigente sin fecha de fin. */
  @IsOptional()
  @IsISO8601()
  validTo?: string | null;
}

export class UpdateOccupancyDto {
  @IsOptionalNotNull()
  @IsIn(OCCUPANCY_ROLES)
  role?: OccupancyRole;

  @IsOptionalNotNull()
  @IsISO8601()
  validFrom?: string;

  /** null clears the end date (open-ended occupancy). */
  @IsOptional()
  @IsISO8601()
  validTo?: string | null;
}

/**
 * One import row. Content errors (empty strings, unknown unit type, bad cédula/phone) are reported
 * per row by `previewImport`, so string fields only need to be strings here; structural fields the
 * service relies on without checking (floor, role, dates) are strictly validated.
 */
export class ImportRowDto implements ImportRowInput {
  @IsString()
  @MaxLength(20)
  unitNumber!: string;

  @IsInt()
  floor!: number;

  @IsString()
  @MaxLength(40)
  unitTypeCode!: string;

  @IsOptionalNotNull()
  @IsInt()
  @Min(0)
  monthlyFeeCents?: number;

  @IsString()
  @MaxLength(200)
  personFullName!: string;

  @IsString()
  @MaxLength(30)
  nationalId!: string;

  @IsString()
  @MaxLength(30)
  waPhone!: string;

  @IsOptionalNotNull()
  @IsString()
  @MaxLength(254)
  email?: string;

  @IsIn(OCCUPANCY_ROLES)
  role!: OccupancyRole;

  @IsISO8601()
  validFrom!: string;

  @IsOptional()
  @IsISO8601()
  validTo?: string;
}

export class ImportRowsDto {
  @IsArray()
  @ArrayMaxSize(5000)
  @ValidateNested({ each: true })
  @Type(() => ImportRowDto)
  rows!: ImportRowDto[];
}
