import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import { ErrorBoundary } from './components/ErrorBoundary';
import { TopBar, type AppView } from './components/TopBar';
import { ErCommandCenter } from './components/ErCommandCenter';
import { EmtRadioConsole } from './components/EmtRadioConsole';
import { FhirBundleModal } from './components/FhirBundleModal';
import {
  persistAmbulanceToCloud,
  persistFleetToCloud,
  signInWithGoogle,
  signOutUser,
  subscribeAuthState,
  subscribeToCloudFleet,
} from './lib/firebase';
import type { AmbulanceEncounter, FleetStatePayload } from './types/fleet';

function readRouteFromWindow(): { view: AppView; tripId: string } {
  const path = window.location.pathname.toLowerCase();
  const params = new URLSearchParams(window.location.search);
  const tripParam = (params.get('trip') || params.get('unit') || 'TRIP-KA01-9921-01').trim();
  const view: AppView = path.startsWith('/emt') ? 'emt' : 'er';
  return { view, tripId: tripParam || 'TRIP-KA01-9921-01' };
}

function resolveTripKey(fleet: FleetStatePayload | null, idOrUnit: string): string {
  if (!fleet) return idOrUnit;
  if (fleet.ambulances[idOrUnit]) return idOrUnit;
  const byUnitActive = Object.values(fleet.ambulances).find(
    (t) => t.ambulanceId === idOrUnit && t.status === 'ACTIVE'
  );
  if (byUnitActive) return byUnitActive.tripId;
  const byUnitAny = Object.values(fleet.ambulances).find((t) => t.ambulanceId === idOrUnit);
  if (byUnitAny) return byUnitAny.tripId;
  const firstActive = Object.values(fleet.ambulances).find((t) => t.status === 'ACTIVE');
  return firstActive?.tripId || Object.keys(fleet.ambulances)[0] || idOrUnit;
}

function GoldenHourApp() {
  const initialRoute = readRouteFromWindow();
  const [activeView, setActiveView] = useState<AppView>(initialRoute.view);
  const [selectedTripId, setSelectedTripId] = useState<string>(initialRoute.tripId);
  const [fleet, setFleet] = useState<FleetStatePayload | null>(null);
  const [recentlyUpdatedId, setRecentlyUpdatedId] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [fhirModalTripId, setFhirModalTripId] = useState<string | null>(null);
  const [handoverBanner, setHandoverBanner] = useState<{
    tripId: string;
    ambulanceId: string;
    patientId: string;
    tripNumber: number;
  } | null>(null);

  // Firebase Auth & Firestore Cloud Persistence state
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [cloudSyncStatus, setCloudSyncStatus] = useState<'idle' | 'syncing' | 'synced' | 'error'>(
    'idle'
  );
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [cloudAuthNotice, setCloudAuthNotice] = useState<string | null>(null);

  const erWsRef = useRef<WebSocket | null>(null);
  const firebaseUserRef = useRef<User | null>(null);
  const isSigningInRef = useRef(false);
  const fleetRef = useRef<FleetStatePayload | null>(null);
  const hasHydratedCloudRef = useRef(false);
  const flashTimerRef = useRef<number | null>(null);

  useEffect(() => {
    firebaseUserRef.current = firebaseUser;
  }, [firebaseUser]);

  useEffect(() => {
    fleetRef.current = fleet;
  }, [fleet]);

  // Listen for browser back/forward navigation
  useEffect(() => {
    const onPopState = () => {
      const next = readRouteFromWindow();
      setActiveView(next.view);
      setSelectedTripId(next.tripId);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const resolvedSelectedTripId = useMemo(
    () => resolveTripKey(fleet, selectedTripId),
    [fleet, selectedTripId]
  );

  const navigate = useCallback(
    (view: AppView, tripId?: string) => {
      const targetTrip = tripId || resolvedSelectedTripId || 'TRIP-KA01-9921-01';
      setActiveView(view);
      setSelectedTripId(targetTrip);
      const nextUrl =
        view === 'emt' ? `/emt?trip=${encodeURIComponent(targetTrip)}` : '/er';
      window.history.pushState({}, '', nextUrl);
    },
    [resolvedSelectedTripId]
  );

  const handleSelectTrip = useCallback((tripId: string) => {
    setSelectedTripId(tripId);
    if (window.location.pathname.startsWith('/emt')) {
      window.history.replaceState({}, '', `/emt?trip=${encodeURIComponent(tripId)}`);
    }
  }, []);

  // Connect to /ws/er for real-time multi-trip fleet telemetry with auto-reconnect
  useEffect(() => {
    let closedByUnmount = false;
    let reconnectTimer: number | null = null;

    const connect = () => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/er`);
      erWsRef.current = ws;

      ws.onopen = () => {
        setWsConnected(true);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string) as {
            type?: string;
            updatedTripId?: string | null;
            updatedAmbulanceId?: string | null;
            data?: FleetStatePayload;
          };
          if (msg.type === 'FLEET_UPDATE' && msg.data) {
            const prevFleet = fleetRef.current;
            const changedId = msg.updatedTripId || msg.updatedAmbulanceId || null;

            // Detect real-time handover transition (ACTIVE -> COMPLETED) for ER Command notification
            if (changedId && prevFleet) {
              const prevTrip = prevFleet.ambulances[changedId];
              const nextTrip = msg.data.ambulances[changedId];
              if (prevTrip && prevTrip.status === 'ACTIVE' && nextTrip?.status === 'COMPLETED') {
                setHandoverBanner({
                  tripId: nextTrip.tripId,
                  ambulanceId: nextTrip.ambulanceId,
                  patientId: nextTrip.patientId,
                  tripNumber: nextTrip.tripNumber,
                });
              }
            }

            setFleet(msg.data);

            if (changedId) {
              setRecentlyUpdatedId(changedId);
              if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current);
              flashTimerRef.current = window.setTimeout(() => setRecentlyUpdatedId(null), 1300);

              // Persist updated trip to Google Cloud Firestore when signed in
              const currentUser = firebaseUserRef.current;
              const updatedTrip = msg.data.ambulances[changedId];
              if (currentUser && updatedTrip) {
                setCloudSyncStatus('syncing');
                void persistAmbulanceToCloud(currentUser, updatedTrip)
                  .then(() => setCloudSyncStatus('synced'))
                  .catch(() => setCloudSyncStatus('error'));
              }
            }
          }
        } catch {
          // ignore invalid frame
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        if (!closedByUnmount) {
          reconnectTimer = window.setTimeout(connect, 1800);
        }
      };
    };

    connect();

    return () => {
      closedByUnmount = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current);
      if (erWsRef.current) {
        erWsRef.current.close();
      }
    };
  }, []);

  // Subscribe to Firebase Auth state
  useEffect(() => {
    return subscribeAuthState((user) => {
      setFirebaseUser(user);
      if (!user) {
        hasHydratedCloudRef.current = false;
        setCloudSyncStatus('idle');
      }
    });
  }, []);

  // Subscribe to Firestore Cloud Fleet once authenticated
  useEffect(() => {
    if (!firebaseUser) return;
    setCloudSyncStatus('syncing');

    const unsub = subscribeToCloudFleet(firebaseUser, (cloudTrips) => {
      if (!hasHydratedCloudRef.current) {
        hasHydratedCloudRef.current = true;
        if (cloudTrips.length > 0) {
          void fetch('/api/fleet/hydrate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ambulances: cloudTrips }),
          })
            .then(() => setCloudSyncStatus('synced'))
            .catch(() => setCloudSyncStatus('error'));
        } else if (fleetRef.current) {
          void persistFleetToCloud(firebaseUser, fleetRef.current.ambulances)
            .then(() => setCloudSyncStatus('synced'))
            .catch(() => setCloudSyncStatus('error'));
        }
      } else {
        setCloudSyncStatus('synced');
      }
    });

    return () => {
      unsub();
    };
  }, [firebaseUser]);

  const handleToggleChecklist = useCallback((tripId: string, itemId: string) => {
    if (erWsRef.current && erWsRef.current.readyState === WebSocket.OPEN) {
      erWsRef.current.send(
        JSON.stringify({
          type: 'TOGGLE_CHECKLIST',
          tripId,
          id: itemId,
        })
      );
    }
  }, []);

  const handleDispatchUnit = useCallback(
    async (unit: {
      ambulanceId: string;
      originLocation: string;
      chiefComplaint: string;
      etaMinutes: number;
    }): Promise<AmbulanceEncounter> => {
      const res = await fetch('/api/ambulances', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(unit),
      });
      const json = (await res.json()) as {
        tripId?: string;
        trip?: AmbulanceEncounter;
        data?: FleetStatePayload;
        error?: string;
      };
      if (!res.ok || !json.trip) {
        throw new Error(json.error || 'Failed to register trip.');
      }
      if (json.data) {
        setFleet(json.data);
      }
      setSelectedTripId(json.trip.tripId);
      if (window.location.pathname.startsWith('/emt')) {
        window.history.replaceState({}, '', `/emt?trip=${encodeURIComponent(json.trip.tripId)}`);
      }
      if (firebaseUserRef.current) {
        setCloudSyncStatus('syncing');
        await persistAmbulanceToCloud(firebaseUserRef.current, json.trip);
        setCloudSyncStatus('synced');
      }
      return json.trip;
    },
    []
  );

  const handleConfirmHandover = useCallback(async (tripId: string): Promise<AmbulanceEncounter> => {
    const res = await fetch(`/api/trips/${encodeURIComponent(tripId)}/handover`, {
      method: 'POST',
    });
    const json = (await res.json()) as {
      trip?: AmbulanceEncounter;
      data?: FleetStatePayload;
      error?: string;
    };
    if (!res.ok || !json.trip) {
      throw new Error(json.error || 'Failed to confirm patient handover.');
    }
    if (json.data) {
      setFleet(json.data);
    }
    if (firebaseUserRef.current) {
      setCloudSyncStatus('syncing');
      await persistAmbulanceToCloud(firebaseUserRef.current, json.trip);
      setCloudSyncStatus('synced');
    }
    return json.trip;
  }, []);

  const handleRefreshTriageSummary = useCallback(async (tripId: string): Promise<void> => {
    const res = await fetch(`/api/trips/${encodeURIComponent(tripId)}/summarize`, {
      method: 'POST',
    });
    const json = (await res.json()) as {
      trip?: AmbulanceEncounter;
      data?: FleetStatePayload;
      error?: string;
    };
    if (json.data) {
      setFleet(json.data);
    }
    if (res.ok && json.trip && firebaseUserRef.current) {
      setCloudSyncStatus('syncing');
      await persistAmbulanceToCloud(firebaseUserRef.current, json.trip);
      setCloudSyncStatus('synced');
    }
  }, []);

  const handleResetFleet = useCallback(async () => {
    const res = await fetch('/api/reset', { method: 'POST' });
    const json = (await res.json()) as { data?: FleetStatePayload };
    if (json.data) {
      setFleet(json.data);
      setHandoverBanner(null);
      setSelectedTripId(json.data.lastActiveTripId || 'TRIP-KA01-9921-01');
      if (firebaseUserRef.current) {
        setCloudSyncStatus('syncing');
        await persistFleetToCloud(firebaseUserRef.current, json.data.ambulances);
        setCloudSyncStatus('synced');
      }
    }
  }, []);

  const handleUnitUpdatedFromSocket = useCallback((encounter: AmbulanceEncounter) => {
    setFleet((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        ambulances: {
          ...prev.ambulances,
          [encounter.tripId]: encounter,
        },
      };
    });
  }, []);

  const handleDownloadFhir = useCallback((amb: AmbulanceEncounter) => {
    const blob = new Blob([JSON.stringify(amb.fhirBundle, null, 2)], {
      type: 'application/fhir+json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `goldenhour-fhir-r5-${amb.ambulanceId.toLowerCase()}-${amb.patientId.toLowerCase()}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, []);

  const handleOpenFhirModal = useCallback(
    (tripId?: string) => {
      const targetId = tripId || resolvedSelectedTripId;
      if (fleet && targetId && fleet.ambulances[targetId]) {
        setFhirModalTripId(targetId);
      } else if (fleet) {
        const first = Object.values(fleet.ambulances)[0];
        if (first) setFhirModalTripId(first.tripId);
      }
    },
    [fleet, resolvedSelectedTripId]
  );

  const handleSignInCloud = useCallback(async () => {
    if (isSigningInRef.current) return;
    isSigningInRef.current = true;
    setIsSigningIn(true);
    setCloudAuthNotice(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      const code = (err as { code?: string } | null)?.code ?? '';
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        setCloudAuthNotice(
          'Google sign-in popup was closed. Local disk persistence remains active — click Enable Firestore Cloud Sync whenever you are ready.'
        );
      } else if (code === 'auth/popup-blocked') {
        setCloudAuthNotice(
          'Your browser blocked the Google sign-in popup. Allow popups for this site and click Enable Firestore Cloud Sync again.'
        );
      } else if (code === 'auth/unauthorized-domain') {
        setCloudAuthNotice(
          'This domain is not authorized for Firebase sign-in. Local disk persistence remains active.'
        );
      } else {
        setCloudAuthNotice(
          'Unable to complete Google sign-in right now. Local disk persistence remains active.'
        );
      }
    } finally {
      isSigningInRef.current = false;
      setIsSigningIn(false);
    }
  }, []);

  const handleSignOutCloud = useCallback(async () => {
    setCloudAuthNotice(null);
    await signOutUser();
  }, []);

  const fhirModalEncounter = useMemo(() => {
    if (!fleet || !fhirModalTripId) return null;
    return fleet.ambulances[fhirModalTripId] ?? null;
  }, [fleet, fhirModalTripId]);

  return (
    <div className="min-h-screen bg-[#F6F7F9] text-slate-900 flex flex-col">
      <TopBar
        activeView={activeView}
        selectedTripId={resolvedSelectedTripId}
        onNavigate={navigate}
        onOpenFhirModal={() => handleOpenFhirModal()}
      />

      <div className="flex-1">
        {activeView === 'er' ? (
          <ErCommandCenter
            fleet={fleet}
            selectedTripId={resolvedSelectedTripId}
            recentlyUpdatedId={recentlyUpdatedId}
            wsConnected={wsConnected}
            firebaseUser={firebaseUser}
            cloudSyncStatus={cloudSyncStatus}
            isSigningIn={isSigningIn}
            cloudAuthNotice={cloudAuthNotice}
            handoverBanner={handoverBanner}
            onDismissCloudAuthNotice={() => setCloudAuthNotice(null)}
            onDismissHandoverBanner={() => setHandoverBanner(null)}
            onSelectTrip={handleSelectTrip}
            onToggleChecklist={handleToggleChecklist}
            onDispatchUnit={handleDispatchUnit}
            onResetFleet={handleResetFleet}
            onOpenEmtInView={(tripId) => navigate('emt', tripId)}
            onSignInCloud={handleSignInCloud}
            onSignOutCloud={handleSignOutCloud}
            onOpenFhirModal={handleOpenFhirModal}
            onRefreshTriageSummary={handleRefreshTriageSummary}
          />
        ) : (
          <EmtRadioConsole
            fleet={fleet}
            activeTripId={resolvedSelectedTripId}
            onChangeTrip={handleSelectTrip}
            onUnitUpdatedFromSocket={handleUnitUpdatedFromSocket}
            onConfirmHandover={handleConfirmHandover}
            onStartNewTrip={handleDispatchUnit}
          />
        )}
      </div>

      <FhirBundleModal
        encounter={fhirModalEncounter}
        onClose={() => setFhirModalTripId(null)}
        onDownloadFhir={handleDownloadFhir}
      />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <GoldenHourApp />
    </ErrorBoundary>
  );
}
