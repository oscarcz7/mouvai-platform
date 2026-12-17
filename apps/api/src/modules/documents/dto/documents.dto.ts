import { IsBoolean, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export const DOCUMENT_CATEGORIES = ['MANUAL', 'BYLAWS', 'TARIFF', 'CIRCULAR', 'OTHER'] as const;
export type DocumentCategoryValue = (typeof DOCUMENT_CATEGORIES)[number];

export class UploadDocumentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  title!: string;

  @IsOptional()
  @IsIn(DOCUMENT_CATEGORIES)
  category?: DocumentCategoryValue;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  fileName!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  mimeType!: string;

  /** Base64-encoded file bytes (max ~10 MB raw). */
  @IsString()
  @IsNotEmpty()
  @MaxLength(14_000_000)
  contentBase64!: string;

  @IsOptional()
  @IsBoolean()
  enabledForBot?: boolean;

  /** Optional pre-extracted/corrected text (useful when uploading scanned PDFs manually). */
  @IsOptional()
  @IsString()
  @MaxLength(300_000)
  textOverride?: string;
}

export class ReplaceDocumentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  fileName!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  mimeType!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(14_000_000)
  contentBase64!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300_000)
  textOverride?: string;
}

export class UpdateDocumentDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  title?: string;

  @IsOptional()
  @IsIn(DOCUMENT_CATEGORIES)
  category?: DocumentCategoryValue;

  @IsOptional()
  @IsBoolean()
  enabledForBot?: boolean;
}
