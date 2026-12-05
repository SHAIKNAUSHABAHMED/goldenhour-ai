import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildFhirBundle,
  type AmbulanceEncounter,
  type FleetStatePayload,
  type InitialTriageSummary,
  type PrepChecklistItem,
  type TimelineEntry,
  type TimelineSeverity,
  type TriageLevel,
  type TripStatus,
  type VitalSigns,
} from '../src/types/fleet.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const BACKUP_FILE = path.resolve(DATA_DIR, 'fleet_backup.json');
const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{3,64}$/;
const DISK_SCHEMA_VERSION = 2;

interface StoredTrip
  extends Omit<
    AmbulanceEncounter,
    'fhirBundle' | 'emtConnected' | 'triageSummaryUpdating' | 'triageSummaryError'
  > {
  sessionHandle?: string | null;
}

interface PersistedFleetDisk {
  schemaVersion: number;
  lastActiveTripId: string;
  lastActiveAmbulanceId: string;
  trips: Record<string, StoredTrip>;
}

function nowTimeStr(): string {
  return new Date().toLocaleTimeString('en-IN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function minutesAgoStr(minutesAgo: number): string {
  const d = new Date(Date.now() - minutesAgo * 60_000);
  return d.toLocaleTimeString('en-IN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function clampString(val: unknown, maxLen: number, fallback = ''): string {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function clampInt(val: unknown, min: number, max: number): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  const rounded = Math.round(val);
  if (rounded < min || rounded > max) return null;
  return rounded;
}

function normalizeTriage(val: unknown): TriageLevel {
  if (typeof val !== 'string') return 'PENDING';
  const upper = val.trim().toUpperCase();
  if (upper === 'RED' || upper === 'YELLOW' || upper === 'GREEN' || upper === 'PENDING') {
    return upper;
  }
  return 'PENDING';
}

function normalizeStatus(val: unknown): TripStatus {
  if (typeof val === 'string' && val.trim().toUpperCase() === 'COMPLETED') {
    return 'COMPLETED';
  }
  return 'ACTIVE';
}

function normalizeSeverity(val: unknown): TimelineSeverity {
  if (typeof val !== 'string') return 'INFO';
  const upper = val.trim().toUpperCase();
  if (upper === 'CRITICAL' || upper === 'WARNING' || upper === 'INFO') {
    return upper;
  }
  return 'INFO';
}

export function isValidAmbulanceId(id: string): boolean {
  return SAFE_ID_REGEX.test(id);
}

function sanitizeBulletList(val: unknown, maxItems = 12, maxLen = 240): string[] {
  if (!Array.isArray(val)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of val) {
    const clean = clampString(item, maxLen, '');
    if (clean && !seen.has(clean.toLowerCase())) {
      seen.add(clean.toLowerCase());
      out.push(clean);
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

export function sanitizeInitialTriageSummary(raw: unknown): InitialTriageSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const clinicalOverview = clampString(obj.clinicalOverview, 1500, '');
  const patientAndMechanism = clampString(obj.patientAndMechanism, 300, '');
  if (clinicalOverview.length < 2 || patientAndMechanism.length < 2) {
    return null;
  }
  return {
    clinicalOverview,
    patientAndMechanism,
    keyFindingsAndVitals: sanitizeBulletList(obj.keyFindingsAndVitals, 12, 240),
    interventionsGiven: sanitizeBulletList(obj.interventionsGiven, 12, 240),
    immediateErPriorities: sanitizeBulletList(obj.immediateErPriorities, 12, 240),
    updatedAt: clampString(obj.updatedAt, 32, nowTimeStr()),
    sourceEventCount: clampInt(obj.sourceEventCount, 0, 200) ?? 0,
  };
}

function unitShortCode(ambulanceId: string): string {
  const digits = ambulanceId.replace(/[^A-Z0-9]/gi, '').slice(-4).toUpperCase();
  return digits || 'UNIT';
}

function generateTempPatientId(ambulanceId: string, tripNumber: number): string {
  const suffix = unitShortCode(ambulanceId);
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `TMP-PT-${suffix}-T${tripNumber}-${rand}`;
}

function generateTripId(ambulanceId: string, tripNumber: number): string {
  const cleanUnit = ambulanceId.replace(/[^A-Z0-9_-]/gi, '').toUpperCase().slice(0, 32);
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `TRIP-${cleanUnit}-${String(tripNumber).padStart(2, '0')}-${rand}`;
}

function createDemoFleet(): Record<string, StoredTrip> {
  const t = nowTimeStr();
  const earlierHandover = minutesAgoStr(38);
  const earlierDispatch = minutesAgoStr(54);

  const trips: StoredTrip[] = [
    {
      tripId: 'TRIP-TN09-4410-02',
      tripNumber: 2,
      status: 'ACTIVE',
      completedAt: null,
      ambulanceId: 'AMB-TN09-4410',
      encounterId: 'enc-stemi-4410-t2',
      patientId: 'TMP-PT-4410-T2-8A1C',
      destinationHospital: 'Apollo Trauma & Emergency Center',
      originLocation: 'OMR Perungudi Toll Gate',
      etaMinutes: 4,
      triageLevel: 'RED',
      chiefComplaint: 'Acute Anterior STEMI (Cardiac)',
      patientSummary:
        '58yo Male, crushing substernal chest pain radiating to left arm, diaphoretic. 12-lead ECG confirms ST elevation V1–V4.',
      initialTriageSummary: {
        clinicalOverview:
          '58-year-old male presenting with acute anterior wall STEMI confirmed by ST-segment elevation across leads V1–V4 on pre-hospital 12-lead ECG. Currently alert (GCS 15) but tachycardic (HR 118 bpm) with borderline hypotension (BP 96/62 mmHg) and mild desaturation (SpO2 94%). Direct Cath Lab activation is underway with 4-minute ETA.',
        patientAndMechanism:
          '58yo Male · Acute Anterior Wall STEMI (V1–V4 ST-Elevation) · Pickup at OMR Perungudi Toll Gate',
        keyFindingsAndVitals: [
          '12-lead ECG confirms significant ST-elevation in anterior leads V1–V4',
          'Borderline hypotension (BP 96/62 mmHg) with sinus tachycardia (HR 118 bpm)',
          'Tachypneic (RR 24/min) and diaphoretic with SpO2 94%; neuro intact (GCS 15)',
        ],
        interventionsGiven: [
          'Oral Aspirin 325 mg loading dose administered en route',
          'Continuous 12-lead cardiac telemetry established',
          'Cath Lab team pre-alerted for direct Door-to-Balloon transfer',
        ],
        immediateErPriorities: [
          'Bypass prolonged ER delay — fast-track to activated Cath Lab',
          'Defibrillator pads & crash cart at Resus Bay 1 for ventricular arrhythmia standby',
          'Prepare IV heparin and dual antiplatelet loading doses upon arrival',
        ],
        updatedAt: t,
        sourceEventCount: 2,
      },
      vitals: {
        bpSystolic: 96,
        bpDiastolic: 62,
        heartRate: 118,
        spo2: 94,
        respRate: 24,
        gcs: 15,
      },
      erPrepChecklist: [
        {
          id: 'chk-101',
          task: 'Activate Cath Lab Team Immediately (Door-to-Balloon Alert)',
          timestamp: t,
          ready: true,
        },
        {
          id: 'chk-102',
          task: 'Prepare Defibrillator & Crash Cart at Resus Bay 1',
          timestamp: t,
          ready: false,
        },
        {
          id: 'chk-103',
          task: 'Heparin & Dual Antiplatelet Loading Dose Standby',
          timestamp: t,
          ready: false,
        },
      ],
      timeline: [
        {
          id: 'tl-102',
          tripId: 'TRIP-TN09-4410-02',
          ambulanceId: 'AMB-TN09-4410',
          patientId: 'TMP-PT-4410-T2-8A1C',
          timestamp: t,
          tag: 'ECG',
          severity: 'CRITICAL',
          title: 'Anterior Wall STEMI Confirmed on 12-Lead Monitor',
          description:
            'Significant ST-elevation in leads V1–V4. Aspirin 325mg administered orally. Cath lab alerted for direct transfer.',
          originalUtterance:
            'ECG monitor la V1 to V4 ST elevation theriyudhu, Aspirin kuduthutom, Cath lab ready ah vachikonga!',
        },
        {
          id: 'tl-101',
          tripId: 'TRIP-TN09-4410-02',
          ambulanceId: 'AMB-TN09-4410',
          patientId: 'TMP-PT-4410-T2-8A1C',
          timestamp: t,
          tag: 'DISPATCH',
          severity: 'INFO',
          title: 'Trip #2 Started — Cardiac Ambulance En Route from OMR Toll',
          description:
            '58yo Male with acute substernal chest pain assigned Temp ID TMP-PT-4410-T2-8A1C and placed on 12-lead telemetry.',
          originalUtterance: 'Patient pickup completed at OMR Perungudi.',
        },
      ],
      lastUpdated: t,
      sessionHandle: null,
    },
    {
      tripId: 'TRIP-KA01-9921-01',
      tripNumber: 1,
      status: 'ACTIVE',
      completedAt: null,
      ambulanceId: 'AMB-KA01-9921',
      encounterId: 'enc-trauma-9921-t1',
      patientId: 'TMP-PT-9921-T1-4F9E',
      destinationHospital: 'Apollo Trauma & Emergency Center',
      originLocation: 'Electronic City Elevated Flyover',
      etaMinutes: 8,
      triageLevel: 'RED',
      chiefComplaint: 'Highway Polytrauma & Hemorrhagic Shock',
      patientSummary:
        '45yo Male, high-speed RTA. Blunt chest trauma with suspected right femur fracture. Hypotensive and tachycardic.',
      initialTriageSummary: {
        clinicalOverview:
          '45-year-old male victim of a high-speed highway road traffic accident presenting in suspected Class III hemorrhagic shock with blunt chest trauma and a suspected right femur fracture. Patient is critically hypotensive (BP 82/50 mmHg), tachycardic (HR 132 bpm), hypoxic (SpO2 89%), and showing altered mental status (GCS 12). Immediate trauma resuscitation and massive transfusion readiness required on arrival.',
        patientAndMechanism:
          '45yo Male · High-Speed Highway RTA Polytrauma & Class III Hemorrhagic Shock · Electronic City Flyover',
        keyFindingsAndVitals: [
          'Hemodynamic instability: BP 82/50 mmHg and HR 132 bpm (Shock Index 1.61)',
          'Hypoxia (SpO2 89%) and tachypnea (RR 28/min) raising concern for hemopneumothorax',
          'Depressed sensorium (GCS 12/15) alongside blunt chest trauma and suspected right femur fracture',
        ],
        interventionsGiven: [
          'Secured on full spinal immobilization board at scene',
          'Two large-bore 16G peripheral IV lines established en route',
          'High-flow supplemental oxygen initiated',
        ],
        immediateErPriorities: [
          'Have 2 units uncrossmatched O-Negative blood ready at Trauma Bay 2',
          'Immediate bedside eFAST ultrasound and chest tube thoracostomy tray standby',
          'On-call trauma surgeon at bedside for rapid airway, chest, and hemorrhage control',
        ],
        updatedAt: t,
        sourceEventCount: 2,
      },
      vitals: {
        bpSystolic: 82,
        bpDiastolic: 50,
        heartRate: 132,
        spo2: 89,
        respRate: 28,
        gcs: 12,
      },
      erPrepChecklist: [
        {
          id: 'chk-201',
          task: 'Order 2 Units O-Negative Uncrossmatched Blood to Trauma Bay 2',
          timestamp: t,
          ready: false,
        },
        {
          id: 'chk-202',
          task: 'Prepare Chest Tube Thoracostomy & Rapid Fluid Infuser',
          timestamp: t,
          ready: false,
        },
        {
          id: 'chk-203',
          task: 'Alert On-Call Trauma Surgeon & Portable FAST Ultrasound',
          timestamp: t,
          ready: true,
        },
      ],
      timeline: [
        {
          id: 'tl-202',
          tripId: 'TRIP-KA01-9921-01',
          ambulanceId: 'AMB-KA01-9921',
          patientId: 'TMP-PT-9921-T1-4F9E',
          timestamp: t,
          tag: 'VITALS',
          severity: 'CRITICAL',
          title: 'Hypotension & Tachycardia: BP 82/50 mmHg, HR 132 bpm',
          description:
            'Class III hemorrhagic shock suspected from blunt chest trauma and right femur fracture. High-flow O2 and two 16G IV lines established.',
          originalUtterance:
            'Doctor sahab, highway RTA case hai, severe chest trauma, BP 82 by 50 drop ho raha hai, HR 132!',
        },
        {
          id: 'tl-201',
          tripId: 'TRIP-KA01-9921-01',
          ambulanceId: 'AMB-KA01-9921',
          patientId: 'TMP-PT-9921-T1-4F9E',
          timestamp: t,
          tag: 'DISPATCH',
          severity: 'INFO',
          title: 'Trip #1 Started — Trauma Unit Dispatched from Electronic City',
          description:
            'High-speed highway collision victim assigned Temp ID TMP-PT-9921-T1-4F9E and secured on spine board.',
          originalUtterance: 'Ambulance rolling to Apollo Trauma ER.',
        },
      ],
      lastUpdated: t,
      sessionHandle: null,
    },
    {
      tripId: 'TRIP-TS08-7712-01',
      tripNumber: 1,
      status: 'ACTIVE',
      completedAt: null,
      ambulanceId: 'AMB-TS08-7712',
      encounterId: 'enc-peds-7712-t1',
      patientId: 'TMP-PT-7712-T1-2C7B',
      destinationHospital: 'Apollo Trauma & Emergency Center',
      originLocation: 'Gachibowli ORR Exit',
      etaMinutes: 14,
      triageLevel: 'YELLOW',
      chiefComplaint: 'Pediatric Status Epilepticus (Febrile)',
      patientSummary:
        '6yo Female, generalized tonic-clonic seizure lasting >7 mins, now post-ictal. Intranasal midazolam administered.',
      initialTriageSummary: {
        clinicalOverview:
          '6-year-old female presenting after a prolonged (>7 minute) generalized tonic-clonic febrile seizure. Active convulsions have subsided following pre-hospital intranasal midazolam, and she is now post-ictal (GCS 11/15) with maintained oxygenation (SpO2 96%) and tachycardia (HR 140 bpm). Pediatric resuscitation bay with airway and second-line antiepileptic standby advised.',
        patientAndMechanism:
          '6yo Female · Prolonged Febrile Generalized Tonic-Clonic Seizure (Status Epilepticus) · Gachibowli ORR Exit',
        keyFindingsAndVitals: [
          'Post-ictal state (GCS 11/15) after >7 min tonic-clonic seizure activity',
          'Oxygenation stable at SpO2 96% on supplemental O2; RR 26/min',
          'Pediatric tachycardia (HR 140 bpm) with normotensive BP 102/66 mmHg',
        ],
        interventionsGiven: [
          'Intranasal midazolam administered en route with seizure cessation',
          'Supplemental oxygen initiated and continuous pulse oximetry monitored',
        ],
        immediateErPriorities: [
          'Prepare pediatric resuscitation bay with airway suction and BVM standby',
          'Calculate weight-based second-line IV levetiracetam in case of seizure recurrence',
          'Check point-of-care blood glucose, core temperature, and infectious source on arrival',
        ],
        updatedAt: t,
        sourceEventCount: 1,
      },
      vitals: {
        bpSystolic: 102,
        bpDiastolic: 66,
        heartRate: 140,
        spo2: 96,
        respRate: 26,
        gcs: 11,
      },
      erPrepChecklist: [
        {
          id: 'chk-301',
          task: 'Prepare Pediatric Resuscitation Bay & Weight-Based Levetiracetam',
          timestamp: t,
          ready: false,
        },
        {
          id: 'chk-302',
          task: 'Pediatric Airway Suction & Bag-Valve-Mask Standby',
          timestamp: t,
          ready: true,
        },
      ],
      timeline: [
        {
          id: 'tl-301',
          tripId: 'TRIP-TS08-7712-01',
          ambulanceId: 'AMB-TS08-7712',
          patientId: 'TMP-PT-7712-T1-2C7B',
          timestamp: t,
          tag: 'MEDICATION',
          severity: 'WARNING',
          title: 'Intranasal Midazolam Administered; Seizures Subsiding',
          description:
            '6yo child had prolonged tonic-clonic seizures; intranasal midazolam and supplemental O2 given. SpO2 96%, GCS 11.',
          originalUtterance:
            'Babu ki fits thaggayi midazolam ichaka, SpO2 96 undi, 14 minutes lo reach avtamu.',
        },
      ],
      lastUpdated: t,
      sessionHandle: null,
    },
    // Pre-loaded Completed Trip #1 for AMB-TN09-4410 showing multi-trip history with a distinct Temp Patient ID
    {
      tripId: 'TRIP-TN09-4410-01',
      tripNumber: 1,
      status: 'COMPLETED',
      completedAt: earlierHandover,
      ambulanceId: 'AMB-TN09-4410',
      encounterId: 'enc-asthma-4410-t1',
      patientId: 'TMP-PT-4410-T1-6D2F',
      destinationHospital: 'Apollo Trauma & Emergency Center',
      originLocation: 'Velachery Bypass Junction',
      etaMinutes: 0,
      triageLevel: 'YELLOW',
      chiefComplaint: 'Severe Acute Asthma Exacerbation',
      patientSummary:
        '34yo Female, severe bronchospasm with diffuse wheezing. Continuous nebulized salbutamol + ipratropium given en route; stabilized on arrival.',
      initialTriageSummary: {
        clinicalOverview:
          '34-year-old female transported for severe acute asthma exacerbation with diffuse bronchospasm. Responded favorably to continuous en-route nebulized bronchodilator therapy with oxygenation stabilized at SpO2 96% and full alertness (GCS 15). Handed over safely to Apollo ER Respiratory Bay for ongoing systemic steroids and observation.',
        patientAndMechanism:
          '34yo Female · Severe Acute Asthma Exacerbation (Handed Over) · Velachery Bypass Junction',
        keyFindingsAndVitals: [
          'Stabilized oxygenation at SpO2 96% with mild residual tachypnea (RR 22/min)',
          'Normotensive (BP 118/74 mmHg), mild beta-agonist tachycardia (HR 106 bpm)',
          'Fully alert and oriented (GCS 15/15) at time of ER handover',
        ],
        interventionsGiven: [
          'Continuous nebulized salbutamol and ipratropium administered en route',
          'Transferred to Apollo ER Respiratory Bay at handover',
        ],
        immediateErPriorities: [
          'Continue nebulized bronchodilators and administer IV hydrocortisone per protocol',
          'Maintain pulse oximetry monitoring and obtain ABG if work of breathing worsens',
        ],
        updatedAt: earlierHandover,
        sourceEventCount: 2,
      },
      vitals: {
        bpSystolic: 118,
        bpDiastolic: 74,
        heartRate: 106,
        spo2: 96,
        respRate: 22,
        gcs: 15,
      },
      erPrepChecklist: [
        {
          id: 'chk-401',
          task: 'Prepare Respiratory Bay with Continuous Nebulizer & IV Hydrocortisone',
          timestamp: earlierDispatch,
          ready: true,
        },
        {
          id: 'chk-402',
          task: 'Pulse Oximetry & Arterial Blood Gas Kit Standby',
          timestamp: earlierDispatch,
          ready: true,
        },
      ],
      timeline: [
        {
          id: 'tl-402',
          tripId: 'TRIP-TN09-4410-01',
          ambulanceId: 'AMB-TN09-4410',
          patientId: 'TMP-PT-4410-T1-6D2F',
          timestamp: earlierHandover,
          tag: 'HANDOVER',
          severity: 'INFO',
          title: 'Hospital Arrival Confirmed — Patient Handed Over to ER',
          description:
            'AMB-TN09-4410 completed Trip #1 and transferred temporary patient TMP-PT-4410-T1-6D2F to Apollo ER Respiratory Bay.',
          originalUtterance: 'Arrived at ER bay; patient handed over to receiving physician.',
        },
        {
          id: 'tl-401',
          tripId: 'TRIP-TN09-4410-01',
          ambulanceId: 'AMB-TN09-4410',
          patientId: 'TMP-PT-4410-T1-6D2F',
          timestamp: earlierDispatch,
          tag: 'AIRWAY',
          severity: 'WARNING',
          title: 'Nebulized Salbutamol Started; SpO2 Improving to 96%',
          description:
            '34yo Female experiencing acute wheezing responded well to en-route bronchodilator nebulization.',
          originalUtterance: 'Nebulization start pannitom, breathing konjam better, SpO2 96.',
        },
      ],
      lastUpdated: earlierHandover,
      sessionHandle: null,
    },
  ];

  const map: Record<string, StoredTrip> = {};
  for (const trip of trips) {
    map[trip.tripId] = trip;
  }
  return map;
}

export class FleetStore {
  private trips: Record<string, StoredTrip> = {};
  private connectedEmtTrips: Set<string> = new Set();
  private summarizingTrips: Set<string> = new Set();
  private summaryErrors: Map<string, string> = new Map();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private persistInFlight = false;
  private persistPending = false;
  private lastActiveTripId = 'TRIP-KA01-9921-01';
  private lastActiveAmbulanceId = 'AMB-KA01-9921';
  private persistenceBackend = 'Local Write-Through Disk + Firestore Cloud Sync Ready';

  constructor() {
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (fs.existsSync(BACKUP_FILE)) {
        const raw = fs.readFileSync(BACKUP_FILE, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<PersistedFleetDisk>;
        if (
          parsed.schemaVersion === DISK_SCHEMA_VERSION &&
          parsed.trips &&
          Object.keys(parsed.trips).length > 0
        ) {
          const demoSeeds = createDemoFleet();
          const restored: Record<string, StoredTrip> = {};
          for (const [id, trip] of Object.entries(parsed.trips)) {
            const cleanSummary = sanitizeInitialTriageSummary(
              (trip as Partial<StoredTrip>).initialTriageSummary
            );
            restored[id] = {
              ...trip,
              initialTriageSummary:
                cleanSummary ?? demoSeeds[id]?.initialTriageSummary ?? null,
            };
          }
          this.trips = restored;
          const firstActive =
            Object.values(this.trips).find((t) => t.status === 'ACTIVE') ??
            Object.values(this.trips)[0];
          this.lastActiveTripId =
            parsed.lastActiveTripId && this.trips[parsed.lastActiveTripId]
              ? parsed.lastActiveTripId
              : firstActive.tripId;
          this.lastActiveAmbulanceId =
            parsed.lastActiveAmbulanceId || firstActive.ambulanceId;
          console.log(
            `[FleetStore] Restored ${Object.keys(this.trips).length} trips from disk backup.`
          );
          return;
        }
      }
    } catch (err) {
      console.warn('[FleetStore] Failed to load disk backup, initializing demo fleet:', err);
    }
    this.resetToDemoFleet();
  }

  private persistToDisk(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
    }
    // Coalesce disk writes asynchronously off the hot audio event loop
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.flushDiskAsync();
    }, 120);
  }

  private async flushDiskAsync(): Promise<void> {
    if (this.persistInFlight) {
      this.persistPending = true;
      return;
    }
    this.persistInFlight = true;
    try {
      const payload: PersistedFleetDisk = {
        schemaVersion: DISK_SCHEMA_VERSION,
        lastActiveTripId: this.lastActiveTripId,
        lastActiveAmbulanceId: this.lastActiveAmbulanceId,
        trips: this.trips,
      };
      const serialized = JSON.stringify(payload, null, 2);
      await fs.promises.mkdir(DATA_DIR, { recursive: true });
      const tmpFile = `${BACKUP_FILE}.tmp`;
      await fs.promises.writeFile(tmpFile, serialized, 'utf-8');
      await fs.promises.rename(tmpFile, BACKUP_FILE);
    } catch (err) {
      console.error('[FleetStore] Disk backup write error:', err);
    } finally {
      this.persistInFlight = false;
      if (this.persistPending) {
        this.persistPending = false;
        void this.flushDiskAsync();
      }
    }
  }

  public resetToDemoFleet(): FleetStatePayload {
    this.trips = createDemoFleet();
    this.summarizingTrips.clear();
    this.summaryErrors.clear();
    this.lastActiveTripId = 'TRIP-KA01-9921-01';
    this.lastActiveAmbulanceId = 'AMB-KA01-9921';
    this.persistToDisk();
    return this.getPayload();
  }

  public getNextTripNumber(ambulanceId: string): number {
    let maxNum = 0;
    for (const trip of Object.values(this.trips)) {
      if (trip.ambulanceId === ambulanceId && trip.tripNumber > maxNum) {
        maxNum = trip.tripNumber;
      }
    }
    return maxNum + 1;
  }

  public getActiveTripForAmbulance(ambulanceId: string): StoredTrip | null {
    for (const trip of Object.values(this.trips)) {
      if (trip.ambulanceId === ambulanceId && trip.status === 'ACTIVE') {
        return trip;
      }
    }
    return null;
  }

  public resolveActiveTrip(tripOrUnitId: string): StoredTrip {
    const direct = this.trips[tripOrUnitId];
    if (direct && direct.status === 'ACTIVE') {
      return direct;
    }
    const targetAmbulanceId = direct ? direct.ambulanceId : tripOrUnitId;
    const activeForUnit = this.getActiveTripForAmbulance(targetAmbulanceId);
    if (activeForUnit) {
      return activeForUnit;
    }
    // Start a fresh trip with a brand-new temporary patient ID for this ambulance
    return this.createTripInternal({
      ambulanceId: targetAmbulanceId,
    });
  }

  private createTripInternal(opts: {
    ambulanceId: string;
    originLocation?: string;
    chiefComplaint?: string;
    etaMinutes?: number;
  }): StoredTrip {
    const t = nowTimeStr();
    const tripNumber = this.getNextTripNumber(opts.ambulanceId);
    const tripId = generateTripId(opts.ambulanceId, tripNumber);
    const patientId = generateTempPatientId(opts.ambulanceId, tripNumber);
    const shortRand = crypto.randomBytes(3).toString('hex');

    const newTrip: StoredTrip = {
      tripId,
      tripNumber,
      status: 'ACTIVE',
      completedAt: null,
      ambulanceId: opts.ambulanceId,
      encounterId: `enc-${shortRand}-t${tripNumber}`,
      patientId,
      destinationHospital: 'Apollo Trauma & Emergency Center',
      originLocation: clampString(opts.originLocation, 160, 'Active Highway Dispatch Sector'),
      etaMinutes: clampInt(opts.etaMinutes, 0, 240) ?? 12,
      triageLevel: 'PENDING',
      chiefComplaint: clampString(opts.chiefComplaint, 160, 'Incoming Emergency Unit'),
      patientSummary: 'EMT hands-free radio connected. Awaiting initial clinical report...',
      initialTriageSummary: null,
      vitals: {
        bpSystolic: null,
        bpDiastolic: null,
        heartRate: null,
        spo2: null,
        respRate: null,
        gcs: null,
      },
      erPrepChecklist: [],
      timeline: [
        {
          id: `tl-${shortRand}`,
          tripId,
          ambulanceId: opts.ambulanceId,
          patientId,
          timestamp: t,
          tag: 'DISPATCH',
          severity: 'INFO',
          title: `Trip #${tripNumber} Initiated — ${opts.ambulanceId} Linked to ER`,
          description: `Temporary Patient ID ${patientId} assigned. Hands-free Gemini Live API voice telemetry channel ready.`,
          originalUtterance: 'New trip dispatched to Apollo Trauma ER.',
        },
      ],
      lastUpdated: t,
      sessionHandle: null,
    };

    this.trips[tripId] = newTrip;
    this.lastActiveTripId = tripId;
    this.lastActiveAmbulanceId = opts.ambulanceId;
    this.persistToDisk();
    return newTrip;
  }

  public createNewTrip(opts: {
    ambulanceId: string;
    originLocation?: string;
    chiefComplaint?: string;
    etaMinutes?: number;
  }): { trip?: AmbulanceEncounter; error?: string } {
    const existingActive = this.getActiveTripForAmbulance(opts.ambulanceId);
    if (existingActive) {
      return {
        error: `${opts.ambulanceId} already has an active trip (Trip #${existingActive.tripNumber}, Temp ID ${existingActive.patientId}). Confirm hospital handover before starting a new trip.`,
      };
    }
    const created = this.createTripInternal(opts);
    return { trip: this.toEncounter(created) };
  }

  public completeTripHandover(tripId: string): AmbulanceEncounter | null {
    const trip = this.trips[tripId];
    if (!trip) return null;
    if (trip.status === 'COMPLETED') {
      return this.toEncounter(trip);
    }

    const t = nowTimeStr();
    trip.status = 'COMPLETED';
    trip.completedAt = t;
    trip.etaMinutes = 0;
    trip.lastUpdated = t;
    trip.sessionHandle = null;
    this.connectedEmtTrips.delete(tripId);

    const handoverEntry: TimelineEntry = {
      id: `tl-${crypto.randomBytes(4).toString('hex')}`,
      tripId: trip.tripId,
      ambulanceId: trip.ambulanceId,
      patientId: trip.patientId,
      timestamp: t,
      tag: 'HANDOVER',
      severity: 'INFO',
      title: 'Hospital Arrival Confirmed — Patient Handed Over to ER',
      description: `${trip.ambulanceId} completed Trip #${trip.tripNumber} and handed over temporary patient ${trip.patientId} to ${trip.destinationHospital}.`,
      originalUtterance: 'Ambulance reached hospital; patient handed over to ER team.',
    };

    trip.timeline.unshift(handoverEntry);
    if (trip.timeline.length > 50) {
      trip.timeline = trip.timeline.slice(0, 50);
    }

    this.persistToDisk();
    return this.toEncounter(trip);
  }

  public setEmtConnected(tripId: string, connected: boolean): void {
    if (connected) {
      const trip = this.trips[tripId];
      if (trip) {
        this.connectedEmtTrips.add(tripId);
        this.lastActiveTripId = tripId;
        this.lastActiveAmbulanceId = trip.ambulanceId;
      }
    } else {
      this.connectedEmtTrips.delete(tripId);
    }
  }

  public setSessionHandle(tripId: string, handle: string | null): void {
    const trip = this.trips[tripId];
    if (trip) {
      trip.sessionHandle = handle;
      this.persistToDisk();
    }
  }

  public clearSessionHandle(tripId: string): void {
    this.setSessionHandle(tripId, null);
  }

  public getSessionHandle(tripId: string): string | null {
    return this.trips[tripId]?.sessionHandle ?? null;
  }

  public hydrateFromCloud(cloudTrips: AmbulanceEncounter[]): FleetStatePayload {
    let hydratedCount = 0;
    for (const raw of cloudTrips) {
      if (!raw || typeof raw.ambulanceId !== 'string' || !isValidAmbulanceId(raw.ambulanceId)) {
        continue;
      }
      const tripNumber =
        typeof raw.tripNumber === 'number' && Number.isFinite(raw.tripNumber) && raw.tripNumber >= 1
          ? Math.round(raw.tripNumber)
          : 1;
      const tripId =
        typeof raw.tripId === 'string' && isValidAmbulanceId(raw.tripId)
          ? raw.tripId
          : `TRIP-${raw.ambulanceId}-${String(tripNumber).padStart(2, '0')}`;
      const status = normalizeStatus(raw.status);
      const completedAt =
        status === 'COMPLETED'
          ? clampString(raw.completedAt || raw.lastUpdated, 32, nowTimeStr())
          : null;
      const patientId =
        typeof raw.patientId === 'string' && isValidAmbulanceId(raw.patientId)
          ? raw.patientId
          : generateTempPatientId(raw.ambulanceId, tripNumber);

      const cleanVitals: VitalSigns = {
        bpSystolic: clampInt(raw.vitals?.bpSystolic, 0, 350),
        bpDiastolic: clampInt(raw.vitals?.bpDiastolic, 0, 250),
        heartRate: clampInt(raw.vitals?.heartRate, 0, 300),
        spo2: clampInt(raw.vitals?.spo2, 0, 100),
        respRate: clampInt(raw.vitals?.respRate, 0, 120),
        gcs: clampInt(raw.vitals?.gcs, 3, 15),
      };

      const cleanChecklist: PrepChecklistItem[] = Array.isArray(raw.erPrepChecklist)
        ? raw.erPrepChecklist.slice(0, 30).map((item) => ({
            id: clampString(item.id, 32, crypto.randomBytes(3).toString('hex')),
            task: clampString(item.task, 240, 'ER Prep Action'),
            timestamp: clampString(item.timestamp, 32, nowTimeStr()),
            ready: Boolean(item.ready),
          }))
        : [];

      const cleanTimeline: TimelineEntry[] = Array.isArray(raw.timeline)
        ? raw.timeline.slice(0, 50).map((item) => ({
            id: clampString(item.id, 32, crypto.randomBytes(4).toString('hex')),
            tripId,
            ambulanceId: raw.ambulanceId,
            patientId,
            timestamp: clampString(item.timestamp, 32, nowTimeStr()),
            tag: clampString(item.tag, 24, 'UPDATE').toUpperCase(),
            severity: normalizeSeverity(item.severity),
            title: clampString(item.title, 180, 'Clinical Update'),
            description: clampString(item.description, 500, ''),
            originalUtterance: clampString(item.originalUtterance, 400, ''),
          }))
        : [];

      this.trips[tripId] = {
        tripId,
        tripNumber,
        status,
        completedAt,
        ambulanceId: raw.ambulanceId,
        encounterId:
          typeof raw.encounterId === 'string' && isValidAmbulanceId(raw.encounterId)
            ? raw.encounterId
            : `enc-${crypto.randomBytes(4).toString('hex')}`,
        patientId,
        destinationHospital: clampString(
          raw.destinationHospital,
          160,
          'Apollo Trauma & Emergency Center'
        ),
        originLocation: clampString(raw.originLocation, 160, 'Highway Sector'),
        etaMinutes: status === 'COMPLETED' ? 0 : (clampInt(raw.etaMinutes, 0, 240) ?? 10),
        triageLevel: normalizeTriage(raw.triageLevel),
        chiefComplaint: clampString(raw.chiefComplaint, 160, 'Emergency Case'),
        patientSummary: clampString(raw.patientSummary, 1000, 'Restored from cloud storage.'),
        initialTriageSummary:
          sanitizeInitialTriageSummary(raw.initialTriageSummary) ??
          this.trips[tripId]?.initialTriageSummary ??
          null,
        vitals: cleanVitals,
        erPrepChecklist: cleanChecklist,
        timeline: cleanTimeline,
        lastUpdated: clampString(raw.lastUpdated, 32, nowTimeStr()),
        sessionHandle: this.trips[tripId]?.sessionHandle ?? null,
      };
      hydratedCount += 1;
    }

    if (hydratedCount > 0) {
      this.persistenceBackend = 'Google Cloud Firestore + Local Disk Backup';
      this.persistToDisk();
    }
    return this.getPayload();
  }

  public toggleChecklistItem(tripId: string, itemId: string): AmbulanceEncounter | null {
    const trip = this.trips[tripId] ?? this.getActiveTripForAmbulance(tripId);
    if (!trip || trip.status === 'COMPLETED') return null;
    const target = trip.erPrepChecklist.find((item) => item.id === itemId);
    if (!target) return null;
    target.ready = !target.ready;
    trip.lastUpdated = nowTimeStr();
    this.lastActiveTripId = trip.tripId;
    this.lastActiveAmbulanceId = trip.ambulanceId;
    this.persistToDisk();
    return this.toEncounter(trip);
  }

  public executeToolCall(
    tripId: string,
    name: string,
    args: Record<string, unknown>
  ): Record<string, unknown> {
    const trip = this.resolveActiveTrip(tripId);
    const t = nowTimeStr();
    trip.lastUpdated = t;
    this.lastActiveTripId = trip.tripId;
    this.lastActiveAmbulanceId = trip.ambulanceId;

    if (name === 'record_clinical_update') {
      if (args.triage_level) {
        trip.triageLevel = normalizeTriage(args.triage_level);
      }
      if (typeof args.chief_complaint === 'string' && args.chief_complaint.trim()) {
        trip.chiefComplaint = clampString(args.chief_complaint, 160, trip.chiefComplaint);
      }
      if (typeof args.patient_summary === 'string' && args.patient_summary.trim()) {
        trip.patientSummary = clampString(args.patient_summary, 1000, trip.patientSummary);
      }
      const eta = clampInt(args.eta_minutes, 0, 240);
      if (eta !== null) {
        trip.etaMinutes = eta;
      }

      const bpSys = clampInt(args.bp_systolic, 0, 350);
      if (bpSys !== null) trip.vitals.bpSystolic = bpSys;
      const bpDia = clampInt(args.bp_diastolic, 0, 250);
      if (bpDia !== null) trip.vitals.bpDiastolic = bpDia;
      const hr = clampInt(args.heart_rate, 0, 300);
      if (hr !== null) trip.vitals.heartRate = hr;
      const spo2 = clampInt(args.spo2, 0, 100);
      if (spo2 !== null) trip.vitals.spo2 = spo2;
      const rr = clampInt(args.resp_rate, 0, 120);
      if (rr !== null) trip.vitals.respRate = rr;
      const gcs = clampInt(args.gcs, 3, 15);
      if (gcs !== null) trip.vitals.gcs = gcs;

      if (Array.isArray(args.er_prep_actions)) {
        const existingLower = new Set(
          trip.erPrepChecklist.map((item) => item.task.toLowerCase())
        );
        for (const rawTask of args.er_prep_actions) {
          const cleanTask = clampString(rawTask, 240, '');
          if (cleanTask && !existingLower.has(cleanTask.toLowerCase())) {
            trip.erPrepChecklist.unshift({
              id: `chk-${crypto.randomBytes(3).toString('hex')}`,
              task: cleanTask,
              timestamp: t,
              ready: false,
            });
            existingLower.add(cleanTask.toLowerCase());
          }
        }
        if (trip.erPrepChecklist.length > 30) {
          trip.erPrepChecklist = trip.erPrepChecklist.slice(0, 30);
        }
      }

      const entry: TimelineEntry = {
        id: `tl-${crypto.randomBytes(4).toString('hex')}`,
        tripId: trip.tripId,
        ambulanceId: trip.ambulanceId,
        patientId: trip.patientId,
        timestamp: t,
        tag: clampString(args.tag, 24, 'UPDATE').toUpperCase(),
        severity: normalizeSeverity(args.severity),
        title: clampString(args.title, 180, 'Clinical Update'),
        description: clampString(args.description, 500, ''),
        originalUtterance: clampString(args.original_utterance, 400, ''),
      };
      trip.timeline.unshift(entry);
      if (trip.timeline.length > 50) {
        trip.timeline = trip.timeline.slice(0, 50);
      }

      this.persistToDisk();
      return {
        status: 'logged',
        entry_id: entry.id,
      };
    }

    if (name === 'push_timeline_update') {
      const entry: TimelineEntry = {
        id: `tl-${crypto.randomBytes(4).toString('hex')}`,
        tripId: trip.tripId,
        ambulanceId: trip.ambulanceId,
        patientId: trip.patientId,
        timestamp: t,
        tag: clampString(args.tag, 24, 'UPDATE').toUpperCase(),
        severity: normalizeSeverity(args.severity),
        title: clampString(args.title, 180, 'Clinical Update'),
        description: clampString(args.description, 500, ''),
        originalUtterance: clampString(args.original_utterance, 400, ''),
      };
      trip.timeline.unshift(entry);
      if (trip.timeline.length > 50) {
        trip.timeline = trip.timeline.slice(0, 50);
      }
      this.persistToDisk();
      return {
        status: `Timeline updated for ${trip.ambulanceId} (${trip.patientId})`,
        entry_id: entry.id,
      };
    }

    if (name === 'update_fhir_and_prep') {
      if (args.triage_level) {
        trip.triageLevel = normalizeTriage(args.triage_level);
      }
      if (typeof args.chief_complaint === 'string' && args.chief_complaint.trim()) {
        trip.chiefComplaint = clampString(args.chief_complaint, 160, trip.chiefComplaint);
      }
      if (typeof args.patient_summary === 'string' && args.patient_summary.trim()) {
        trip.patientSummary = clampString(args.patient_summary, 1000, trip.patientSummary);
      }
      const eta = clampInt(args.eta_minutes, 0, 240);
      if (eta !== null) {
        trip.etaMinutes = eta;
      }

      const bpSys = clampInt(args.bp_systolic, 0, 350);
      if (bpSys !== null) trip.vitals.bpSystolic = bpSys;
      const bpDia = clampInt(args.bp_diastolic, 0, 250);
      if (bpDia !== null) trip.vitals.bpDiastolic = bpDia;
      const hr = clampInt(args.heart_rate, 0, 300);
      if (hr !== null) trip.vitals.heartRate = hr;
      const spo2 = clampInt(args.spo2, 0, 100);
      if (spo2 !== null) trip.vitals.spo2 = spo2;
      const rr = clampInt(args.resp_rate, 0, 120);
      if (rr !== null) trip.vitals.respRate = rr;
      const gcs = clampInt(args.gcs, 3, 15);
      if (gcs !== null) trip.vitals.gcs = gcs;

      if (Array.isArray(args.er_prep_actions)) {
        const existingLower = new Set(
          trip.erPrepChecklist.map((item) => item.task.toLowerCase())
        );
        for (const rawTask of args.er_prep_actions) {
          const cleanTask = clampString(rawTask, 240, '');
          if (cleanTask && !existingLower.has(cleanTask.toLowerCase())) {
            trip.erPrepChecklist.unshift({
              id: `chk-${crypto.randomBytes(3).toString('hex')}`,
              task: cleanTask,
              timestamp: t,
              ready: false,
            });
            existingLower.add(cleanTask.toLowerCase());
          }
        }
        if (trip.erPrepChecklist.length > 30) {
          trip.erPrepChecklist = trip.erPrepChecklist.slice(0, 30);
        }
      }

      this.persistToDisk();
      return {
        status: `HL7 FHIR R5 Bundle and ER Prep Checklist updated for ${trip.ambulanceId} (${trip.patientId})`,
      };
    }

    return { error: `Unknown tool: ${name}` };
  }

  public setTriageSummaryUpdating(tripId: string, updating: boolean): void {
    if (updating) {
      this.summarizingTrips.add(tripId);
      this.summaryErrors.delete(tripId);
    } else {
      this.summarizingTrips.delete(tripId);
    }
  }

  public setTriageSummaryError(tripId: string, error: string | null): void {
    this.summarizingTrips.delete(tripId);
    if (error) {
      this.summaryErrors.set(tripId, error);
    } else {
      this.summaryErrors.delete(tripId);
    }
  }

  public updateInitialTriageSummary(
    tripId: string,
    summary: InitialTriageSummary
  ): AmbulanceEncounter | null {
    const trip = this.trips[tripId];
    if (!trip) return null;
    const clean = sanitizeInitialTriageSummary(summary);
    if (!clean) return null;
    trip.initialTriageSummary = clean;
    this.summarizingTrips.delete(tripId);
    this.summaryErrors.delete(tripId);
    this.persistToDisk();
    return this.toEncounter(trip);
  }

  public getEncounter(tripId: string): AmbulanceEncounter | null {
    const trip = this.trips[tripId];
    return trip ? this.toEncounter(trip) : null;
  }

  private toEncounter(trip: StoredTrip): AmbulanceEncounter {
    const { sessionHandle: _ignored, ...rest } = trip;
    return {
      ...rest,
      emtConnected: this.connectedEmtTrips.has(trip.tripId),
      triageSummaryUpdating: this.summarizingTrips.has(trip.tripId),
      triageSummaryError: this.summaryErrors.get(trip.tripId) ?? null,
      fhirBundle: buildFhirBundle(rest),
    };
  }

  public getPayload(): FleetStatePayload {
    const mapped: Record<string, AmbulanceEncounter> = {};
    const globalTimeline: TimelineEntry[] = [];

    for (const trip of Object.values(this.trips)) {
      const encounter = this.toEncounter(trip);
      mapped[trip.tripId] = encounter;
      for (const item of trip.timeline) {
        globalTimeline.push({
          ...item,
          tripId: trip.tripId,
          ambulanceId: trip.ambulanceId,
          patientId: trip.patientId,
          triageLevel: trip.triageLevel,
        });
      }
    }

    globalTimeline.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

    return {
      persistenceBackend: this.persistenceBackend,
      lastActiveTripId: this.lastActiveTripId,
      lastActiveAmbulanceId: this.lastActiveAmbulanceId,
      ambulances: mapped,
      globalTimeline: globalTimeline.slice(0, 60),
    };
  }
}
