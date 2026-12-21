'use client';

import { useEffect, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  Pencil,
  Plus,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { Money } from '@mouvai/ui';
import { DomainTag, HabitatDrawer, HabitatToast, SearchableSelect } from '../../../components/habitat-ui';
import { getOccupancyRoleMeta } from '../../../lib/labels';
import { todayInZone, zonedTimeToUtcIso } from '../../../lib/zoned-time';
import {
  formatShortDate,
  getRoleHelperNote,
  OCCUPANCY_ROLE_OPTIONS,
  type FeePreviewResponse,
  type PersonRow,
  type QueuedOccupancyDraft,
  type UnitOccupancyRow,
  type UnitRow,
  type UnitTypeRow,
} from './types';

interface UnitDrawerProps {
  open: boolean;
  editingUnit: UnitRow | null;
  initialEditTab?: 'details' | 'occupants';
  unitTypes: UnitTypeRow[];
  persons: PersonRow[];
  feePerSqmCents: number;
  tenantTimezone: string;
  apiFetch: <T = unknown>(path: string, init?: { method?: string; body?: unknown }) => Promise<T>;
  onClose: () => void;
  onSaved: (message: string, options?: { keepOpen?: boolean }) => Promise<void>;
}

export function UnitDrawer({
  open,
  editingUnit,
  initialEditTab = 'details',
  unitTypes,
  persons,
  feePerSqmCents,
  tenantTimezone,
  apiFetch,
  onClose,
  onSaved,
}: UnitDrawerProps) {
  // Navigation inside drawer:
  // - Create mode: 2-step guided wizard (step 1: unit data, step 2: initial occupants)
  // - Edit mode: 2 tabs ('details' | 'occupants')
  const [createStep, setCreateStep] = useState<1 | 2>(1);
  const [editTab, setEditTab] = useState<'details' | 'occupants'>('details');

  // Unit form fields
  const [uNumber, setUNumber] = useState('');
  const [uFloor, setUFloor] = useState('1');
  const [uTypeId, setUTypeId] = useState('');
  const [uBedrooms, setUBedrooms] = useState('1');
  const [uAreaSqm, setUAreaSqm] = useState('');
  const [uManualFee, setUManualFee] = useState(false);
  const [uFeeUsd, setUFeeUsd] = useState('');
  const [uIsActive, setUIsActive] = useState(true);
  const [uSuspendedUntil, setUSuspendedUntil] = useState('');

  // Server-computed automatic monthly fee preview
  const [feePreviewCents, setFeePreviewCents] = useState<number | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);

  // Create-mode Step 2: queued occupants + inline composer
  const [queuedOccupants, setQueuedOccupants] = useState<QueuedOccupancyDraft[]>([]);
  const [occSource, setOccSource] = useState<'existing' | 'new'>('existing');
  const [occPersonId, setOccPersonId] = useState('');
  const [occNewName, setOccNewName] = useState('');
  const [occNewNatId, setOccNewNatId] = useState('');
  const [occNewPhone, setOccNewPhone] = useState('');
  const [occNewEmail, setOccNewEmail] = useState('');
  const [occRole, setOccRole] = useState('OWNER_RESIDENT');
  const [occValidFrom, setOccValidFrom] = useState(() => todayInZone(tenantTimezone));
  const [occValidTo, setOccValidTo] = useState('');

  // Edit-mode Occupants tab: inline add & inline edit
  const [showEditAddForm, setShowEditAddForm] = useState(false);
  const [inlineEditingOccId, setInlineEditingOccId] = useState<string | null>(null);
  const [inlineEditRole, setInlineEditRole] = useState('OWNER_RESIDENT');
  const [inlineEditFrom, setInlineEditFrom] = useState('');
  const [inlineEditTo, setInlineEditTo] = useState('');

  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  function resetOccupantComposer(defaultRole = 'OWNER_RESIDENT') {
    setOccSource('existing');
    setOccPersonId('');
    setOccNewName('');
    setOccNewNatId('');
    setOccNewPhone('');
    setOccNewEmail('');
    setOccRole(defaultRole);
    setOccValidFrom(todayInZone(tenantTimezone));
    setOccValidTo('');
  }

  // Initialize form whenever drawer opens or switches between create / another unit
  const editingUnitId = editingUnit?.id ?? null;
  useEffect(() => {
    if (!open) return;
    setError(null);
    setInlineEditingOccId(null);

    if (editingUnit) {
      setEditTab(initialEditTab);
      setUNumber(editingUnit.number);
      setUFloor(String(editingUnit.floor));
      setUTypeId(editingUnit.unitTypeId);
      setUBedrooms(String(editingUnit.bedrooms ?? 1));
      setUAreaSqm(editingUnit.areaSqm !== null && editingUnit.areaSqm !== undefined ? String(editingUnit.areaSqm) : '');
      setUManualFee(editingUnit.monthlyFeeIsManual);
      setUFeeUsd((editingUnit.monthlyFeeCents / 100).toFixed(2));
      setUIsActive(editingUnit.isActive);
      setUSuspendedUntil(editingUnit.suspendedUntil ? editingUnit.suspendedUntil.slice(0, 10) : '');
      setFeePreviewCents(editingUnit.autoMonthlyFeeCents);
      setShowEditAddForm(editingUnit.occupancies.length === 0);
      const hasOwner = editingUnit.occupancies.some(
        (o) => o.role === 'OWNER_RESIDENT' || o.role === 'OWNER_LANDLORD',
      );
      resetOccupantComposer(hasOwner ? 'LONG_TERM_TENANT' : 'OWNER_RESIDENT');
    } else {
      setCreateStep(1);
      setUNumber('');
      setUFloor('1');
      const firstType = unitTypes[0];
      setUTypeId(firstType?.id ?? '');
      setUBedrooms(String(firstType?.bedrooms ?? 1));
      setUAreaSqm('');
      setUManualFee(feePerSqmCents === 0);
      setUFeeUsd('');
      setUIsActive(true);
      setUSuspendedUntil('');
      setFeePreviewCents(null);
      setQueuedOccupants([]);
      resetOccupantComposer('OWNER_RESIDENT');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editingUnitId, initialEditTab]);

  // Live automatic fee preview from the API (keeps business calculation strictly server-side)
  useEffect(() => {
    if (!open) return;
    const trimmed = uAreaSqm.trim();
    if (trimmed === '') {
      setFeePreviewCents(null);
      setLoadingPreview(false);
      return;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) {
      setFeePreviewCents(null);
      setLoadingPreview(false);
      return;
    }
    if (editingUnit && editingUnit.areaSqm === num) {
      setFeePreviewCents(editingUnit.autoMonthlyFeeCents);
      setLoadingPreview(false);
      return;
    }

    let cancelled = false;
    setLoadingPreview(true);
    const timer = setTimeout(() => {
      void apiFetch<FeePreviewResponse>(`/cadastre/units/fee-preview?areaSqm=${encodeURIComponent(trimmed)}`)
        .then((res) => {
          if (!cancelled) setFeePreviewCents(res.autoMonthlyFeeCents);
        })
        .catch(() => {
          if (!cancelled) setFeePreviewCents(null);
        })
        .finally(() => {
          if (!cancelled) setLoadingPreview(false);
        });
    }, 220);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, uAreaSqm, editingUnit, apiFetch]);

  function handleTypeChange(nextTypeId: string) {
    setUTypeId(nextTypeId);
    const found = unitTypes.find((ut) => ut.id === nextTypeId);
    if (found) setUBedrooms(String(found.bedrooms ?? 1));
  }

  function validateUnitStep(): string | null {
    if (!uNumber.trim()) return 'Ingresa el número o código de la unidad (ej. 101, D204, LOCAL 1).';
    if (uFloor.trim() === '' || !Number.isInteger(Number(uFloor))) return 'Ingresa un piso válido (número entero).';
    if (!uTypeId) return 'Selecciona una tipología para la unidad.';
    if (uBedrooms.trim() === '' || Number(uBedrooms) < 0) return 'Ingresa un número válido de dormitorios.';
    if (uAreaSqm.trim() !== '' && (!Number.isFinite(Number(uAreaSqm)) || Number(uAreaSqm) < 0)) {
      return 'El metraje debe ser un número mayor o igual a 0.';
    }
    if (uManualFee && (uFeeUsd.trim() === '' || !Number.isFinite(Number(uFeeUsd)) || Number(uFeeUsd) < 0)) {
      return 'Ingresa una alícuota manual válida en USD.';
    }
    return null;
  }

  function hasComposerInput(): boolean {
    if (occSource === 'existing') return occPersonId !== '';
    return Boolean(occNewName.trim() || occNewNatId.trim() || occNewPhone.trim() || occNewEmail.trim());
  }

  function buildDraftFromComposer(): { draft?: QueuedOccupancyDraft; validationError?: string } {
    if (occValidTo && occValidTo < occValidFrom) {
      return { validationError: 'La fecha «Vigente hasta» debe ser igual o posterior a «Vigente desde».' };
    }
    if (occSource === 'existing') {
      if (!occPersonId) {
        return { validationError: 'Selecciona una persona o cambia a «Nueva persona».' };
      }
      const person = persons.find((p) => p.id === occPersonId);
      return {
        draft: {
          localId: `${Date.now()}-${Math.random()}`,
          mode: 'existing',
          personId: occPersonId,
          personLabel: person ? `${person.fullName} (${person.waPhone})` : 'Persona seleccionada',
          role: occRole,
          validFrom: occValidFrom,
          validTo: occValidTo,
        },
      };
    }

    if (!occNewName.trim()) return { validationError: 'Ingresa el nombre completo de la nueva persona.' };
    if (occNewNatId.trim().length < 5) {
      return { validationError: 'Ingresa una cédula o pasaporte válido (al menos 5 caracteres).' };
    }
    if (!occNewPhone.trim()) return { validationError: 'Ingresa el teléfono WhatsApp de la nueva persona.' };

    return {
      draft: {
        localId: `${Date.now()}-${Math.random()}`,
        mode: 'new',
        personId: '',
        personLabel: `${occNewName.trim()} (${occNewPhone.trim()})`,
        newPerson: {
          fullName: occNewName.trim(),
          nationalId: occNewNatId.trim(),
          waPhone: occNewPhone.trim(),
          email: occNewEmail.trim(),
        },
        role: occRole,
        validFrom: occValidFrom,
        validTo: occValidTo,
      },
    };
  }

  function handleQueueOccupant() {
    setError(null);
    const { draft, validationError } = buildDraftFromComposer();
    if (validationError || !draft) {
      setError(validationError ?? 'Completa los datos del ocupante.');
      return;
    }
    const nextList = [...queuedOccupants, draft];
    setQueuedOccupants(nextList);
    const hasOwner = nextList.some((o) => o.role === 'OWNER_RESIDENT' || o.role === 'OWNER_LANDLORD');
    resetOccupantComposer(hasOwner ? 'LONG_TERM_TENANT' : 'OWNER_RESIDENT');
  }

  async function submitCreateUnit(includeOccupants: boolean) {
    setError(null);
    const unitErr = validateUnitStep();
    if (unitErr) {
      setError(unitErr);
      setCreateStep(1);
      return;
    }

    let finalOccupants: QueuedOccupancyDraft[] = [];
    if (includeOccupants) {
      finalOccupants = [...queuedOccupants];
      if (hasComposerInput()) {
        const { draft, validationError } = buildDraftFromComposer();
        if (validationError || !draft) {
          setError(validationError ?? 'Revisa los datos del ocupante antes de guardar.');
          return;
        }
        finalOccupants.push(draft);
      }
    }

    const areaSqm = uAreaSqm.trim() !== '' ? Number(uAreaSqm) : null;
    const payload = {
      number: uNumber.trim(),
      floor: Number(uFloor),
      unitTypeId: uTypeId,
      bedrooms: Number(uBedrooms),
      areaSqm,
      ...(uManualFee
        ? { monthlyFeeMode: 'MANUAL' as const, monthlyFeeCents: Math.round(Number(uFeeUsd) * 100) }
        : { monthlyFeeMode: 'AUTO' as const }),
      ...(finalOccupants.length > 0
        ? {
            initialOccupancies: finalOccupants.map((occ) => ({
              ...(occ.mode === 'existing'
                ? { personId: occ.personId }
                : {
                    newPerson: {
                      fullName: occ.newPerson!.fullName,
                      nationalId: occ.newPerson!.nationalId,
                      waPhone: occ.newPerson!.waPhone,
                      ...(occ.newPerson!.email ? { email: occ.newPerson!.email } : {}),
                    },
                  }),
              role: occ.role,
              validFrom: zonedTimeToUtcIso(occ.validFrom, '00:00:00', tenantTimezone),
              ...(occ.validTo ? { validTo: zonedTimeToUtcIso(occ.validTo, '23:59:59', tenantTimezone) } : {}),
            })),
          }
        : {}),
    };

    setSaving(true);
    try {
      await apiFetch('/cadastre/units', { method: 'POST', body: payload });
      const msg =
        finalOccupants.length > 0
          ? `Unidad ${uNumber.trim().toUpperCase()} creada con ${finalOccupants.length} ocupante${finalOccupants.length === 1 ? '' : 's'}.`
          : `Unidad ${uNumber.trim().toUpperCase()} creada correctamente.`;
      onClose();
      await onSaved(msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al crear la unidad.');
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveEditUnit(e: FormEvent) {
    e.preventDefault();
    if (!editingUnit) return;
    setError(null);
    const unitErr = validateUnitStep();
    if (unitErr) {
      setError(unitErr);
      return;
    }

    const areaSqm = uAreaSqm.trim() !== '' ? Number(uAreaSqm) : null;
    const payload = {
      number: uNumber.trim(),
      floor: Number(uFloor),
      unitTypeId: uTypeId,
      bedrooms: Number(uBedrooms),
      areaSqm,
      isActive: uIsActive,
      ...(uManualFee
        ? { monthlyFeeMode: 'MANUAL' as const, monthlyFeeCents: Math.round(Number(uFeeUsd) * 100) }
        : { monthlyFeeMode: 'AUTO' as const }),
      suspendedUntil: uSuspendedUntil
        ? zonedTimeToUtcIso(uSuspendedUntil, '23:59:59', tenantTimezone)
        : null,
    };

    setSaving(true);
    try {
      await apiFetch(`/cadastre/units/${editingUnit.id}`, { method: 'PATCH', body: payload });
      onClose();
      await onSaved(`Unidad ${uNumber.trim().toUpperCase()} actualizada.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al actualizar la unidad.');
    } finally {
      setSaving(false);
    }
  }

  async function handleAddOccupantInEdit(e: FormEvent) {
    e.preventDefault();
    if (!editingUnit) return;
    setError(null);
    const { draft, validationError } = buildDraftFromComposer();
    if (validationError || !draft) {
      setError(validationError ?? 'Completa los datos del ocupante.');
      return;
    }

    setSaving(true);
    try {
      await apiFetch('/cadastre/occupancies', {
        method: 'POST',
        body: {
          unitId: editingUnit.id,
          ...(draft.mode === 'existing'
            ? { personId: draft.personId }
            : {
                newPerson: {
                  fullName: draft.newPerson!.fullName,
                  nationalId: draft.newPerson!.nationalId,
                  waPhone: draft.newPerson!.waPhone,
                  ...(draft.newPerson!.email ? { email: draft.newPerson!.email } : {}),
                },
              }),
          role: draft.role,
          validFrom: zonedTimeToUtcIso(draft.validFrom, '00:00:00', tenantTimezone),
          ...(draft.validTo ? { validTo: zonedTimeToUtcIso(draft.validTo, '23:59:59', tenantTimezone) } : {}),
        },
      });
      resetOccupantComposer('LONG_TERM_TENANT');
      setShowEditAddForm(false);
      await onSaved(`Ocupante agregado a ${editingUnit.number}.`, { keepOpen: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo asignar el ocupante.');
    } finally {
      setSaving(false);
    }
  }

  function startInlineEditOccupancy(occ: UnitOccupancyRow) {
    setError(null);
    setInlineEditingOccId(occ.id);
    setInlineEditRole(occ.role);
    setInlineEditFrom(occ.validFrom ? occ.validFrom.slice(0, 10) : todayInZone(tenantTimezone));
    setInlineEditTo(occ.validTo ? occ.validTo.slice(0, 10) : '');
  }

  async function saveInlineEditOccupancy(occ: UnitOccupancyRow) {
    if (!editingUnit) return;
    setError(null);
    if (inlineEditTo && inlineEditTo < inlineEditFrom) {
      setError('La fecha «Vigente hasta» debe ser igual o posterior a «Vigente desde».');
      return;
    }
    setSaving(true);
    try {
      await apiFetch(`/cadastre/occupancies/${occ.id}`, {
        method: 'PATCH',
        body: {
          role: inlineEditRole,
          validFrom: zonedTimeToUtcIso(inlineEditFrom, '00:00:00', tenantTimezone),
          validTo: inlineEditTo ? zonedTimeToUtcIso(inlineEditTo, '23:59:59', tenantTimezone) : null,
        },
      });
      setInlineEditingOccId(null);
      await onSaved(`Ocupación de ${occ.person.fullName} actualizada.`, { keepOpen: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo actualizar la ocupación.');
    } finally {
      setSaving(false);
    }
  }

  async function removeOccupantInEdit(occ: UnitOccupancyRow) {
    if (!editingUnit) return;
    if (!window.confirm(`¿Quitar a ${occ.person.fullName} de la unidad ${editingUnit.number}?`)) return;
    setError(null);
    setSaving(true);
    try {
      await apiFetch(`/cadastre/occupancies/${occ.id}`, { method: 'DELETE' });
      if (inlineEditingOccId === occ.id) setInlineEditingOccId(null);
      await onSaved(`${occ.person.fullName} quitado(a) de ${editingUnit.number}.`, { keepOpen: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo quitar la ocupación.');
    } finally {
      setSaving(false);
    }
  }

  const selectedUnitTypeName = unitTypes.find((ut) => ut.id === uTypeId)?.name ?? '';
  const roleNote = getRoleHelperNote(occRole);
  const totalNewOccupantsCount = queuedOccupants.length + (hasComposerInput() ? 1 : 0);

  const unitFieldsSection = (
    <>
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
          onChange={handleTypeChange}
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
          <input
            type="number"
            step="0.01"
            min="0"
            placeholder="ej. 75.00"
            value={uAreaSqm}
            onChange={(e) => setUAreaSqm(e.target.value)}
            className="h-input"
          />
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
          {loadingPreview ? (
            <span style={{ fontSize: '12.5px', fontWeight: 400, color: 'var(--muted-foreground)' }}>
              Calculando alícuota…
            </span>
          ) : feePreviewCents !== null ? (
            <>
              <Money cents={feePreviewCents} /> / mes
            </>
          ) : (
            <span style={{ fontSize: '12.5px', fontWeight: 400, color: 'var(--muted-foreground)' }}>
              Ingresa el metraje para ver la alícuota automática.
            </span>
          )}
        </div>
      </div>

      <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
        <input type="checkbox" checked={uManualFee} onChange={(e) => setUManualFee(e.target.checked)} />
        Definir alícuota manualmente
      </label>

      {uManualFee && (
        <label className="h-field">
          Alícuota mensual manual (USD)
          <input
            type="number"
            step="0.01"
            min="0"
            required
            value={uFeeUsd}
            onChange={(e) => setUFeeUsd(e.target.value)}
            className="h-input"
          />
        </label>
      )}
    </>
  );

  const occupantComposerFields = (
    <div className="h-occupant-card">
      <div className="h-segmented" role="tablist" aria-label="Tipo de persona">
        <button
          type="button"
          role="tab"
          aria-selected={occSource === 'existing'}
          className={`h-segmented-btn ${occSource === 'existing' ? 'h-segmented-btn-active' : ''}`}
          onClick={() => {
            setOccSource('existing');
            setError(null);
          }}
        >
          <Users size={13} /> Persona existente
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={occSource === 'new'}
          className={`h-segmented-btn ${occSource === 'new' ? 'h-segmented-btn-active' : ''}`}
          onClick={() => {
            setOccSource('new');
            setError(null);
          }}
        >
          <UserPlus size={13} /> Nueva persona
        </button>
      </div>

      {occSource === 'existing' ? (
        <label className="h-field">
          Persona registrada
          <SearchableSelect
            value={occPersonId}
            onChange={setOccPersonId}
            placeholder="Seleccionar persona..."
            searchPlaceholder="Buscar por nombre o WhatsApp..."
            options={persons.map((p) => ({
              value: p.id,
              label: p.fullName,
              description: `${p.waPhone}${p.email ? ` · ${p.email}` : ''}`,
              keywords: `${p.waPhone} ${p.nationalId}`,
            }))}
          />
        </label>
      ) : (
        <div style={{ display: 'grid', gap: '10px' }}>
          <label className="h-field">
            Nombre completo
            <input
              value={occNewName}
              onChange={(e) => setOccNewName(e.target.value)}
              placeholder="Ej. Carlos Mendoza"
              className="h-input"
            />
          </label>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <label className="h-field">
              Cédula o pasaporte
              <input
                value={occNewNatId}
                onChange={(e) => setOccNewNatId(e.target.value)}
                placeholder="1712345678"
                className="h-input"
              />
            </label>
            <label className="h-field">
              WhatsApp
              <input
                value={occNewPhone}
                onChange={(e) => setOccNewPhone(e.target.value)}
                placeholder="0999000000"
                className="h-input"
              />
            </label>
          </div>
          <label className="h-field">
            Correo electrónico (opcional)
            <input
              type="email"
              value={occNewEmail}
              onChange={(e) => setOccNewEmail(e.target.value)}
              placeholder="correo@ejemplo.com"
              className="h-input"
            />
          </label>
        </div>
      )}

      <label className="h-field">
        Rol en la unidad
        <SearchableSelect
          value={occRole}
          onChange={setOccRole}
          searchPlaceholder="Buscar rol..."
          options={OCCUPANCY_ROLE_OPTIONS}
        />
      </label>

      {roleNote && <div className="h-info-banner">{roleNote}</div>}

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
        <label className="h-field">
          Vigente desde
          <input
            type="date"
            value={occValidFrom}
            onChange={(e) => setOccValidFrom(e.target.value)}
            className="h-input"
          />
        </label>
        <label className="h-field">
          {occRole === 'AIRBNB_GUEST' ? 'Salida (recomendado)' : 'Vigente hasta (opcional)'}
          <input
            type="date"
            value={occValidTo}
            onChange={(e) => setOccValidTo(e.target.value)}
            className="h-input"
          />
        </label>
      </div>
    </div>
  );

  return (
    <HabitatDrawer
      open={open}
      title={editingUnit ? `Unidad ${editingUnit.number}` : 'Nueva unidad'}
      subtitle={
        editingUnit
          ? 'Edita los datos de la unidad o administra sus propietarios y arrendatarios.'
          : 'Crea la unidad y, si deseas, asigna sus propietarios o inquilinos en el mismo flujo.'
      }
      onClose={onClose}
      width={520}
    >
      {error && <HabitatToast type="err" text={error} onClose={() => setError(null)} />}

      {/* CREATE MODE: 2-Step Guided Wizard */}
      {!editingUnit && (
        <div style={{ marginTop: error ? '12px' : 0 }}>
          <div className="h-stepper" role="tablist" aria-label="Pasos para crear unidad">
            <button
              type="button"
              role="tab"
              aria-selected={createStep === 1}
              className={`h-step ${createStep === 1 ? 'h-step-active' : 'h-step-done'}`}
              onClick={() => {
                setError(null);
                setCreateStep(1);
              }}
            >
              <span className="h-step-num">{createStep > 1 ? <Check size={12} /> : '1'}</span>
              <span>Datos de la unidad</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={createStep === 2}
              className={`h-step ${createStep === 2 ? 'h-step-active' : ''}`}
              onClick={() => {
                const err = validateUnitStep();
                if (err) {
                  setError(err);
                  return;
                }
                setError(null);
                setCreateStep(2);
              }}
            >
              <span className="h-step-num">2</span>
              <span>
                Ocupantes {queuedOccupants.length > 0 ? `(${queuedOccupants.length})` : '(opcional)'}
              </span>
            </button>
          </div>

          {createStep === 1 ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const err = validateUnitStep();
                if (err) {
                  setError(err);
                  return;
                }
                setError(null);
                setCreateStep(2);
              }}
              style={{ display: 'grid', gap: '14px' }}
            >
              {unitFieldsSection}
              <div className="h-drawer-footer" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
                <button type="button" className="h-btn-outline" onClick={onClose}>
                  Cancelar
                </button>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="h-btn-outline"
                    disabled={saving}
                    onClick={() => void submitCreateUnit(false)}
                  >
                    {saving ? 'Guardando…' : 'Guardar sin ocupantes'}
                  </button>
                  <button type="submit" className="h-btn-dark" disabled={saving}>
                    Asignar ocupantes <ArrowRight size={14} />
                  </button>
                </div>
              </div>
            </form>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submitCreateUnit(true);
              }}
              style={{ display: 'grid', gap: '14px' }}
            >
              <div className="h-info-banner" style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <Building2 size={16} style={{ flex: 'none' }} />
                <div>
                  <strong>Unidad {uNumber.trim().toUpperCase()}</strong> · Piso {uFloor}
                  {selectedUnitTypeName ? ` · ${selectedUnitTypeName}` : ''}
                  {uAreaSqm.trim() ? ` · ${uAreaSqm} m²` : ''}
                </div>
              </div>

              {queuedOccupants.length > 0 && (
                <div style={{ display: 'grid', gap: '8px' }}>
                  <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--muted-foreground)' }}>
                    Ocupantes listos para asignar ({queuedOccupants.length})
                  </div>
                  {queuedOccupants.map((occ) => {
                    const meta = getOccupancyRoleMeta(occ.role);
                    return (
                      <div
                        key={occ.localId}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          padding: '9px 12px',
                          borderRadius: '12px',
                          background: 'var(--card)',
                          border: '1px solid var(--border)',
                        }}
                      >
                        <div style={{ display: 'grid', gap: '3px', minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                            <strong style={{ fontSize: '13px' }}>{occ.personLabel}</strong>
                            <DomainTag compact label={meta.label} bg={meta.bg} color={meta.color} border={meta.border} />
                            {occ.mode === 'new' && (
                              <DomainTag compact label="Nuevo registro" bg="#f6eee5" color="#7a5438" border="#e5d3c0" />
                            )}
                          </div>
                          <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)' }}>
                            Desde {occ.validFrom} · {occ.validTo || 'Sin fecha fin'}
                          </span>
                        </div>
                        <button
                          type="button"
                          aria-label={`Quitar ${occ.personLabel}`}
                          onClick={() =>
                            setQueuedOccupants((prev) => prev.filter((item) => item.localId !== occ.localId))
                          }
                          style={{
                            border: 0,
                            background: 'transparent',
                            cursor: 'pointer',
                            color: '#b7544d',
                            padding: '4px',
                          }}
                        >
                          <X size={15} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              <div style={{ fontSize: '12.5px', fontWeight: 600 }}>
                {queuedOccupants.length === 0
                  ? '¿Quién ocupa o es propietario de esta unidad? (puedes agregar varios)'
                  : 'Agregar otro ocupante (ej. arrendatario fijo o co-propietario)'}
              </div>

              {occupantComposerFields}

              <div style={{ display: 'flex', justifyContent: 'flex-start' }}>
                <button
                  type="button"
                  className="h-btn-outline h-btn-sm"
                  onClick={handleQueueOccupant}
                  disabled={saving}
                >
                  <Plus size={13} /> Agregar a la lista y añadir otro
                </button>
              </div>

              <div className="h-drawer-footer" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="h-btn-outline"
                  disabled={saving}
                  onClick={() => {
                    setError(null);
                    setCreateStep(1);
                  }}
                >
                  <ArrowLeft size={14} /> Volver
                </button>
                <button type="submit" className="h-btn-dark" disabled={saving}>
                  {saving
                    ? 'Guardando…'
                    : totalNewOccupantsCount > 0
                      ? `Crear unidad y asignar (${totalNewOccupantsCount})`
                      : 'Crear unidad sin ocupantes'}
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* EDIT MODE: 2-Tab Unified Editor (Unit Details + Occupants Manager) */}
      {editingUnit && (
        <div style={{ marginTop: error ? '12px' : 0, display: 'grid', gap: '16px' }}>
          <div className="h-segmented" role="tablist" aria-label="Secciones de la unidad">
            <button
              type="button"
              role="tab"
              aria-selected={editTab === 'details'}
              className={`h-segmented-btn ${editTab === 'details' ? 'h-segmented-btn-active' : ''}`}
              onClick={() => {
                setError(null);
                setEditTab('details');
              }}
            >
              <Building2 size={13} /> Datos de la unidad
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={editTab === 'occupants'}
              className={`h-segmented-btn ${editTab === 'occupants' ? 'h-segmented-btn-active' : ''}`}
              onClick={() => {
                setError(null);
                setEditTab('occupants');
              }}
            >
              <Users size={13} /> Ocupantes ({editingUnit.occupancies.length})
            </button>
          </div>

          {editTab === 'details' ? (
            <form onSubmit={handleSaveEditUnit} style={{ display: 'grid', gap: '14px' }}>
              {unitFieldsSection}

              <label className="h-field">
                Suspensión administrativa de reservas hasta (opcional)
                <input
                  type="date"
                  value={uSuspendedUntil}
                  onChange={(e) => setUSuspendedUntil(e.target.value)}
                  className="h-input"
                />
                <span style={{ fontSize: '11px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                  Vacío = sin suspensión. Si tiene fecha futura, bloquea reservas de áreas comunales.
                </span>
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={uIsActive}
                  onChange={(e) => setUIsActive(e.target.checked)}
                />
                Unidad activa en el edificio
              </label>

              <div className="h-drawer-footer">
                <button type="button" className="h-btn-outline" onClick={onClose}>
                  Cancelar
                </button>
                <button type="submit" className="h-btn-dark" disabled={saving}>
                  {saving ? 'Guardando…' : 'Guardar cambios'}
                </button>
              </div>
            </form>
          ) : (
            <div style={{ display: 'grid', gap: '14px' }}>
              {editingUnit.occupancies.length > 0 ? (
                <div style={{ display: 'grid', gap: '10px' }}>
                  {editingUnit.occupancies.map((occ) => {
                    const meta = getOccupancyRoleMeta(occ.role);
                    const isEditingThis = inlineEditingOccId === occ.id;
                    return (
                      <div key={occ.id} className="h-occupant-card">
                        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px' }}>
                          <div style={{ display: 'grid', gap: '4px', minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                              <strong style={{ fontSize: '13.5px' }}>{occ.person.fullName}</strong>
                              <DomainTag compact label={meta.label} bg={meta.bg} color={meta.color} border={meta.border} />
                            </div>
                            <span style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>
                              {occ.person.waPhone ? `${occ.person.waPhone} · ` : ''}
                              Desde {formatShortDate(occ.validFrom)} · {formatShortDate(occ.validTo)}
                            </span>
                          </div>
                          {!isEditingThis && (
                            <div style={{ display: 'inline-flex', gap: '5px', flex: 'none' }}>
                              <button
                                type="button"
                                className="h-btn-outline h-btn-sm"
                                title="Editar rol o vigencia"
                                onClick={() => startInlineEditOccupancy(occ)}
                              >
                                <Pencil size={11} /> Editar
                              </button>
                              <button
                                type="button"
                                className="h-btn-danger h-btn-sm"
                                title="Quitar ocupante"
                                disabled={saving}
                                onClick={() => void removeOccupantInEdit(occ)}
                              >
                                <Trash2 size={11} />
                              </button>
                            </div>
                          )}
                        </div>

                        {isEditingThis && (
                          <div style={{ display: 'grid', gap: '10px', paddingTop: '8px', borderTop: '1px solid var(--border)' }}>
                            <label className="h-field">
                              Rol en la unidad
                              <SearchableSelect
                                value={inlineEditRole}
                                onChange={setInlineEditRole}
                                searchPlaceholder="Buscar rol..."
                                options={OCCUPANCY_ROLE_OPTIONS}
                              />
                            </label>
                            {getRoleHelperNote(inlineEditRole) && (
                              <div className="h-info-banner">{getRoleHelperNote(inlineEditRole)}</div>
                            )}
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                              <label className="h-field">
                                Vigente desde
                                <input
                                  type="date"
                                  required
                                  value={inlineEditFrom}
                                  onChange={(e) => setInlineEditFrom(e.target.value)}
                                  className="h-input"
                                />
                              </label>
                              <label className="h-field">
                                Vigente hasta (opcional)
                                <input
                                  type="date"
                                  value={inlineEditTo}
                                  onChange={(e) => setInlineEditTo(e.target.value)}
                                  className="h-input"
                                />
                              </label>
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px' }}>
                              <button
                                type="button"
                                className="h-btn-outline h-btn-sm"
                                onClick={() => setInlineEditingOccId(null)}
                              >
                                Cancelar
                              </button>
                              <button
                                type="button"
                                className="h-btn-dark h-btn-sm"
                                disabled={saving}
                                onClick={() => void saveInlineEditOccupancy(occ)}
                              >
                                {saving ? 'Guardando…' : 'Guardar rol/fechas'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="h-info-banner">
                  Esta unidad todavía no tiene propietarios ni residentes asignados. Agrega uno abajo.
                </div>
              )}

              {!showEditAddForm ? (
                <button
                  type="button"
                  className="h-btn-outline"
                  style={{ width: '100%' }}
                  onClick={() => {
                    const hasOwner = editingUnit.occupancies.some(
                      (o) => o.role === 'OWNER_RESIDENT' || o.role === 'OWNER_LANDLORD',
                    );
                    resetOccupantComposer(hasOwner ? 'LONG_TERM_TENANT' : 'OWNER_RESIDENT');
                    setShowEditAddForm(true);
                  }}
                >
                  <Plus size={14} /> Agregar otro propietario o arrendatario
                </button>
              ) : (
                <form onSubmit={handleAddOccupantInEdit} style={{ display: 'grid', gap: '12px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <strong style={{ fontSize: '13px' }}>Agregar ocupante a {editingUnit.number}</strong>
                    {editingUnit.occupancies.length > 0 && (
                      <button
                        type="button"
                        className="h-btn-outline h-btn-sm"
                        onClick={() => setShowEditAddForm(false)}
                      >
                        Ocultar
                      </button>
                    )}
                  </div>
                  {occupantComposerFields}
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                    {editingUnit.occupancies.length > 0 && (
                      <button
                        type="button"
                        className="h-btn-outline"
                        onClick={() => setShowEditAddForm(false)}
                      >
                        Cancelar
                      </button>
                    )}
                    <button type="submit" className="h-btn-dark" disabled={saving}>
                      {saving
                        ? 'Guardando…'
                        : occSource === 'new'
                          ? 'Registrar y asignar'
                          : 'Asignar ocupante'}
                    </button>
                  </div>
                </form>
              )}

              <div className="h-drawer-footer">
                <button type="button" className="h-btn-outline" onClick={onClose}>
                  Cerrar
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </HabitatDrawer>
  );
}
