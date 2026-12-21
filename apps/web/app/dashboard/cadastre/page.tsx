'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  Download,
  Pencil,
  Plus,
  Search,
  Trash2,
  Upload,
  UserPlus,
  Users,
} from 'lucide-react';
import { Money, StatusBadge } from '@mouvai/ui';
import {
  DomainTag,
  HabitatTabs,
  HabitatToast,
  ModuleHero,
  TablePagination,
  usePagination,
} from '../../../components/habitat-ui';
import { useDashboard } from '../../../lib/dashboard-context';
import { downloadCsv } from '../../../lib/export-csv';
import { getOccupancyRoleMeta } from '../../../lib/labels';
import { ImportDrawer } from './import-drawer';
import { OccupancyDrawer, type OccupancyDrawerMode } from './occupancy-drawer';
import { PersonDrawer } from './person-drawer';
import { UnitDrawer } from './unit-drawer';
import type { PersonRow, SettingsSnippet, UnitRow, UnitTypeRow } from './types';

type UnitFilter = 'all' | 'vacant' | 'suspended';

export default function CadastrePage() {
  const { me, tenantId, tenantTimezone, apiFetch } = useDashboard();
  const [tab, setTab] = useState<'units' | 'persons'>('units');
  const [unitFilter, setUnitFilter] = useState<UnitFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [units, setUnits] = useState<UnitRow[]>([]);
  const [persons, setPersons] = useState<PersonRow[]>([]);
  const [unitTypes, setUnitTypes] = useState<UnitTypeRow[]>([]);
  const [feePerSqmCents, setFeePerSqmCents] = useState(0);

  // Drawers
  const [unitDrawerOpen, setUnitDrawerOpen] = useState(false);
  const [editingUnitId, setEditingUnitId] = useState<string | null>(null);
  const [unitDrawerInitialTab, setUnitDrawerInitialTab] = useState<'details' | 'occupants'>('details');

  const [personDrawerOpen, setPersonDrawerOpen] = useState(false);
  const [editingPersonId, setEditingPersonId] = useState<string | null>(null);

  const [occupancyDrawerMode, setOccupancyDrawerMode] = useState<OccupancyDrawerMode | null>(null);
  const [importDrawerOpen, setImportDrawerOpen] = useState(false);

  // Import/Export dropdown
  const [csvMenuOpen, setCsvMenuOpen] = useState(false);
  const csvMenuRef = useRef<HTMLDivElement>(null);

  const [toast, setToast] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);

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
      setPageError(null);
    } catch (err) {
      setPageError(err instanceof Error ? err.message : 'No se pudo cargar el catastro.');
    }
  }, [apiFetch, tenantId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Close CSV dropdown on outside click or Escape
  useEffect(() => {
    if (!csvMenuOpen) return;
    function handleOutside(e: MouseEvent) {
      if (csvMenuRef.current && !csvMenuRef.current.contains(e.target as Node)) {
        setCsvMenuOpen(false);
      }
    }
    function handleEsc(e: KeyboardEvent) {
      if (e.key === 'Escape') setCsvMenuOpen(false);
    }
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [csvMenuOpen]);

  const editingUnit = editingUnitId ? units.find((u) => u.id === editingUnitId) ?? null : null;
  const editingPerson = editingPersonId ? persons.find((p) => p.id === editingPersonId) ?? null : null;

  function openCreateUnit() {
    setEditingUnitId(null);
    setUnitDrawerInitialTab('details');
    setUnitDrawerOpen(true);
  }

  function openEditUnit(u: UnitRow, initialTab: 'details' | 'occupants' = 'details') {
    setEditingUnitId(u.id);
    setUnitDrawerInitialTab(initialTab);
    setUnitDrawerOpen(true);
  }

  function openCreatePerson() {
    setEditingPersonId(null);
    setPersonDrawerOpen(true);
  }

  function openEditPerson(p: PersonRow) {
    setEditingPersonId(p.id);
    setPersonDrawerOpen(true);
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

  function handleExportCsv() {
    setCsvMenuOpen(false);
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
    );
  }

  const nowMs = Date.now();
  const occupiedCount = units.filter((u) => u.occupancies.length > 0).length;
  const vacantCount = units.length - occupiedCount;
  const suspendedCount = units.filter((u) => u.suspendedUntil && new Date(u.suspendedUntil).getTime() > nowMs).length;

  const q = searchQuery.trim().toLowerCase();
  const filteredUnits = units.filter((u) => {
    if (unitFilter === 'vacant' && u.occupancies.length > 0) return false;
    if (unitFilter === 'suspended' && !(u.suspendedUntil && new Date(u.suspendedUntil).getTime() > nowMs)) {
      return false;
    }
    if (!q) return true;
    return (
      u.number.toLowerCase().includes(q) ||
      String(u.floor).includes(q) ||
      u.unitType.name.toLowerCase().includes(q) ||
      u.occupancies.some((o) => o.person.fullName.toLowerCase().includes(q))
    );
  });

  const filteredPersons = q
    ? persons.filter(
        (p) =>
          p.fullName.toLowerCase().includes(q) ||
          p.nationalId.toLowerCase().includes(q) ||
          p.waPhone.toLowerCase().includes(q) ||
          (p.email ?? '').toLowerCase().includes(q) ||
          (p.occupancies ?? []).some((o) => o.unit.number.toLowerCase().includes(q)),
      )
    : persons;

  const unitsPager = usePagination(filteredUnits, {
    resetKey: `${q}|${unitFilter}|${tenantId ?? ''}`,
  });
  const personsPager = usePagination(filteredPersons, {
    resetKey: `${q}|${tenantId ?? ''}`,
  });

  return (
    <section className="internal-page">
      <ModuleHero
        eyebrow="DIRECTORIO Y PROPIEDADES"
        title="Catastro y ocupaciones"
        description="Administra departamentos, locales, propietarios y arrendatarios en un solo flujo."
        icon={Users}
        actions={
          <>
            <div className="h-dropdown-wrap" ref={csvMenuRef}>
              <button
                type="button"
                className="h-btn-outline"
                aria-expanded={csvMenuOpen}
                aria-haspopup="menu"
                onClick={() => setCsvMenuOpen((prev) => !prev)}
              >
                <Download size={14} /> Importar / Exportar <ChevronDown size={14} />
              </button>
              {csvMenuOpen && (
                <div className="h-dropdown-menu" role="menu">
                  {canEdit && (
                    <button
                      type="button"
                      role="menuitem"
                      className="h-dropdown-item"
                      onClick={() => {
                        setCsvMenuOpen(false);
                        setImportDrawerOpen(true);
                      }}
                    >
                      <Upload size={14} /> Importar CSV masivo
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    className="h-dropdown-item"
                    onClick={handleExportCsv}
                  >
                    <Download size={14} /> Exportar unidades (CSV)
                  </button>
                </div>
              )}
            </div>

            {canEdit &&
              (tab === 'units' ? (
                <button type="button" className="h-btn-dark" onClick={openCreateUnit}>
                  <Plus size={15} /> Nueva unidad
                </button>
              ) : (
                <button type="button" className="h-btn-dark" onClick={openCreatePerson}>
                  <UserPlus size={15} /> Nueva persona
                </button>
              ))}
          </>
        }
      />

      {toast && <HabitatToast type="ok" text={toast} onClose={() => setToast(null)} />}
      {pageError && <HabitatToast type="err" text={pageError} onClose={() => setPageError(null)} />}

      <div className="h-kpi-strip">
        <article className="h-kpi-card">
          <span>Unidades</span>
          <strong>{units.length}</strong>
          <small>
            {occupiedCount} con ocupantes · {vacantCount} sin asignar
          </small>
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
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <HabitatTabs
            active={tab}
            onChange={(next) => {
              setTab(next);
              setSearchQuery('');
            }}
            items={[
              { key: 'units', label: `Unidades (${units.length})` },
              { key: 'persons', label: `Personas (${persons.length})` },
            ]}
          />
          {tab === 'units' && (
            <div className="h-filter-pills" role="group" aria-label="Filtrar unidades">
              <button
                type="button"
                className={`h-filter-pill ${unitFilter === 'all' ? 'h-filter-pill-active' : ''}`}
                onClick={() => setUnitFilter('all')}
              >
                Todas ({units.length})
              </button>
              <button
                type="button"
                className={`h-filter-pill ${unitFilter === 'vacant' ? 'h-filter-pill-active' : ''}`}
                onClick={() => setUnitFilter('vacant')}
              >
                Sin ocupantes ({vacantCount})
              </button>
              <button
                type="button"
                className={`h-filter-pill ${unitFilter === 'suspended' ? 'h-filter-pill-active' : ''}`}
                onClick={() => setUnitFilter('suspended')}
              >
                Suspendidas ({suspendedCount})
              </button>
            </div>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '0 1 300px', width: '100%' }}>
          <Search size={15} style={{ color: 'var(--muted-foreground)' }} />
          <input
            type="search"
            aria-label="Buscar en catastro"
            placeholder={
              tab === 'units'
                ? 'Buscar depto., piso, tipología o residente...'
                : 'Buscar nombre, cédula, teléfono o unidad...'
            }
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="h-input"
          />
        </div>
      </div>

      {tab === 'units' ? (
        units.length === 0 ? (
          <div className="h-panel" style={{ color: 'var(--muted-foreground)', fontSize: '13.5px' }}>
            Aún no hay unidades registradas. Crea la primera con «Nueva unidad».
          </div>
        ) : (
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
                      {searchQuery
                        ? `Ninguna unidad coincide con «${searchQuery}».`
                        : unitFilter === 'vacant'
                          ? 'Todas las unidades tienen ocupantes asignados.'
                          : 'No hay unidades suspendidas en este momento.'}
                    </td>
                  </tr>
                ) : (
                  unitsPager.items.map((u) => (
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
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' }}>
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
                                      title="Editar rol o vigencia"
                                      aria-label={`Editar ocupación de ${o.person.fullName}`}
                                      onClick={() =>
                                        setOccupancyDrawerMode({
                                          kind: 'edit',
                                          occupancyId: o.id,
                                          personName: o.person.fullName,
                                          unitNumber: u.number,
                                          role: o.role,
                                          validFrom: o.validFrom,
                                          validTo: o.validTo,
                                        })
                                      }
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
                                      onClick={() => void handleDeleteOccupancy(o.id, `${o.person.fullName} de ${u.number}`)}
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
                          {canEdit ? (
                            <button
                              type="button"
                              className="h-inline-add-pill"
                              title={`Agregar ocupante a ${u.number}`}
                              onClick={() => setOccupancyDrawerMode({ kind: 'from-unit', unit: u })}
                            >
                              <Plus size={11} />
                              {u.occupancies.length > 0 ? 'Agregar' : 'Asignar ocupante'}
                            </button>
                          ) : u.occupancies.length === 0 ? (
                            <span style={{ color: 'var(--muted-foreground)' }}>—</span>
                          ) : null}
                        </div>
                      </td>
                      <td>
                        <StatusBadge status={u.isActive ? 'ACTIVE' : 'INACTIVE'} />
                        {u.suspendedUntil && new Date(u.suspendedUntil).getTime() > nowMs && (
                          <div style={{ fontSize: '11px', color: '#b7544d', marginTop: '2px' }}>
                            Suspendida hasta {u.suspendedUntil.slice(0, 10)}
                          </div>
                        )}
                      </td>
                      {canEdit && (
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <button
                            type="button"
                            className="h-btn-outline h-btn-sm"
                            style={{ marginRight: '6px' }}
                            onClick={() => openEditUnit(u, 'details')}
                          >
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
            <TablePagination {...unitsPager.props} itemLabel="unidades" />
          </div>
        )
      ) : persons.length === 0 ? (
        <div className="h-panel" style={{ color: 'var(--muted-foreground)', fontSize: '13.5px' }}>
          Aún no hay personas registradas. Registra la primera con «Nueva persona» o al crear una unidad.
        </div>
      ) : (
        <div className="h-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Nombre</th>
                <th>Cédula (enmascarada)</th>
                <th>WhatsApp</th>
                <th>Correo</th>
                <th>Unidades asignadas</th>
                {canEdit && <th style={{ textAlign: 'right' }}>Acciones</th>}
              </tr>
            </thead>
            <tbody>
              {filteredPersons.length === 0 ? (
                <tr>
                  <td colSpan={canEdit ? 6 : 5} style={{ textAlign: 'center', padding: '24px', color: 'var(--muted-foreground)' }}>
                    Ninguna persona coincide con «{searchQuery}».
                  </td>
                </tr>
              ) : (
                personsPager.items.map((p) => {
                  const personOccs = p.occupancies ?? [];
                  return (
                    <tr key={p.id}>
                      <td style={{ fontWeight: 600 }}>{p.fullName}</td>
                      <td style={{ fontFamily: 'monospace' }}>{p.nationalId}</td>
                      <td>{p.waPhone}</td>
                      <td>{p.email ?? '—'}</td>
                      <td style={{ fontSize: '12.5px' }}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' }}>
                          {personOccs.map((occ) => {
                            const roleMeta = getOccupancyRoleMeta(occ.role);
                            return (
                              <span
                                key={occ.id}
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
                                <span style={{ fontWeight: 600 }}>{occ.unit.number}</span>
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
                                      title="Editar rol o vigencia"
                                      aria-label={`Editar ocupación en ${occ.unit.number}`}
                                      onClick={() =>
                                        setOccupancyDrawerMode({
                                          kind: 'edit',
                                          occupancyId: occ.id,
                                          personName: p.fullName,
                                          unitNumber: occ.unit.number,
                                          role: occ.role,
                                          validFrom: occ.validFrom,
                                          validTo: occ.validTo,
                                        })
                                      }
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
                                      title="Quitar de esta unidad"
                                      aria-label={`Quitar a ${p.fullName} de ${occ.unit.number}`}
                                      onClick={() => void handleDeleteOccupancy(occ.id, `${p.fullName} de ${occ.unit.number}`)}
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
                          {canEdit ? (
                            <button
                              type="button"
                              className="h-inline-add-pill"
                              title={`Asignar unidad a ${p.fullName}`}
                              onClick={() => setOccupancyDrawerMode({ kind: 'from-person', person: p })}
                            >
                              <Plus size={11} />
                              {personOccs.length > 0 ? 'Otra unidad' : 'Asignar unidad'}
                            </button>
                          ) : personOccs.length === 0 ? (
                            <span style={{ color: 'var(--muted-foreground)' }}>—</span>
                          ) : null}
                        </div>
                      </td>
                      {canEdit && (
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <button
                            type="button"
                            className="h-btn-outline h-btn-sm"
                            style={{ marginRight: '6px' }}
                            onClick={() => openEditPerson(p)}
                          >
                            <Pencil size={12} /> Editar
                          </button>
                          <button
                            type="button"
                            className="h-btn-danger h-btn-sm"
                            aria-label={`Eliminar a ${p.fullName}`}
                            title={`Eliminar a ${p.fullName}`}
                            onClick={() => void handleDeletePerson(p)}
                          >
                            <Trash2 size={12} />
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
          <TablePagination {...personsPager.props} itemLabel="personas" />
        </div>
      )}

      <UnitDrawer
        open={unitDrawerOpen}
        editingUnit={editingUnit}
        initialEditTab={unitDrawerInitialTab}
        unitTypes={unitTypes}
        persons={persons}
        feePerSqmCents={feePerSqmCents}
        tenantTimezone={tenantTimezone}
        apiFetch={apiFetch}
        onClose={() => {
          setUnitDrawerOpen(false);
          setEditingUnitId(null);
        }}
        onSaved={async (message, options) => {
          setToast(message);
          if (!options?.keepOpen) {
            setUnitDrawerOpen(false);
            setEditingUnitId(null);
          }
          await loadData();
        }}
      />

      <PersonDrawer
        open={personDrawerOpen}
        editingPerson={editingPerson}
        units={units}
        tenantTimezone={tenantTimezone}
        apiFetch={apiFetch}
        onClose={() => {
          setPersonDrawerOpen(false);
          setEditingPersonId(null);
        }}
        onSaved={async (message) => {
          setToast(message);
          await loadData();
        }}
        onAssignUnit={(person) => {
          setPersonDrawerOpen(false);
          setOccupancyDrawerMode({ kind: 'from-person', person });
        }}
        onEditOccupancy={(person, occ) => {
          setPersonDrawerOpen(false);
          setOccupancyDrawerMode({
            kind: 'edit',
            occupancyId: occ.id,
            personName: person.fullName,
            unitNumber: occ.unit.number,
            role: occ.role,
            validFrom: occ.validFrom,
            validTo: occ.validTo,
          });
        }}
        onDeleteOccupancy={handleDeleteOccupancy}
      />

      <OccupancyDrawer
        mode={occupancyDrawerMode}
        units={units}
        persons={persons}
        tenantTimezone={tenantTimezone}
        apiFetch={apiFetch}
        onClose={() => setOccupancyDrawerMode(null)}
        onSaved={async (message) => {
          setToast(message);
          await loadData();
        }}
      />

      <ImportDrawer
        open={importDrawerOpen}
        unitTypes={unitTypes}
        tenantTimezone={tenantTimezone}
        apiFetch={apiFetch}
        onClose={() => setImportDrawerOpen(false)}
        onImported={async (message) => {
          setToast(message);
          await loadData();
        }}
      />
    </section>
  );
}
