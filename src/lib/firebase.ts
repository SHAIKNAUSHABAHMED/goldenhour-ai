import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getFirestore,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import {
  buildFhirBundle,
  type AmbulanceEncounter,
  type InitialTriageSummary,
  type TripStatus,
} from '../types/fleet';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
const googleProvider = new GoogleAuthProvider();

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: Array<{
      providerId?: string | null;
      email?: string | null;
    }>;
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

// Mandatory startup connectivity check
async function testConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration: client is offline.');
    }
  }
}
void testConnection();

export function subscribeAuthState(callback: (user: User | null) => void): Unsubscribe {
  return onAuthStateChanged(auth, callback);
}

export async function signInWithGoogle(): Promise<User | null> {
  const result = await signInWithPopup(auth, googleProvider);
  return result.user;
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

// Blueprint-synchronized constants from firebase-blueprint.json
const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

function sanitizeId(value: string, maxLen: number, fallback: string): string {
  const cleaned = (value || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, maxLen);
  if (cleaned.length >= 3 && SAFE_ID_REGEX.test(cleaned)) {
    return cleaned;
  }
  return fallback;
}

function clampText(value: string, minLen: number, maxLen: number, fallback: string): string {
  const trimmed = (value || '').trim();
  if (trimmed.length < minLen) return fallback.slice(0, maxLen);
  return trimmed.slice(0, maxLen);
}

function clampIntOrNull(value: number | null, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return Math.max(min, Math.min(max, rounded));
}

function makeDocId(ownerId: string, tripId: string): string {
  return `${ownerId.slice(0, 48)}_${tripId.replace(/[^a-zA-Z0-9_-]/g, '')}`.slice(0, 128);
}

function sanitizeSummaryForCloud(
  raw: InitialTriageSummary | null | undefined
): InitialTriageSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const clinicalOverview = clampText(raw.clinicalOverview, 2, 1500, '');
  const patientAndMechanism = clampText(raw.patientAndMechanism, 2, 300, '');
  if (!clinicalOverview || !patientAndMechanism) return null;

  const cleanList = (arr: unknown): string[] =>
    Array.isArray(arr)
      ? arr
          .map((item) => (typeof item === 'string' ? item.trim().slice(0, 240) : ''))
          .filter(Boolean)
          .slice(0, 12)
      : [];

  return {
    clinicalOverview,
    patientAndMechanism,
    keyFindingsAndVitals: cleanList(raw.keyFindingsAndVitals),
    interventionsGiven: cleanList(raw.interventionsGiven),
    immediateErPriorities: cleanList(raw.immediateErPriorities),
    updatedAt: clampText(raw.updatedAt, 4, 32, '00:00:00'),
    sourceEventCount: clampIntOrNull(raw.sourceEventCount, 0, 200) ?? 0,
  };
}

function buildBlueprintPayload(ownerId: string, amb: AmbulanceEncounter) {
  const status: TripStatus = amb.status === 'COMPLETED' ? 'COMPLETED' : 'ACTIVE';
  const completedAt =
    status === 'COMPLETED'
      ? clampText(amb.completedAt || amb.lastUpdated, 4, 32, '00:00:00')
      : null;
  const tripId = sanitizeId(amb.tripId, 64, `TRIP-${sanitizeId(amb.ambulanceId, 40, 'UNIT')}-01`);
  const ambulanceId = sanitizeId(amb.ambulanceId, 64, 'AMB-UNIT-001');

  return {
    ownerId,
    tripId,
    tripNumber: clampIntOrNull(amb.tripNumber, 1, 999) ?? 1,
    status,
    completedAt,
    ambulanceId,
    encounterId: sanitizeId(amb.encounterId, 64, 'enc-default'),
    patientId: sanitizeId(amb.patientId, 64, 'TMP-PT-0000-01'),
    destinationHospital: clampText(
      amb.destinationHospital,
      2,
      160,
      'Apollo Trauma & Emergency Center'
    ),
    originLocation: clampText(amb.originLocation, 2, 160, 'Dispatch Sector'),
    etaMinutes: status === 'COMPLETED' ? 0 : (clampIntOrNull(amb.etaMinutes, 0, 240) ?? 10),
    triageLevel: ['RED', 'YELLOW', 'GREEN', 'PENDING'].includes(amb.triageLevel)
      ? amb.triageLevel
      : 'PENDING',
    chiefComplaint: clampText(amb.chiefComplaint, 2, 160, 'Emergency Case'),
    patientSummary: clampText(amb.patientSummary, 2, 1000, 'Awaiting EMT voice update...'),
    initialTriageSummary: sanitizeSummaryForCloud(amb.initialTriageSummary),
    vitals: {
      bpSystolic: clampIntOrNull(amb.vitals.bpSystolic, 0, 350),
      bpDiastolic: clampIntOrNull(amb.vitals.bpDiastolic, 0, 250),
      heartRate: clampIntOrNull(amb.vitals.heartRate, 0, 300),
      spo2: clampIntOrNull(amb.vitals.spo2, 0, 100),
      respRate: clampIntOrNull(amb.vitals.respRate, 0, 120),
      gcs: clampIntOrNull(amb.vitals.gcs, 3, 15),
    },
    erPrepChecklist: (amb.erPrepChecklist || []).slice(0, 30).map((item) => ({
      id: clampText(item.id, 1, 32, 'chk-1'),
      task: clampText(item.task, 2, 240, 'ER Prep Task'),
      timestamp: clampText(item.timestamp, 4, 32, '00:00:00'),
      ready: Boolean(item.ready),
    })),
    timeline: (amb.timeline || []).slice(0, 50).map((item) => ({
      id: clampText(item.id, 1, 32, 'tl-1'),
      tripId,
      ambulanceId,
      timestamp: clampText(item.timestamp, 4, 32, '00:00:00'),
      tag: clampText(item.tag, 2, 24, 'UPDATE'),
      severity: ['CRITICAL', 'WARNING', 'INFO'].includes(item.severity) ? item.severity : 'INFO',
      title: clampText(item.title, 2, 180, 'Clinical Update'),
      description: clampText(item.description, 0, 500, ''),
      originalUtterance: clampText(item.originalUtterance, 0, 400, ''),
    })),
    lastUpdated: clampText(amb.lastUpdated, 4, 32, '00:00:00'),
  };
}

export async function persistAmbulanceToCloud(
  user: User,
  amb: AmbulanceEncounter
): Promise<void> {
  if (!user.emailVerified) return;
  const docId = makeDocId(user.uid, amb.tripId);
  const docRef = doc(db, 'ambulances', docId);
  const path = `ambulances/${docId}`;
  const payload = buildBlueprintPayload(user.uid, amb);

  try {
    const existingSnap = await getDoc(docRef);
    if (existingSnap.exists()) {
      const existingData = existingSnap.data();
      // Respect terminal state locking: do not re-write already-completed trips
      if (existingData.status === 'COMPLETED' && payload.status === 'COMPLETED') {
        return;
      }
      const {
        ownerId: _o,
        tripId: _t,
        ambulanceId: _a,
        tripNumber: _n,
        patientId: _p,
        ...updatableFields
      } = payload;
      await updateDoc(docRef, {
        ...updatableFields,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(docRef, {
        ...payload,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function persistFleetToCloud(
  user: User,
  ambulances: Record<string, AmbulanceEncounter>
): Promise<void> {
  if (!user.emailVerified) return;
  await Promise.all(
    Object.values(ambulances).map((amb) => persistAmbulanceToCloud(user, amb))
  );
}

export function subscribeToCloudFleet(
  user: User,
  onData: (ambulances: AmbulanceEncounter[]) => void
): Unsubscribe {
  const path = 'ambulances';
  const q = query(collection(db, path), where('ownerId', '==', user.uid));

  return onSnapshot(
    q,
    (snapshot) => {
      const restored: AmbulanceEncounter[] = [];
      snapshot.forEach((docSnap) => {
        const d = docSnap.data();
        const ambulanceId = String(d.ambulanceId || '');
        if (!ambulanceId) return;
        const tripNumber = typeof d.tripNumber === 'number' && d.tripNumber >= 1 ? d.tripNumber : 1;
        const tripId = String(d.tripId || `TRIP-${ambulanceId}-${String(tripNumber).padStart(2, '0')}`);
        const status: TripStatus = d.status === 'COMPLETED' ? 'COMPLETED' : 'ACTIVE';
        const completedAt =
          status === 'COMPLETED' ? String(d.completedAt || d.lastUpdated || '00:00:00') : null;

        const encounterBase = {
          tripId,
          tripNumber,
          status,
          completedAt,
          ambulanceId,
          encounterId: String(d.encounterId || `enc-${tripId}`),
          patientId: String(d.patientId || `TMP-PT-${ambulanceId.slice(-4)}-${String(tripNumber).padStart(2, '0')}`),
          destinationHospital: String(
            d.destinationHospital || 'Apollo Trauma & Emergency Center'
          ),
          originLocation: String(d.originLocation || 'Dispatch Sector'),
          etaMinutes: status === 'COMPLETED' ? 0 : typeof d.etaMinutes === 'number' ? d.etaMinutes : 10,
          triageLevel: (d.triageLevel || 'PENDING') as AmbulanceEncounter['triageLevel'],
          chiefComplaint: String(d.chiefComplaint || 'Emergency Case'),
          patientSummary: String(d.patientSummary || ''),
          initialTriageSummary: sanitizeSummaryForCloud(
            d.initialTriageSummary as InitialTriageSummary | null | undefined
          ),
          vitals: {
            bpSystolic: d.vitals?.bpSystolic ?? null,
            bpDiastolic: d.vitals?.bpDiastolic ?? null,
            heartRate: d.vitals?.heartRate ?? null,
            spo2: d.vitals?.spo2 ?? null,
            respRate: d.vitals?.respRate ?? null,
            gcs: d.vitals?.gcs ?? null,
          },
          erPrepChecklist: Array.isArray(d.erPrepChecklist) ? d.erPrepChecklist : [],
          timeline: Array.isArray(d.timeline) ? d.timeline : [],
          lastUpdated: String(d.lastUpdated || '00:00:00'),
          emtConnected: false,
        };
        restored.push({
          ...encounterBase,
          fhirBundle: buildFhirBundle(encounterBase),
        });
      });
      onData(restored);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}
