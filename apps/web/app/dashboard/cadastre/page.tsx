'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Download, KeyRound, Pencil, Plus, Search, Trash2, Upload, UserPlus, Users } from 'lucide-react';
import { Money, StatusBadge } from '@mouvai/ui';
import { DomainTag, HabitatDrawer, HabitatTabs, HabitatToast, ModuleHero, SearchableSelect } from '../../../components/habitat-ui';
import { useDashboard } from '../../../lib/dashboard-context';
import { downloadCsv } from '../../../lib/export-csv';
import { getOccupancyRoleMeta } from '../../../lib/labels';
import { todayInZone, zonedTimeToUtcIso } from '../../../lib/zoned-time';

interface UnitTypeRow {
  id: string;
  code: string;
  name: string;
  bedrooms: number;
}

interface UnitRow {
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
  occupancies: Array<{
    id: string;
    role: string;
    validFrom?: string;
    validTo?: string | null;
    person: { fullName: string };
  }>;
}

interface CadastreImportPreview {
  total: number;
  validCount: number;
  errorCount: number;
  rows: Array<{ row: number; valid: boolean; errors: string[] }>;
}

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

interface PersonRow {
  id: string;
  fullName: string;
  nationalId: string;
  waPhone: string;
  email?: string | null;
  isActive: boolean;
}

interface SettingsSnippet {
  monthlyFeePerSqmCents: number;
}

export default function CadastrePage() {
  const { me, tenantId, tenantTimezone, apiFetch } = useDashboard();
  const [tab, setTab] = useState<'units' | 'persons'>('units');
  const [searchQuery, setSearchQuery] = useState('');
  const [units, setUnits] = useState<UnitRow[]>([]);
  const [persons, setPersons] = useState<PersonRow[]>([]);
  const [unitTypes, setUnitTypes] = useState<UnitTypeRow[]>([]);
  const [feePerSqmCents, setFeePerSqmCents] = useState(0);
  const [drawer, setDrawer] = useState<'unit' | 'person' | 'occupancy' | 'import' | null>(null);
  const [editingUnit, setEditingUnit] = useState<UnitRow | null>(null);
  const [editingPerson, setEditingPerson] = useState<PersonRow | null>(null);
  const [editingOccupancy, setEditingOccupancy] = useState<{
    id: string;
    label: string;
    role: string;
    validFrom?: string;
    validTo?: string | null;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [uNumber, setUNumber] = useState('');
  const [uFloor, setUFloor] = useState('1');
  const [uTypeId, setUTypeId] = useState('');
  const [uBedrooms, setUBedrooms] = useState('1');
  const [uAreaSqm, setUAreaSqm] = useState('');
  const [uManualFee, setUManualFee] = useState(false);
  const [uFeeUsd, setUFeeUsd] = useState('');
  const [uSuspendedUntil, setUSuspendedUntil] = useState('');

  const [pName, setPName] = useState('');
  const [pNationalId, setPNationalId] = useState('');
  const [pPhone, setPPhone] = useState('');
  const [pEmail, setPEmail] = useState('');

  const [oUnitId, setOUnitId] = useState('');
  const [oPersonId, setOPersonId] = useState('');
  const [oRole, setORole] = useState('OWNER_RESIDENT');
  const [oValidFrom, setOValidFrom] = useState(() => todayInZone(tenantTimezone));
  const [oValidTo, setOValidTo] = useState('');

  const [importCsvText, setImportCsvText] = useState('');
  const [importRows, setImportRows] = useState<Array<Record<string, unknown>>>([]);
  const [importPreview, setImportPreview] = useState<CadastreImportPreview | null>(null);

  const canEdit = me.role === 'SUPERADMIN' || me.role === 'ADMIN';

  const loadData = useCallback(async () => {
    if (!tenantId) return;
    try {
      const [u, p, ut, settings] = await Promise.all([
        apiFetch<UnitRow[]>('/cadastre/units'),
        apiFetch<PersonRow[]>('/cadastre/persons'),
        apiFetch<UnitTypeRow[]>('/catalog/unit-types'),
        apiFetch<SettingsSnippet | null>('/catalog/settings'),
      ]);
      setUnits(u);
      setPersons(p);
      setUnitTypes(ut);
      setFeePerSqmCents(settings?.monthlyFeePerSqmCents ?? 0);
      if (ut[0]) {
        const firstType = ut[0];
        setUTypeId((prev) => {
          if (!prev) setUBedrooms(String(firstType.bedrooms ?? 1));
          return prev || firstType.id;
        });
      }
      if (u[0]) setOUnitId((prev) => prev || u[0]!.id);
      if (p[0]) setOPersonId((prev) => prev || p[0]!.id);
      setPageError(null);
    } catch (err) {
      setPageError(err instanceof Error ? err.message : 'No se pudo cargar el catastro.');
    }
  }, [apiFetch, tenantId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // The automatic fee is computed by the API; the form only shows the stored value for unchanged areas.
  const areaUnchanged =
    editingUnit !== null &&
    (uAreaSqm.trim() === '' ? editingUnit.areaSqm === null : Number(uAreaSqm) === editingUnit.areaSqm);

  function openCreateUnit() {
    setError(null);
    setEditingUnit(null);
    setUNumber('');
    setUFloor('1');
    const firstType = unitTypes[0];
    setUTypeId(firstType?.id ?? '');
    setUBedrooms(String(firstType?.bedrooms ?? 1));
    setUAreaSqm('');
    setUManualFee(feePerSqmCents === 0);
    setUFeeUsd('');
    setUSuspendedUntil('');
    setDrawer('unit');
  }

  function openEditUnit(u: UnitRow) {
    setError(null);
    setEditingUnit(u);
    setUNumber(u.number);
    setUFloor(String(u.floor));
    setUTypeId(u.unitTypeId);
    setUBedrooms(String(u.bedrooms ?? 1));
    setUAreaSqm(u.areaSqm !== null && u.areaSqm !== undefined ? String(u.areaSqm) : '');
    setUManualFee(u.monthlyFeeIsManual);
    setUFeeUsd((u.monthlyFeeCents / 100).toFixed(2));
    setUSuspendedUntil(u.suspendedUntil ? u.suspendedUntil.slice(0, 10) : '');
    setDrawer('unit');
  }

  function openCreatePerson() {
    setError(null);
    setEditingPerson(null);
    setPName('');
    setPNationalId('');
    setPPhone('');
    setPEmail('');
    setDrawer('person');
  }

  function openEditPerson(p: PersonRow) {
    setError(null);
    setEditingPerson(p);
    setPName(p.fullName);
    setPNationalId('');
    setPPhone(p.waPhone);
    setPEmail(p.email ?? '');
    setDrawer('person');
  }

  function openCreateOccupancy() {
    setError(null);
    setEditingOccupancy(null);
    setORole('OWNER_RESIDENT');
    setOValidFrom(todayInZone(tenantTimezone));
    setOValidTo('');
    setDrawer('occupancy');
  }

  function openEditOccupancy(u: UnitRow, o: UnitRow['occupancies'][number]) {
    setError(null);
    setEditingOccupancy({
      id: o.id,
      label: `${o.person.fullName} · Depto. ${u.number}`,
      role: o.role,
      validFrom: o.validFrom,
      validTo: o.validTo,
    });
    setORole(o.role);
    setOValidFrom(o.validFrom ? o.validFrom.slice(0, 10) : todayInZone(tenantTimezone));
    setOValidTo(o.validTo ? o.validTo.slice(0, 10) : '');
    setDrawer('occupancy');
  }

  function handleTypeChange(nextTypeId: string) {
    setUTypeId(nextTypeId);
    const found = unitTypes.find((ut) => ut.id === nextTypeId);
    if (found) setUBedrooms(String(found.bedrooms ?? 1));
  }

  async function handleSaveUnit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const areaSqm = uAreaSqm.trim() !== '' ? Number(uAreaSqm) : null;
    const payload = {
      number: uNumber,
      floor: Number(uFloor),
      unitTypeId: uTypeId,
      bedrooms: Number(uBedrooms),
      areaSqm,
      ...(uManualFee
        ? { monthlyFeeMode: 'MANUAL' as const, monthlyFeeCents: Math.round(Number(uFeeUsd) * 100) }
        : { monthlyFeeMode: 'AUTO' as const }),
      ...(editingUnit
        ? {
            suspendedUntil: uSuspendedUntil
              ? zonedTimeToUtcIso(uSuspendedUntil, '23:59:59', tenantTimezone)
              : null,
          }
        : {}),
    };
    setSaving(true);
    try {
      if (editingUnit) {
        await apiFetch(`/cadastre/units/${editingUnit.id}`, { method: 'PATCH', body: payload });
        setToast(`Unidad ${uNumber} actualizada.`);
      } else {
        await apiFetch('/cadastre/units', { method: 'POST', body: payload });
        setToast(`Unidad ${uNumber} creada correctamente.`);
      }
      setEditingUnit(null);
      setDrawer(null);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al guardar unidad.');
    } finally {
      setSaving(false);
    }
  }

  async function handleSavePerson(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      if (editingPerson) {
        await apiFetch(`/cadastre/persons/${editingPerson.id}`, {
          method: 'PATCH',
          body: {
            fullName: pName,
            waPhone: pPhone,
            email: pEmail.trim() || null,
            ...(pNationalId.trim() ? { nationalId: pNationalId.trim() } : {}),
          },
        });
        setToast(`Datos de ${pName} actualizados.`);
      } else {
        await apiFetch('/cadastre/persons', {
          method: 'POST',
          body: {
            fullName: pName,
            nationalId: pNationalId,
            waPhone: pPhone,
            ...(pEmail ? { email: pEmail } : {}),
          },
        });
        setToast('Persona registrada correctamente.');
      }
      setEditingPerson(null);
      setPName('');
      setPNationalId('');
      setPPhone('');
      setPEmail('');
      setDrawer(null);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al guardar persona.');
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveOccupancy(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      if (editingOccupancy) {
        await apiFetch(`/cadastre/occupancies/${editingOccupancy.id}`, {
          method: 'PATCH',
          body: {
            role: oRole,
            validFrom: zonedTimeToUtcIso(oValidFrom, '00:00:00', tenantTimezone),
            validTo: oValidTo ? zonedTimeToUtcIso(oValidTo, '23:59:59', tenantTimezone) : null,
          },
        });
        setToast('Ocupación actualizada.');
      } else {
        await apiFetch('/cadastre/occupancies', {
          method: 'POST',
          body: {
            unitId: oUnitId,
            personId: oPersonId,
            role: oRole,
            validFrom: zonedTimeToUtcIso(oValidFrom, '00:00:00', tenantTimezone),
            ...(oValidTo ? { validTo: zonedTimeToUtcIso(oValidTo, '23:59:59', tenantTimezone) } : {}),
          },
        });
        setToast('Ocupación registrada.');
      }
      setEditingOccupancy(null);
      setDrawer(null);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al guardar ocupación.');
    } finally {
      setSaving(false);
    }
  }

  function parseCadastreCsv(raw: string): Array<Record<string, unknown>> {
    // Strip UTF-8 BOM (\uFEFF) added by Excel and our own downloadCsv helper.
    const cleaned = raw.replace(/^\uFEFF/, '');
    const lines = cleaned
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) return [];
    const headerLine = lines[0]!;
    // Auto-detect semicolon delimiter exported by Spanish-locale Excel.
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
      setDrawer(null);
      setImportCsvText('');
      setImportRows([]);
      setImportPreview(null);
      setToast(`Catastro importado (${importRows.length} filas procesadas).`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al confirmar importación.');
    } finally {
      setSaving(false);
    }
  }

  async function runDelete(action: () => Promise<void>, fallback: string) {
    setPageError(null);
    try {
      await action();
      await loadData();
    } catch (err) {
      setPageError(err instanceof Error ? err.message : fallback);
    }
  }

  async function handleDeleteUnit(u: UnitRow) {
    if (!window.confirm(`¿Eliminar la unidad ${u.number}? (Si tiene historial de reservas o pagos se desactivará.)`)) return;
    await runDelete(async () => {
      const res = await apiFetch<{ deleted: boolean; deactivated: boolean }>(`/cadastre/units/${u.id}`, {
        method: 'DELETE',
      });
      setToast(res.deleted ? `Unidad ${u.number} eliminada.` : `Unidad ${u.number} desactivada (conserva historial).`);
    }, 'No se pudo eliminar la unidad.');
  }

  async function handleDeletePerson(p: PersonRow) {
    if (!window.confirm(`¿Eliminar a ${p.fullName}?`)) return;
    await runDelete(async () => {
      const res = await apiFetch<{ deleted: boolean; deactivated: boolean }>(`/cadastre/persons/${p.id}`, {
        method: 'DELETE',
      });
      setToast(res.deleted ? `${p.fullName} eliminado(a).` : `${p.fullName} desactivado(a) (conserva historial).`);
    }, 'No se pudo eliminar la persona.');
  }

  async function handleDeleteOccupancy(occupancyId: string, label: string) {
    if (!window.confirm(`¿Quitar la ocupación de ${label}?`)) return;
    await runDelete(async () => {
      await apiFetch(`/cadastre/occupancies/${occupancyId}`, { method: 'DELETE' });
      setToast('Ocupación eliminada.');
    }, 'No se pudo eliminar la ocupación.');
  }

  const occupiedCount = units.filter((u) => u.occupancies.length > 0).length;

  return (
    <section className="internal-page">
      <ModuleHero
        eyebrow="DIRECTORIO Y PROPIEDADES"
        title="Catastro y ocupaciones"
        description="Administra unidades con metraje y dormitorios (alícuota automática por m²), residentes cifrados y vigencias."
        icon={Users}
        actions={
          <>
            <button
              type="button"
              className="h-btn-outline"
              onClick={() =>
                downloadCsv(
                  'catastro-unidades.csv',
                  ['Unidad', 'Piso', 'Tipología', 'Dormitorios', 'Metraje m2', 'Alícuota USD', 'Estado'],
                  units.map((u) => [
                    u.number,
                    u.floor,
                    u.unitType.name,
                    u.bedrooms ?? 1,
                    u.areaSqm ?? '',
                    (u.monthlyFeeCents / 100).toFixed(2),
                    u.isActive ? 'Activa' : 'Inactiva',
                  ]),
                )
              }
            >
              <Download size={14} /> CSV
            </button>
            {canEdit && (
              <>
                <button
                  type="button"
                  className="h-btn-outline"
                  onClick={() => {
                    setError(null);
                    setImportCsvText('');
                    setImportRows([]);
                    setImportPreview(null);
                    setDrawer('import');
                  }}
                >
                  <Upload size={14} /> Importar CSV
                </button>
                <button type="button" className="h-btn-outline" onClick={openCreateOccupancy}>
                  <KeyRound size={14} /> + Ocupación
                </button>
                <button type="button" className="h-btn-outline" onClick={openCreatePerson}>
                  <UserPlus size={14} /> + Persona
                </button>
                <button type="button" className="h-btn-dark" onClick={openCreateUnit}>
                  <Plus size={15} /> Nueva unidad
                </button>
              </>
            )}
          </>
        }
      />

      {toast && <HabitatToast type="ok" text={toast} onClose={() => setToast(null)} />}
      {pageError && <HabitatToast type="err" text={pageError} onClose={() => setPageError(null)} />}

      <div className="h-kpi-strip">
        <article className="h-kpi-card">
          <span>Unidades</span>
          <strong>{units.length}</strong>
          <small>{occupiedCount} con ocupantes activos</small>
        </article>
        <article className="h-kpi-card">
          <span>Personas registradas</span>
          <strong>{persons.length}</strong>
          <small>con cédula protegida y WhatsApp</small>
        </article>
        <article className="h-kpi-card">
          <span>Tarifa alícuota base</span>
          <strong>
            <Money cents={feePerSqmCents} />
          </strong>
          <small>por metro cuadrado (m²)</small>
        </article>
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
        <HabitatTabs
          active={tab}
          onChange={setTab}
          items={[
            { key: 'units', label: `Unidades (${units.length})` },
            { key: 'persons', label: `Personas (${persons.length})` },
          ]}
        />
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '0 1 300px', width: '100%' }}>
          <Search size={15} style={{ color: 'var(--muted-foreground)' }} />
          <input
            type="search"
            aria-label="Buscar en catastro"
            placeholder={tab === 'units' ? 'Buscar depto., piso, tipología o residente...' : 'Buscar nombre, cédula, teléfono o correo...'}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="h-input"
          />
        </div>
      </div>

      {(() => {
        const q = searchQuery.trim().toLowerCase();
        const filteredUnits = q
          ? units.filter(
              (u) =>
                u.number.toLowerCase().includes(q) ||
                String(u.floor).includes(q) ||
                u.unitType.name.toLowerCase().includes(q) ||
                u.occupancies.some((o) => o.person.fullName.toLowerCase().includes(q)),
            )
          : units;
        const filteredPersons = q
          ? persons.filter(
              (p) =>
                p.fullName.toLowerCase().includes(q) ||
                p.nationalId.toLowerCase().includes(q) ||
                p.waPhone.toLowerCase().includes(q) ||
                (p.email ?? '').toLowerCase().includes(q),
            )
          : persons;

        if (tab === 'units') {
          if (units.length === 0) {
            return (
              <div className="h-panel" style={{ color: 'var(--muted-foreground)', fontSize: '13.5px' }}>
                Aún no hay unidades registradas. Crea la primera con «Nueva unidad».
              </div>
            );
          }
          return (
            <div className="h-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Unidad</th>
                    <th>Piso</th>
                    <th>Tipología</th>
                    <th>Dorm.</th>
                    <th>Metraje</th>
                    <th>Alícuota</th>
                    <th>Ocupantes</th>
                    <th>Estado</th>
                    {canEdit && <th style={{ textAlign: 'right' }}>Acciones</th>}
                  </tr>
                </thead>
                <tbody>
                  {filteredUnits.length === 0 ? (
                    <tr>
                      <td colSpan={canEdit ? 9 : 8} style={{ textAlign: 'center', padding: '24px', color: 'var(--muted-foreground)' }}>
                        Ninguna unidad coincide con «{searchQuery}».
                      </td>
                    </tr>
                  ) : (
                    filteredUnits.map((u) => (
                      <tr key={u.id}>
                        <td style={{ fontWeight: 600 }}>{u.number}</td>
                        <td>{u.floor}</td>
                        <td>{u.unitType.name}</td>
                        <td>{u.bedrooms ?? 1}</td>
                        <td>{u.areaSqm ? `${u.areaSqm} m²` : '—'}</td>
                        <td>
                          <Money cents={u.monthlyFeeCents} />
                          <div style={{ fontSize: '11px', color: 'var(--muted-foreground)' }}>
                            {u.monthlyFeeIsManual ? 'Manual' : 'Automática'}
                          </div>
                        </td>
                        <td style={{ fontSize: '12.5px' }}>
                          {u.occupancies.length > 0 ? (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                              {u.occupancies.map((o) => {
                                const roleMeta = getOccupancyRoleMeta(o.role);
                                return (
                                  <span
                                    key={o.id}
                                    style={{
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '6px',
                                      padding: '3px 8px 3px 10px',
                                      borderRadius: '999px',
                                      background: 'var(--muted)',
                                      border: '1px solid var(--border)',
                                      fontSize: '12px',
                                    }}
                                  >
                                    <span style={{ fontWeight: 500 }}>{o.person.fullName}</span>
                                    <DomainTag
                                      compact
                                      label={roleMeta.label}
                                      bg={roleMeta.bg}
                                      color={roleMeta.color}
                                      border={roleMeta.border}
                                    />
                                    {canEdit && (
                                      <>
                                        <button
                                          type="button"
                                          title="Editar ocupación"
                                          aria-label={`Editar ocupación de ${o.person.fullName}`}
                                          onClick={() => openEditOccupancy(u, o)}
                                          style={{
                                            border: 0,
                                            background: 'transparent',
                                            cursor: 'pointer',
                                            color: 'var(--muted-foreground)',
                                            padding: '0 2px',
                                            lineHeight: 1,
                                          }}
                                        >
                                          <Pencil size={11} />
                                        </button>
                                        <button
                                          type="button"
                                          title="Quitar ocupación"
                                          aria-label={`Quitar ocupación de ${o.person.fullName}`}
                                          onClick={() => void handleDeleteOccupancy(o.id, o.person.fullName)}
                                          style={{
                                            border: 0,
                                            background: 'transparent',
                                            cursor: 'pointer',
                                            color: '#b7544d',
                                            padding: '0 2px',
                                            fontWeight: 700,
                                            lineHeight: 1,
                                          }}
                                        >
                                          ×
                                        </button>
                                      </>
                                    )}
                                  </span>
                                );
                              })}
                            </div>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>
                          <StatusBadge status={u.isActive ? 'ACTIVE' : 'INACTIVE'} />
                          {u.suspendedUntil && new Date(u.suspendedUntil) > new Date() && (
                            <div style={{ fontSize: '11px', color: '#b7544d', marginTop: '2px' }}>
                              Suspendida hasta {u.suspendedUntil.slice(0, 10)}
                            </div>
                          )}
                        </td>
                        {canEdit && (
                          <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                            <button type="button" className="h-btn-outline h-btn-sm" style={{ marginRight: '6px' }} onClick={() => openEditUnit(u)}>
                              <Pencil size={12} /> Editar
                            </button>
                            <button
                              type="button"
                              className="h-btn-danger h-btn-sm"
                              aria-label={`Eliminar unidad ${u.number}`}
                              title={`Eliminar unidad ${u.number}`}
                              onClick={() => void handleDeleteUnit(u)}
                            >
                              <Trash2 size={12} />
                            </button>
                          </td>
                        )}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          );
        }

        if (persons.length === 0) {
          return (
            <div className="h-panel" style={{ color: 'var(--muted-foreground)', fontSize: '13.5px' }}>
              Aún no hay personas registradas.
            </div>
          );
        }

        return (
          <div className="h-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Nombre</th>
                  <th>Cédula (enmascarada)</th>
                  <th>WhatsApp</th>
                  <th>Correo</th>
                  {canEdit && <th style={{ textAlign: 'right' }}>Acciones</th>}
                </tr>
              </thead>
              <tbody>
                {filteredPersons.length === 0 ? (
                  <tr>
                    <td colSpan={canEdit ? 5 : 4} style={{ textAlign: 'center', padding: '24px', color: 'var(--muted-foreground)' }}>
                      Ninguna persona coincide con «{searchQuery}».
                    </td>
                  </tr>
                ) : (
                  filteredPersons.map((p) => (
                    <tr key={p.id}>
                      <td style={{ fontWeight: 600 }}>{p.fullName}</td>
                      <td style={{ fontFamily: 'monospace' }}>{p.nationalId}</td>
                      <td>{p.waPhone}</td>
                      <td>{p.email ?? '—'}</td>
                      {canEdit && (
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <button type="button" className="h-btn-outline h-btn-sm" style={{ marginRight: '6px' }} onClick={() => openEditPerson(p)}>
                            <Pencil size={12} /> Editar
                          </button>
                          <button type="button" className="h-btn-danger h-btn-sm" onClick={() => void handleDeletePerson(p)}>
                            <Trash2 size={12} /> Eliminar
                          </button>
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        );
      })()}

      <HabitatDrawer
        open={drawer === 'unit'}
        title={editingUnit ? `Editar unidad ${editingUnit.number}` : 'Nueva unidad'}
        subtitle="La alícuota se calcula automáticamente multiplicando el metraje por la tarifa/m² del edificio."
        onClose={() => setDrawer(null)}
        width={470}
      >
        {error && <HabitatToast type="err" text={error} onClose={() => setError(null)} />}
        <form onSubmit={handleSaveUnit} style={{ display: 'grid', gap: '14px', marginTop: error ? '12px' : 0 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
            <label className="h-field">
              Número de unidad (ej. 101)
              <input required value={uNumber} onChange={(e) => setUNumber(e.target.value)} placeholder="101" className="h-input" />
            </label>
            <label className="h-field">
              Piso
              <input type="number" required value={uFloor} onChange={(e) => setUFloor(e.target.value)} className="h-input" />
            </label>
          </div>
          <label className="h-field">
            Tipología
            <SearchableSelect
              value={uTypeId}
              onChange={(val) => handleTypeChange(val)}
              searchPlaceholder="Buscar tipología..."
              options={unitTypes.map((ut) => ({
                value: ut.id,
                label: ut.name,
                keywords: ut.code,
              }))}
            />
          </label>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
            <label className="h-field">
              Dormitorios
              <input type="number" min="0" required value={uBedrooms} onChange={(e) => setUBedrooms(e.target.value)} className="h-input" />
            </label>
            <label className="h-field">
              Metraje (m²)
              <input type="number" step="0.01" min="0" placeholder="ej. 75.00" value={uAreaSqm} onChange={(e) => setUAreaSqm(e.target.value)} className="h-input" />
            </label>
          </div>

          <div
            style={{
              padding: '14px',
              borderRadius: '14px',
              background: '#f6eee5',
              border: '1px solid var(--border)',
              fontSize: '13px',
            }}
          >
            <div style={{ color: 'var(--muted-foreground)', marginBottom: '4px', fontSize: '12px' }}>
              Alícuota automática: metraje × tarifa del edificio (<Money cents={feePerSqmCents} /> / m²)
            </div>
            <div style={{ fontSize: '16px', fontWeight: 700 }}>
              {editingUnit && areaUnchanged ? (
                <>
                  <Money cents={editingUnit.autoMonthlyFeeCents} /> / mes
                </>
              ) : (
                <span style={{ fontSize: '12.5px', fontWeight: 400, color: 'var(--muted-foreground)' }}>
                  El sistema calcula la alícuota al guardar según el metraje ingresado.
                </span>
              )}
            </div>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
            <input type="checkbox" checked={uManualFee} onChange={(e) => setUManualFee(e.target.checked)} />
            Definir alícuota manualmente
          </label>

          {uManualFee && (
            <label className="h-field">
              Alícuota mensual manual (USD)
              <input type="number" step="0.01" min="0" required value={uFeeUsd} onChange={(e) => setUFeeUsd(e.target.value)} className="h-input" />
            </label>
          )}

          {editingUnit && (
            <label className="h-field">
              Suspensión administrativa de reservas hasta (opcional)
              <input type="date" value={uSuspendedUntil} onChange={(e) => setUSuspendedUntil(e.target.value)} className="h-input" />
              <span style={{ fontSize: '11px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                Vacío = sin suspensión. Si tiene fecha futura, bloquea reservas de áreas comunales.
              </span>
            </label>
          )}

          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={() => setDrawer(null)}>
              Cancelar
            </button>
            <button type="submit" className="h-btn-dark" disabled={saving}>
              {saving ? 'Guardando…' : editingUnit ? 'Guardar cambios' : 'Guardar unidad'}
            </button>
          </div>
        </form>
      </HabitatDrawer>

      <HabitatDrawer
        open={drawer === 'person'}
        title={editingPerson ? `Editar ${editingPerson.fullName}` : 'Nueva persona'}
        subtitle="La cédula/pasaporte se almacena cifrada y el teléfono se normaliza a formato internacional (+593…)."
        onClose={() => {
          setEditingPerson(null);
          setDrawer(null);
        }}
        width={440}
      >
        {error && <HabitatToast type="err" text={error} onClose={() => setError(null)} />}
        <form onSubmit={handleSavePerson} style={{ display: 'grid', gap: '14px', marginTop: error ? '12px' : 0 }}>
          <label className="h-field">
            Nombre completo
            <input required value={pName} onChange={(e) => setPName(e.target.value)} className="h-input" />
          </label>
          <label className="h-field">
            {editingPerson ? 'Nueva cédula o pasaporte (dejar vacío para conservar actual)' : 'Cédula o pasaporte'}
            <input required={!editingPerson} value={pNationalId} onChange={(e) => setPNationalId(e.target.value)} className="h-input" />
          </label>
          <label className="h-field">
            Teléfono WhatsApp (ej. 0999000000)
            <input required value={pPhone} onChange={(e) => setPPhone(e.target.value)} placeholder="0999000000" className="h-input" />
          </label>
          <label className="h-field">
            Correo electrónico (opcional)
            <input type="email" value={pEmail} onChange={(e) => setPEmail(e.target.value)} className="h-input" />
          </label>
          <div className="h-drawer-footer">
            <button
              type="button"
              className="h-btn-outline"
              onClick={() => {
                setEditingPerson(null);
                setDrawer(null);
              }}
            >
              Cancelar
            </button>
            <button type="submit" className="h-btn-dark" disabled={saving}>
              {saving ? 'Guardando…' : editingPerson ? 'Guardar cambios' : 'Guardar persona'}
            </button>
          </div>
        </form>
      </HabitatDrawer>

      <HabitatDrawer
        open={drawer === 'occupancy'}
        title={editingOccupancy ? `Editar ocupación` : 'Vincular ocupación'}
        subtitle={
          editingOccupancy
            ? editingOccupancy.label
            : 'Asocia una persona a una unidad con su rol y ventana de vigencia.'
        }
        onClose={() => {
          setEditingOccupancy(null);
          setDrawer(null);
        }}
        width={440}
      >
        {error && <HabitatToast type="err" text={error} onClose={() => setError(null)} />}
        <form onSubmit={handleSaveOccupancy} style={{ display: 'grid', gap: '14px', marginTop: error ? '12px' : 0 }}>
          {!editingOccupancy && (
            <>
              <label className="h-field">
                Unidad
                <SearchableSelect
                  value={oUnitId}
                  onChange={setOUnitId}
                  searchPlaceholder="Buscar unidad..."
                  options={units.map((u) => ({
                    value: u.id,
                    label: `Depto. ${u.number}`,
                    keywords: u.number,
                  }))}
                />
              </label>
              <label className="h-field">
                Persona
                <SearchableSelect
                  value={oPersonId}
                  onChange={setOPersonId}
                  searchPlaceholder="Buscar persona o teléfono..."
                  options={persons.map((p) => ({
                    value: p.id,
                    label: `${p.fullName} (${p.waPhone})`,
                    keywords: p.waPhone,
                  }))}
                />
              </label>
            </>
          )}
          <label className="h-field">
            Rol de ocupación
            <SearchableSelect
              value={oRole}
              onChange={setORole}
              searchPlaceholder="Buscar rol..."
              options={[
                { value: 'OWNER_RESIDENT', label: 'Propietario residente' },
                { value: 'LONG_TERM_TENANT', label: 'Arrendatario fijo' },
                { value: 'OWNER_LANDLORD', label: 'Propietario arrendador' },
                { value: 'AIRBNB_HOST', label: 'Anfitrión renta corta' },
                { value: 'AIRBNB_GUEST', label: 'Huésped renta corta' },
              ]}
            />
          </label>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
            <label className="h-field">
              Vigente desde
              <input type="date" required value={oValidFrom} onChange={(e) => setOValidFrom(e.target.value)} className="h-input" />
            </label>
            <label className="h-field">
              Vigente hasta (opcional)
              <input type="date" value={oValidTo} onChange={(e) => setOValidTo(e.target.value)} className="h-input" />
            </label>
          </div>
          <div className="h-drawer-footer">
            <button
              type="button"
              className="h-btn-outline"
              onClick={() => {
                setEditingOccupancy(null);
                setDrawer(null);
              }}
            >
              Cancelar
            </button>
            <button type="submit" className="h-btn-dark" disabled={saving}>
              {saving ? 'Guardando…' : editingOccupancy ? 'Guardar cambios' : 'Guardar ocupación'}
            </button>
          </div>
        </form>
      </HabitatDrawer>

      <HabitatDrawer
        open={drawer === 'import'}
        title="Importación masiva de catastro (CSV)"
        subtitle="Carga departamentos, propietarios y ocupaciones en lote con vista previa antes de aplicar."
        onClose={() => setDrawer(null)}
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
            <button type="button" className="h-btn-outline" onClick={() => setDrawer(null)}>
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
    </section>
  );
}
