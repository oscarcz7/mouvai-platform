'use client';

import { useState, type FormEvent } from 'react';
import { Download } from 'lucide-react';
import { HabitatDrawer, HabitatToast } from '../../../components/habitat-ui';
import { downloadCsv } from '../../../lib/export-csv';
import { todayInZone, zonedTimeToUtcIso } from '../../../lib/zoned-time';
import type { CadastreImportPreview, UnitTypeRow } from './types';

function parseCsvLine(line: string, delimiter: ',' | ';' = ','): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

interface ImportDrawerProps {
  open: boolean;
  unitTypes: UnitTypeRow[];
  tenantTimezone: string;
  apiFetch: <T = unknown>(path: string, init?: { method?: string; body?: unknown }) => Promise<T>;
  onClose: () => void;
  onImported: (message: string) => Promise<void>;
}

export function ImportDrawer({
  open,
  unitTypes,
  tenantTimezone,
  apiFetch,
  onClose,
  onImported,
}: ImportDrawerProps) {
  const [importCsvText, setImportCsvText] = useState('');
  const [importRows, setImportRows] = useState<Array<Record<string, unknown>>>([]);
  const [importPreview, setImportPreview] = useState<CadastreImportPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  function parseCadastreCsv(raw: string): Array<Record<string, unknown>> {
    const cleaned = raw.replace(/^\uFEFF/, '');
    const lines = cleaned
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) return [];
    const headerLine = lines[0]!;
    const delimiter: ',' | ';' =
      headerLine.split(';').length > headerLine.split(',').length ? ';' : ',';
    const headers = parseCsvLine(headerLine, delimiter).map((h) => h.replace(/^\uFEFF/, '').toLowerCase());
    const idx = (name: string) => headers.indexOf(name.toLowerCase());
    const rows: Array<Record<string, unknown>> = [];
    for (const line of lines.slice(1)) {
      const cols = parseCsvLine(line, delimiter);
      const get = (name: string) => {
        const i = idx(name);
        return i >= 0 ? (cols[i] ?? '') : '';
      };
      const feeUsd = get('monthlyFeeUsd');
      const validFromRaw = get('validFrom') || todayInZone(tenantTimezone);
      const validToRaw = get('validTo');
      rows.push({
        unitNumber: get('unitNumber'),
        floor: Number(get('floor') || 1),
        unitTypeCode: get('unitTypeCode'),
        ...(feeUsd !== '' ? { monthlyFeeCents: Math.round(Number(feeUsd) * 100) } : {}),
        personFullName: get('personFullName'),
        nationalId: get('nationalId'),
        waPhone: get('waPhone'),
        ...(get('email') ? { email: get('email') } : {}),
        role: get('role') || 'OWNER_RESIDENT',
        validFrom: validFromRaw.includes('T')
          ? validFromRaw
          : zonedTimeToUtcIso(validFromRaw, '00:00:00', tenantTimezone),
        ...(validToRaw
          ? {
              validTo: validToRaw.includes('T')
                ? validToRaw
                : zonedTimeToUtcIso(validToRaw, '23:59:59', tenantTimezone),
            }
          : {}),
      });
    }
    return rows;
  }

  async function handlePreviewImport(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const parsed = parseCadastreCsv(importCsvText);
    if (parsed.length === 0) {
      setError('El CSV debe incluir fila de encabezados y al menos una fila de datos.');
      return;
    }
    setSaving(true);
    try {
      const preview = await apiFetch<CadastreImportPreview>('/cadastre/import/preview', {
        method: 'POST',
        body: { rows: parsed },
      });
      setImportRows(parsed);
      setImportPreview(preview);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al validar el archivo CSV.');
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmImport() {
    if (importRows.length === 0) return;
    setError(null);
    setSaving(true);
    try {
      await apiFetch('/cadastre/import/confirm', {
        method: 'POST',
        body: { rows: importRows },
      });
      const count = importRows.length;
      setImportCsvText('');
      setImportRows([]);
      setImportPreview(null);
      onClose();
      await onImported(`Catastro importado (${count} filas procesadas).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al confirmar importación.');
    } finally {
      setSaving(false);
    }
  }

  function handleClose() {
    setError(null);
    setImportCsvText('');
    setImportRows([]);
    setImportPreview(null);
    onClose();
  }

  return (
    <HabitatDrawer
      open={open}
      title="Importación masiva de catastro (CSV)"
      subtitle="Carga departamentos, propietarios y ocupantes en lote con vista previa antes de aplicar."
      onClose={handleClose}
      width={560}
    >
      {error && <HabitatToast type="err" text={error} onClose={() => setError(null)} />}
      <form onSubmit={handlePreviewImport} style={{ display: 'grid', gap: '14px', marginTop: error ? '12px' : 0 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>
            Columnas: <code>unitNumber,floor,unitTypeCode,monthlyFeeUsd,personFullName,nationalId,waPhone,email,role,validFrom,validTo</code>
          </span>
          <button
            type="button"
            className="h-btn-outline h-btn-sm"
            onClick={() =>
              downloadCsv(
                'plantilla-catastro.csv',
                ['unitNumber', 'floor', 'unitTypeCode', 'monthlyFeeUsd', 'personFullName', 'nationalId', 'waPhone', 'email', 'role', 'validFrom', 'validTo'],
                [['101', '1', unitTypes[0]?.code ?? 'SUITE', '120.00', 'Juan Pérez', '1710000001', '0999000001', 'juan@ejemplo.com', 'OWNER_RESIDENT', todayInZone(tenantTimezone), '']],
              )
            }
          >
            <Download size={12} /> Plantilla CSV
          </button>
        </div>
        <label className="h-field">
          Cargar archivo .csv
          <input
            type="file"
            accept=".csv,text/csv"
            className="h-input"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              void file.text().then((txt) => {
                setImportCsvText(txt);
                setImportPreview(null);
              });
            }}
          />
        </label>
        <label className="h-field">
          Contenido CSV
          <textarea
            required
            rows={8}
            value={importCsvText}
            onChange={(e) => {
              setImportCsvText(e.target.value);
              setImportPreview(null);
            }}
            placeholder="unitNumber,floor,unitTypeCode,monthlyFeeUsd,personFullName,nationalId,waPhone,email,role,validFrom,validTo"
            className="h-input"
            style={{ fontFamily: 'monospace', fontSize: '12px' }}
          />
        </label>

        {importPreview && (
          <div className="h-panel" style={{ padding: '12px 14px', fontSize: '13px', display: 'grid', gap: '6px' }}>
            <div>
              <strong>Vista previa:</strong> {importPreview.validCount} válidas · {importPreview.errorCount} con error (total {importPreview.total})
            </div>
            {importPreview.errorCount > 0 && (
              <ul style={{ margin: 0, paddingLeft: '18px', color: '#b7544d', fontSize: '12px' }}>
                {importPreview.rows
                  .filter((r) => !r.valid)
                  .slice(0, 8)
                  .map((r) => (
                    <li key={r.row}>
                      Fila {r.row}: {r.errors.join(', ')}
                    </li>
                  ))}
              </ul>
            )}
          </div>
        )}

        <div className="h-drawer-footer">
          <button type="button" className="h-btn-outline" onClick={handleClose}>
            Cancelar
          </button>
          <button type="submit" className="h-btn-outline" disabled={saving || !importCsvText.trim()}>
            {saving ? 'Validando…' : 'Validar CSV'}
          </button>
          {importPreview && importPreview.errorCount === 0 && importPreview.validCount > 0 && (
            <button type="button" className="h-btn-dark" disabled={saving} onClick={() => void handleConfirmImport()}>
              {saving ? 'Importando…' : `Confirmar (${importPreview.validCount})`}
            </button>
          )}
        </div>
      </form>
    </HabitatDrawer>
  );
}
