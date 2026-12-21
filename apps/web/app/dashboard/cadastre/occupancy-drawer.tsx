'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { Building2, UserPlus, Users } from 'lucide-react';
import { HabitatDrawer, HabitatToast, SearchableSelect } from '../../../components/habitat-ui';
import { todayInZone, zonedTimeToUtcIso } from '../../../lib/zoned-time';
import {
  getRoleHelperNote,
  OCCUPANCY_ROLE_OPTIONS,
  type PersonRow,
  type UnitRow,
} from './types';

export type OccupancyDrawerMode =
  | { kind: 'from-unit'; unit: UnitRow }
  | { kind: 'from-person'; person: PersonRow }
  | {
      kind: 'edit';
      occupancyId: string;
      personName: string;
      unitNumber: string;
      role: string;
      validFrom?: string;
      validTo?: string | null;
    };

interface OccupancyDrawerProps {
  mode: OccupancyDrawerMode | null;
  units: UnitRow[];
  persons: PersonRow[];
  tenantTimezone: string;
  apiFetch: <T = unknown>(path: string, init?: { method?: string; body?: unknown }) => Promise<T>;
  onClose: () => void;
  onSaved: (message: string) => Promise<void>;
}

export function OccupancyDrawer({
  mode,
  units,
  persons,
  tenantTimezone,
  apiFetch,
  onClose,
  onSaved,
}: OccupancyDrawerProps) {
  const [personSource, setPersonSource] = useState<'existing' | 'new'>('existing');
  const [unitId, setUnitId] = useState('');
  const [personId, setPersonId] = useState('');
  const [newName, setNewName] = useState('');
  const [newNationalId, setNewNationalId] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [role, setRole] = useState('OWNER_RESIDENT');
  const [validFrom, setValidFrom] = useState(() => todayInZone(tenantTimezone));
  const [validTo, setValidTo] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!mode) return;
    setError(null);
    setPersonSource('existing');
    setNewName('');
    setNewNationalId('');
    setNewPhone('');
    setNewEmail('');

    if (mode.kind === 'from-unit') {
      setUnitId(mode.unit.id);
      setPersonId('');
      // Suggest a natural default role: if unit already has an owner, default to long-term tenant.
      const hasOwner = mode.unit.occupancies.some(
        (o) => o.role === 'OWNER_RESIDENT' || o.role === 'OWNER_LANDLORD',
      );
      setRole(hasOwner ? 'LONG_TERM_TENANT' : 'OWNER_RESIDENT');
      setValidFrom(todayInZone(tenantTimezone));
      setValidTo('');
    } else if (mode.kind === 'from-person') {
      setPersonId(mode.person.id);
      setUnitId('');
      setRole('OWNER_RESIDENT');
      setValidFrom(todayInZone(tenantTimezone));
      setValidTo('');
    } else {
      setRole(mode.role);
      setValidFrom(mode.validFrom ? mode.validFrom.slice(0, 10) : todayInZone(tenantTimezone));
      setValidTo(mode.validTo ? mode.validTo.slice(0, 10) : '');
    }
  }, [mode, tenantTimezone]);

  const roleNote = getRoleHelperNote(role);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!mode) return;
    setError(null);

    if (validTo && validTo < validFrom) {
      setError('La fecha «Vigente hasta» debe ser igual o posterior a «Vigente desde».');
      return;
    }

    setSaving(true);
    try {
      if (mode.kind === 'edit') {
        await apiFetch(`/cadastre/occupancies/${mode.occupancyId}`, {
          method: 'PATCH',
          body: {
            role,
            validFrom: zonedTimeToUtcIso(validFrom, '00:00:00', tenantTimezone),
            validTo: validTo ? zonedTimeToUtcIso(validTo, '23:59:59', tenantTimezone) : null,
          },
        });
        onClose();
        await onSaved(`Ocupación de ${mode.personName} en ${mode.unitNumber} actualizada.`);
        return;
      }

      if (mode.kind === 'from-unit') {
        if (personSource === 'existing') {
          if (!personId) {
            setError('Selecciona una persona o cambia a «Nueva persona» para registrarla.');
            setSaving(false);
            return;
          }
          await apiFetch('/cadastre/occupancies', {
            method: 'POST',
            body: {
              unitId: mode.unit.id,
              personId,
              role,
              validFrom: zonedTimeToUtcIso(validFrom, '00:00:00', tenantTimezone),
              ...(validTo ? { validTo: zonedTimeToUtcIso(validTo, '23:59:59', tenantTimezone) } : {}),
            },
          });
          const person = persons.find((p) => p.id === personId);
          onClose();
          await onSaved(`${person?.fullName ?? 'Persona'} asignada a ${mode.unit.number}.`);
        } else {
          await apiFetch('/cadastre/occupancies', {
            method: 'POST',
            body: {
              unitId: mode.unit.id,
              newPerson: {
                fullName: newName.trim(),
                nationalId: newNationalId.trim(),
                waPhone: newPhone.trim(),
                ...(newEmail.trim() ? { email: newEmail.trim() } : {}),
              },
              role,
              validFrom: zonedTimeToUtcIso(validFrom, '00:00:00', tenantTimezone),
              ...(validTo ? { validTo: zonedTimeToUtcIso(validTo, '23:59:59', tenantTimezone) } : {}),
            },
          });
          onClose();
          await onSaved(`${newName.trim()} registrada y asignada a ${mode.unit.number}.`);
        }
        return;
      }

      // from-person
      if (!unitId) {
        setError('Selecciona la unidad a la que deseas asignar esta persona.');
        setSaving(false);
        return;
      }
      await apiFetch('/cadastre/occupancies', {
        method: 'POST',
        body: {
          unitId,
          personId: mode.person.id,
          role,
          validFrom: zonedTimeToUtcIso(validFrom, '00:00:00', tenantTimezone),
          ...(validTo ? { validTo: zonedTimeToUtcIso(validTo, '23:59:59', tenantTimezone) } : {}),
        },
      });
      const unit = units.find((u) => u.id === unitId);
      onClose();
      await onSaved(`${mode.person.fullName} asignada a ${unit?.number ?? 'la unidad'}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo guardar la asignación.');
    } finally {
      setSaving(false);
    }
  }

  const title =
    mode?.kind === 'edit'
      ? 'Editar ocupación'
      : mode?.kind === 'from-unit'
        ? `Agregar ocupante · ${mode.unit.number}`
        : mode?.kind === 'from-person'
          ? `Asignar unidad · ${mode.person.fullName}`
          : 'Asignar ocupante';

  const subtitle =
    mode?.kind === 'edit'
      ? 'Actualiza el rol o el periodo de vigencia de esta persona en la unidad.'
      : mode?.kind === 'from-unit'
        ? 'Elige una persona ya registrada o regístrala aquí mismo en un solo paso.'
        : 'Selecciona la unidad, el rol y el periodo de vigencia.';

  return (
    <HabitatDrawer open={mode !== null} title={title} subtitle={subtitle} onClose={onClose} width={470}>
      {error && <HabitatToast type="err" text={error} onClose={() => setError(null)} />}
      {mode && (
        <form onSubmit={handleSubmit} style={{ display: 'grid', gap: '14px', marginTop: error ? '12px' : 0 }}>
          {mode.kind === 'from-unit' && (
            <div className="h-info-banner" style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Building2 size={16} style={{ flex: 'none' }} />
              <div>
                <strong>Unidad {mode.unit.number}</strong> · Piso {mode.unit.floor} · {mode.unit.unitType.name}
              </div>
            </div>
          )}

          {mode.kind === 'from-person' && (
            <div className="h-info-banner" style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Users size={16} style={{ flex: 'none' }} />
              <div>
                <strong>{mode.person.fullName}</strong> · {mode.person.waPhone}
              </div>
            </div>
          )}

          {mode.kind === 'edit' && (
            <div className="h-info-banner" style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Users size={16} style={{ flex: 'none' }} />
              <div>
                <strong>{mode.personName}</strong> · Unidad {mode.unitNumber}
              </div>
            </div>
          )}

          {mode.kind === 'from-unit' && (
            <>
              <div className="h-segmented" role="tablist" aria-label="Origen de la persona">
                <button
                  type="button"
                  role="tab"
                  aria-selected={personSource === 'existing'}
                  className={`h-segmented-btn ${personSource === 'existing' ? 'h-segmented-btn-active' : ''}`}
                  onClick={() => {
                    setPersonSource('existing');
                    setError(null);
                  }}
                >
                  <Users size={13} /> Persona existente
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={personSource === 'new'}
                  className={`h-segmented-btn ${personSource === 'new' ? 'h-segmented-btn-active' : ''}`}
                  onClick={() => {
                    setPersonSource('new');
                    setError(null);
                  }}
                >
                  <UserPlus size={13} /> Nueva persona
                </button>
              </div>

              {personSource === 'existing' ? (
                <label className="h-field">
                  Persona registrada
                  <SearchableSelect
                    value={personId}
                    onChange={setPersonId}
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
                <div className="h-occupant-card">
                  <label className="h-field">
                    Nombre completo
                    <input
                      required
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                      placeholder="Ej. María Gómez"
                      className="h-input"
                    />
                  </label>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                    <label className="h-field">
                      Cédula o pasaporte
                      <input
                        required
                        value={newNationalId}
                        onChange={(e) => setNewNationalId(e.target.value)}
                        placeholder="1712345678"
                        className="h-input"
                      />
                    </label>
                    <label className="h-field">
                      WhatsApp
                      <input
                        required
                        value={newPhone}
                        onChange={(e) => setNewPhone(e.target.value)}
                        placeholder="0999000000"
                        className="h-input"
                      />
                    </label>
                  </div>
                  <label className="h-field">
                    Correo electrónico (opcional)
                    <input
                      type="email"
                      value={newEmail}
                      onChange={(e) => setNewEmail(e.target.value)}
                      placeholder="correo@ejemplo.com"
                      className="h-input"
                    />
                  </label>
                </div>
              )}
            </>
          )}

          {mode.kind === 'from-person' && (
            <label className="h-field">
              Unidad
              <SearchableSelect
                value={unitId}
                onChange={setUnitId}
                placeholder="Seleccionar unidad..."
                searchPlaceholder="Buscar unidad, piso o tipología..."
                options={units.map((u) => ({
                  value: u.id,
                  label: `${u.number}`,
                  description: `Piso ${u.floor} · ${u.unitType.name}`,
                  keywords: `${u.number} piso ${u.floor} ${u.unitType.name}`,
                }))}
              />
            </label>
          )}

          <label className="h-field">
            Rol en la unidad
            <SearchableSelect
              value={role}
              onChange={setRole}
              searchPlaceholder="Buscar rol..."
              options={OCCUPANCY_ROLE_OPTIONS}
            />
          </label>

          {roleNote && <div className="h-info-banner">{roleNote}</div>}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
            <label className="h-field">
              Vigente desde
              <input
                type="date"
                required
                value={validFrom}
                onChange={(e) => setValidFrom(e.target.value)}
                className="h-input"
              />
            </label>
            <label className="h-field">
              {role === 'AIRBNB_GUEST' ? 'Fecha de salida (recomendado)' : 'Vigente hasta (opcional)'}
              <input
                type="date"
                value={validTo}
                onChange={(e) => setValidTo(e.target.value)}
                className="h-input"
              />
            </label>
          </div>

          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={onClose}>
              Cancelar
            </button>
            <button type="submit" className="h-btn-dark" disabled={saving}>
              {saving
                ? 'Guardando…'
                : mode.kind === 'edit'
                  ? 'Guardar cambios'
                  : mode.kind === 'from-unit' && personSource === 'new'
                    ? 'Registrar y asignar'
                    : 'Asignar ocupante'}
            </button>
          </div>
        </form>
      )}
    </HabitatDrawer>
  );
}
