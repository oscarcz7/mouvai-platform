'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  Download,
  FileText,
  MessageSquare,
  MessageSquareOff,
  Play,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { StatusBadge } from '@mouvai/ui';
import {
  HabitatDrawer,
  HabitatTabs,
  HabitatToast,
  ModuleHero,
  SearchableSelect,
  TablePagination,
  usePagination,
} from '../../../components/habitat-ui';
import { API_BASE_URL } from '../../../lib/api/session';
import { useDashboard } from '../../../lib/dashboard-context';
import { formatDateTimeInZone } from '../../../lib/zoned-time';

interface TenantDocumentRow {
  id: string;
  title: string;
  category: 'MANUAL' | 'BYLAWS' | 'TARIFF' | 'CIRCULAR' | 'OTHER';
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  version: number;
  status: 'PROCESSING' | 'READY' | 'FAILED';
  errorMessage?: string | null;
  enabledForBot: boolean;
  chunkCount: number;
  createdAt: string;
  updatedAt: string;
}

interface MissingDecisionItem {
  fieldPath: string;
  question: string;
  suggestedDefault: string;
  reason: string;
}

interface OnboardingDraftRow {
  id: string;
  sourceDocumentIds: string[];
  status: 'EXTRACTING' | 'READY_FOR_REVIEW' | 'APPLIED' | 'DISCARDED' | 'FAILED';
  extractedConfig: Record<string, unknown>;
  missingDecisions: MissingDecisionItem[];
  reviewedBy?: string | null;
  appliedAt?: string | null;
  createdAt: string;
}

interface ActiveHandoffRow {
  waId: string;
  handoffUntil: string;
  personName: string | null;
}

interface HandoffMessageRow {
  id: string;
  direction: string;
  messageType: string;
  bodyText: string | null;
  receivedAt: string;
}

function tryParseDraft(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const CATEGORY_LABELS: Record<TenantDocumentRow['category'], string> = {
  MANUAL: 'Manual de áreas',
  BYLAWS: 'Reglamento interno',
  TARIFF: 'Tarifario',
  CIRCULAR: 'Circular / aviso',
  OTHER: 'Otro documento',
};

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(new Error('No se pudo leer el archivo seleccionado.'));
    reader.readAsDataURL(file);
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function DocumentsAndOnboardingPage() {
  const { me, tenantId, tenantTimezone, apiFetch } = useDashboard();
  const [tab, setTab] = useState<'documents' | 'drafts' | 'handoffs'>('documents');
  const [documents, setDocuments] = useState<TenantDocumentRow[]>([]);
  const [drafts, setDrafts] = useState<OnboardingDraftRow[]>([]);
  const [handoffs, setHandoffs] = useState<ActiveHandoffRow[]>([]);
  const [selectedDraft, setSelectedDraft] = useState<OnboardingDraftRow | null>(null);
  const [draftJsonText, setDraftJsonText] = useState('');
  const [selectedHandoff, setSelectedHandoff] = useState<ActiveHandoffRow | null>(null);
  const [handoffMessages, setHandoffMessages] = useState<HandoffMessageRow[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [replyText, setReplyText] = useState('');

  const [uploadDrawer, setUploadDrawer] = useState(false);
  const [replaceTarget, setReplaceTarget] = useState<TenantDocumentRow | null>(null);
  const [docTitle, setDocTitle] = useState('');
  const [docCategory, setDocCategory] = useState<TenantDocumentRow['category']>('MANUAL');
  const [docFile, setDocFile] = useState<File | null>(null);
  const [docEnabledForBot, setDocEnabledForBot] = useState(true);
  const [docTextOverride, setDocTextOverride] = useState('');

  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const canManage = me.role === 'SUPERADMIN' || me.role === 'ADMIN';

  const loadAll = useCallback(async () => {
    if (!tenantId) return;
    try {
      const [docs, drfs, hoffs] = await Promise.all([
        apiFetch<TenantDocumentRow[]>('/documents'),
        canManage ? apiFetch<OnboardingDraftRow[]>('/onboarding/drafts') : Promise.resolve([]),
        canManage ? apiFetch<ActiveHandoffRow[]>('/messaging/handoffs') : Promise.resolve([]),
      ]);
      setDocuments(docs);
      setDrafts(drfs);
      setHandoffs(hoffs);
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'No se pudo cargar el repositorio documental.',
      });
    }
  }, [apiFetch, canManage, tenantId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleUpload(e: FormEvent) {
    e.preventDefault();
    if (!docFile) return;
    setBusy(true);
    setFeedback(null);
    try {
      const contentBase64 = await fileToBase64(docFile);
      const saved = await apiFetch<TenantDocumentRow>('/documents', {
        method: 'POST',
        body: {
          title: docTitle.trim() || docFile.name.replace(/\.[^.]+$/, ''),
          category: docCategory,
          fileName: docFile.name,
          mimeType: docFile.type || 'application/octet-stream',
          contentBase64,
          enabledForBot: docEnabledForBot,
          ...(docTextOverride.trim() ? { textOverride: docTextOverride.trim() } : {}),
        },
      });
      setUploadDrawer(false);
      setDocTitle('');
      setDocFile(null);
      setDocTextOverride('');
      setFeedback({
        type: 'ok',
        text: `Documento "${saved.title}" cargado e indexado (${saved.chunkCount} fragmentos para el bot).`,
      });
      await loadAll();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Error al subir documento.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleReplace(e: FormEvent) {
    e.preventDefault();
    if (!replaceTarget || !docFile) return;
    setBusy(true);
    setFeedback(null);
    try {
      const contentBase64 = await fileToBase64(docFile);
      const updated = await apiFetch<TenantDocumentRow>(`/documents/${replaceTarget.id}/replace`, {
        method: 'POST',
        body: {
          fileName: docFile.name,
          mimeType: docFile.type || 'application/octet-stream',
          contentBase64,
          ...(docTextOverride.trim() ? { textOverride: docTextOverride.trim() } : {}),
        },
      });
      setReplaceTarget(null);
      setDocFile(null);
      setDocTextOverride('');
      setFeedback({
        type: 'ok',
        text: `Nueva versión v${updated.version} cargada (${updated.chunkCount} fragmentos indexados).`,
      });
      await loadAll();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Error al reemplazar documento.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleBot(doc: TenantDocumentRow) {
    setBusy(true);
    setFeedback(null);
    try {
      await apiFetch(`/documents/${doc.id}`, {
        method: 'PATCH',
        body: { enabledForBot: !doc.enabledForBot },
      });
      setFeedback({
        type: 'ok',
        text: !doc.enabledForBot
          ? `"${doc.title}" activado para consultas del bot WhatsApp.`
          : `"${doc.title}" pausado para el bot WhatsApp.`,
      });
      await loadAll();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Error al actualizar documento.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleDownload(doc: TenantDocumentRow) {
    try {
      const { url } = await apiFetch<{ url: string; fileName: string; expiresAt: string }>(
        `/documents/${doc.id}/download-url`,
      );
      window.open(`${API_BASE_URL}${url}`, '_blank', 'noopener,noreferrer');
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'No se pudo generar el enlace.' });
    }
  }

  async function handleDeleteDoc(doc: TenantDocumentRow) {
    if (!window.confirm(`¿Eliminar "${doc.title}" y sus fragmentos indexados para el bot?`)) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiFetch(`/documents/${doc.id}`, { method: 'DELETE' });
      setFeedback({ type: 'ok', text: `Documento "${doc.title}" eliminado.` });
      await loadAll();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'No se pudo eliminar.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleExtractWithAi() {
    setBusy(true);
    setFeedback(null);
    try {
      const created = await apiFetch<OnboardingDraftRow & { extractorSource?: string }>('/onboarding/extract', {
        method: 'POST',
        body: {},
      });
      setSelectedDraft(created);
      setDraftJsonText(JSON.stringify(created.extractedConfig, null, 2));
      setTab('drafts');
      setFeedback({
        type: 'ok',
        text: `Borrador generado (${created.extractorSource === 'claude' ? 'Claude IA' : 'análisis estructurado'}). Revisa los vacíos y aprueba antes de aplicar.`,
      });
      await loadAll();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Error al extraer configuración.' });
    } finally {
      setBusy(false);
    }
  }

  function openDraftReview(draft: OnboardingDraftRow) {
    setSelectedDraft(draft);
    setDraftJsonText(JSON.stringify(draft.extractedConfig, null, 2));
  }

  async function handleSaveDraftEdits() {
    if (!selectedDraft) return;
    setBusy(true);
    setFeedback(null);
    try {
      const parsed = JSON.parse(draftJsonText) as Record<string, unknown>;
      const updated = await apiFetch<OnboardingDraftRow>(`/onboarding/drafts/${selectedDraft.id}`, {
        method: 'PATCH',
        body: { extractedConfig: parsed },
      });
      setSelectedDraft(updated);
      setFeedback({ type: 'ok', text: 'Cambios del borrador guardados.' });
      await loadAll();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'JSON inválido al guardar borrador.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleApplyDraft() {
    if (!selectedDraft) return;
    if (
      !window.confirm(
        '¿Aplicar este borrador al edificio activo? Actualizará parámetros, tipologías, áreas comunales, combos y parqueaderos.',
      )
    ) {
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      // Save latest JSON edits first if changed
      const parsed = JSON.parse(draftJsonText) as Record<string, unknown>;
      await apiFetch(`/onboarding/drafts/${selectedDraft.id}`, {
        method: 'PATCH',
        body: { extractedConfig: parsed },
      });
      await apiFetch(`/onboarding/drafts/${selectedDraft.id}/apply`, { method: 'POST' });
      setFeedback({
        type: 'ok',
        text: 'Configuración aplicada al edificio. El dashboard y el bot de WhatsApp ya operan con estas reglas.',
      });
      setSelectedDraft(null);
      await loadAll();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Error al aplicar el borrador.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleDiscardDraft(draftId: string) {
    if (!window.confirm('¿Descartar este borrador de onboarding?')) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiFetch(`/onboarding/drafts/${draftId}`, {
        method: 'PATCH',
        body: { status: 'DISCARDED' },
      });
      setFeedback({ type: 'ok', text: 'Borrador descartado.' });
      if (selectedDraft?.id === draftId) setSelectedDraft(null);
      await loadAll();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'No se pudo descartar el borrador.' });
    } finally {
      setBusy(false);
    }
  }

  async function openHandoffChat(h: ActiveHandoffRow) {
    setSelectedHandoff(h);
    setLoadingMessages(true);
    try {
      const msgs = await apiFetch<HandoffMessageRow[]>(`/messaging/handoffs/${encodeURIComponent(h.waId)}/messages`);
      setHandoffMessages(msgs);
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'No se pudo cargar el historial del chat.' });
    } finally {
      setLoadingMessages(false);
    }
  }

  async function handleSendHandoffReply(e: FormEvent) {
    e.preventDefault();
    if (!selectedHandoff || !replyText.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiFetch<{ sent: boolean }>(`/messaging/handoffs/${encodeURIComponent(selectedHandoff.waId)}/reply`, {
        method: 'POST',
        body: { text: replyText.trim() },
      });
      setReplyText('');
      setFeedback({
        type: 'ok',
        text: res.sent
          ? 'Respuesta enviada al residente por WhatsApp.'
          : 'Respuesta guardada en el historial (WhatsApp Cloud API no está conectado en este entorno).',
      });
      await openHandoffChat(selectedHandoff);
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'No se pudo enviar la respuesta.' });
    } finally {
      setBusy(false);
    }
  }

  function updateDraftField(mutate: (cfg: Record<string, unknown>) => void) {
    const parsed = tryParseDraft(draftJsonText);
    if (!parsed) return;
    const next = JSON.parse(JSON.stringify(parsed)) as Record<string, unknown>;
    mutate(next);
    setDraftJsonText(JSON.stringify(next, null, 2));
  }

  async function handleResumeHandoff(waId: string) {
    setBusy(true);
    setFeedback(null);
    try {
      await apiFetch(`/messaging/handoffs/${encodeURIComponent(waId)}/resume`, { method: 'POST' });
      setFeedback({ type: 'ok', text: 'Bot reactivado para esta conversación.' });
      await loadAll();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'No se pudo reactivar el bot.' });
    } finally {
      setBusy(false);
    }
  }

  const readyDocsCount = documents.filter((d) => d.status === 'READY').length;
  const totalChunks = documents.reduce((sum, d) => sum + d.chunkCount, 0);
  const parsedDraftForPager = selectedDraft ? tryParseDraft(draftJsonText) : null;
  const draftAmenitiesList = Array.isArray(parsedDraftForPager?.amenities)
    ? (parsedDraftForPager.amenities as Array<Record<string, unknown>>)
    : [];
  const documentsPager = usePagination(documents, { resetKey: tenantId ?? '' });
  const draftsPager = usePagination(drafts, { resetKey: tenantId ?? '' });
  const draftAmenitiesPager = usePagination(draftAmenitiesList, {
    defaultPageSize: 10,
    resetKey: selectedDraft?.id ?? '',
  });

  return (
    <section className="internal-page">
      <ModuleHero
        eyebrow="DOCUMENTOS, IA Y WHATSAPP"
        title="Documentos e IA"
        description="Sube manuales y reglamentos para el bot de WhatsApp, genera borradores de reglas con IA y atiende chats derivados."
        icon={FileText}
        actions={
          canManage &&
          (tab === 'handoffs' ? (
            <button type="button" className="h-btn-outline" disabled={busy} onClick={() => void loadAll()}>
              <RefreshCw size={14} /> Actualizar chats
            </button>
          ) : (
            <>
              <button
                type="button"
                className="h-btn-outline"
                disabled={busy || readyDocsCount === 0}
                onClick={() => void handleExtractWithAi()}
              >
                <Sparkles size={14} /> Extraer reglas con IA
              </button>
              <button
                type="button"
                className="h-btn-dark"
                onClick={() => {
                  setDocTitle('');
                  setDocCategory('MANUAL');
                  setDocFile(null);
                  setDocEnabledForBot(true);
                  setDocTextOverride('');
                  setUploadDrawer(true);
                }}
              >
                <Upload size={15} /> Subir documento
              </button>
            </>
          ))
        }
      />

      {feedback && (
        <HabitatToast type={feedback.type} text={feedback.text} onClose={() => setFeedback(null)} />
      )}

      <div className="h-kpi-strip">
        <article className="h-kpi-card">
          <span>Documentos cargados</span>
          <strong>{String(documents.length).padStart(2, '0')}</strong>
          <small>{readyDocsCount} listos para consulta</small>
        </article>
        <article className="h-kpi-card">
          <span>Secciones indexadas</span>
          <strong>{totalChunks}</strong>
          <small>listas para respuestas WhatsApp</small>
        </article>
        <article className="h-kpi-card">
          <span>Borradores IA</span>
          <strong>{drafts.length}</strong>
          <small>revisiones de configuración</small>
        </article>
        <article className="h-kpi-card">
          <span>Chats derivados</span>
          <strong>{handoffs.length}</strong>
          <small>en atención humana activa</small>
        </article>
      </div>

      <HabitatTabs
        active={tab}
        onChange={setTab}
        items={[
          { key: 'documents', label: `Repositorio (${documents.length})` },
          ...(canManage
            ? [
                { key: 'drafts' as const, label: `Borradores IA (${drafts.length})` },
                { key: 'handoffs' as const, label: `Atención humana (${handoffs.length})` },
              ]
            : []),
        ]}
      />

      {tab === 'documents' && (
        <div style={{ display: 'grid', gap: '12px' }}>
          {documents.length === 0 ? (
            <div className="h-panel" style={{ color: 'var(--muted-foreground)', fontSize: '13.5px' }}>
              Aún no hay documentos cargados para este edificio. Sube el Manual de Uso o Reglamento Interno para que el bot de WhatsApp responda preguntas y puedas generar la configuración con IA.
            </div>
          ) : (
            <div className="h-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Documento</th>
                    <th>Categoría</th>
                    <th>Versión</th>
                    <th>Fragmentos bot</th>
                    <th>Estado</th>
                    <th style={{ textAlign: 'right' }}>Acciones</th>
                  </tr>
                </thead>
                <tbody>
                  {documentsPager.items.map((doc) => (
                    <tr key={doc.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{doc.title}</div>
                        <div style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>
                          {doc.fileName} · {formatBytes(doc.sizeBytes)}
                        </div>
                        {doc.errorMessage && (
                          <div style={{ fontSize: '11.5px', color: '#b7544d', marginTop: '2px' }}>
                            {doc.errorMessage}
                          </div>
                        )}
                      </td>
                      <td>{CATEGORY_LABELS[doc.category]}</td>
                      <td>v{doc.version}</td>
                      <td>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12.5px' }}>
                          <Bot size={13} /> {doc.enabledForBot ? `${doc.chunkCount} activos` : 'Pausado'}
                        </span>
                      </td>
                      <td>
                        <StatusBadge status={doc.status === 'READY' ? 'ACTIVE' : doc.status} />
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'inline-flex', gap: '6px' }}>
                          <button type="button" className="h-btn-outline h-btn-sm" onClick={() => void handleDownload(doc)}>
                            <Download size={12} /> Descargar
                          </button>
                          {canManage && (
                            <>
                              <button
                                type="button"
                                className="h-btn-outline h-btn-sm"
                                disabled={busy}
                                onClick={() => void handleToggleBot(doc)}
                              >
                                {doc.enabledForBot ? 'Pausar bot' : 'Activar bot'}
                              </button>
                              <button
                                type="button"
                                className="h-btn-outline h-btn-sm"
                                onClick={() => {
                                  setReplaceTarget(doc);
                                  setDocFile(null);
                                  setDocTextOverride('');
                                }}
                              >
                                <RefreshCw size={12} /> Reemplazar
                              </button>
                              <button
                                type="button"
                                className="h-btn-danger h-btn-sm"
                                disabled={busy}
                                onClick={() => void handleDeleteDoc(doc)}
                              >
                                <Trash2 size={12} />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <TablePagination {...documentsPager.props} itemLabel="documentos" />
            </div>
          )}

          <div className="h-panel" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap', fontSize: '13px' }}>
            <span>
              <strong>Flujo de alta de edificio nuevo:</strong> 1) Sube manuales aquí → 2) Extrae y aprueba el borrador IA → 3) Carga departamentos y propietarios en Catastro.
            </span>
            <Link href="/dashboard/cadastre" className="h-btn-outline h-btn-sm">
              Ir a Importar Catastro →
            </Link>
          </div>
        </div>
      )}

      {tab === 'drafts' && canManage && (
        <div style={{ display: 'grid', gap: '14px' }}>
          {drafts.length === 0 ? (
            <div className="h-panel" style={{ color: 'var(--muted-foreground)', fontSize: '13.5px' }}>
              Aún no hay borradores de extracción IA. Sube al menos un documento y haz clic en «Extraer reglas con IA».
            </div>
          ) : (
            <div className="h-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Fecha</th>
                    <th>Documentos fuente</th>
                    <th>Vacíos detectados</th>
                    <th>Estado</th>
                    <th style={{ textAlign: 'right' }}>Acciones</th>
                  </tr>
                </thead>
                <tbody>
                  {draftsPager.items.map((d) => (
                    <tr key={d.id}>
                      <td>{formatDateTimeInZone(d.createdAt, tenantTimezone)}</td>
                      <td>{d.sourceDocumentIds.length} documento(s)</td>
                      <td>{Array.isArray(d.missingDecisions) ? d.missingDecisions.length : 0} pendientes</td>
                      <td>
                        <StatusBadge
                          status={
                            d.status === 'APPLIED'
                              ? 'APPROVED'
                              : d.status === 'READY_FOR_REVIEW'
                                ? 'PENDING'
                                : d.status
                          }
                        />
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <button type="button" className="h-btn-outline h-btn-sm" onClick={() => openDraftReview(d)}>
                          {d.status === 'APPLIED' ? 'Ver borrador' : 'Revisar y aplicar'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <TablePagination {...draftsPager.props} itemLabel="borradores" />
            </div>
          )}

          {selectedDraft && (
            <div className="h-panel" style={{ display: 'grid', gap: '16px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: '16px' }}>Revisión de borrador IA</h3>
                  <p style={{ margin: '2px 0 0', fontSize: '12.5px', color: 'var(--muted-foreground)' }}>
                    Revisa y ajusta los valores propuestos antes de aplicarlos al edificio. Nada cambia sin tu aprobación.
                  </p>
                </div>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  {selectedDraft.status !== 'APPLIED' && selectedDraft.status !== 'DISCARDED' && (
                    <>
                      <button
                        type="button"
                        className="h-btn-outline"
                        disabled={busy}
                        onClick={() => void handleDiscardDraft(selectedDraft.id)}
                      >
                        Descartar
                      </button>
                      <button type="button" className="h-btn-outline" disabled={busy} onClick={() => void handleSaveDraftEdits()}>
                        Guardar borrador
                      </button>
                      <button type="button" className="h-btn-dark" disabled={busy} onClick={() => void handleApplyDraft()}>
                        <Check size={14} /> Aplicar al edificio
                      </button>
                    </>
                  )}
                </div>
              </div>

              {Array.isArray(selectedDraft.missingDecisions) && selectedDraft.missingDecisions.length > 0 && (
                <div style={{ padding: '12px 14px', borderRadius: '12px', background: '#fdf5e6', border: '1px solid #ebd3a7', display: 'grid', gap: '8px' }}>
                  <div style={{ fontSize: '13px', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '6px', color: '#8a6816' }}>
                    <AlertTriangle size={14} /> Puntos no especificados en el documento ({selectedDraft.missingDecisions.length})
                  </div>
                  {selectedDraft.missingDecisions.map((m, idx) => (
                    <div key={idx} style={{ fontSize: '12.5px', borderTop: idx > 0 ? '1px solid #f0dfb8' : undefined, paddingTop: idx > 0 ? '6px' : 0 }}>
                      <div>
                        <strong>{m.question}</strong>
                      </div>
                      <div style={{ color: 'var(--muted-foreground)', fontSize: '12px' }}>
                        Valor sugerido: <strong>{m.suggestedDefault}</strong> · {m.reason}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {(() => {
                const parsed = tryParseDraft(draftJsonText);
                const disabled = selectedDraft.status === 'APPLIED' || selectedDraft.status === 'DISCARDED';
                if (!parsed) {
                  return (
                    <div className="h-notice h-notice-err">
                      <span>El JSON avanzado tiene un error de sintaxis. Corrígelo abajo para ver el editor visual.</span>
                    </div>
                  );
                }
                const s = (parsed.settings ?? {}) as Record<string, unknown>;
                const pk = (parsed.parking ?? {}) as Record<string, unknown>;
                const ams = Array.isArray(parsed.amenities) ? (parsed.amenities as Array<Record<string, unknown>>) : [];
                const uts = Array.isArray(parsed.unitTypes) ? (parsed.unitTypes as Array<Record<string, unknown>>) : [];
                const cancelPolicy = (s.cancellationPolicy ?? {}) as Record<string, unknown>;

                return (
                  <div style={{ display: 'grid', gap: '16px' }}>
                    <div style={{ padding: '14px 16px', borderRadius: '12px', border: '1px solid var(--border)', background: 'var(--background)', display: 'grid', gap: '12px' }}>
                      <strong style={{ fontSize: '13.5px' }}>Parámetros generales propuestos</strong>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '10px' }}>
                        <label className="h-field">
                          Garantía requerida (USD)
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            disabled={disabled}
                            value={((Number(s.depositRequiredCents ?? 0) || 0) / 100).toFixed(2)}
                            onChange={(e) =>
                              updateDraftField((cfg) => {
                                const st = ((cfg.settings ?? {}) as Record<string, unknown>);
                                st.depositRequiredCents = Math.round(Number(e.target.value || 0) * 100);
                                cfg.settings = st;
                              })
                            }
                            className="h-input"
                          />
                        </label>
                        <label className="h-field">
                          Tolerancia de mora (meses)
                          <input
                            type="number"
                            min="0"
                            disabled={disabled}
                            value={String(s.arrearsToleranceMonths ?? 2)}
                            onChange={(e) =>
                              updateDraftField((cfg) => {
                                const st = ((cfg.settings ?? {}) as Record<string, unknown>);
                                st.arrearsToleranceMonths = Number(e.target.value || 0);
                                cfg.settings = st;
                              })
                            }
                            className="h-input"
                          />
                        </label>
                        <label className="h-field">
                          Anticipación general (horas)
                          <input
                            type="number"
                            min="0"
                            disabled={disabled}
                            value={String(s.generalAdvanceHours ?? 24)}
                            onChange={(e) =>
                              updateDraftField((cfg) => {
                                const st = ((cfg.settings ?? {}) as Record<string, unknown>);
                                st.generalAdvanceHours = Number(e.target.value || 0);
                                cfg.settings = st;
                              })
                            }
                            className="h-input"
                          />
                        </label>
                        <label className="h-field">
                          Cancelación sin penalidad (h)
                          <input
                            type="number"
                            min="0"
                            disabled={disabled}
                            value={String(cancelPolicy.minHoursBefore ?? 24)}
                            onChange={(e) =>
                              updateDraftField((cfg) => {
                                const st = ((cfg.settings ?? {}) as Record<string, unknown>);
                                const cp = ((st.cancellationPolicy ?? {}) as Record<string, unknown>);
                                cp.minHoursBefore = Number(e.target.value || 0);
                                cp.cleaningFeeHandling = cp.cleaningFeeHandling ?? 'NON_REFUNDABLE';
                                st.cancellationPolicy = cp;
                                cfg.settings = st;
                              })
                            }
                            className="h-input"
                          />
                        </label>
                        <label className="h-field">
                          Parqueos de visitas (puestos)
                          <input
                            type="number"
                            min="0"
                            disabled={disabled}
                            value={String(pk.spots ?? 0)}
                            onChange={(e) =>
                              updateDraftField((cfg) => {
                                const p = ((cfg.parking ?? {}) as Record<string, unknown>);
                                p.spots = Number(e.target.value || 0);
                                cfg.parking = p;
                              })
                            }
                            className="h-input"
                          />
                        </label>
                        <label className="h-field">
                          Cortesía parqueo (min)
                          <input
                            type="number"
                            min="0"
                            disabled={disabled}
                            value={String(pk.freeMinutes ?? 180)}
                            onChange={(e) =>
                              updateDraftField((cfg) => {
                                const p = ((cfg.parking ?? {}) as Record<string, unknown>);
                                p.freeMinutes = Number(e.target.value || 0);
                                cfg.parking = p;
                              })
                            }
                            className="h-input"
                          />
                        </label>
                      </div>
                    </div>

                    <div style={{ display: 'grid', gap: '8px' }}>
                      <strong style={{ fontSize: '13.5px' }}>
                        Áreas comunales detectadas ({ams.length}) · Tipologías ({uts.length})
                      </strong>
                      {ams.length > 0 && (
                        <div className="h-table-wrap">
                          <table>
                            <thead>
                              <tr>
                                <th>Área</th>
                                <th>Modo</th>
                                <th>Aforo</th>
                                <th>Duración máx.</th>
                                <th>Limpieza</th>
                              </tr>
                            </thead>
                            <tbody>
                              {draftAmenitiesPager.items.map((a, idx) => (
                                <tr key={idx}>
                                  <td style={{ fontWeight: 600 }}>
                                    {String(a.name ?? a.code ?? 'Área')}
                                    <span style={{ marginLeft: '6px', fontSize: '11px', fontFamily: 'monospace', color: 'var(--muted-foreground)' }}>
                                      {String(a.code ?? '')}
                                    </span>
                                  </td>
                                  <td>{String(a.mode ?? 'SHARED')}</td>
                                  <td>{String(a.capacity ?? 10)} pers.</td>
                                  <td>{String(a.maxDurationMinutes ?? 120)} min</td>
                                  <td>USD {((Number(a.cleaningFeeCents ?? 0) || 0) / 100).toFixed(2)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                          <TablePagination {...draftAmenitiesPager.props} itemLabel="áreas" />
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}

              <details style={{ borderTop: '1px solid var(--border)', paddingTop: '10px' }}>
                <summary style={{ cursor: 'pointer', fontSize: '12.5px', fontWeight: 600, color: 'var(--muted-foreground)' }}>
                  Modo avanzado: ver o editar configuración completa (JSON)
                </summary>
                <div style={{ marginTop: '10px' }}>
                  <textarea
                    rows={14}
                    disabled={selectedDraft.status === 'APPLIED' || selectedDraft.status === 'DISCARDED'}
                    value={draftJsonText}
                    onChange={(e) => setDraftJsonText(e.target.value)}
                    className="h-input"
                    style={{ fontFamily: 'monospace', fontSize: '12px' }}
                  />
                </div>
              </details>
            </div>
          )}
        </div>
      )}

      {tab === 'handoffs' && canManage && (
        <div style={{ display: 'grid', gap: '14px' }}>
          {handoffs.length === 0 ? (
            <div className="h-panel" style={{ color: 'var(--muted-foreground)', fontSize: '13.5px', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <MessageSquareOff size={15} /> No hay conversaciones pausadas en atención humana en este momento.
            </div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '16px', alignItems: 'start' }}>
              <div style={{ display: 'grid', gap: '10px' }}>
                {handoffs.map((h) => (
                  <div
                    key={h.waId}
                    className="h-panel"
                    onClick={() => void openHandoffChat(h)}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: '14px 16px',
                      cursor: 'pointer',
                      borderColor: selectedHandoff?.waId === h.waId ? 'var(--primary)' : undefined,
                      background: selectedHandoff?.waId === h.waId ? '#fdf7f2' : undefined,
                    }}
                  >
                    <div>
                      <strong style={{ fontSize: '14px' }}>{h.personName ?? 'Residente'}</strong>
                      <div style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>
                        +{h.waId} · Pausado hasta {formatDateTimeInZone(h.handoffUntil, tenantTimezone)}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="h-btn-outline h-btn-sm"
                      disabled={busy}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleResumeHandoff(h.waId);
                      }}
                    >
                      <Play size={12} /> Reactivar bot
                    </button>
                  </div>
                ))}
              </div>

              <div className="h-panel" style={{ display: 'grid', gap: '12px' }}>
                {selectedHandoff ? (
                  <>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border)', paddingBottom: '10px' }}>
                      <div>
                        <strong style={{ fontSize: '14.5px' }}>{selectedHandoff.personName ?? 'Residente'}</strong>
                        <div style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>+{selectedHandoff.waId}</div>
                      </div>
                      <button
                        type="button"
                        className="h-btn-dark h-btn-sm"
                        disabled={busy}
                        onClick={() => void handleResumeHandoff(selectedHandoff.waId)}
                      >
                        <Play size={12} /> Devolver al asistente
                      </button>
                    </div>
                    <div
                      style={{
                        display: 'grid',
                        gap: '8px',
                        maxHeight: '320px',
                        overflowY: 'auto',
                        padding: '8px',
                        borderRadius: '10px',
                        background: 'var(--background)',
                      }}
                    >
                      {loadingMessages ? (
                        <span style={{ fontSize: '12.5px', color: 'var(--muted-foreground)' }}>Cargando mensajes…</span>
                      ) : handoffMessages.length === 0 ? (
                        <span style={{ fontSize: '12.5px', color: 'var(--muted-foreground)' }}>Sin mensajes recientes registrados.</span>
                      ) : (
                        handoffMessages.map((m) => (
                          <div
                            key={m.id}
                            style={{
                              justifySelf: m.direction === 'OUTBOUND' ? 'end' : 'start',
                              maxWidth: '85%',
                              padding: '8px 12px',
                              borderRadius: '12px',
                              background: m.direction === 'OUTBOUND' ? '#28251f' : '#ffffff',
                              color: m.direction === 'OUTBOUND' ? '#ffffff' : 'var(--foreground)',
                              border: m.direction === 'OUTBOUND' ? 'none' : '1px solid var(--border)',
                              fontSize: '13px',
                            }}
                          >
                            <div>{m.bodyText || `[${m.messageType}]`}</div>
                            <div style={{ fontSize: '10.5px', opacity: 0.7, marginTop: '3px' }}>
                              {formatDateTimeInZone(m.receivedAt, tenantTimezone)}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                    <form onSubmit={handleSendHandoffReply} style={{ display: 'flex', gap: '8px' }}>
                      <input
                        value={replyText}
                        onChange={(e) => setReplyText(e.target.value)}
                        placeholder="Escribe una respuesta directa por WhatsApp..."
                        className="h-input"
                        style={{ flex: 1 }}
                      />
                      <button type="submit" className="h-btn-dark" disabled={busy || !replyText.trim()}>
                        <Send size={14} /> Enviar
                      </button>
                    </form>
                  </>
                ) : (
                  <p style={{ margin: 0, fontSize: '13px', color: 'var(--muted-foreground)', display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <MessageSquare size={15} /> Selecciona una conversación para ver el historial y responder al residente.
                  </p>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      <HabitatDrawer
        open={uploadDrawer}
        title="Subir documento al edificio"
        subtitle="Se almacena de forma aislada por edificio y se indexa automáticamente para el bot de WhatsApp."
        onClose={() => setUploadDrawer(false)}
        width={480}
      >
        <form onSubmit={handleUpload} style={{ display: 'grid', gap: '14px' }}>
          <label className="h-field">
            Título del documento
            <input required value={docTitle} onChange={(e) => setDocTitle(e.target.value)} placeholder="ej. Manual de Áreas Comunales 2026" className="h-input" />
          </label>
          <label className="h-field">
            Categoría
            <SearchableSelect
              value={docCategory}
              onChange={(v) => setDocCategory(v as TenantDocumentRow['category'])}
              searchPlaceholder="Categoría..."
              options={[
                { value: 'MANUAL', label: 'Manual de áreas comunales' },
                { value: 'BYLAWS', label: 'Reglamento interno / estatutos' },
                { value: 'TARIFF', label: 'Tarifario / costos' },
                { value: 'CIRCULAR', label: 'Circular o comunicado' },
                { value: 'OTHER', label: 'Otro documento' },
              ]}
            />
          </label>
          <label className="h-field">
            Archivo (PDF, DOCX, MD, TXT o CSV — máx. 10 MB)
            <input
              type="file"
              required
              accept=".pdf,.docx,.md,.txt,.csv,.json"
              className="h-input"
              onChange={(e) => {
                const file = e.target.files?.[0] ?? null;
                setDocFile(file);
                if (file && !docTitle.trim()) {
                  setDocTitle(file.name.replace(/\.[^.]+$/, ''));
                }
              }}
            />
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
            <input type="checkbox" checked={docEnabledForBot} onChange={(e) => setDocEnabledForBot(e.target.checked)} />
            Habilitar para consultas del bot de WhatsApp (RAG)
          </label>
          <label className="h-field">
            Texto alternativo / corregido (opcional — útil si el PDF es escaneado)
            <textarea
              rows={4}
              value={docTextOverride}
              onChange={(e) => setDocTextOverride(e.target.value)}
              placeholder="Déjalo vacío para extraer el texto automáticamente del archivo."
              className="h-input"
            />
          </label>
          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={() => setUploadDrawer(false)}>
              Cancelar
            </button>
            <button type="submit" disabled={busy || !docFile} className="h-btn-dark">
              {busy ? 'Subiendo e indexando…' : 'Subir documento'}
            </button>
          </div>
        </form>
      </HabitatDrawer>

      <HabitatDrawer
        open={replaceTarget !== null}
        title={`Reemplazar "${replaceTarget?.title ?? ''}"`}
        subtitle="Incrementa la versión y reindexa automáticamente los fragmentos del bot."
        onClose={() => setReplaceTarget(null)}
        width={460}
      >
        <form onSubmit={handleReplace} style={{ display: 'grid', gap: '14px' }}>
          <label className="h-field">
            Nuevo archivo (PDF, DOCX, MD, TXT)
            <input
              type="file"
              required
              accept=".pdf,.docx,.md,.txt,.csv,.json"
              className="h-input"
              onChange={(e) => setDocFile(e.target.files?.[0] ?? null)}
            />
          </label>
          <label className="h-field">
            Texto alternativo (opcional)
            <textarea rows={4} value={docTextOverride} onChange={(e) => setDocTextOverride(e.target.value)} className="h-input" />
          </label>
          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={() => setReplaceTarget(null)}>
              Cancelar
            </button>
            <button type="submit" disabled={busy || !docFile} className="h-btn-dark">
              {busy ? 'Actualizando…' : 'Guardar nueva versión'}
            </button>
          </div>
        </form>
      </HabitatDrawer>
    </section>
  );
}
