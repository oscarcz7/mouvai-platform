import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ExtractDraftDto {
  /** Optional list of TenantDocument IDs; when omitted, uses all READY documents of the building. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @Matches(UUID_RE, { each: true, message: 'documentIds debe contener UUIDs válidos.' })
  documentIds?: string[];

  /** Optional direct text snippet when testing extraction without uploading a file first. */
  @IsOptional()
  @IsString()
  @MaxLength(150_000)
  rawText?: string;
}

export class UpdateDraftDto {
  @IsOptional()
  @IsObject()
  extractedConfig?: Record<string, unknown>;

  @IsOptional()
  @IsArray()
  missingDecisions?: Array<Record<string, unknown>>;

  @IsOptional()
  @IsIn(['READY_FOR_REVIEW', 'DISCARDED'])
  status?: 'READY_FOR_REVIEW' | 'DISCARDED';
}
