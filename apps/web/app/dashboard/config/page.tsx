'use client';

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import {
  Bot,
  CalendarClock,
  Car,
  Clock3,
  Download,
  Pencil,
  Plus,
  Receipt,
  SlidersHorizontal,
  Trash2,
  Users,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import { type AmenityReservationPolicy } from '@mouvai/domain';
import { Money } from '@mouvai/ui';
import {
  DomainTag,
  HabitatDrawer,
  HabitatTabs,
  HabitatToast,
  ModuleHero,
  SearchableSelect,
  TablePagination,
  usePagination,
} from '../../../components/habitat-ui';
import { getAmenityModeMeta } from '../../../lib/labels';
import {
  type AccessRuleDto,
  type AmenityDto,
  catalogApi,
  type CleaningComboDto,
  type ParkingConfigDto,
  type TenantHolidayDto,
  type TenantSettingsDto,
  type UnitTypeDto,
} from '../../../lib/api/catalog';
import { useDashboard } from '../../../lib/dashboard-context';

const ROLES: Array<{ key: AccessRuleDto['occupancyRole']; label: string }> = [
  { key: 'OWNER_RESIDENT', label: 'Propietario' },
  { key: 'LONG_TERM_TENANT', label: 'Arrendatario fijo' },
  { key: 'OWNER_LANDLORD', label: 'Arrendador' },
  { key: 'AIRBNB_HOST', label: 'Anfitrión renta corta' },
  { key: 'AIRBNB_GUEST', label: 'Huésped renta corta' },
];

const SCHEDULE_DAYS: Array<{ key: string; fullKey: string; label: string }> = [
  { key: 'MON', fullKey: 'MONDAY', label: 'Lunes' },
  { key: 'TUE', fullKey: 'TUESDAY', label: 'Martes' },
  { key: 'WED', fullKey: 'WEDNESDAY', label: 'Miércoles' },
  { key: 'THU', fullKey: 'THURSDAY', label: 'Jueves' },
  { key: 'FRI', fullKey: 'FRIDAY', label: 'Viernes' },
  { key: 'SAT', fullKey: 'SATURDAY', label: 'Sábado' },
  { key: 'SUN', fullKey: 'SUNDAY', label: 'Domingo' },
];

type ScheduleMode = 'NONE' | 'ALL' | 'PER_DAY';
type DayScheduleMap = Record<string, { enabled: boolean; open: string; close: string }>;

function emptyDaySchedules(): DayScheduleMap {
  return Object.fromEntries(
    SCHEDULE_DAYS.map((d) => [d.key, { enabled: false, open: '08:00', close: '22:00' }]),
  );
}

function summarizeSchedule(schedule: AmenityDto['schedule']): string {
  if (!schedule) return 'Sin límite';
  if (schedule.all) return `${schedule.all.open}–${schedule.all.close}`;
  const active = SCHEDULE_DAYS.filter((d) => schedule[d.key] || schedule[d.fullKey]);
  if (active.length === 0) return 'Sin límite';
  if (active.length <= 2) {
    return active
      .map((d) => {
        const w = (schedule[d.key] ?? schedule[d.fullKey])!;
        return `${d.label.slice(0, 3)} ${w.open}–${w.close}`;
      })
      .join(' · ');
  }
  return `Por día (${active.length} días)`;
}

const PERIOD_LABELS: Record<'DAY' | 'WEEK' | 'MONTH', string> = {
  DAY: 'día',
  WEEK: 'semana',
  MONTH: 'mes',
};

type TabKey = 'settings' | 'amenities' | 'matrix' | 'unitTypes' | 'combos' | 'parking' | 'holidays';
type AmenityDrawerTab = 'general' | 'schedule' | 'limits' | 'pricing' | 'cancel';

function countAmenityOverrides(p: AmenityReservationPolicy | null | undefined): number {
  if (!p) return 0;
  let n = 0;
  for (const section of [p.schedule, p.limits, p.pricing, p.cancel, p.modify]) {
    if (section) {
      for (const v of Object.values(section)) {
        if (v !== undefined && v !== null && v !== '') n++;
      }
    }
  }
  return n;
}

function ConfigSectionCard({
  icon: Icon,
  title,
  description,
  badge,
  children,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  badge?: string;
  children: ReactNode;
}) {
  return (
    <section
      className="h-panel"
      style={{ display: 'grid', gap: '16px', padding: '20px 22px' }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '12px',
          paddingBottom: '12px',
          borderBottom: '1px solid var(--border)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '12px' }}>
          <span
            aria-hidden="true"
            style={{
              width: '34px',
              height: '34px',
              borderRadius: '10px',
              background: 'rgba(212, 82, 42, 0.1)',
              color: 'var(--primary)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
              marginTop: '1px',
            }}
          >
            <Icon size={17} strokeWidth={2} />
          </span>
          <div>
            <h2 style={{ margin: 0, fontSize: '15px', fontWeight: 700, letterSpacing: '-0.2px' }}>
              {title}
            </h2>
            <p style={{ margin: '3px 0 0', fontSize: '12.5px', color: 'var(--muted-foreground)', lineHeight: 1.45 }}>
              {description}
            </p>
          </div>
        </div>
        {badge && (
          <span
            style={{
              fontSize: '11px',
              fontWeight: 600,
              padding: '3px 9px',
              borderRadius: '999px',
              background: 'var(--muted)',
              color: 'var(--muted-foreground)',
              whiteSpace: 'nowrap',
            }}
          >
            {badge}
          </span>
        )}
      </div>
      {children}
    </section>
  );
}

function ToggleOptionCard({
  checked,
  disabled,
  onChange,
  title,
  description,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  title: string;
  description: string;
}) {
  return (
    <label
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: '12px',
        padding: '12px 14px',
        borderRadius: '12px',
        border: `1px solid ${checked ? 'rgba(212, 82, 42, 0.35)' : 'var(--border)'}`,
        background: checked ? 'rgba(212, 82, 42, 0.04)' : 'var(--background)',
        cursor: disabled ? 'default' : 'pointer',
        transition: 'border-color 140ms ease, background-color 140ms ease',
      }}
    >
      <input
        type="checkbox"
        disabled={disabled}
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        style={{ marginTop: '3px', width: '16px', height: '16px', accentColor: 'var(--primary)', flexShrink: 0 }}
      />
      <span style={{ display: 'grid', gap: '2px' }}>
        <strong style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--foreground)' }}>{title}</strong>
        <span style={{ fontSize: '12px', color: 'var(--muted-foreground)', lineHeight: 1.45 }}>{description}</span>
      </span>
    </label>
  );
}

function centsToDollars(cents: number): string {
  return (cents / 100).toFixed(2);
}

function dollarsToCents(val: string): number {
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

export default function BuildingConfigPage() {
  const { token, me, tenantId } = useDashboard();
  const [tab, setTab] = useState<TabKey>('settings');
  const [settings, setSettings] = useState<TenantSettingsDto | null>(null);
  const [unitTypes, setUnitTypes] = useState<UnitTypeDto[]>([]);
  const [amenities, setAmenities] = useState<AmenityDto[]>([]);
  const [combos, setCombos] = useState<CleaningComboDto[]>([]);
  const [holidays, setHolidays] = useState<TenantHolidayDto[]>([]);
  const [parking, setParking] = useState<ParkingConfigDto | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);

  // No business defaults: every field stays empty until the building's configuration is loaded.
  const [feePerSqm, setFeePerSqm] = useState('');
  const [depositDollars, setDepositDollars] = useState('');
  const [arrearsTolerance, setArrearsTolerance] = useState('');
  const [extraDeclared, setExtraDeclared] = useState('');
  const [extraUndeclared, setExtraUndeclared] = useState('');
  const [proofDeadline, setProofDeadline] = useState('');
  const [entryMargin, setEntryMargin] = useState('');
  const [generalAdvance, setGeneralAdvance] = useState('');
  const [shortNotice, setShortNotice] = useState('');
  const [weekStart, setWeekStart] = useState('MONDAY');
  const [feeDueDay, setFeeDueDay] = useState('');
  const [confirmWithCleaning, setConfirmWithCleaning] = useState(false);
  const [demoteOwner, setDemoteOwner] = useState(true);
  const [botInstructions, setBotInstructions] = useState('');
  const [cancelMinHours, setCancelMinHours] = useState('');
  const [cancelCleaning, setCancelCleaning] = useState<'NON_REFUNDABLE' | 'REFUNDABLE' | 'CREDIT'>('NON_REFUNDABLE');

  const [parkingSpots, setParkingSpots] = useState('');
  const [parkingFreeMins, setParkingFreeMins] = useState('');
  const [parkingOvertimeDollars, setParkingOvertimeDollars] = useState('');
  const [parkingRounding, setParkingRounding] = useState('CEIL_HOUR');
  const [parkingAlertMargin, setParkingAlertMargin] = useState('');

  const [amenityDrawer, setAmenityDrawer] = useState<'none' | 'create' | 'edit'>('none');
  const [amenityTab, setAmenityTab] = useState<AmenityDrawerTab>('general');
  const [amCode, setAmCode] = useState('');
  const [amName, setAmName] = useState('');
  const [amCapacity, setAmCapacity] = useState('');
  const [amDuration, setAmDuration] = useState('');
  const [amMode, setAmMode] = useState<AmenityDto['mode']>('SHARED');
  const [amAdvance, setAmAdvance] = useState<AmenityDto['advancePolicy']>('SHORT_NOTICE_ALLOWED');
  const [amScheduleMode, setAmScheduleMode] = useState<ScheduleMode>('ALL');
  const [amOpen, setAmOpen] = useState('08:00');
  const [amClose, setAmClose] = useState('22:00');
  const [amDaySchedules, setAmDaySchedules] = useState<DayScheduleMap>(() => emptyDaySchedules());
  const [amFreqPeriod, setAmFreqPeriod] = useState<'NONE' | 'DAY' | 'WEEK' | 'MONTH'>('WEEK');
  const [amFreqMax, setAmFreqMax] = useState('');
  const [amGuestQuota, setAmGuestQuota] = useState(true);
  const [amRequiresDeposit, setAmRequiresDeposit] = useState(false);
  const [amCleaningDollars, setAmCleaningDollars] = useState('0.00');
  const [amHasReader, setAmHasReader] = useState(true);
  // Spec 006b per-area policy overrides (blank = inherit from building defaults)
  const [polMinDuration, setPolMinDuration] = useState('');
  const [polStepMinutes, setPolStepMinutes] = useState('');
  const [polBufferMinutes, setPolBufferMinutes] = useState('');
  const [polMinAdvanceMin, setPolMinAdvanceMin] = useState('');
  const [polMaxAdvanceDays, setPolMaxAdvanceDays] = useState('');
  const [polMaxHoursDay, setPolMaxHoursDay] = useState('');
  const [polMaxActiveFuture, setPolMaxActiveFuture] = useState('');
  const [polScope, setPolScope] = useState<'UNIT' | 'PERSON'>('UNIT');
  const [polPoolKey, setPolPoolKey] = useState('');
  const [polExemptArrears, setPolExemptArrears] = useState(false);
  const [polPricingModel, setPolPricingModel] = useState<'' | 'FREE' | 'FLAT' | 'HOURLY' | 'PER_SLOT' | 'PER_ATTENDEE'>('');
  const [polUnitAmountUsd, setPolUnitAmountUsd] = useState('');
  const [polPaymentMode, setPolPaymentMode] = useState<'' | 'PREPAID' | 'POSTPAID_LEDGER' | 'APPROVAL_REQUIRED'>('');
  const [polDepositUsd, setPolDepositUsd] = useState('');
  const [polCancelMinH, setPolCancelMinH] = useState('');
  const [polCancelFeeUsd, setPolCancelFeeUsd] = useState('');
  const [polModifyEnabled, setPolModifyEnabled] = useState(true);
  const [polModifyMinH, setPolModifyMinH] = useState('');
  const [polModifyMaxChanges, setPolModifyMaxChanges] = useState('');

  const [holidayDrawer, setHolidayDrawer] = useState(false);
  const [holDate, setHolDate] = useState('');
  const [holName, setHolName] = useState('');
  const [holClosed, setHolClosed] = useState(true);

  const [utDrawer, setUtDrawer] = useState<'none' | 'create' | 'edit'>('none');
  const [utCode, setUtCode] = useState('');
  const [utName, setUtName] = useState('');
  const [utBedrooms, setUtBedrooms] = useState('');
  const [utGuests, setUtGuests] = useState('');

  const [comboDrawer, setComboDrawer] = useState(false);
  const [editingCombo, setEditingCombo] = useState<CleaningComboDto | null>(null);
  const [comboAmenityIds, setComboAmenityIds] = useState<string[]>([]);
  const [comboFeeDollars, setComboFeeDollars] = useState('');

  const canEdit = me.role === 'SUPERADMIN' || me.role === 'ADMIN';
  const ready = loadState === 'ready';

  const applySettings = useCallback((s: TenantSettingsDto | null) => {
    setSettings(s);
    setFeePerSqm(s ? centsToDollars(s.monthlyFeePerSqmCents ?? 0) : '');
    setDepositDollars(s ? centsToDollars(s.depositRequiredCents) : '');
    setArrearsTolerance(s ? String(s.arrearsToleranceMonths) : '');
    setExtraDeclared(s ? centsToDollars(s.extraGuestDeclaredCents) : '');
    setExtraUndeclared(s ? centsToDollars(s.extraGuestUndeclaredCents) : '');
    setProofDeadline(s ? String(s.paymentProofDeadlineMinutes) : '');
    setEntryMargin(s ? String(s.entryMarginMinutes) : '');
    setGeneralAdvance(s ? String(s.generalAdvanceHours) : '');
    setShortNotice(s ? String(s.shortNoticeAdvanceMinutes) : '');
    setWeekStart(s?.frequencyWeekStart || 'MONDAY');
    setFeeDueDay(s?.monthlyFeeDueDay !== undefined ? String(s.monthlyFeeDueDay) : '');
    setConfirmWithCleaning(Boolean(s?.confirmWithCleaningCharge));
    setDemoteOwner(s?.demoteOwnerWithLongTermTenant !== false);
    setBotInstructions(s?.botInstructions ?? '');
    setCancelMinHours(
      s?.cancellationPolicy?.minHoursBefore !== undefined ? String(s.cancellationPolicy.minHoursBefore) : '',
    );
    setCancelCleaning(s?.cancellationPolicy?.cleaningFeeHandling ?? 'NON_REFUNDABLE');
  }, []);

  const applyParking = useCallback((pk: ParkingConfigDto | null) => {
    setParking(pk);
    setParkingSpots(pk ? String(pk.spots) : '');
    setParkingFreeMins(pk ? String(pk.freeMinutes) : '');
    setParkingOvertimeDollars(pk ? centsToDollars(pk.overtimeFeeCentsPerHour) : '');
    setParkingRounding(pk?.rounding || 'CEIL_HOUR');
    setParkingAlertMargin(pk?.alertMarginMinutes !== undefined ? String(pk.alertMarginMinutes) : '');
  }, []);

  /** Reloads only the catalog lists (keeps unsaved edits in the settings/parking forms). */
  const reloadLists = useCallback(async () => {
    if (!tenantId) return;
    const [ut, am, cb, hol] = await Promise.all([
      catalogApi.listUnitTypes(token, tenantId),
      catalogApi.listAmenities(token, tenantId),
      catalogApi.listCombos(token, tenantId),
      catalogApi.listHolidays(token, tenantId).catch(() => []),
    ]);
    setUnitTypes(ut);
    setAmenities(am);
    setCombos(cb);
    setHolidays(hol);
  }, [token, tenantId]);

  const loadAll = useCallback(async () => {
    if (!tenantId) return;
    setLoadState('loading');
    setLoadError(null);
    try {
      const [s, pk] = await Promise.all([
        catalogApi.getSettings(token, tenantId),
        catalogApi.getParking(token, tenantId),
        reloadLists(),
      ]);
      applySettings(s);
      applyParking(pk);
      setLoadState('ready');
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'No se pudo cargar la configuración del edificio.');
      setLoadState('error');
    }
  }, [token, tenantId, reloadLists, applySettings, applyParking]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleSaveSettings(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !canEdit || !ready) return;
    setBusy(true);
    setFeedback(null);
    try {
      const saved = await catalogApi.saveSettings(token, tenantId, {
        monthlyFeePerSqmCents: dollarsToCents(feePerSqm),
        depositRequiredCents: dollarsToCents(depositDollars),
        arrearsToleranceMonths: Number(arrearsTolerance),
        extraGuestDeclaredCents: dollarsToCents(extraDeclared),
        extraGuestUndeclaredCents: dollarsToCents(extraUndeclared),
        paymentProofDeadlineMinutes: Number(proofDeadline),
        entryMarginMinutes: Number(entryMargin),
        generalAdvanceHours: Number(generalAdvance),
        shortNoticeAdvanceMinutes: Number(shortNotice),
        frequencyWeekStart: weekStart,
        monthlyFeeDueDay: Number(feeDueDay),
        confirmWithCleaningCharge: confirmWithCleaning,
        demoteOwnerWithLongTermTenant: demoteOwner,
        botInstructions: botInstructions.trim() || null,
        cancellationPolicy:
          cancelMinHours === ''
            ? null
            : {
                minHoursBefore: Number(cancelMinHours),
                cleaningFeeHandling: cancelCleaning,
              },
      });
      applySettings(saved);
      setFeedback({ type: 'ok', text: 'Parámetros del edificio guardados y registrados en auditoría.' });
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Error al guardar parámetros.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveParking(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !canEdit || !ready) return;
    setBusy(true);
    setFeedback(null);
    try {
      const saved = await catalogApi.saveParking(token, tenantId, {
        spots: Number(parkingSpots),
        freeMinutes: Number(parkingFreeMins),
        overtimeFeeCentsPerHour: dollarsToCents(parkingOvertimeDollars),
        rounding: parkingRounding,
        ...(parkingAlertMargin !== '' ? { alertMarginMinutes: Number(parkingAlertMargin) } : {}),
      });
      applyParking(saved);
      setFeedback({ type: 'ok', text: 'Configuración de parqueaderos actualizada.' });
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Error al guardar parqueaderos.' });
    } finally {
      setBusy(false);
    }
  }

  function openCreateAmenity() {
    setAmCode('');
    setAmName('');
    setAmCapacity('');
    setAmDuration('');
    setAmMode('SHARED');
    setAmAdvance('SHORT_NOTICE_ALLOWED');
    setAmScheduleMode('ALL');
    setAmOpen('08:00');
    setAmClose('22:00');
    setAmDaySchedules(emptyDaySchedules());
    setAmFreqPeriod('NONE');
    setAmFreqMax('');
    setAmGuestQuota(true);
    setAmRequiresDeposit(false);
    setAmCleaningDollars('0.00');
    setAmHasReader(true);
    setPolMinDuration('');
    setPolStepMinutes('');
    setPolBufferMinutes('');
    setPolMinAdvanceMin('');
    setPolMaxAdvanceDays('');
    setPolMaxHoursDay('');
    setPolMaxActiveFuture('');
    setPolScope('UNIT');
    setPolPoolKey('');
    setPolExemptArrears(false);
    setPolPricingModel('');
    setPolUnitAmountUsd('');
    setPolPaymentMode('');
    setPolDepositUsd('');
    setPolCancelMinH('');
    setPolCancelFeeUsd('');
    setPolModifyEnabled(true);
    setPolModifyMinH('');
    setPolModifyMaxChanges('');
    setAmenityTab('general');
    setAmenityDrawer('create');
  }

  function openEditAmenity(a: AmenityDto) {
    setAmCode(a.code);
    setAmName(a.name);
    setAmCapacity(String(a.capacity));
    setAmDuration(String(a.maxDurationMinutes));
    setAmMode(a.mode);
    setAmAdvance(a.advancePolicy);
    if (!a.schedule) {
      setAmScheduleMode('NONE');
      setAmOpen('08:00');
      setAmClose('22:00');
      setAmDaySchedules(emptyDaySchedules());
    } else if (a.schedule.all) {
      setAmScheduleMode('ALL');
      setAmOpen(a.schedule.all.open);
      setAmClose(a.schedule.all.close);
      setAmDaySchedules(emptyDaySchedules());
    } else {
      setAmScheduleMode('PER_DAY');
      setAmOpen('08:00');
      setAmClose('22:00');
      const nextDays = emptyDaySchedules();
      for (const d of SCHEDULE_DAYS) {
        const w = a.schedule[d.key] ?? a.schedule[d.fullKey];
        if (w) nextDays[d.key] = { enabled: true, open: w.open, close: w.close };
      }
      setAmDaySchedules(nextDays);
    }
    setAmFreqPeriod(a.frequency ? a.frequency.period : 'NONE');
    setAmFreqMax(a.frequency ? String(a.frequency.max) : '');
    setAmGuestQuota(a.appliesGuestQuota);
    setAmRequiresDeposit(a.requiresDeposit);
    setAmCleaningDollars(centsToDollars(a.cleaningFeeCents));
    setAmHasReader(a.hasReader);
    const p = a.reservationPolicy ?? {};
    setPolMinDuration(p.limits?.minDurationMinutes ? String(p.limits.minDurationMinutes) : '');
    setPolStepMinutes(p.schedule?.durationStepMinutes ? String(p.schedule.durationStepMinutes) : '');
    setPolBufferMinutes(p.schedule?.bufferMinutes ? String(p.schedule.bufferMinutes) : '');
    setPolMinAdvanceMin(
      p.limits?.minAdvanceMinutes !== undefined && p.limits?.minAdvanceMinutes !== null
        ? String(p.limits.minAdvanceMinutes)
        : '',
    );
    setPolMaxAdvanceDays(p.limits?.maxAdvanceDays ? String(p.limits.maxAdvanceDays) : '');
    setPolMaxHoursDay(p.limits?.maxHoursPerDay ? String(p.limits.maxHoursPerDay) : '');
    setPolMaxActiveFuture(p.limits?.maxActiveFuture ? String(p.limits.maxActiveFuture) : '');
    setPolScope(p.limits?.scope ?? 'UNIT');
    setPolPoolKey(p.limits?.quotaPoolKey ?? '');
    setPolExemptArrears(Boolean(p.limits?.exemptFromArrears));
    setPolPricingModel(p.pricing?.model ?? '');
    setPolUnitAmountUsd(
      p.pricing?.unitAmountCents !== undefined ? centsToDollars(p.pricing.unitAmountCents) : '',
    );
    setPolPaymentMode(p.pricing?.paymentMode ?? '');
    setPolDepositUsd(
      p.pricing?.depositCents !== undefined && p.pricing?.depositCents !== null
        ? centsToDollars(p.pricing.depositCents)
        : '',
    );
    setPolCancelMinH(
      p.cancel?.minHoursBefore !== undefined ? String(p.cancel.minHoursBefore) : '',
    );
    setPolCancelFeeUsd(p.cancel?.feeCents ? centsToDollars(p.cancel.feeCents) : '');
    setPolModifyEnabled(p.modify?.enabled !== false);
    setPolModifyMinH(
      p.modify?.minHoursBefore !== undefined ? String(p.modify.minHoursBefore) : '',
    );
    setPolModifyMaxChanges(
      p.modify?.maxChangesPerReservation !== undefined
        ? String(p.modify.maxChangesPerReservation)
        : '',
    );
    setAmenityTab('general');
    setAmenityDrawer('edit');
  }

  async function handleSaveAmenity(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !canEdit) return;
    if (!amCode.trim() || !amName.trim() || Number(amCapacity) < 1 || Number(amDuration) < 15) {
      setAmenityTab('general');
      setFeedback({
        type: 'err',
        text: 'Completa código, nombre, aforo (mín. 1) y duración máxima (mín. 15 min) en la pestaña General.',
      });
      return;
    }
    if (amFreqPeriod !== 'NONE' && (!amFreqMax || Number(amFreqMax) < 1)) {
      setAmenityTab('limits');
      setFeedback({
        type: 'err',
        text: 'Indica el número máximo de reservas para el límite de frecuencia seleccionado.',
      });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      let schedulePayload: AmenityDto['schedule'] = null;
      if (amScheduleMode === 'ALL') {
        schedulePayload = { all: { open: amOpen, close: amClose } };
      } else if (amScheduleMode === 'PER_DAY') {
        const perDay: Record<string, { open: string; close: string }> = {};
        for (const d of SCHEDULE_DAYS) {
          const entry = amDaySchedules[d.key];
          if (entry?.enabled) {
            perDay[d.key] = { open: entry.open, close: entry.close };
          }
        }
        schedulePayload = Object.keys(perDay).length > 0 ? perDay : null;
      }

      const policyPayload: AmenityReservationPolicy = {
        schedule: {
          ...(polStepMinutes !== '' ? { durationStepMinutes: Number(polStepMinutes) } : {}),
          ...(polBufferMinutes !== '' ? { bufferMinutes: Number(polBufferMinutes) } : {}),
        },
        limits: {
          ...(polMinDuration !== '' ? { minDurationMinutes: Number(polMinDuration) } : {}),
          ...(polMinAdvanceMin !== '' ? { minAdvanceMinutes: Number(polMinAdvanceMin) } : {}),
          ...(polMaxAdvanceDays !== '' ? { maxAdvanceDays: Number(polMaxAdvanceDays) } : {}),
          ...(polMaxHoursDay !== '' ? { maxHoursPerDay: Number(polMaxHoursDay) } : {}),
          ...(polMaxActiveFuture !== '' ? { maxActiveFuture: Number(polMaxActiveFuture) } : {}),
          ...(polScope !== 'UNIT' ? { scope: polScope } : {}),
          ...(polPoolKey.trim() ? { quotaPoolKey: polPoolKey.trim().toUpperCase() } : {}),
          ...(polExemptArrears ? { exemptFromArrears: true } : {}),
        },
        pricing: {
          ...(polPricingModel ? { model: polPricingModel } : {}),
          ...(polUnitAmountUsd !== '' ? { unitAmountCents: dollarsToCents(polUnitAmountUsd) } : {}),
          ...(polPaymentMode ? { paymentMode: polPaymentMode } : {}),
          ...(polDepositUsd !== '' ? { depositCents: dollarsToCents(polDepositUsd) } : {}),
        },
        cancel: {
          ...(polCancelMinH !== '' ? { minHoursBefore: Number(polCancelMinH) } : {}),
          ...(polCancelFeeUsd !== '' ? { feeCents: dollarsToCents(polCancelFeeUsd) } : {}),
        },
        modify: {
          ...(!polModifyEnabled ? { enabled: false } : {}),
          ...(polModifyMinH !== '' ? { minHoursBefore: Number(polModifyMinH) } : {}),
          ...(polModifyMaxChanges !== '' ? { maxChangesPerReservation: Number(polModifyMaxChanges) } : {}),
        },
      };
      const hasAnyPolicyOverride = Object.values(policyPayload).some(
        (sec) => sec && Object.keys(sec).length > 0,
      );

      await catalogApi.upsertAmenity(token, tenantId, {
        code: amCode.trim().toUpperCase(),
        name: amName.trim(),
        capacity: Number(amCapacity),
        maxDurationMinutes: Number(amDuration),
        mode: amMode,
        advancePolicy: amAdvance,
        schedule: schedulePayload,
        frequency: amFreqPeriod === 'NONE' ? null : { period: amFreqPeriod, max: Number(amFreqMax) },
        appliesGuestQuota: amGuestQuota,
        requiresDeposit: amRequiresDeposit,
        cleaningFeeCents: dollarsToCents(amCleaningDollars),
        hasReader: amHasReader,
        reservationPolicy: hasAnyPolicyOverride ? policyPayload : null,
      });
      setAmenityDrawer('none');
      setFeedback({ type: 'ok', text: `Área comunal "${amName}" guardada.` });
      await reloadLists();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Error al guardar área.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteAmenity(a: AmenityDto) {
    if (!tenantId || !canEdit) return;
    if (!window.confirm(`¿Eliminar el área "${a.name}"?`)) return;
    setFeedback(null);
    try {
      await catalogApi.deleteAmenity(token, tenantId, a.id);
      setFeedback({ type: 'ok', text: `Área "${a.name}" eliminada.` });
      await reloadLists();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'No se pudo eliminar el área.' });
    }
  }

  function openCreateUnitType() {
    setUtCode('');
    setUtName('');
    setUtBedrooms('');
    setUtGuests('');
    setUtDrawer('create');
  }

  function openEditUnitType(ut: UnitTypeDto) {
    setUtCode(ut.code);
    setUtName(ut.name);
    setUtBedrooms(String(ut.bedrooms ?? 1));
    setUtGuests(String(ut.includedGuests));
    setUtDrawer('edit');
  }

  async function handleSaveUnitType(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !canEdit) return;
    setBusy(true);
    setFeedback(null);
    try {
      await catalogApi.upsertUnitType(token, tenantId, {
        code: utCode.trim().toUpperCase(),
        name: utName.trim(),
        bedrooms: Number(utBedrooms),
        includedGuests: Number(utGuests),
      });
      setUtDrawer('none');
      setFeedback({ type: 'ok', text: `Tipología "${utName}" guardada.` });
      await reloadLists();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Error al guardar tipología.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteUnitType(ut: UnitTypeDto) {
    if (!tenantId || !canEdit) return;
    if (!window.confirm(`¿Eliminar la tipología "${ut.name}"?`)) return;
    setFeedback(null);
    try {
      await catalogApi.deleteUnitType(token, tenantId, ut.id);
      setFeedback({ type: 'ok', text: `Tipología "${ut.name}" eliminada.` });
      await reloadLists();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'No se pudo eliminar la tipología.' });
    }
  }

  async function handleSaveCombo(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !canEdit) return;
    setBusy(true);
    setFeedback(null);
    try {
      if (editingCombo) {
        await catalogApi.updateCombo(token, tenantId, editingCombo.id, {
          feeCents: dollarsToCents(comboFeeDollars),
        });
        setFeedback({ type: 'ok', text: 'Tarifa del combo actualizada.' });
      } else {
        await catalogApi.createCombo(token, tenantId, {
          amenityIds: comboAmenityIds,
          feeCents: dollarsToCents(comboFeeDollars),
        });
        setFeedback({ type: 'ok', text: 'Combo de limpieza creado.' });
      }
      setComboDrawer(false);
      setEditingCombo(null);
      setComboAmenityIds([]);
      await reloadLists();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Error al guardar combo.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteCombo(id: string) {
    if (!tenantId || !canEdit) return;
    if (!window.confirm('¿Eliminar este combo de limpieza?')) return;
    setFeedback(null);
    try {
      await catalogApi.deleteCombo(token, tenantId, id);
      setFeedback({ type: 'ok', text: 'Combo eliminado.' });
      await reloadLists();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Error al eliminar combo.' });
    }
  }

  async function handleSaveHoliday(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !canEdit) return;
    setBusy(true);
    setFeedback(null);
    try {
      await catalogApi.upsertHoliday(token, tenantId, {
        date: holDate,
        name: holName.trim(),
        closed: holClosed,
      });
      setHolidayDrawer(false);
      setHolDate('');
      setHolName('');
      setHolClosed(true);
      setFeedback({ type: 'ok', text: 'Feriado guardado.' });
      await reloadLists();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Error al guardar feriado.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteHoliday(id: string) {
    if (!tenantId || !canEdit) return;
    setFeedback(null);
    try {
      await catalogApi.deleteHoliday(token, tenantId, id);
      setFeedback({ type: 'ok', text: 'Feriado eliminado.' });
      await reloadLists();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Error al eliminar feriado.' });
    }
  }

  async function handleExportAddendum() {
    if (!tenantId) return;
    setFeedback(null);
    try {
      const summary = await catalogApi.getPolicySummary(token, tenantId);
      const blob = new Blob([summary.markdown], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `addendum-politicas-${summary.buildingName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`;
      a.click();
      URL.revokeObjectURL(url);
      setFeedback({ type: 'ok', text: 'Addendum de políticas exportado en Markdown.' });
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'No se pudo generar el addendum.' });
    }
  }

  async function toggleAccess(
    amenityId: string,
    occupancyRole: AccessRuleDto['occupancyRole'],
    currentAllowed: boolean,
  ) {
    if (!tenantId || !canEdit || busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      await catalogApi.setAccessRule(token, tenantId, {
        amenityId,
        occupancyRole,
        allowed: !currentAllowed,
      });
      setFeedback({ type: 'ok', text: 'Matriz de acceso actualizada y registrada en auditoría.' });
      await reloadLists();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'No se pudo actualizar la matriz.' });
    } finally {
      setBusy(false);
    }
  }

  const amenityNameById = new Map(amenities.map((a) => [a.id, a.name]));
  const paidAmenities = amenities.filter((a) => a.cleaningFeeCents > 0);
  const amenitiesPager = usePagination(amenities, { resetKey: tenantId ?? '' });
  const matrixPager = usePagination(amenities, { resetKey: tenantId ?? '' });
  const unitTypesPager = usePagination(unitTypes, { resetKey: tenantId ?? '' });

  return (
    <section className="internal-page">
      <ModuleHero
        eyebrow="REGLAS DEL EDIFICIO"
        title="Configurador del edificio"
        description="Define la alícuota por m², áreas comunales, permisos por rol, tipologías, combos de limpieza, parqueaderos y feriados."
        icon={SlidersHorizontal}
        actions={
          <>
            <button type="button" className="h-btn-outline" onClick={() => void handleExportAddendum()}>
              <Download size={14} /> Exportar resumen de reglas
            </button>
            {canEdit &&
              (tab === 'amenities' ? (
                <button type="button" className="h-btn-dark" onClick={openCreateAmenity}>
                  <Plus size={15} /> Nueva área comunal
                </button>
              ) : tab === 'unitTypes' ? (
                <button type="button" className="h-btn-dark" onClick={openCreateUnitType}>
                  <Plus size={15} /> Nueva tipología
                </button>
              ) : tab === 'combos' ? (
                <button type="button" className="h-btn-dark" onClick={() => setComboDrawer(true)}>
                  <Plus size={15} /> Nuevo combo
                </button>
              ) : tab === 'holidays' ? (
                <button type="button" className="h-btn-dark" onClick={() => setHolidayDrawer(true)}>
                  <Plus size={15} /> Nuevo feriado
                </button>
              ) : null)}
          </>
        }
      />

      <HabitatTabs
        active={tab}
        onChange={setTab}
        items={[
          { key: 'settings', label: 'Parámetros y Alícuota' },
          { key: 'amenities', label: `Áreas comunales (${amenities.length})` },
          { key: 'matrix', label: 'Matriz de acceso' },
          { key: 'unitTypes', label: `Tipologías (${unitTypes.length})` },
          { key: 'combos', label: `Combos (${combos.length})` },
          { key: 'parking', label: 'Parqueaderos' },
          { key: 'holidays', label: `Feriados (${holidays.length})` },
        ]}
      />

      {feedback && (
        <HabitatToast type={feedback.type} text={feedback.text} onClose={() => setFeedback(null)} />
      )}

      {loadState === 'loading' && (
        <div className="h-panel" style={{ color: 'var(--muted-foreground)', fontSize: '13.5px' }}>
          Cargando configuración del edificio…
        </div>
      )}

      {loadState === 'error' && (
        <div className="h-notice h-notice-err" role="alert">
          <span>{loadError ?? 'No se pudo cargar la configuración del edificio.'}</span>
          <button type="button" className="h-btn-outline" onClick={() => void loadAll()}>
            Reintentar
          </button>
        </div>
      )}

      {ready && tab === 'settings' && (
        <form onSubmit={handleSaveSettings} style={{ display: 'grid', gap: '16px' }}>
          {!settings && (
            <div className="h-panel" style={{ fontSize: '13px', color: 'var(--muted-foreground)' }}>
              Este edificio aún no tiene parámetros registrados. Completa los bloques a continuación y guarda.
            </div>
          )}

          <ConfigSectionCard
            icon={Receipt}
            title="Alícuotas y control de mora"
            description="Define cómo se calcula la cuota mensual por metraje, su fecha límite de pago y el margen antes de bloquear reservas."
            badge="Finanzas"
          >
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px' }}>
              <label className="h-field">
                Costo de alícuota por m² (USD / m²)
                <input
                  id="cfg-fee-per-sqm"
                  type="number"
                  step="0.01"
                  min="0"
                  required
                  disabled={!canEdit}
                  value={feePerSqm}
                  onChange={(e) => setFeePerSqm(e.target.value)}
                  className="h-input"
                />
                <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                  Calcula automáticamente la alícuota mensual de cada unidad según su metraje.
                </span>
              </label>
              <label className="h-field">
                Día de vencimiento mensual (1–31)
                <input
                  id="cfg-fee-due-day"
                  type="number"
                  min="1"
                  max="31"
                  required
                  disabled={!canEdit}
                  value={feeDueDay}
                  onChange={(e) => setFeeDueDay(e.target.value)}
                  className="h-input"
                />
                <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                  Si el mes tiene menos días, vence el último día a las 23:59 hora del edificio.
                </span>
              </label>
              <label className="h-field">
                Tolerancia de mora (meses impagos)
                <input
                  id="cfg-arrears-tolerance"
                  type="number"
                  min="0"
                  required
                  disabled={!canEdit}
                  value={arrearsTolerance}
                  onChange={(e) => setArrearsTolerance(e.target.value)}
                  className="h-input"
                />
                <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                  Superado este límite, la unidad queda bloqueada para reservar áreas no exentas.
                </span>
              </label>
            </div>
          </ConfigSectionCard>

          <ConfigSectionCard
            icon={Wallet}
            title="Garantías, invitados y cobros de reserva"
            description="Montos base aplicados a reservas, recargos por invitados adicionales y flujo de confirmación cuando hay limpieza."
            badge="Cobros"
          >
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '14px', alignItems: 'start' }}>
              <label className="h-field">
                Garantía requerida (USD)
                <input
                  id="cfg-deposit"
                  type="number"
                  step="0.01"
                  min="0"
                  required
                  disabled={!canEdit}
                  value={depositDollars}
                  onChange={(e) => setDepositDollars(e.target.value)}
                  className="h-input"
                />
                <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                  Saldo mínimo en cuenta de garantía para áreas que lo exigen.
                </span>
              </label>
              <label className="h-field">
                Invitado extra declarado (USD)
                <input
                  id="cfg-extra-declared"
                  type="number"
                  step="0.01"
                  min="0"
                  required
                  disabled={!canEdit}
                  value={extraDeclared}
                  onChange={(e) => setExtraDeclared(e.target.value)}
                  className="h-input"
                />
                <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                  Cargo por cada asistente que excede el cupo de la tipología.
                </span>
              </label>
              <label className="h-field">
                Invitado no declarado / multa (USD)
                <input
                  id="cfg-extra-undeclared"
                  type="number"
                  step="0.01"
                  min="0"
                  required
                  disabled={!canEdit}
                  value={extraUndeclared}
                  onChange={(e) => setExtraUndeclared(e.target.value)}
                  className="h-input"
                />
                <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                  Penalidad registrada por garita ante invitados sin declaración previa.
                </span>
              </label>
              <label className="h-field">
                Plazo envío comprobante (min)
                <input
                  id="cfg-proof-deadline"
                  type="number"
                  min="1"
                  required
                  disabled={!canEdit}
                  value={proofDeadline}
                  onChange={(e) => setProofDeadline(e.target.value)}
                  className="h-input"
                />
                <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                  Tiempo máximo para subir el pago antes de liberar una reserva pendiente.
                </span>
              </label>
            </div>
            <ToggleOptionCard
              checked={confirmWithCleaning}
              disabled={!canEdit}
              onChange={setConfirmWithCleaning}
              title="Confirmar reservas con limpieza de inmediato (cuenta por pagar)"
              description="Emite el pase QR al instante y registra la tarifa de limpieza como saldo pendiente de la unidad. Si está desactivado, la reserva espera aprobación del comprobante antes de emitir QR."
            />
          </ConfigSectionCard>

          <ConfigSectionCard
            icon={CalendarClock}
            title="Reglas generales de reserva, cancelación y QR"
            description="Valores por defecto del edificio. Cada área comunal hereda estas reglas salvo que definas una excepción en «Áreas comunales»."
            badge="Por defecto"
          >
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '14px', alignItems: 'start' }}>
              <label className="h-field">
                Anticipación general (horas)
                <input
                  id="cfg-general-advance"
                  type="number"
                  min="0"
                  required
                  disabled={!canEdit}
                  value={generalAdvance}
                  onChange={(e) => setGeneralAdvance(e.target.value)}
                  className="h-input"
                />
                <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                  Usada en áreas con política «General» (ej. salones o BBQ).
                </span>
              </label>
              <label className="h-field">
                Aviso corto áreas compartidas (min)
                <input
                  id="cfg-short-notice"
                  type="number"
                  min="0"
                  required
                  disabled={!canEdit}
                  value={shortNotice}
                  onChange={(e) => setShortNotice(e.target.value)}
                  className="h-input"
                />
                <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                  Anticipación mínima para áreas con «Aviso corto» (ej. gimnasio).
                </span>
              </label>
              <label className="h-field">
                Inicio de semana para cupos
                <SearchableSelect
                  disabled={!canEdit}
                  value={weekStart}
                  onChange={setWeekStart}
                  searchPlaceholder="Buscar día..."
                  options={[
                    { value: 'MONDAY', label: 'Lunes' },
                    { value: 'TUESDAY', label: 'Martes' },
                    { value: 'WEDNESDAY', label: 'Miércoles' },
                    { value: 'THURSDAY', label: 'Jueves' },
                    { value: 'FRIDAY', label: 'Viernes' },
                    { value: 'SATURDAY', label: 'Sábado' },
                    { value: 'SUNDAY', label: 'Domingo' },
                  ]}
                />
                <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                  Día en que se reinicia el contador semanal de reservas.
                </span>
              </label>
              <label className="h-field">
                Margen de entrada QR previo (min)
                <input
                  id="cfg-entry-margin"
                  type="number"
                  min="0"
                  required
                  disabled={!canEdit}
                  value={entryMargin}
                  onChange={(e) => setEntryMargin(e.target.value)}
                  className="h-input"
                />
                <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                  Minutos antes del inicio en que el lector habilita el pase QR.
                </span>
              </label>
              <label className="h-field">
                Cancelación sin penalidad (horas antes)
                <input
                  id="cfg-cancel-hours"
                  type="number"
                  min="0"
                  disabled={!canEdit}
                  value={cancelMinHours}
                  onChange={(e) => setCancelMinHours(e.target.value)}
                  placeholder="Sin restricción"
                  className="h-input"
                />
                <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                  Anticipación mínima para cancelar sin recargo tardío.
                </span>
              </label>
              <label className="h-field">
                Tarifa de limpieza al cancelar
                <SearchableSelect
                  disabled={!canEdit}
                  value={cancelCleaning}
                  onChange={(val) => setCancelCleaning(val as 'NON_REFUNDABLE' | 'REFUNDABLE' | 'CREDIT')}
                  searchPlaceholder="Buscar política..."
                  options={[
                    { value: 'NON_REFUNDABLE', label: 'No reembolsable' },
                    { value: 'CREDIT', label: 'Crédito a favor' },
                    { value: 'REFUNDABLE', label: 'Reembolsable' },
                  ]}
                />
                <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                  Tratamiento del pago de limpieza ya aprobado al cancelar.
                </span>
              </label>
            </div>
          </ConfigSectionCard>

          <ConfigSectionCard
            icon={Users}
            title="Reglas de ocupación y roles"
            description="Controla el acceso de propietarios cuando su unidad tiene un contrato de arriendo activo."
            badge="Roles"
          >
            <ToggleOptionCard
              checked={demoteOwner}
              disabled={!canEdit}
              onChange={setDemoteOwner}
              title="Restringir áreas al propietario cuando existe arrendatario fijo activo"
              description="Mientras exista un arrendatario fijo vigente en la unidad, el propietario adopta automáticamente el rol «Arrendador» según la matriz de acceso."
            />
          </ConfigSectionCard>

          <ConfigSectionCard
            icon={Bot}
            title="Asistente WhatsApp (mouvAI)"
            description="Personaliza el saludo y tono con el que el asistente atiende a los residentes de este edificio."
            badge="Opcional"
          >
            <label className="h-field">
              Instrucciones de tono y bienvenida
              <textarea
                id="cfg-bot-instructions"
                rows={3}
                maxLength={1500}
                disabled={!canEdit}
                value={botInstructions}
                onChange={(e) => setBotInstructions(e.target.value)}
                placeholder="ej. Saluda como equipo de administración del edificio y recuerda que los sábados la garita atiende entregas hasta las 18:00."
                className="h-input"
              />
              <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)', fontWeight: 400 }}>
                Solo orienta el tono y saludo; las reglas operativas, tarifas y confirmaciones siempre las decide el motor del edificio. Para cargar manuales o reglamentos usa «Documentos e IA».
              </span>
            </label>
          </ConfigSectionCard>

          {canEdit && (
            <div
              className="h-panel"
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '12px',
                flexWrap: 'wrap',
                padding: '14px 20px',
              }}
            >
              <span style={{ fontSize: '12.5px', color: 'var(--muted-foreground)' }}>
                Todos los cambios se aplican de inmediato al dashboard, al motor de reservas y al bot de WhatsApp (auditados).
              </span>
              <button type="submit" disabled={busy || !ready} className="h-btn-dark">
                {busy ? 'Guardando...' : 'Guardar parámetros del edificio'}
              </button>
            </div>
          )}
        </form>
      )}

      {ready && tab === 'amenities' && (
        <div className="h-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Área</th>
                <th>Aforo</th>
                <th>Duración</th>
                <th>Horario</th>
                <th>Frecuencia</th>
                <th>Modo</th>
                <th>Limpieza</th>
                {canEdit && <th style={{ textAlign: 'right' }}>Acciones</th>}
              </tr>
            </thead>
            <tbody>
              {amenitiesPager.items.map((a) => (
                <tr key={a.id}>
                  <td>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      <span style={{ fontWeight: 600 }}>{a.name}</span>
                      {countAmenityOverrides(a.reservationPolicy) > 0 && (
                        <span
                          style={{
                            fontSize: '10.5px',
                            fontWeight: 600,
                            padding: '1px 7px',
                            borderRadius: '999px',
                            background: 'rgba(212, 82, 42, 0.12)',
                            color: 'var(--primary)',
                          }}
                        >
                          Política propia ({countAmenityOverrides(a.reservationPolicy)})
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: '11px', color: 'var(--muted-foreground)', fontFamily: 'monospace' }}>
                      {a.code} {a.appliesGuestQuota ? '· Cupos' : ''} {a.requiresDeposit ? '· Garantía' : ''} {a.hasReader ? '· QR' : ''}
                    </div>
                  </td>
                  <td>{a.capacity} pers.</td>
                  <td>
                    {a.maxDurationMinutes % 60 === 0
                      ? `${a.maxDurationMinutes / 60} h`
                      : `${a.maxDurationMinutes} min`}
                  </td>
                  <td>{summarizeSchedule(a.schedule)}</td>
                  <td>{a.frequency ? `${a.frequency.max}/${PERIOD_LABELS[a.frequency.period]}` : 'Libre'}</td>
                  <td>
                    {(() => {
                      const modeMeta = getAmenityModeMeta(a.mode);
                      return (
                        <DomainTag
                          label={modeMeta.label}
                          bg={modeMeta.bg}
                          color={modeMeta.color}
                          border={modeMeta.border}
                        />
                      );
                    })()}
                  </td>
                  <td>{a.cleaningFeeCents > 0 ? <Money cents={a.cleaningFeeCents} /> : '—'}</td>
                  {canEdit && (
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <button type="button" className="h-btn-outline h-btn-sm" style={{ marginRight: '6px' }} onClick={() => openEditAmenity(a)}>
                        <Pencil size={12} /> Editar
                      </button>
                      <button
                        type="button"
                        className="h-btn-danger h-btn-sm"
                        aria-label={`Eliminar área ${a.name}`}
                        onClick={() => void handleDeleteAmenity(a)}
                      >
                        <Trash2 size={12} />
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          <TablePagination {...amenitiesPager.props} itemLabel="áreas" />
        </div>
      )}

      {ready && tab === 'matrix' && (
        <div className="h-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Área</th>
                {ROLES.map((r) => (
                  <th key={r.key} style={{ textAlign: 'center' }}>
                    {r.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {matrixPager.items.map((a) => (
                <tr key={a.id}>
                  <td style={{ fontWeight: 600 }}>{a.name}</td>
                  {ROLES.map((r) => {
                    const rule = a.accessRules.find((ar) => ar.occupancyRole === r.key);
                    const allowed = rule?.allowed ?? false;
                    return (
                      <td key={r.key} style={{ textAlign: 'center' }}>
                        <input
                          type="checkbox"
                          checked={allowed}
                          disabled={!canEdit || busy}
                          onChange={() => void toggleAccess(a.id, r.key, allowed)}
                          aria-label={`${a.name} - ${r.label}`}
                          style={{ width: '16px', height: '16px', accentColor: '#28251f', cursor: canEdit ? 'pointer' : 'default' }}
                        />
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          <TablePagination {...matrixPager.props} itemLabel="áreas" />
        </div>
      )}

      {ready && tab === 'unitTypes' && (
        <div className="h-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Código</th>
                <th>Tipología</th>
                <th>Dormitorios</th>
                <th>Invitados incluidos</th>
                {canEdit && <th style={{ textAlign: 'right' }}>Acciones</th>}
              </tr>
            </thead>
            <tbody>
              {unitTypesPager.items.map((ut) => (
                <tr key={ut.id}>
                  <td style={{ fontFamily: 'monospace' }}>{ut.code}</td>
                  <td style={{ fontWeight: 600 }}>{ut.name}</td>
                  <td>{ut.bedrooms ?? 1}</td>
                  <td>1 residente + {ut.includedGuests} invitados</td>
                  {canEdit && (
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <button type="button" className="h-btn-outline h-btn-sm" style={{ marginRight: '6px' }} onClick={() => openEditUnitType(ut)}>
                        <Pencil size={12} /> Editar
                      </button>
                      <button
                        type="button"
                        className="h-btn-danger h-btn-sm"
                        aria-label={`Eliminar tipología ${ut.name}`}
                        onClick={() => void handleDeleteUnitType(ut)}
                      >
                        <Trash2 size={12} />
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          <TablePagination {...unitTypesPager.props} itemLabel="tipologías" />
        </div>
      )}

      {ready && tab === 'combos' && (
        <div style={{ display: 'grid', gap: '10px' }}>
          {combos.map((c) => (
            <div key={c.id} className="h-panel" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '16px 20px' }}>
              <span style={{ fontWeight: 500 }}>{c.amenityIds.map((id) => amenityNameById.get(id) ?? id).join(' + ')}</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <strong style={{ fontSize: '16px' }}>
                  <Money cents={c.feeCents} />
                </strong>
                {canEdit && (
                  <>
                    <button
                      type="button"
                      className="h-btn-outline h-btn-sm"
                      onClick={() => {
                        setEditingCombo(c);
                        setComboAmenityIds(c.amenityIds);
                        setComboFeeDollars(centsToDollars(c.feeCents));
                        setComboDrawer(true);
                      }}
                    >
                      <Pencil size={12} /> Editar tarifa
                    </button>
                    <button type="button" className="h-btn-danger h-btn-sm" onClick={() => void handleDeleteCombo(c.id)}>
                      <Trash2 size={12} /> Eliminar
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {ready && tab === 'parking' && (
        <form onSubmit={handleSaveParking} style={{ display: 'grid', gap: '16px', maxWidth: '920px' }}>
          {!parking && (
            <div className="h-panel" style={{ fontSize: '13px', color: 'var(--muted-foreground)' }}>
              Este edificio aún no tiene parqueaderos de visitas configurados. Completa los campos y guarda.
            </div>
          )}

          <ConfigSectionCard
            icon={Car}
            title="Capacidad y cortesía"
            description="Número de plazas disponibles para visitas y tiempo libre de costo al ingresar por garita."
            badge="Garita"
          >
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px' }}>
              <label className="h-field">
                Puestos de parqueo de visitas
                <input
                  id="cfg-parking-spots"
                  type="number"
                  min="0"
                  required
                  disabled={!canEdit}
                  value={parkingSpots}
                  onChange={(e) => setParkingSpots(e.target.value)}
                  className="h-input"
                />
              </label>
              <label className="h-field">
                Tiempo gratuito (minutos)
                <input
                  id="cfg-parking-free"
                  type="number"
                  min="0"
                  required
                  disabled={!canEdit}
                  value={parkingFreeMins}
                  onChange={(e) => setParkingFreeMins(e.target.value)}
                  className="h-input"
                />
              </label>
            </div>
          </ConfigSectionCard>

          <ConfigSectionCard
            icon={Clock3}
            title="Cobro por exceso y alertas"
            description="Cómo se calcula el recargo al superar la cortesía y con cuánta anticipación se alerta en garita."
            badge="Tarifa"
          >
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '14px', alignItems: 'start' }}>
              <label className="h-field">
                Tarifa por exceso (USD / hora)
                <input
                  id="cfg-parking-overtime"
                  type="number"
                  step="0.01"
                  min="0"
                  required
                  disabled={!canEdit}
                  value={parkingOvertimeDollars}
                  onChange={(e) => setParkingOvertimeDollars(e.target.value)}
                  className="h-input"
                />
              </label>
              <label className="h-field">
                Redondeo de exceso
                <SearchableSelect
                  disabled={!canEdit}
                  value={parkingRounding}
                  onChange={setParkingRounding}
                  searchPlaceholder="Buscar redondeo..."
                  options={[
                    { value: 'CEIL_HOUR', label: 'Hora o fracción (hacia arriba)' },
                    { value: 'EXACT_MINUTE', label: 'Proporcional por minuto' },
                  ]}
                />
              </label>
              <label className="h-field">
                Alerta en garita antes de vencer (min)
                <input
                  id="cfg-parking-alert"
                  type="number"
                  min="0"
                  required
                  disabled={!canEdit}
                  value={parkingAlertMargin}
                  onChange={(e) => setParkingAlertMargin(e.target.value)}
                  className="h-input"
                />
              </label>
            </div>
          </ConfigSectionCard>

          {canEdit && (
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="submit" disabled={busy || !ready} className="h-btn-dark">
                {busy ? 'Guardando...' : 'Guardar parqueaderos'}
              </button>
            </div>
          )}
        </form>
      )}

      {ready && tab === 'holidays' && (
        <div style={{ display: 'grid', gap: '10px' }}>
          {holidays.length === 0 ? (
            <div className="h-panel" style={{ color: 'var(--muted-foreground)', fontSize: '13.5px' }}>
              No hay feriados registrados. Agrega fechas cerradas para bloquear reservas automáticamente en días festivos.
            </div>
          ) : (
            holidays.map((h) => (
              <div key={h.id} className="h-panel" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '14px 18px' }}>
                <div>
                  <strong style={{ fontSize: '14px' }}>{h.name}</strong>
                  <div style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>
                    {h.date} · {h.closed ? 'Áreas cerradas' : 'Abierto con horario habitual'}
                  </div>
                </div>
                {canEdit && (
                  <button type="button" className="h-btn-danger h-btn-sm" onClick={() => void handleDeleteHoliday(h.id)}>
                    <Trash2 size={12} /> Eliminar
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      )}

      <HabitatDrawer
        open={amenityDrawer !== 'none'}
        title={amenityDrawer === 'create' ? 'Nueva área comunal' : `Editar ${amName}`}
        subtitle="Configura por secciones. Los campos opcionales vacíos heredan automáticamente las reglas generales del edificio."
        onClose={() => setAmenityDrawer('none')}
        width={640}
      >
        <form onSubmit={handleSaveAmenity} style={{ display: 'grid', gap: '16px' }}>
          {feedback?.type === 'err' && (
            <HabitatToast type="err" text={feedback.text} onClose={() => setFeedback(null)} />
          )}
          <HabitatTabs
            active={amenityTab}
            onChange={setAmenityTab}
            items={[
              { key: 'general', label: 'General' },
              { key: 'schedule', label: 'Horarios' },
              { key: 'limits', label: 'Límites' },
              { key: 'pricing', label: 'Cobros' },
              { key: 'cancel', label: 'Cancelación' },
            ]}
          />

          {amenityTab === 'general' && (
            <div style={{ display: 'grid', gap: '14px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <label className="h-field">
                  Código único
                  <input
                    disabled={amenityDrawer === 'edit'}
                    value={amCode}
                    onChange={(e) => setAmCode(e.target.value)}
                    placeholder="ej. SALON_COMUNAL"
                    className="h-input"
                  />
                </label>
                <label className="h-field">
                  Nombre del área
                  <input
                    value={amName}
                    onChange={(e) => setAmName(e.target.value)}
                    placeholder="ej. Salón comunal"
                    className="h-input"
                  />
                </label>
                <label className="h-field">
                  Modo de uso
                  <SearchableSelect
                    value={amMode}
                    onChange={(val) => setAmMode(val as AmenityDto['mode'])}
                    searchPlaceholder="Buscar modo..."
                    options={[
                      { value: 'SHARED', label: 'Compartida (por aforo)' },
                      { value: 'EXCLUSIVE', label: 'Exclusiva (1 unidad a la vez)' },
                      { value: 'FREE_USE', label: 'Uso libre (sin reserva)' },
                    ]}
                  />
                </label>
                <label className="h-field">
                  Aforo máximo (personas)
                  <input
                    type="number"
                    min="1"
                    value={amCapacity}
                    onChange={(e) => setAmCapacity(e.target.value)}
                    placeholder="ej. 12"
                    className="h-input"
                  />
                </label>
                <label className="h-field">
                  Duración máxima (minutos)
                  <input
                    type="number"
                    min="15"
                    value={amDuration}
                    onChange={(e) => setAmDuration(e.target.value)}
                    placeholder="ej. 120"
                    className="h-input"
                  />
                </label>
                <label className="h-field">
                  Tarifa de limpieza base (USD)
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={amCleaningDollars}
                    onChange={(e) => setAmCleaningDollars(e.target.value)}
                    placeholder="0.00"
                    className="h-input"
                  />
                </label>
              </div>

              <div style={{ display: 'grid', gap: '8px' }}>
                <ToggleOptionCard
                  checked={amGuestQuota}
                  onChange={setAmGuestQuota}
                  title="Aplica cupo de invitados por tipología"
                  description="Usa el cupo incluido en cada tipo de departamento y cobra recargo por invitados extra."
                />
                <ToggleOptionCard
                  checked={amRequiresDeposit}
                  onChange={setAmRequiresDeposit}
                  title="Requiere garantía vigente para reservar"
                  description="Valida que la unidad mantenga saldo de garantía mínimo antes de confirmar."
                />
                <ToggleOptionCard
                  checked={amHasReader}
                  onChange={setAmHasReader}
                  title="Tiene lector QR / control de acceso"
                  description="Genera pase QR temporal y sincroniza credenciales con el lector de acceso."
                />
              </div>
            </div>
          )}

          {amenityTab === 'schedule' && (
            <div style={{ display: 'grid', gap: '14px' }}>
              <label className="h-field">
                Horario de funcionamiento
                <SearchableSelect
                  value={amScheduleMode}
                  onChange={(val) => setAmScheduleMode(val as ScheduleMode)}
                  searchPlaceholder="Seleccionar..."
                  options={[
                    { value: 'ALL', label: 'Mismo horario todos los días' },
                    { value: 'PER_DAY', label: 'Horario diferenciado por día (L–D)' },
                    { value: 'NONE', label: 'Sin restricción de horario (24 h)' },
                  ]}
                />
              </label>

              {amScheduleMode === 'ALL' && (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                  <label className="h-field">
                    Hora de apertura
                    <input type="time" value={amOpen} onChange={(e) => setAmOpen(e.target.value)} className="h-input" />
                  </label>
                  <label className="h-field">
                    Hora de cierre
                    <input type="time" value={amClose} onChange={(e) => setAmClose(e.target.value)} className="h-input" />
                  </label>
                </div>
              )}

              {amScheduleMode === 'PER_DAY' && (
                <div style={{ display: 'grid', gap: '8px', padding: '12px', borderRadius: '12px', border: '1px solid var(--border)', background: 'var(--background)' }}>
                  {SCHEDULE_DAYS.map((d) => {
                    const slot = amDaySchedules[d.key] ?? { enabled: false, open: '08:00', close: '22:00' };
                    return (
                      <div key={d.key} style={{ display: 'grid', gridTemplateColumns: '115px 1fr 1fr', gap: '8px', alignItems: 'center' }}>
                        <label style={{ fontSize: '12.5px', display: 'flex', alignItems: 'center', gap: '6px', fontWeight: slot.enabled ? 600 : 400 }}>
                          <input
                            type="checkbox"
                            checked={slot.enabled}
                            onChange={(e) =>
                              setAmDaySchedules((prev) => ({
                                ...prev,
                                [d.key]: { ...slot, enabled: e.target.checked },
                              }))
                            }
                          />
                          {d.label}
                        </label>
                        <input
                          type="time"
                          disabled={!slot.enabled}
                          value={slot.open}
                          onChange={(e) =>
                            setAmDaySchedules((prev) => ({
                              ...prev,
                              [d.key]: { ...slot, open: e.target.value },
                            }))
                          }
                          className="h-input"
                        />
                        <input
                          type="time"
                          disabled={!slot.enabled}
                          value={slot.close}
                          onChange={(e) =>
                            setAmDaySchedules((prev) => ({
                              ...prev,
                              [d.key]: { ...slot, close: e.target.value },
                            }))
                          }
                          className="h-input"
                        />
                      </div>
                    );
                  })}
                </div>
              )}

              <div style={{ borderTop: '1px solid var(--border)', paddingTop: '14px', display: 'grid', gap: '10px' }}>
                <div style={{ fontSize: '12.5px', fontWeight: 700 }}>Duración y rotación (opcional)</div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '10px' }}>
                  <label className="h-field">
                    Duración mín. (min)
                    <input type="number" min="1" value={polMinDuration} onChange={(e) => setPolMinDuration(e.target.value)} placeholder="ej. 30" className="h-input" />
                  </label>
                  <label className="h-field">
                    Paso / múltiplos (min)
                    <input type="number" min="5" value={polStepMinutes} onChange={(e) => setPolStepMinutes(e.target.value)} placeholder="ej. 30" className="h-input" />
                  </label>
                  <label className="h-field">
                    Buffer limpieza (min)
                    <input type="number" min="0" value={polBufferMinutes} onChange={(e) => setPolBufferMinutes(e.target.value)} placeholder="ej. 30" className="h-input" />
                  </label>
                </div>
                <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)' }}>
                  El buffer reserva un margen automático entre dos eventos consecutivos para limpieza o desalojo.
                </span>
              </div>
            </div>
          )}

          {amenityTab === 'limits' && (
            <div style={{ display: 'grid', gap: '14px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <label className="h-field">
                  Política base de anticipación
                  <SearchableSelect
                    value={amAdvance}
                    onChange={(val) => setAmAdvance(val as AmenityDto['advancePolicy'])}
                    searchPlaceholder="Buscar política..."
                    options={[
                      {
                        value: 'SHORT_NOTICE_ALLOWED',
                        label: `Aviso corto (${settings ? `${settings.shortNoticeAdvanceMinutes} min` : 'configurado'})`,
                      },
                      {
                        value: 'GENERAL',
                        label: `General (${settings ? `${settings.generalAdvanceHours} h` : 'configurado'})`,
                      },
                    ]}
                  />
                </label>
                <label className="h-field">
                  Anticipación mín. exacta (min)
                  <input type="number" min="0" value={polMinAdvanceMin} onChange={(e) => setPolMinAdvanceMin(e.target.value)} placeholder="hereda política base" className="h-input" />
                </label>
                <label className="h-field">
                  Horizonte máximo futuro (días)
                  <input type="number" min="1" value={polMaxAdvanceDays} onChange={(e) => setPolMaxAdvanceDays(e.target.value)} placeholder="sin tope" className="h-input" />
                </label>
                <label className="h-field">
                  Máx. reservas futuras activas
                  <input type="number" min="1" value={polMaxActiveFuture} onChange={(e) => setPolMaxActiveFuture(e.target.value)} placeholder="sin tope" className="h-input" />
                </label>
              </div>

              <div style={{ borderTop: '1px solid var(--border)', paddingTop: '14px', display: 'grid', gap: '12px' }}>
                <div style={{ fontSize: '12.5px', fontWeight: 700 }}>Frecuencia y cupos de uso</div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                  <label className="h-field">
                    Límite de frecuencia
                    <SearchableSelect
                      value={amFreqPeriod}
                      onChange={(val) => setAmFreqPeriod(val as 'NONE' | 'DAY' | 'WEEK' | 'MONTH')}
                      searchPlaceholder="Buscar límite..."
                      options={[
                        { value: 'NONE', label: 'Sin límite' },
                        { value: 'DAY', label: 'Por día' },
                        { value: 'WEEK', label: 'Por semana' },
                        { value: 'MONTH', label: 'Por mes' },
                      ]}
                    />
                  </label>
                  {amFreqPeriod !== 'NONE' && (
                    <label className="h-field">
                      Máximo de reservas
                      <input type="number" min="1" value={amFreqMax} onChange={(e) => setAmFreqMax(e.target.value)} placeholder="ej. 2" className="h-input" />
                    </label>
                  )}
                  <label className="h-field">
                    Tope de horas por día
                    <input type="number" step="0.5" min="0.5" value={polMaxHoursDay} onChange={(e) => setPolMaxHoursDay(e.target.value)} placeholder="sin tope" className="h-input" />
                  </label>
                  <label className="h-field">
                    Alcance de los límites
                    <SearchableSelect
                      value={polScope}
                      onChange={(v) => setPolScope(v as 'UNIT' | 'PERSON')}
                      searchPlaceholder="Alcance..."
                      options={[
                        { value: 'UNIT', label: 'Por departamento / unidad' },
                        { value: 'PERSON', label: 'Por persona' },
                      ]}
                    />
                  </label>
                </div>
                <label className="h-field">
                  Pool de cupo compartido (opcional)
                  <input value={polPoolKey} onChange={(e) => setPolPoolKey(e.target.value)} placeholder="ej. HIDROMASAJE (agrupa varias áreas bajo un mismo cupo)" className="h-input" />
                </label>
                <ToggleOptionCard
                  checked={polExemptArrears}
                  onChange={setPolExemptArrears}
                  title="Eximir esta área del bloqueo por mora en alícuotas"
                  description="Permite reservar esta área incluso si la unidad supera la tolerancia de mora del edificio."
                />
              </div>
            </div>
          )}

          {amenityTab === 'pricing' && (
            <div style={{ display: 'grid', gap: '14px' }}>
              <div style={{ fontSize: '12.5px', color: 'var(--muted-foreground)', background: 'var(--background)', padding: '10px 12px', borderRadius: '10px', border: '1px solid var(--border)' }}>
                Deja estos campos en blanco para usar únicamente la <strong>tarifa de limpieza base</strong> y el modo de confirmación general del edificio.
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <label className="h-field">
                  Modelo de tarifa
                  <SearchableSelect
                    value={polPricingModel}
                    onChange={(v) => setPolPricingModel(v as typeof polPricingModel)}
                    searchPlaceholder="Modelo..."
                    options={[
                      { value: '', label: 'Heredar / limpieza fija' },
                      { value: 'FREE', label: 'Gratis' },
                      { value: 'FLAT', label: 'Tarifa fija por evento' },
                      { value: 'HOURLY', label: 'Por hora' },
                      { value: 'PER_SLOT', label: 'Por turno' },
                      { value: 'PER_ATTENDEE', label: 'Por asistente' },
                    ]}
                  />
                </label>
                <label className="h-field">
                  Tarifa unitaria (USD)
                  <input type="number" step="0.01" min="0" value={polUnitAmountUsd} onChange={(e) => setPolUnitAmountUsd(e.target.value)} placeholder="0.00" className="h-input" />
                </label>
                <label className="h-field">
                  Modo de confirmación
                  <SearchableSelect
                    value={polPaymentMode}
                    onChange={(v) => setPolPaymentMode(v as typeof polPaymentMode)}
                    searchPlaceholder="Modo..."
                    options={[
                      { value: '', label: 'Heredar del edificio' },
                      { value: 'PREPAID', label: 'Pago previo obligatorio' },
                      { value: 'POSTPAID_LEDGER', label: 'Confirmar y cargar a cuenta' },
                      { value: 'APPROVAL_REQUIRED', label: 'Requiere aprobación admin' },
                    ]}
                  />
                </label>
                <label className="h-field">
                  Garantía propia del área (USD)
                  <input type="number" step="0.01" min="0" value={polDepositUsd} onChange={(e) => setPolDepositUsd(e.target.value)} placeholder="hereda garantía global" className="h-input" />
                </label>
              </div>
            </div>
          )}

          {amenityTab === 'cancel' && (
            <div style={{ display: 'grid', gap: '14px' }}>
              <div style={{ display: 'grid', gap: '10px' }}>
                <div style={{ fontSize: '12.5px', fontWeight: 700 }}>Cancelación</div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                  <label className="h-field">
                    Ventana sin penalidad (horas antes)
                    <input type="number" min="0" value={polCancelMinH} onChange={(e) => setPolCancelMinH(e.target.value)} placeholder="hereda del edificio" className="h-input" />
                  </label>
                  <label className="h-field">
                    Cargo por cancelación tardía (USD)
                    <input type="number" step="0.01" min="0" value={polCancelFeeUsd} onChange={(e) => setPolCancelFeeUsd(e.target.value)} placeholder="0.00" className="h-input" />
                  </label>
                </div>
              </div>

              <div style={{ borderTop: '1px solid var(--border)', paddingTop: '14px', display: 'grid', gap: '12px' }}>
                <div style={{ fontSize: '12.5px', fontWeight: 700 }}>Modificación por parte del residente</div>
                <ToggleOptionCard
                  checked={polModifyEnabled}
                  onChange={setPolModifyEnabled}
                  title="Permitir a residentes modificar reservas de esta área"
                  description="Habilita cambios de horario desde el dashboard y WhatsApp dentro de la ventana permitida."
                />
                {polModifyEnabled && (
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                    <label className="h-field">
                      Ventana de modificación (horas antes)
                      <input type="number" min="0" value={polModifyMinH} onChange={(e) => setPolModifyMinH(e.target.value)} placeholder="igual a cancelación" className="h-input" />
                    </label>
                    <label className="h-field">
                      Máximo de cambios por reserva
                      <input type="number" min="0" value={polModifyMaxChanges} onChange={(e) => setPolModifyMaxChanges(e.target.value)} placeholder="ej. 1" className="h-input" />
                    </label>
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={() => setAmenityDrawer('none')}>
              Cancelar
            </button>
            <button type="submit" disabled={busy} className="h-btn-dark">
              {busy ? 'Guardando...' : 'Guardar área'}
            </button>
          </div>
        </form>
      </HabitatDrawer>

      <HabitatDrawer
        open={utDrawer !== 'none'}
        title={utDrawer === 'create' ? 'Nueva tipología' : `Editar ${utName}`}
        subtitle="Define el número de dormitorios y el cupo de invitados incluidos."
        onClose={() => setUtDrawer('none')}
        width={430}
      >
        <form onSubmit={handleSaveUnitType} style={{ display: 'grid', gap: '14px' }}>
          <label className="h-field">
            Código
            <input required disabled={utDrawer === 'edit'} value={utCode} onChange={(e) => setUtCode(e.target.value)} placeholder="TIPO_UNIDAD" className="h-input" />
          </label>
          <label className="h-field">
            Nombre
            <input required value={utName} onChange={(e) => setUtName(e.target.value)} placeholder="Departamento (2 dormitorios)" className="h-input" />
          </label>
          <label className="h-field">
            Número de dormitorios
            <input type="number" min="0" required value={utBedrooms} onChange={(e) => setUtBedrooms(e.target.value)} className="h-input" />
          </label>
          <label className="h-field">
            Invitados incluidos sin costo adicional
            <input type="number" min="0" required value={utGuests} onChange={(e) => setUtGuests(e.target.value)} className="h-input" />
          </label>
          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={() => setUtDrawer('none')}>
              Cancelar
            </button>
            <button type="submit" disabled={busy} className="h-btn-dark">
              {busy ? 'Guardando...' : 'Guardar tipología'}
            </button>
          </div>
        </form>
      </HabitatDrawer>

      <HabitatDrawer
        open={comboDrawer}
        title={editingCombo ? 'Editar tarifa de combo' : 'Nuevo combo de limpieza'}
        subtitle={
          editingCombo
            ? 'Actualiza la tarifa combinada para este conjunto de áreas.'
            : 'Selecciona 2 o más áreas con tarifa de limpieza y define el precio combinado.'
        }
        onClose={() => {
          setComboDrawer(false);
          setEditingCombo(null);
        }}
        width={440}
      >
        <form onSubmit={handleSaveCombo} style={{ display: 'grid', gap: '14px' }}>
          {!editingCombo ? (
            <div style={{ display: 'grid', gap: '8px' }}>
              {paidAmenities.map((a) => {
                const checked = comboAmenityIds.includes(a.id);
                return (
                  <label key={a.id} style={{ fontSize: '13px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setComboAmenityIds((prev) =>
                          checked ? prev.filter((id) => id !== a.id) : [...prev, a.id],
                        )
                      }
                    />
                    {a.name} (<Money cents={a.cleaningFeeCents} />)
                  </label>
                );
              })}
            </div>
          ) : (
            <div style={{ fontSize: '13.5px', fontWeight: 600 }}>
              {editingCombo.amenityIds.map((id) => amenityNameById.get(id) ?? id).join(' + ')}
            </div>
          )}
          <label className="h-field">
            Tarifa total del combo (USD)
            <input type="number" step="0.01" min="1" required value={comboFeeDollars} onChange={(e) => setComboFeeDollars(e.target.value)} className="h-input" />
          </label>
          <div className="h-drawer-footer">
            <button
              type="button"
              className="h-btn-outline"
              onClick={() => {
                setComboDrawer(false);
                setEditingCombo(null);
              }}
            >
              Cancelar
            </button>
            <button type="submit" disabled={busy || (!editingCombo && comboAmenityIds.length < 2)} className="h-btn-dark">
              {busy ? 'Guardando...' : editingCombo ? 'Guardar tarifa' : 'Crear combo'}
            </button>
          </div>
        </form>
      </HabitatDrawer>
      <HabitatDrawer
        open={holidayDrawer}
        title="Nuevo feriado / día especial"
        subtitle="Bloquea reservas automáticamente en fechas festivas del edificio."
        onClose={() => setHolidayDrawer(false)}
        width={420}
      >
        <form onSubmit={handleSaveHoliday} style={{ display: 'grid', gap: '14px' }}>
          <label className="h-field">
            Fecha
            <input type="date" required value={holDate} onChange={(e) => setHolDate(e.target.value)} className="h-input" />
          </label>
          <label className="h-field">
            Nombre del feriado
            <input required value={holName} onChange={(e) => setHolName(e.target.value)} placeholder="ej. Navidad / Año Nuevo" className="h-input" />
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
            <input type="checkbox" checked={holClosed} onChange={(e) => setHolClosed(e.target.checked)} />
            Cerrar reservas de áreas comunales este día
          </label>
          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={() => setHolidayDrawer(false)}>
              Cancelar
            </button>
            <button type="submit" disabled={busy} className="h-btn-dark">
              {busy ? 'Guardando...' : 'Guardar feriado'}
            </button>
          </div>
        </form>
      </HabitatDrawer>
    </section>
  );
}
