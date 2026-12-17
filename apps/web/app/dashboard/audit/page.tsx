'use client';

import { useCallback, useEffect, useState } from 'react';
import { Activity, Download, Search } from 'lucide-react';
import { Money, StatusBadge } from '@mouvai/ui';
import { DomainTag, ModuleHero } from '../../../components/habitat-ui';
import { useDashboard } from '../../../lib/dashboard-context';
import { formatDateTimeInZone } from '../../../lib/zoned-time';
import { downloadCsv } from '../../../lib/export-csv';
import {
  getAuditActionLabel,
  getAuditChannelMeta,
  getAuditEntityLabel,
  getLedgerTypeMeta,
} from '../../../lib/labels';

interface AuditRow {
  id: string;
  action: string;
  entity: string;
  actorType: string;
  channel: string;
  createdAt: string;
}

interface ReportSummary {
  reservationsByStatus: Array<{ status: string; count: number }>;
  ledgerByType: Array<{ type: string; count: number; totalCents: number }>;
  ticketsByCategory: Array<{ category: string; status: string; count: number }>;
}

export default function AuditPage() {
  const { me, tenantId, tenantTimezone, apiFetch } = useDashboard();
  const activeTenantCode = me.tenants.find((t) => t.id === tenantId)?.code ?? 'edificio';
  const [logs, setLogs] = useState<AuditRow[]>([]);
  const [summary, setSummary] = useState<ReportSummary | null>(null);
  const [searchQuery, setSearchQuery] = useState('');

  const loadData = useCallback(async () => {
    if (!tenantId) return;
    const [l, s] = await Promise.all([
      apiFetch<AuditRow[]>('/audit/logs'),
      apiFetch<ReportSummary>('/audit/reports/summary'),
    ]);
    setLogs(l);
    setSummary(s);
  }, [apiFetch, tenantId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  return (
    <section className="internal-page">
      <ModuleHero
        eyebrow="TRAZABILIDAD Y REPORTES"
        title="Auditoría y reportes operativos"
        description="Bitácora inmutable de solo inserción y métricas consolidadas del edificio listas para exportar."
        icon={Activity}
        actions={
          <button
            type="button"
            className="h-btn-dark"
            onClick={() =>
              downloadCsv(
                `auditoria-${activeTenantCode}.csv`,
                ['Fecha', 'Acción', 'Entidad', 'Actor', 'Canal'],
                logs.map((l) => [l.createdAt, l.action, l.entity, l.actorType, l.channel]),
              )
            }
          >
            <Download size={14} /> Exportar bitácora CSV
          </button>
        }
      />

      {summary && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '14px' }}>
          <div className="h-panel">
            <h2 style={{ margin: '0 0 12px', fontSize: '15px' }}>Reservas por estado</h2>
            {summary.reservationsByStatus.length === 0 ? (
              <span style={{ fontSize: '13px', color: 'var(--muted-foreground)' }}>Sin datos</span>
            ) : (
              summary.reservationsByStatus.map((r) => (
                <div key={r.status} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '13px', padding: '6px 0', borderTop: '1px solid #f0eee9' }}>
                  <StatusBadge status={r.status} />
                  <strong>{r.count}</strong>
                </div>
              ))
            )}
          </div>
          <div className="h-panel">
            <h2 style={{ margin: '0 0 12px', fontSize: '15px' }}>Movimientos por concepto</h2>
            {summary.ledgerByType.length === 0 ? (
              <span style={{ fontSize: '13px', color: 'var(--muted-foreground)' }}>Sin datos</span>
            ) : (
              summary.ledgerByType.map((l) => {
                const meta = getLedgerTypeMeta(l.type);
                return (
                  <div key={l.type} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: '13px', padding: '6px 0', borderTop: '1px solid #f0eee9' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                      <DomainTag compact label={meta.label} bg={meta.bg} color={meta.color} />
                      <span style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>({l.count})</span>
                    </span>
                    <strong>
                      <Money cents={l.totalCents} />
                    </strong>
                  </div>
                );
              })
            )}
          </div>
          <div className="h-panel">
            <h2 style={{ margin: '0 0 12px', fontSize: '15px' }}>Incidencias por categoría</h2>
            {summary.ticketsByCategory.length === 0 ? (
              <span style={{ fontSize: '13px', color: 'var(--muted-foreground)' }}>Sin datos</span>
            ) : (
              summary.ticketsByCategory.map((t, idx) => (
                <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: '13px', padding: '6px 0', borderTop: '1px solid #f0eee9' }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    <span>{t.category}</span>
                    <StatusBadge status={t.status} />
                  </span>
                  <strong>{t.count}</strong>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {(() => {
        const q = searchQuery.trim().toLowerCase();
        const filteredLogs = q
          ? logs.filter((l) => {
              const actionLabel = getAuditActionLabel(l.action).toLowerCase();
              const entityLabel = getAuditEntityLabel(l.entity).toLowerCase();
              const channelLabel = getAuditChannelMeta(l.channel).label.toLowerCase();
              return (
                actionLabel.includes(q) ||
                l.action.toLowerCase().includes(q) ||
                entityLabel.includes(q) ||
                l.entity.toLowerCase().includes(q) ||
                channelLabel.includes(q) ||
                l.channel.toLowerCase().includes(q)
              );
            })
          : logs;
        return (
          <div className="h-table-wrap">
            <div style={{ padding: '14px 20px 10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '13px', fontWeight: 600 }}>
                Eventos recientes{' '}
                <span style={{ fontWeight: 400, color: 'var(--muted-foreground)' }}>
                  ({filteredLogs.length} de {logs.length})
                </span>
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '0 1 300px', width: '100%' }}>
                <Search size={15} style={{ color: 'var(--muted-foreground)' }} />
                <input
                  type="search"
                  aria-label="Filtrar bitácora"
                  placeholder="Filtrar por acción, entidad o canal..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="h-input"
                />
              </div>
            </div>
            <table>
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Acción</th>
                  <th>Entidad</th>
                  <th>Canal</th>
                </tr>
              </thead>
              <tbody>
                {filteredLogs.length === 0 ? (
                  <tr>
                    <td colSpan={4} style={{ textAlign: 'center', padding: '24px', color: 'var(--muted-foreground)' }}>
                      {logs.length === 0 ? 'No hay eventos registrados aún.' : 'Ningún evento coincide con el filtro.'}
                    </td>
                  </tr>
                ) : (
                  filteredLogs.map((l) => {
                    const channelMeta = getAuditChannelMeta(l.channel);
                    return (
                      <tr key={l.id}>
                        <td style={{ fontSize: '12.5px', color: 'var(--muted-foreground)' }}>
                          {formatDateTimeInZone(l.createdAt, tenantTimezone, { dateStyle: 'short', timeStyle: 'medium' })}
                        </td>
                        <td style={{ fontWeight: 600 }} title={l.action}>
                          {getAuditActionLabel(l.action)}
                        </td>
                        <td title={l.entity}>{getAuditEntityLabel(l.entity)}</td>
                        <td>
                          <DomainTag compact label={channelMeta.label} bg={channelMeta.bg} color={channelMeta.color} title={l.channel} />
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        );
      })()}
    </section>
  );
}
