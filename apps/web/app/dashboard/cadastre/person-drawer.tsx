'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { Building2, Pencil, Plus, Trash2 } from 'lucide-react';
import { DomainTag, HabitatDrawer, HabitatToast, SearchableSelect } from '../../../components/habitat-ui';
import { getOccupancyRoleMeta } from '../../../lib/labels';
import { todayInZone, zonedTimeToUtcIso } from '../../../lib/zoned-time';
import {
  formatShortDate,
  getRoleHelperNote,
  OCCUPANCY_ROLE_OPTIONS,
  type PersonOccupancyRow,
  type PersonRow,
  type UnitRow,
} from './types';

interface PersonDrawerProps {
  open: boolean;
  editingPerson: PersonRow | null;
  units: UnitRow[];
  tenantTimezone: string;
  apiFetch: <T = unknown>(path: string, init?: { method?: string; body?: unknown }) => Promise<T>;
  onClose: () => void;
  onSaved: (message: string) => Promise<void>;
  onAssignUnit: (person: PersonRow) => void;
  onEditOccupancy: (person: PersonRow, occ: PersonOccupancyRow) => void;
  onDeleteOccupancy: (occupancyId: string, label: string) => Promise<void>;
}

export function PersonDrawer({
  open,
  editingPerson,
  units,
  tenantTimezone,
  apiFetch,
  onClose,
  onSaved,
  onAssignUnit,
  onEditOccupancy,
  onDeleteOccupancy,
}: PersonDrawerProps) {
  const [pName, setPName] = useState('');
  const [pNationalId, setPNationalId] = useState('');
  const [pPhone, setPPhone] = useState('');
  const [pEmail, setPEmail] = useState('');

  // Optional inline unit assignment when creating a new person
  const [assignNow, setAssignNow] = useState(false);
  const [unitId, setUnitId] = useState('');
  const [role, setRole] = useState('OWNER_RESIDENT');
  const [validFrom, setValidFrom] = useState(() => todayInZone(tenantTimezone));
  const [validTo, setValidTo] = useState('');

  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (editingPerson) {
      setPName(editingPerson.fullName);
      setPNationalId('');
      setPPhone(editingPerson.waPhone);
      setPEmail(editingPerson.email ?? '');
      setAssignNow(false);
    } else {
      setPName('');
      setPNationalId('');
      setPPhone('');
      setPEmail('');
      setAssignNow(false);
      setUnitId('');
      setRole('OWNER_RESIDENT');
      setValidFrom(todayInZone(tenantTimezone));
      setValidTo('');
    }
  }, [open, editingPerson, tenantTimezone]);

  const roleNote = getRoleHelperNote(role);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);

    if (!editingPerson && assignNow) {
      if (!unitId) {
        setError('Selecciona la unidad a asignar o desmarca la opción de asignar ahora.');
        return;
      }
      if (validTo && validTo < validFrom) {
        setError('La fecha «Vigente hasta» debe ser igual o posterior a «Vigente desde».');
        return;
      }
    }

    setSaving(true);
    try {
      if (editingPerson) {
        await apiFetch(`/cadastre/persons/${editingPerson.id}`, {
          method: 'PATCH',
          body: {
            fullName: pName.trim(),
            waPhone: pPhone.trim(),
            email: pEmail.trim() || null,
            ...(pNationalId.trim() ? { nationalId: pNationalId.trim() } : {}),
          },
        });
        onClose();
        await onSaved(`Datos de ${pName.trim()} actualizados.`);
      } else if (assignNow) {
        // Atomic creation of person + occupancy in a single backend transaction
        await apiFetch('/cadastre/occupancies', {
          method: 'POST',
          body: {
            unitId,
            newPerson: {
              fullName: pName.trim(),
              nationalId: pNationalId.trim(),
              waPhone: pPhone.trim(),
              ...(pEmail.trim() ? { email: pEmail.trim() } : {}),
            },
            role,
            validFrom: zonedTimeToUtcIso(validFrom, '00:00:00', tenantTimezone),
            ...(validTo ? { validTo: zonedTimeToUtcIso(validTo, '23:59:59', tenantTimezone) } : {}),
          },
        });
        const unit = units.find((u) => u.id === unitId);
        onClose();
        await onSaved(`${pName.trim()} registrada y asignada a ${unit?.number ?? 'la unidad'}.`);
      } else {
        await apiFetch('/cadastre/persons', {
          method: 'POST',
          body: {
            fullName: pName.trim(),
            nationalId: pNationalId.trim(),
            waPhone: pPhone.trim(),
            ...(pEmail.trim() ? { email: pEmail.trim() } : {}),
          },
        });
        onClose();
        await onSaved(`${pName.trim()} registrada correctamente.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al guardar persona.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <HabitatDrawer
      open={open}
      title={editingPerson ? `Editar ${editingPerson.fullName}` : 'Nueva persona'}
      subtitle="La cédula/pasaporte se guarda protegida y el teléfono se normaliza a formato WhatsApp (+593…)."
      onClose={onClose}
      width={470}
    >
      {error && <HabitatToast type="err" text={error} onClose={() => setError(null)} />}
      <form onSubmit={handleSubmit} style={{ display: 'grid', gap: '14px', marginTop: error ? '12px' : 0 }}>
        <label className="h-field">
          Nombre completo
          <input required value={pName} onChange={(e) => setPName(e.target.value)} placeholder="Ej. Alba Sánchez" className="h-input" />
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

        {!editingPerson && units.length > 0 && (
          <div className="h-occupant-card">
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 600, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={assignNow}
                onChange={(e) => setAssignNow(e.target.checked)}
              />
              Asignar a una unidad ahora (opcional)
            </label>

            {assignNow && (
              <div style={{ display: 'grid', gap: '12px', marginTop: '4px' }}>
                <label className="h-field">
                  Unidad
                  <SearchableSelect
                    value={unitId}
                    onChange={setUnitId}
                    placeholder="Seleccionar unidad..."
                    searchPlaceholder="Buscar unidad, piso o tipología..."
                    options={units.map((u) => ({
                      value: u.id,
                      label: u.number,
                      description: `Piso ${u.floor} · ${u.unitType.name}`,
                      keywords: `${u.number} piso ${u.floor} ${u.unitType.name}`,
                    }))}
                  />
                </label>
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
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                  <label className="h-field">
                    Vigente desde
                    <input
                      type="date"
                      required={assignNow}
                      value={validFrom}
                      onChange={(e) => setValidFrom(e.target.value)}
                      className="h-input"
                    />
                  </label>
                  <label className="h-field">
                    Vigente hasta (opcional)
                    <input
                      type="date"
                      value={validTo}
                      onChange={(e) => setValidTo(e.target.value)}
                      className="h-input"
                    />
                  </label>
                </div>
              </div>
            )}
          </div>
        )}

        {editingPerson && (
          <div className="h-occupant-card">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <span style={{ fontSize: '12.5px', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                <Building2 size={14} /> Unidades asignadas ({editingPerson.occupancies?.length ?? 0})
              </span>
              <button
                type="button"
                className="h-inline-add-pill"
                onClick={() => onAssignUnit(editingPerson)}
              >
                <Plus size={12} /> Asignar unidad
              </button>
            </div>
            {editingPerson.occupancies && editingPerson.occupancies.length > 0 ? (
              <div style={{ display: 'grid', gap: '8px' }}>
                {editingPerson.occupancies.map((occ) => {
                  const meta = getOccupancyRoleMeta(occ.role);
                  return (
                    <div
                      key={occ.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '8px',
                        padding: '8px 10px',
                        borderRadius: '10px',
                        background: 'var(--card)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <div style={{ display: 'grid', gap: '3px', minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: '13px' }}>{occ.unit.number}</strong>
                          <DomainTag compact label={meta.label} bg={meta.bg} color={meta.color} border={meta.border} />
                        </div>
                        <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)' }}>
                          Desde {formatShortDate(occ.validFrom)} · {formatShortDate(occ.validTo)}
                        </span>
                      </div>
                      <div style={{ display: 'inline-flex', gap: '4px', flex: 'none' }}>
                        <button
                          type="button"
                          className="h-btn-outline h-btn-sm"
                          title="Editar rol o fechas"
                          onClick={() => onEditOccupancy(editingPerson, occ)}
                        >
                          <Pencil size={11} />
                        </button>
                        <button
                          type="button"
                          className="h-btn-danger h-btn-sm"
                          title="Quitar de esta unidad"
                          onClick={() => void onDeleteOccupancy(occ.id, `${editingPerson.fullName} de ${occ.unit.number}`)}
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <span style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>
                Aún no está asignada a ninguna unidad.
              </span>
            )}
          </div>
        )}

        <div className="h-drawer-footer">
          <button type="button" className="h-btn-outline" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" className="h-btn-dark" disabled={saving}>
            {saving
              ? 'Guardando…'
              : editingPerson
                ? 'Guardar cambios'
                : assignNow
                  ? 'Registrar y asignar'
                  : 'Guardar persona'}
          </button>
        </div>
      </form>
    </HabitatDrawer>
  );
}
