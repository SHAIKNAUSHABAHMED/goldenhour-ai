import React, { useMemo, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Cloud,
  CloudOff,
  ExternalLink,
  FileCode2,
  Loader2,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  X,
} from 'lucide-react';
import type { AmbulanceEncounter, FleetStatePayload, TriageLevel } from '../types/fleet';

interface ErCommandCenterProps {
  fleet: FleetStatePayload | null;
  selectedTripId: string;
  recentlyUpdatedId: string | null;
  wsConnected: boolean;
  firebaseUser: User | null;
  cloudSyncStatus: 'idle' | 'syncing' | 'synced' | 'error';
  isSigningIn: boolean;
  cloudAuthNotice: string | null;
  handoverBanner: {
    tripId: string;
    ambulanceId: string;
    patientId: string;
    tripNumber: number;
  } | null;
  onDismissCloudAuthNotice: () => void;
  onDismissHandoverBanner: () => void;
  onSelectTrip: (tripId: string) => void;
  onToggleChecklist: (tripId: string, itemId: string) => void;
  onDispatchUnit: (unit: {
    ambulanceId: string;
    originLocation: string;
    chiefComplaint: string;
    etaMinutes: number;
  }) => Promise<AmbulanceEncounter>;
  onResetFleet: () => Promise<void>;
  onOpenEmtInView: (tripId: string) => void;
  onSignInCloud: () => Promise<void>;
  onSignOutCloud: () => Promise<void>;
  onOpenFhirModal: (tripId: string) => void;
  onRefreshTriageSummary: (tripId: string) => Promise<void>;
}

const TRIAGE_RANK: Record<TriageLevel, number> = {
  RED: 1,
  YELLOW: 2,
  GREEN: 3,
  PENDING: 4,
};

function triageLabel(level: TriageLevel): string {
  switch (level) {
    case 'RED':
      return 'RED · Immediate';
    case 'YELLOW':
      return 'YELLOW · Urgent';
    case 'GREEN':
      return 'GREEN · Stable';
    default:
      return 'PENDING · Triage';
  }
}

function triageTextColor(level: TriageLevel): string {
  switch (level) {
    case 'RED':
      return 'text-red-600';
    case 'YELLOW':
      return 'text-amber-700';
    case 'GREEN':
      return 'text-emerald-700';
    default:
      return 'text-slate-500';
  }
}

function triageTopBarColor(level: TriageLevel, isCompleted: boolean): string {
  if (isCompleted) return 'bg-emerald-600';
  switch (level) {
    case 'RED':
      return 'bg-red-600';
    case 'YELLOW':
      return 'bg-amber-500';
    case 'GREEN':
      return 'bg-emerald-600';
    default:
      return 'bg-slate-300';
  }
}

function severityTextColor(severity: string): string {
  if (severity === 'CRITICAL') return 'text-red-600';
  if (severity === 'WARNING') return 'text-amber-700';
  return 'text-slate-500';
}

export const ErCommandCenter: React.FC<ErCommandCenterProps> = ({
  fleet,
  selectedTripId,
  recentlyUpdatedId,
  wsConnected,
  firebaseUser,
  cloudSyncStatus,
  isSigningIn,
  cloudAuthNotice,
  handoverBanner,
  onDismissCloudAuthNotice,
  onDismissHandoverBanner,
  onSelectTrip,
  onToggleChecklist,
  onDispatchUnit,
  onResetFleet,
  onOpenEmtInView,
  onSignInCloud,
  onSignOutCloud,
  onOpenFhirModal,
  onRefreshTriageSummary,
}) => {
  const [tripTab, setTripTab] = useState<'ACTIVE' | 'COMPLETED'>('ACTIVE');
  const [tickerFilter, setTickerFilter] = useState<'ALL' | 'CRITICAL' | 'VITALS'>('ALL');
  const [showDispatchForm, setShowDispatchForm] = useState(false);
  const [newUnitId, setNewUnitId] = useState('AMB-MH12-8840');
  const [newOrigin, setNewOrigin] = useState('Mumbai-Pune Expressway Km 42');
  const [newComplaint, setNewComplaint] = useState('Acute Stroke — Right Hemiparesis');
  const [newEta, setNewEta] = useState(11);
  const [dispatchError, setDispatchError] = useState<string | null>(null);
  const [isResetting, setIsResetting] = useState(false);

  const { activeTrips, completedTrips } = useMemo(() => {
    if (!fleet) return { activeTrips: [], completedTrips: [] };
    const all = Object.values(fleet.ambulances);

    const active = all
      .filter((t) => t.status === 'ACTIVE')
      .sort((a, b) => {
        const rankDiff = (TRIAGE_RANK[a.triageLevel] ?? 9) - (TRIAGE_RANK[b.triageLevel] ?? 9);
        if (rankDiff !== 0) return rankDiff;
        return a.etaMinutes - b.etaMinutes;
      });

    const completed = all
      .filter((t) => t.status === 'COMPLETED')
      .sort((a, b) => (b.completedAt || b.lastUpdated).localeCompare(a.completedAt || a.lastUpdated));

    return { activeTrips: active, completedTrips: completed };
  }, [fleet]);

  const counts = useMemo(() => {
    const red = activeTrips.filter((u) => u.triageLevel === 'RED').length;
    const yellow = activeTrips.filter((u) => u.triageLevel === 'YELLOW').length;
    const green = activeTrips.filter((u) => u.triageLevel === 'GREEN').length;
    return {
      active: activeTrips.length,
      completed: completedTrips.length,
      red,
      yellow,
      green,
    };
  }, [activeTrips, completedTrips]);

  const visibleTrips = tripTab === 'ACTIVE' ? activeTrips : completedTrips;

  const selectedTrip = useMemo(() => {
    if (!fleet) return null;
    if (fleet.ambulances[selectedTripId]) return fleet.ambulances[selectedTripId];
    return activeTrips[0] ?? completedTrips[0] ?? null;
  }, [fleet, selectedTripId, activeTrips, completedTrips]);

  const filteredGlobalTimeline = useMemo(() => {
    if (!fleet) return [];
    return fleet.globalTimeline.filter((item) => {
      if (tickerFilter === 'CRITICAL') return item.severity === 'CRITICAL';
      if (tickerFilter === 'VITALS') {
        return ['VITALS', 'ECG', 'AIRWAY', 'TRAUMA'].includes(item.tag);
      }
      return true;
    });
  }, [fleet, tickerFilter]);

  const handleDispatchSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setDispatchError(null);
    const cleaned = newUnitId.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{3,64}$/.test(cleaned)) {
      setDispatchError('Use 3–64 letters, digits, hyphens, or underscores (e.g. AMB-MH12-8840).');
      return;
    }
    try {
      await onDispatchUnit({
        ambulanceId: cleaned,
        originLocation: newOrigin.trim() || 'Active Highway Dispatch',
        chiefComplaint: newComplaint.trim() || 'Incoming Emergency Unit',
        etaMinutes: Math.max(1, Math.min(180, Number(newEta) || 10)),
      });
      setTripTab('ACTIVE');
      setShowDispatchForm(false);
      setNewUnitId(`AMB-DL04-${Math.floor(1000 + Math.random() * 8999)}`);
    } catch (err) {
      setDispatchError(err instanceof Error ? err.message : 'Unable to dispatch trip.');
    }
  };

  const handleReset = async () => {
    setIsResetting(true);
    try {
      await onResetFleet();
      setTripTab('ACTIVE');
    } finally {
      setIsResetting(false);
    }
  };

  if (!fleet) {
    return (
      <main className="max-w-[1640px] mx-auto px-6 py-8">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
          {[1, 2, 3].map((n) => (
            <div
              key={n}
              className="h-56 rounded-xl bg-white border border-slate-200/80 animate-pulse"
            />
          ))}
        </div>
      </main>
    );
  }

  const readyCount = selectedTrip
    ? selectedTrip.erPrepChecklist.filter((c) => c.ready).length
    : 0;
  const totalPrepCount = selectedTrip ? selectedTrip.erPrepChecklist.length : 0;
  const prepPercent = totalPrepCount > 0 ? Math.round((readyCount / totalPrepCount) * 100) : 0;

  return (
    <main className="max-w-[1640px] mx-auto px-6 py-6 space-y-6">
      {/* WORKSPACE HEADER & ACTIONS */}
      <section className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 pb-5 border-b border-slate-200/90">
        <div className="space-y-1.5">
          <h1 className="text-[22px] font-bold tracking-tight text-slate-950 leading-tight">
            Apollo Trauma &amp; Emergency Center
          </h1>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-slate-500 tabular-nums">
            <span className="inline-flex items-center gap-1.5 font-medium text-slate-800">
              <span
                className={`w-2 h-2 rounded-full ${
                  wsConnected ? 'bg-emerald-500' : 'bg-amber-500'
                }`}
              />
              {wsConnected ? 'Live Telemetry Connected' : 'Reconnecting Telemetry'}
            </span>
            <span className="text-slate-300" aria-hidden="true">
              ·
            </span>
            <span className="text-slate-800 font-medium">{counts.active} Active Trips</span>
            <span className="text-slate-300" aria-hidden="true">
              ·
            </span>
            <span className="text-emerald-700 font-medium">{counts.completed} Completed</span>
            <span className="text-slate-300" aria-hidden="true">
              ·
            </span>
            <span className="text-red-600 font-semibold">{counts.red} Red</span>
            <span className="text-slate-300" aria-hidden="true">
              ·
            </span>
            <span className="text-amber-700 font-semibold">{counts.yellow} Yellow</span>
            {counts.green > 0 && (
              <>
                <span className="text-slate-300" aria-hidden="true">
                  ·
                </span>
                <span className="text-emerald-700 font-semibold">{counts.green} Green</span>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Cloud Firestore Sync Control */}
          {firebaseUser ? (
            <div className="inline-flex items-center gap-2.5 h-9 px-3.5 rounded-lg bg-white border border-slate-200/90 text-xs shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
              <Cloud className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
              <span className="text-slate-700 font-medium truncate max-w-[190px]">
                {cloudSyncStatus === 'syncing'
                  ? 'Syncing Firestore...'
                  : `Firestore Synced · ${firebaseUser.email || 'Operator'}`}
              </span>
              <span className="text-slate-300" aria-hidden="true">
                |
              </span>
              <button
                type="button"
                onClick={onSignOutCloud}
                className="text-slate-500 hover:text-slate-950 font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Sign out
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={onSignInCloud}
              disabled={isSigningIn}
              className="inline-flex items-center gap-2 h-9 px-3.5 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 hover:border-slate-300 border border-slate-200/90 rounded-lg shadow-[0_1px_2px_rgba(15,23,42,0.03)] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60 disabled:cursor-wait"
            >
              <CloudOff className="w-3.5 h-3.5 text-slate-400" />
              {isSigningIn ? 'Signing in...' : 'Enable Firestore Cloud Sync'}
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowDispatchForm((prev) => !prev)}
            className="inline-flex items-center gap-1.5 h-9 px-3.5 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 hover:border-slate-300 border border-slate-200/90 rounded-lg shadow-[0_1px_2px_rgba(15,23,42,0.03)] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5 text-slate-500" />
            New Ambulance Trip
          </button>

          <button
            type="button"
            onClick={handleReset}
            disabled={isResetting}
            className="inline-flex items-center gap-1.5 h-9 px-3.5 text-xs font-medium text-slate-600 bg-white hover:bg-slate-50 hover:text-slate-900 hover:border-slate-300 border border-slate-200/90 rounded-lg shadow-[0_1px_2px_rgba(15,23,42,0.03)] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <RotateCcw className="w-3.5 h-3.5 text-slate-400" />
            {isResetting ? 'Resetting...' : 'Reset Demo Fleet'}
          </button>
        </div>
      </section>

      {/* REAL-TIME HANDOVER CONFIRMATION NOTIFICATION */}
      {handoverBanner && (
        <div
          role="status"
          className="bg-emerald-50/90 border border-emerald-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-emerald-950"
        >
          <div className="flex items-center gap-2.5">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>
              <strong className="font-mono">{handoverBanner.ambulanceId}</strong> (Trip #
              {handoverBanner.tripNumber} · Temp ID{' '}
              <strong className="font-mono">{handoverBanner.patientId}</strong>) confirmed hospital
              arrival and patient handover — moved to Completed Trips.
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setTripTab('COMPLETED');
                onSelectTrip(handoverBanner.tripId);
                onDismissHandoverBanner();
              }}
              className="px-3 py-1.5 text-xs font-semibold text-emerald-900 bg-white hover:bg-emerald-100/70 border border-emerald-200 rounded-lg transition-colors cursor-pointer"
            >
              View Completed
            </button>
            <button
              type="button"
              onClick={onDismissHandoverBanner}
              className="p-1 text-emerald-700 hover:text-emerald-950 rounded cursor-pointer"
              aria-label="Dismiss handover notice"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {cloudAuthNotice && (
        <div
          role="status"
          className="bg-white border border-slate-200/90 rounded-xl px-4 py-3 flex items-center justify-between gap-3 text-xs text-slate-700 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
        >
          <span>{cloudAuthNotice}</span>
          <button
            type="button"
            onClick={onDismissCloudAuthNotice}
            className="p-1 text-slate-400 hover:text-slate-900 rounded cursor-pointer shrink-0"
            aria-label="Dismiss notice"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* INLINE DISPATCH NEW TRIP FORM */}
      {showDispatchForm && (
        <form
          onSubmit={handleDispatchSubmit}
          className="bg-white border border-slate-200/90 rounded-xl p-5 shadow-[0_2px_8px_rgba(15,23,42,0.04)] space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-bold text-slate-950">Dispatch New Ambulance Trip</h3>
              <p className="text-[11px] text-slate-500">
                A unique Temporary Patient ID (TMP-PT-...) is automatically assigned for each trip.
                Returning ambulances can begin their next trip once prior handover is confirmed.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowDispatchForm(false)}
              className="h-8 w-8 inline-flex items-center justify-center text-slate-400 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
              aria-label="Close dispatch form"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex flex-col md:flex-row md:items-end gap-3.5">
            <div className="flex-1 min-w-[160px]">
              <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1.5">
                Ambulance Callsign
              </label>
              <input
                type="text"
                value={newUnitId}
                onChange={(e) => setNewUnitId(e.target.value)}
                className="w-full h-10 px-3 text-xs font-mono bg-slate-50/70 border border-slate-200 rounded-lg text-slate-950 focus:bg-white focus:outline-none focus:border-slate-900 transition-colors"
                required
              />
            </div>
            <div className="flex-1 min-w-[180px]">
              <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1.5">
                Dispatch Sector / Origin
              </label>
              <input
                type="text"
                value={newOrigin}
                onChange={(e) => setNewOrigin(e.target.value)}
                className="w-full h-10 px-3 text-xs bg-slate-50/70 border border-slate-200 rounded-lg text-slate-950 focus:bg-white focus:outline-none focus:border-slate-900 transition-colors"
                required
              />
            </div>
            <div className="flex-1 min-w-[200px]">
              <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1.5">
                Initial Dispatch Note
              </label>
              <input
                type="text"
                value={newComplaint}
                onChange={(e) => setNewComplaint(e.target.value)}
                className="w-full h-10 px-3 text-xs bg-slate-50/70 border border-slate-200 rounded-lg text-slate-950 focus:bg-white focus:outline-none focus:border-slate-900 transition-colors"
                required
              />
            </div>
            <div className="w-24">
              <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1.5">
                ETA (min)
              </label>
              <input
                type="number"
                min={1}
                max={180}
                value={newEta}
                onChange={(e) => setNewEta(Number(e.target.value))}
                className="w-full h-10 px-3 text-xs font-mono tabular-nums bg-slate-50/70 border border-slate-200 rounded-lg text-slate-950 focus:bg-white focus:outline-none focus:border-slate-900 transition-colors"
                required
              />
            </div>
            <button
              type="submit"
              className="h-10 px-4 text-xs font-semibold text-white bg-slate-950 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              Start Trip
            </button>
          </div>
          {dispatchError && (
            <p className="text-xs text-red-600 font-medium">{dispatchError}</p>
          )}
        </form>
      )}

      {/* TOP HALF: ACTIVE TRIPS / COMPLETED TRIPS QUEUE */}
      <section aria-label="Ambulance trips queue">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3.5">
          <div className="flex flex-wrap items-center gap-4">
            {/* Active vs Completed Segmented Switcher */}
            <div className="inline-flex items-center gap-0.5 p-0.5 bg-slate-200/75 rounded-lg">
              <button
                type="button"
                onClick={() => setTripTab('ACTIVE')}
                className={`px-3.5 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer tabular-nums ${
                  tripTab === 'ACTIVE'
                    ? 'bg-white text-slate-950 shadow-[0_1px_2px_rgba(15,23,42,0.08)]'
                    : 'text-slate-600 hover:text-slate-950'
                }`}
              >
                Active Trips ({counts.active})
              </button>
              <button
                type="button"
                onClick={() => setTripTab('COMPLETED')}
                className={`px-3.5 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer tabular-nums ${
                  tripTab === 'COMPLETED'
                    ? 'bg-white text-slate-950 shadow-[0_1px_2px_rgba(15,23,42,0.08)]'
                    : 'text-slate-600 hover:text-slate-950'
                }`}
              >
                Completed Trips ({counts.completed})
              </button>
            </div>

            <span className="text-xs text-slate-500">
              {tripTab === 'ACTIVE'
                ? 'Sorted by clinical triage severity & arrival ETA'
                : 'Patients handed over to Apollo ER · Archived by Temporary Patient ID'}
            </span>
          </div>

          <span className="text-xs text-slate-500 hidden md:inline">
            Select any trip card to inspect its triage summary, ER orders, audit log, or HL7 FHIR R5 bundle
          </span>
        </div>

        {visibleTrips.length === 0 ? (
          <div className="bg-white border border-slate-200/90 rounded-xl px-6 py-10 text-center space-y-2">
            <p className="text-sm font-semibold text-slate-900">
              {tripTab === 'ACTIVE'
                ? 'No ambulances currently en route'
                : 'No completed trips recorded yet'}
            </p>
            <p className="text-xs text-slate-500">
              {tripTab === 'ACTIVE'
                ? 'Dispatch a new ambulance trip or review handed-over encounters in Completed Trips.'
                : 'Confirm arrival and patient handover from EMT Radio to archive a trip here.'}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {visibleTrips.map((trip) => {
              const isSelected = selectedTrip?.tripId === trip.tripId;
              const isFlashing = recentlyUpdatedId === trip.tripId;
              const isCompleted = trip.status === 'COMPLETED';
              const latestEvent = trip.timeline[0];
              const unitReady = trip.erPrepChecklist.filter((c) => c.ready).length;
              const unitTotal = trip.erPrepChecklist.length;
              const unitPrepPct = unitTotal > 0 ? Math.round((unitReady / unitTotal) * 100) : 0;
              const v = trip.vitals;

              const bpAbnormal =
                v.bpSystolic !== null && (v.bpSystolic < 90 || v.bpSystolic > 180);
              const hrAbnormal =
                v.heartRate !== null && (v.heartRate > 120 || v.heartRate < 50);
              const spo2Abnormal = v.spo2 !== null && v.spo2 < 92;
              const rrAbnormal =
                v.respRate !== null && (v.respRate > 28 || v.respRate < 10);
              const gcsCritical = v.gcs !== null && v.gcs <= 10;
              const gcsWarn = v.gcs !== null && v.gcs > 10 && v.gcs <= 13;

              return (
                <div
                  key={trip.tripId}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectTrip(trip.tripId)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectTrip(trip.tripId);
                    }
                  }}
                  className={`text-left bg-white rounded-xl border overflow-hidden transition-all cursor-pointer flex flex-col justify-between focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 ${
                    isSelected
                      ? 'border-slate-950 ring-1 ring-slate-950/90 shadow-[0_8px_24px_rgba(15,23,42,0.07)]'
                      : 'border-slate-200/90 hover:border-slate-300 shadow-[0_1px_2px_rgba(15,23,42,0.03)]'
                  } ${isFlashing ? 'card-live-flash' : ''}`}
                >
                  {/* Crisp 3px Top-Edge Status/Triage Indicator */}
                  <div
                    className={`h-[3px] w-full ${triageTopBarColor(trip.triageLevel, isCompleted)}`}
                  />

                  <div className="p-5 flex-1 flex flex-col justify-between space-y-4">
                    <div className="space-y-3">
                      {/* Card Top Metadata Line + ETA / Handover Time */}
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                            {isCompleted ? (
                              <span className="inline-flex items-center gap-1 font-semibold text-emerald-700">
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                Handed Over
                              </span>
                            ) : (
                              <span className={`font-semibold ${triageTextColor(trip.triageLevel)}`}>
                                {triageLabel(trip.triageLevel)}
                              </span>
                            )}
                            <span className="text-slate-300" aria-hidden="true">
                              ·
                            </span>
                            <span className="font-mono font-semibold text-slate-900">
                              {trip.ambulanceId}
                            </span>
                            <span className="text-slate-300" aria-hidden="true">
                              ·
                            </span>
                            <span className="font-medium text-slate-600">
                              Trip #{trip.tripNumber}
                            </span>
                            {!isCompleted && trip.emtConnected && (
                              <>
                                <span className="text-slate-300" aria-hidden="true">
                                  ·
                                </span>
                                <span className="inline-flex items-center gap-1 text-red-600 font-semibold">
                                  <Radio className="w-3 h-3" />
                                  EMT Live
                                </span>
                              </>
                            )}
                          </div>

                          <h3 className="text-[16px] font-bold tracking-tight text-slate-950 truncate">
                            {trip.chiefComplaint}
                          </h3>

                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500">
                            <span className="font-mono font-medium text-slate-700">
                              Temp ID: {trip.patientId}
                            </span>
                            <span className="text-slate-300" aria-hidden="true">
                              ·
                            </span>
                            <span className="truncate">{trip.originLocation}</span>
                          </div>
                        </div>

                        {isCompleted ? (
                          <div className="text-right shrink-0 pl-2">
                            <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-700">
                              Handover
                            </div>
                            <div className="text-sm font-bold font-mono tabular-nums text-slate-900 mt-1">
                              {trip.completedAt || trip.lastUpdated}
                            </div>
                          </div>
                        ) : (
                          <div className="text-right shrink-0 pl-2">
                            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                              ETA
                            </div>
                            <div className="text-[26px] font-bold font-mono tabular-nums tracking-tight text-slate-950 leading-none mt-0.5">
                              {trip.etaMinutes}
                              <span className="text-xs font-medium text-slate-400 ml-0.5">m</span>
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Clinical Summary */}
                      <p className="text-[13px] text-slate-600 leading-relaxed line-clamp-2">
                        {trip.patientSummary}
                      </p>

                      {/* Hairline-Divided 5-Vital Telemetry Strip (Abnormal-Only Highlighting) */}
                      <div className="grid grid-cols-5 divide-x divide-slate-200/80 border-y border-slate-100 py-2.5 text-center font-mono tabular-nums">
                        <div className="px-1">
                          <div className="text-[10px] font-sans font-medium uppercase tracking-wider text-slate-400">
                            BP
                          </div>
                          <div
                            className={`text-[13px] font-semibold mt-0.5 ${
                              !isCompleted && bpAbnormal ? 'text-red-600' : 'text-slate-950'
                            }`}
                          >
                            {v.bpSystolic ?? '--'}/{v.bpDiastolic ?? '--'}
                          </div>
                        </div>
                        <div className="px-1">
                          <div className="text-[10px] font-sans font-medium uppercase tracking-wider text-slate-400">
                            HR
                          </div>
                          <div
                            className={`text-[13px] font-semibold mt-0.5 ${
                              !isCompleted && hrAbnormal ? 'text-amber-700' : 'text-slate-950'
                            }`}
                          >
                            {v.heartRate ?? '--'}
                          </div>
                        </div>
                        <div className="px-1">
                          <div className="text-[10px] font-sans font-medium uppercase tracking-wider text-slate-400">
                            SpO2
                          </div>
                          <div
                            className={`text-[13px] font-semibold mt-0.5 ${
                              !isCompleted && spo2Abnormal ? 'text-red-600' : 'text-slate-950'
                            }`}
                          >
                            {v.spo2 !== null ? `${v.spo2}%` : '--'}
                          </div>
                        </div>
                        <div className="px-1">
                          <div className="text-[10px] font-sans font-medium uppercase tracking-wider text-slate-400">
                            RR
                          </div>
                          <div
                            className={`text-[13px] font-semibold mt-0.5 ${
                              !isCompleted && rrAbnormal ? 'text-amber-700' : 'text-slate-950'
                            }`}
                          >
                            {v.respRate ?? '--'}
                          </div>
                        </div>
                        <div className="px-1">
                          <div className="text-[10px] font-sans font-medium uppercase tracking-wider text-slate-400">
                            GCS
                          </div>
                          <div
                            className={`text-[13px] font-semibold mt-0.5 ${
                              !isCompleted && gcsCritical
                                ? 'text-red-600'
                                : !isCompleted && gcsWarn
                                ? 'text-amber-700'
                                : 'text-slate-950'
                            }`}
                          >
                            {v.gcs !== null ? `${v.gcs}/15` : '--'}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Card Footer: Latest Update + Prep Progress + Action */}
                    <div className="flex items-center justify-between gap-3 text-xs pt-0.5">
                      <div className="truncate text-slate-500 min-w-0">
                        {latestEvent ? (
                          <>
                            <span className="font-mono tabular-nums text-slate-400">
                              {latestEvent.timestamp}
                            </span>{' '}
                            <span className="text-slate-700 font-medium">{latestEvent.title}</span>
                          </>
                        ) : (
                          <span>Awaiting EMT voice telemetry</span>
                        )}
                      </div>

                      <div className="flex items-center gap-3 shrink-0 tabular-nums">
                        <div className="flex items-center gap-1.5">
                          <div className="w-10 h-1 bg-slate-100 rounded-full overflow-hidden">
                            <div
                              className={`h-full rounded-full transition-all ${
                                unitPrepPct === 100 ? 'bg-emerald-600' : 'bg-slate-900'
                              }`}
                              style={{ width: `${unitPrepPct}%` }}
                            />
                          </div>
                          <span className="text-[11px] font-mono text-slate-600">
                            {unitReady}/{unitTotal}
                          </span>
                        </div>

                        {isCompleted ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectTrip(trip.tripId);
                              onOpenFhirModal(trip.tripId);
                            }}
                            className="inline-flex items-center gap-1 text-slate-800 hover:text-slate-950 font-semibold whitespace-nowrap transition-colors cursor-pointer"
                          >
                            FHIR R5
                            <FileCode2 className="w-3 h-3" />
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenEmtInView(trip.tripId);
                            }}
                            className="inline-flex items-center gap-1 text-slate-900 hover:text-red-600 font-semibold whitespace-nowrap transition-colors cursor-pointer"
                          >
                            Radio
                            <ArrowRight className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* BOTTOM HALF: SPACIOUS 2-COLUMN CLINICAL WORKBENCH (4 Cols Ticker + 8 Cols Selected Trip Command Deck) */}
      <section className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-stretch">
        {/* COL 1 (4 Cols): GLOBAL ALL-AMBULANCE LIVE TELEMETRY TICKER */}
        <div className="xl:col-span-4 xl:relative min-h-[560px]">
          <div className="xl:absolute xl:inset-0 bg-white border border-slate-200/90 rounded-xl shadow-[0_1px_2px_rgba(15,23,42,0.03)] flex flex-col h-[560px] xl:h-full overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200/80 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-sm font-bold tracking-tight text-slate-950">
                  All-Ambulance Live Ticker
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Unified clinical stream across active &amp; handed-over trips
                </p>
              </div>
              <div className="flex items-center gap-0.5 p-0.5 bg-slate-100 rounded-lg shrink-0">
                {(['ALL', 'CRITICAL', 'VITALS'] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setTickerFilter(tab)}
                    className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                      tickerFilter === tab
                        ? 'bg-white text-slate-950 shadow-[0_1px_2px_rgba(15,23,42,0.08)]'
                        : 'text-slate-500 hover:text-slate-900'
                    }`}
                  >
                    {tab === 'ALL' ? 'All' : tab === 'CRITICAL' ? 'Critical' : 'Vitals'}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
              {filteredGlobalTimeline.length === 0 ? (
                <div className="p-6 text-xs text-slate-500">
                  No telemetry updates match this filter yet.
                </div>
              ) : (
                filteredGlobalTimeline.map((item) => {
                  const targetTripId = item.tripId || item.ambulanceId;
                  const isUnitSelected = selectedTrip?.tripId === targetTripId;
                  return (
                    <button
                      key={`${targetTripId}-${item.id}`}
                      type="button"
                      onClick={() => {
                        const matched = fleet.ambulances[targetTripId];
                        if (matched) {
                          setTripTab(matched.status);
                        }
                        onSelectTrip(targetTripId);
                      }}
                      className={`w-full text-left px-5 py-3.5 hover:bg-slate-50/90 transition-colors cursor-pointer grid grid-cols-[64px_1fr] gap-3 items-start ${
                        isUnitSelected ? 'bg-slate-50/75' : ''
                      }`}
                    >
                      <div className="font-mono tabular-nums text-[11px] text-slate-400 pt-0.5">
                        {item.timestamp}
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] mb-0.5">
                          <span className="font-mono font-semibold text-slate-900">
                            {item.ambulanceId}
                          </span>
                          {item.patientId && (
                            <>
                              <span className="text-slate-300" aria-hidden="true">
                                ·
                              </span>
                              <span className="font-mono text-slate-500">{item.patientId}</span>
                            </>
                          )}
                          <span className="text-slate-300" aria-hidden="true">
                            ·
                          </span>
                          <span className="text-slate-500">{item.tag}</span>
                          <span className="text-slate-300" aria-hidden="true">
                            ·
                          </span>
                          <span className={`font-semibold ${severityTextColor(item.severity)}`}>
                            {item.severity}
                          </span>
                        </div>
                        <div className="text-[13px] font-semibold text-slate-950 leading-snug">
                          {item.title}
                        </div>
                        {item.description && (
                          <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                            {item.description}
                          </p>
                        )}
                        {item.originalUtterance && (
                          <p className="text-[11px] text-slate-500 italic mt-1.5 leading-snug">
                            &ldquo;{item.originalUtterance}&rdquo;
                          </p>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* COL 2 (8 Cols): SELECTED TRIP DRILL-DOWN (INITIAL TRIAGE SUMMARY + ER PREP CHECKLIST + TRIP AUDIT LOG) */}
        <div className="xl:col-span-8 bg-white border border-slate-200/90 rounded-xl shadow-[0_1px_2px_rgba(15,23,42,0.03)] flex flex-col overflow-hidden">
          {selectedTrip ? (
            <>
              {/* Master Selected Trip Header with HL7 FHIR R5 Popup Button */}
              <div className="px-5 py-4 border-b border-slate-200/80 flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500">
                    <span className={`font-semibold ${triageTextColor(selectedTrip.triageLevel)}`}>
                      {triageLabel(selectedTrip.triageLevel)}
                    </span>
                    <span className="text-slate-300" aria-hidden="true">
                      ·
                    </span>
                    <span className="font-mono font-semibold text-slate-900">
                      {selectedTrip.ambulanceId}
                    </span>
                    <span className="text-slate-300" aria-hidden="true">
                      ·
                    </span>
                    <span>Trip #{selectedTrip.tripNumber}</span>
                    <span className="text-slate-300" aria-hidden="true">
                      ·
                    </span>
                    <span className="font-mono text-slate-700 font-medium">
                      Temp ID: {selectedTrip.patientId}
                    </span>
                    <span className="text-slate-300" aria-hidden="true">
                      ·
                    </span>
                    <span
                      className={
                        selectedTrip.status === 'COMPLETED'
                          ? 'text-emerald-700 font-semibold'
                          : 'text-slate-700 font-medium'
                      }
                    >
                      {selectedTrip.status === 'COMPLETED'
                        ? `Handed Over ${selectedTrip.completedAt}`
                        : `En Route · ETA ${selectedTrip.etaMinutes}m`}
                    </span>
                  </div>
                  <h2 className="text-sm font-bold tracking-tight text-slate-950 mt-0.5 truncate">
                    {selectedTrip.chiefComplaint}
                  </h2>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => onOpenFhirModal(selectedTrip.tripId)}
                    className={`inline-flex items-center gap-1.5 h-8 px-3 text-xs font-semibold rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer tabular-nums ${
                      recentlyUpdatedId === selectedTrip.tripId
                        ? 'text-emerald-900 bg-emerald-50 border-emerald-300'
                        : 'text-slate-800 bg-slate-50 hover:bg-slate-100 border-slate-200/90'
                    }`}
                  >
                    <FileCode2 className="w-3.5 h-3.5 text-slate-600" />
                    View HL7 FHIR R5 ({selectedTrip.fhirBundle.entry.length})
                  </button>

                  {selectedTrip.status === 'ACTIVE' && (
                    <a
                      href={`/emt?trip=${encodeURIComponent(selectedTrip.tripId)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 h-8 px-3 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-200/90 rounded-lg transition-colors whitespace-nowrap shrink-0"
                    >
                      Open EMT Tab
                      <ExternalLink className="w-3 h-3 text-slate-400" />
                    </a>
                  )}
                </div>
              </div>

              {/* REAL-TIME ONE-GLANCE INITIAL TRIAGE SUMMARY (ATTENDING ER PHYSICIAN BRIEF) */}
              <div className="border-b border-slate-200/80">
                <div className="px-5 py-3 bg-slate-50/60 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
                    <h3 className="text-xs font-bold text-slate-950">
                      Initial Triage Summary
                    </h3>
                    <span className="text-slate-300" aria-hidden="true">
                      ·
                    </span>
                    {selectedTrip.triageSummaryUpdating ? (
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-700">
                        <Loader2 className="w-3 h-3 animate-spin text-slate-600" />
                        Updating from latest EMT report...
                      </span>
                    ) : selectedTrip.initialTriageSummary ? (
                      <span className="text-[11px] text-slate-500 tabular-nums">
                        Updated {selectedTrip.initialTriageSummary.updatedAt} · Synthesized from{' '}
                        {selectedTrip.initialTriageSummary.sourceEventCount}{' '}
                        {selectedTrip.initialTriageSummary.sourceEventCount === 1
                          ? 'report'
                          : 'reports'}
                      </span>
                    ) : (
                      <span className="text-[11px] text-slate-500">
                        One-glance physician brief · auto-updates as EMT details arrive
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    disabled={Boolean(selectedTrip.triageSummaryUpdating)}
                    onClick={() => void onRefreshTriageSummary(selectedTrip.tripId)}
                    className="inline-flex items-center gap-1.5 h-7 px-2.5 text-[11px] font-medium text-slate-700 bg-white hover:bg-slate-100 border border-slate-200/90 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-wait"
                  >
                    <RefreshCw
                      className={`w-3 h-3 text-slate-500 ${
                        selectedTrip.triageSummaryUpdating ? 'animate-spin' : ''
                      }`}
                    />
                    {selectedTrip.initialTriageSummary ? 'Refresh Summary' : 'Generate Summary'}
                  </button>
                </div>

                {selectedTrip.triageSummaryError && (
                  <div className="px-5 py-2.5 bg-red-50/70 border-b border-red-100 flex items-center justify-between gap-3 text-xs text-red-800">
                    <div className="flex items-center gap-2 min-w-0">
                      <AlertTriangle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                      <span className="truncate">{selectedTrip.triageSummaryError}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void onRefreshTriageSummary(selectedTrip.tripId)}
                      className="text-[11px] font-semibold text-red-900 hover:underline whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Retry
                    </button>
                  </div>
                )}

                {selectedTrip.initialTriageSummary ? (
                  <div>
                    {/* Executive Overview & Mechanism */}
                    <div className="px-5 py-4 border-b border-slate-100 space-y-1.5">
                      <div className="text-xs font-semibold text-slate-600">
                        {selectedTrip.initialTriageSummary.patientAndMechanism}
                      </div>
                      <p className="text-[13px] text-slate-900 leading-relaxed max-w-4xl">
                        {selectedTrip.initialTriageSummary.clinicalOverview}
                      </p>
                    </div>

                    {/* 3-Column Scannable Clinical Matrix (Hairline Divided, Zero Nested Cards) */}
                    <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-slate-100">
                      <div className="px-5 py-3.5 space-y-2">
                        <h4 className="text-[11px] font-semibold text-slate-500">
                          Key Findings &amp; Vitals
                        </h4>
                        {selectedTrip.initialTriageSummary.keyFindingsAndVitals.length > 0 ? (
                          <ul className="list-disc pl-4 space-y-1.5 text-xs text-slate-800 leading-relaxed tabular-nums marker:text-red-500">
                            {selectedTrip.initialTriageSummary.keyFindingsAndVitals.map(
                              (finding, idx) => (
                                <li key={idx}>{finding}</li>
                              )
                            )}
                          </ul>
                        ) : (
                          <p className="text-xs text-slate-400">No abnormal findings reported yet.</p>
                        )}
                      </div>

                      <div className="px-5 py-3.5 space-y-2">
                        <h4 className="text-[11px] font-semibold text-slate-500">
                          En-Route Interventions
                        </h4>
                        {selectedTrip.initialTriageSummary.interventionsGiven.length > 0 ? (
                          <ul className="list-disc pl-4 space-y-1.5 text-xs text-slate-800 leading-relaxed tabular-nums marker:text-slate-400">
                            {selectedTrip.initialTriageSummary.interventionsGiven.map(
                              (intervention, idx) => (
                                <li key={idx}>{intervention}</li>
                              )
                            )}
                          </ul>
                        ) : (
                          <p className="text-xs text-slate-400">
                            No pre-hospital interventions logged yet.
                          </p>
                        )}
                      </div>

                      <div className="px-5 py-3.5 space-y-2">
                        <h4 className="text-[11px] font-semibold text-slate-500">
                          Immediate ER Priorities
                        </h4>
                        {selectedTrip.initialTriageSummary.immediateErPriorities.length > 0 ? (
                          <ul className="list-disc pl-4 space-y-1.5 text-xs font-medium text-slate-950 leading-relaxed tabular-nums marker:text-slate-900">
                            {selectedTrip.initialTriageSummary.immediateErPriorities.map(
                              (priority, idx) => (
                                <li key={idx}>{priority}</li>
                              )
                            )}
                          </ul>
                        ) : (
                          <p className="text-xs text-slate-400">
                            Awaiting clinical report to prioritize ER bay prep.
                          </p>
                        )}
                      </div>
                    </div>
                  </div>
                ) : selectedTrip.triageSummaryUpdating ? (
                  <div className="px-5 py-5 space-y-3 animate-pulse">
                    <div className="h-3 w-2/3 bg-slate-100 rounded" />
                    <div className="h-3.5 w-full bg-slate-100 rounded" />
                    <div className="h-3.5 w-5/6 bg-slate-100 rounded" />
                  </div>
                ) : (
                  <div className="px-5 py-5 flex flex-wrap items-center justify-between gap-3">
                    <div className="space-y-1 max-w-2xl">
                      <p className="text-xs font-semibold text-slate-800">
                        Awaiting initial EMT clinical report
                      </p>
                      <p className="text-xs text-slate-500 leading-relaxed">
                        As soon as the EMT speaks over the radio or updates vitals, GoldenHour will
                        synthesize a real-time one-glance physician brief here covering findings,
                        en-route interventions, and immediate ER priorities.
                      </p>
                    </div>
                  </div>
                )}
              </div>

              {/* Balanced Two-Pane Drill-Down: ER Prep Orders (Left) + Trip Clinical Audit Log (Right) */}
              <div className="grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-200/80">
                {/* Left Pane (5 Cols): Receiving ER Prep Checklist */}
                <div className="lg:col-span-5 flex flex-col h-[340px]">
                  <div className="px-5 py-3 border-b border-slate-100 bg-slate-50/50 space-y-2 shrink-0">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-xs font-semibold text-slate-800">
                        Receiving ER Prep Checklist
                      </h3>
                      <span className="text-[11px] font-mono tabular-nums text-slate-700 font-semibold">
                        {readyCount}/{totalPrepCount} Ready
                      </span>
                    </div>
                    <div className="h-1 w-full bg-slate-200/70 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${
                          prepPercent === 100 ? 'bg-emerald-600' : 'bg-slate-950'
                        }`}
                        style={{ width: `${prepPercent}%` }}
                      />
                    </div>
                  </div>

                  <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
                    {selectedTrip.erPrepChecklist.length === 0 ? (
                      <p className="px-5 py-5 text-xs text-slate-500">
                        No preparation orders triggered yet. Start the EMT radio link to generate
                        live prep actions.
                      </p>
                    ) : (
                      selectedTrip.erPrepChecklist.map((item) => (
                        <label
                          key={item.id}
                          className={`flex items-start gap-3 px-5 py-3 min-h-[44px] transition-colors ${
                            selectedTrip.status === 'COMPLETED'
                              ? 'opacity-80 cursor-default'
                              : 'hover:bg-slate-50/90 cursor-pointer'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={item.ready}
                            disabled={selectedTrip.status === 'COMPLETED'}
                            onChange={() => onToggleChecklist(selectedTrip.tripId, item.id)}
                            className="mt-0.5 h-4 w-4 rounded border-slate-300 accent-slate-950 cursor-pointer disabled:cursor-default shrink-0"
                          />
                          <div className="flex-1 min-w-0">
                            <span
                              className={`block text-[13px] font-medium leading-snug ${
                                item.ready ? 'line-through text-slate-400' : 'text-slate-900'
                              }`}
                            >
                              {item.task}
                            </span>
                            <span className="block text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
                              Ordered {item.timestamp}
                            </span>
                          </div>
                        </label>
                      ))
                    )}
                  </div>
                </div>

                {/* Right Pane (7 Cols): Trip-Specific Clinical Audit Log */}
                <div className="lg:col-span-7 flex flex-col h-[340px]">
                  <div className="px-5 py-3 border-b border-slate-100 bg-slate-50/50 flex items-center justify-between shrink-0">
                    <h3 className="text-xs font-semibold text-slate-800">
                      Trip Clinical Audit Log
                    </h3>
                    <span className="text-[11px] font-mono tabular-nums text-slate-500">
                      {selectedTrip.timeline.length} Events
                    </span>
                  </div>

                  <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
                    {selectedTrip.timeline.map((item) => (
                      <div
                        key={item.id}
                        className="px-5 py-3.5 grid grid-cols-[64px_1fr] gap-3 items-start"
                      >
                        <div className="font-mono tabular-nums text-[11px] text-slate-400 pt-0.5">
                          {item.timestamp}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 text-[11px] mb-0.5">
                            <span className="text-slate-500 font-medium">{item.tag}</span>
                            <span className="text-slate-300" aria-hidden="true">
                              ·
                            </span>
                            <span className={`font-semibold ${severityTextColor(item.severity)}`}>
                              {item.severity}
                            </span>
                          </div>
                          <div className="text-[13px] font-semibold text-slate-950 leading-snug">
                            {item.title}
                          </div>
                          {item.description && (
                            <p className="text-xs text-slate-600 mt-0.5 leading-relaxed">
                              {item.description}
                            </p>
                          )}
                          {item.originalUtterance && (
                            <p className="text-[11px] text-slate-500 italic mt-1 leading-snug">
                              &ldquo;{item.originalUtterance}&rdquo;
                            </p>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </>
          ) : (
            <div className="p-6 text-xs text-slate-500">Select a trip to inspect details.</div>
          )}
        </div>
      </section>
    </main>
  );
};
