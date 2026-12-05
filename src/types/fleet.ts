export type TriageLevel = 'RED' | 'YELLOW' | 'GREEN' | 'PENDING';

export type TripStatus = 'ACTIVE' | 'COMPLETED';

export type TimelineSeverity = 'CRITICAL' | 'WARNING' | 'INFO';

export interface VitalSigns {
  bpSystolic: number | null;
  bpDiastolic: number | null;
  heartRate: number | null;
  spo2: number | null;
  respRate: number | null;
  gcs: number | null;
}

export interface PrepChecklistItem {
  id: string;
  task: string;
  timestamp: string;
  ready: boolean;
}

export interface TimelineEntry {
  id: string;
  tripId?: string;
  ambulanceId: string;
  patientId?: string;
  timestamp: string;
  tag: string;
  severity: TimelineSeverity;
  title: string;
  description: string;
  originalUtterance: string;
  triageLevel?: TriageLevel;
}

export interface FhirBundle {
  resourceType: 'Bundle';
  id: string;
  meta: {
    lastUpdated: string;
    profile: string[];
    tag: Array<{
      system: string;
      code: string;
      display: string;
    }>;
  };
  identifier: {
    system: string;
    value: string;
  };
  type: 'collection';
  timestamp: string;
  entry: Array<{
    fullUrl: string;
    resource: Record<string, unknown>;
  }>;
}

export interface InitialTriageSummary {
  clinicalOverview: string;
  patientAndMechanism: string;
  keyFindingsAndVitals: string[];
  interventionsGiven: string[];
  immediateErPriorities: string[];
  updatedAt: string;
  sourceEventCount: number;
}

export interface AmbulanceEncounter {
  tripId: string;
  tripNumber: number;
  status: TripStatus;
  completedAt: string | null;
  ambulanceId: string;
  encounterId: string;
  /** Temporary Patient ID uniquely assigned for every ambulance trip (e.g., TMP-PT-9921-02) */
  patientId: string;
  destinationHospital: string;
  originLocation: string;
  etaMinutes: number;
  triageLevel: TriageLevel;
  chiefComplaint: string;
  patientSummary: string;
  initialTriageSummary: InitialTriageSummary | null;
  vitals: VitalSigns;
  erPrepChecklist: PrepChecklistItem[];
  timeline: TimelineEntry[];
  lastUpdated: string;
  emtConnected: boolean;
  triageSummaryUpdating?: boolean;
  triageSummaryError?: string | null;
  fhirBundle: FhirBundle;
}

export interface FleetStatePayload {
  persistenceBackend: string;
  lastActiveTripId: string;
  lastActiveAmbulanceId: string;
  /** Map keyed by tripId containing both ACTIVE and COMPLETED ambulance trips */
  ambulances: Record<string, AmbulanceEncounter>;
  globalTimeline: TimelineEntry[];
}

export interface RadioTranscriptEntry {
  id: string;
  timestamp: string;
  speaker: 'EMT' | 'COPILOT' | 'SYSTEM';
  text: string;
  tag?: string;
}

function timeStringToIso(timeStr: string | null | undefined, fallbackIso: string): string {
  if (!timeStr) return fallbackIso;
  const trimmed = timeStr.trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) return trimmed;
  const match = /^(\d{2}):(\d{2}):(\d{2})$/.exec(trimmed);
  if (!match) return fallbackIso;
  const now = new Date();
  now.setHours(Number(match[1]), Number(match[2]), Number(match[3]), 0);
  return now.toISOString();
}

function mapTriageToActPriority(level: TriageLevel): { code: string; display: string } {
  switch (level) {
    case 'RED':
      return { code: 'EM', display: 'emergency' };
    case 'YELLOW':
      return { code: 'UR', display: 'urgent' };
    case 'GREEN':
      return { code: 'R', display: 'routine' };
    default:
      return { code: 'EL', display: 'elective' };
  }
}

function mapTriageToRequestPriority(level: TriageLevel): 'stat' | 'urgent' | 'routine' {
  if (level === 'RED') return 'stat';
  if (level === 'YELLOW') return 'urgent';
  return 'routine';
}

function buildInterpretation(
  code: 'L' | 'H' | 'N',
  display: string
): Array<{ coding: Array<{ system: string; code: string; display: string }> }> {
  return [
    {
      coding: [
        {
          system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation',
          code,
          display,
        },
      ],
    },
  ];
}

export function buildFhirBundle(amb: {
  tripId: string;
  tripNumber: number;
  status: TripStatus;
  completedAt: string | null;
  ambulanceId: string;
  encounterId: string;
  patientId: string;
  destinationHospital: string;
  originLocation?: string;
  etaMinutes?: number;
  triageLevel: TriageLevel;
  chiefComplaint: string;
  patientSummary: string;
  initialTriageSummary?: InitialTriageSummary | null;
  vitals: VitalSigns;
  erPrepChecklist?: PrepChecklistItem[];
  timeline?: TimelineEntry[];
  lastUpdated?: string;
}): FhirBundle {
  const nowIso = new Date().toISOString();
  const isCompleted = amb.status === 'COMPLETED';
  const priorityInfo = mapTriageToActPriority(amb.triageLevel);
  const requestPriority = mapTriageToRequestPriority(amb.triageLevel);
  const timelineList = Array.isArray(amb.timeline) ? amb.timeline : [];
  const checklistList = Array.isArray(amb.erPrepChecklist) ? amb.erPrepChecklist : [];

  const earliestTimelineTime =
    timelineList.length > 0 ? timelineList[timelineList.length - 1]?.timestamp : amb.lastUpdated;
  const startIso = timeStringToIso(earliestTimelineTime, nowIso);
  const endIso = isCompleted ? timeStringToIso(amb.completedAt || amb.lastUpdated, nowIso) : undefined;

  const entries: FhirBundle['entry'] = [
    // 1. HL7 FHIR R5 Patient Resource
    {
      fullUrl: `urn:uuid:patient-${amb.patientId}`,
      resource: {
        resourceType: 'Patient',
        id: amb.patientId,
        meta: {
          lastUpdated: nowIso,
          profile: ['http://hl7.org/fhir/StructureDefinition/Patient'],
        },
        identifier: [
          {
            use: 'temp',
            type: {
              coding: [
                {
                  system: 'http://terminology.hl7.org/CodeSystem/v2-0203',
                  code: 'PT',
                  display: 'Patient external identifier',
                },
              ],
              text: 'Temporary Pre-Hospital Patient ID',
            },
            system: 'http://goldenhour.ai/fhir/temporary-patient-id',
            value: amb.patientId,
          },
        ],
        active: !isCompleted,
        name: [
          {
            use: 'temp',
            text: `Temporary Patient ${amb.patientId} (${amb.ambulanceId} · Trip #${amb.tripNumber}) - ${amb.chiefComplaint}`,
          },
        ],
        extension: [
          {
            url: 'http://goldenhour.ai/fhir/StructureDefinition/clinical-summary',
            valueString: amb.patientSummary,
          },
          {
            url: 'http://goldenhour.ai/fhir/StructureDefinition/ambulance-trip-id',
            valueString: amb.tripId,
          },
          {
            url: 'http://goldenhour.ai/fhir/StructureDefinition/ambulance-unit-id',
            valueString: amb.ambulanceId,
          },
        ],
      },
    },
    // 2. HL7 FHIR R5 Encounter Resource (uses R5 status 'completed', class[], actualPeriod, reason[])
    {
      fullUrl: `urn:uuid:encounter-${amb.encounterId}`,
      resource: {
        resourceType: 'Encounter',
        id: amb.encounterId,
        meta: {
          lastUpdated: nowIso,
          profile: ['http://hl7.org/fhir/StructureDefinition/Encounter'],
        },
        identifier: [
          {
            use: 'official',
            system: 'http://goldenhour.ai/fhir/ambulance-trip',
            value: amb.tripId,
          },
        ],
        status: isCompleted ? 'completed' : 'in-progress',
        class: [
          {
            coding: [
              {
                system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
                code: 'EMER',
                display: 'emergency',
              },
            ],
          },
        ],
        priority: {
          coding: [
            {
              system: 'http://terminology.hl7.org/CodeSystem/v3-ActPriority',
              code: priorityInfo.code,
              display: priorityInfo.display,
            },
          ],
          text: `Triage Category: ${amb.triageLevel}`,
        },
        subject: {
          reference: `Patient/${amb.patientId}`,
          display: `Temporary Patient ${amb.patientId}`,
        },
        serviceProvider: {
          display: amb.destinationHospital,
        },
        actualPeriod: {
          start: startIso,
          ...(endIso ? { end: endIso } : {}),
        },
        reason: [
          {
            value: [
              {
                concept: {
                  text: amb.chiefComplaint,
                },
              },
            ],
          },
        ],
        ...(amb.originLocation
          ? {
              location: [
                {
                  location: {
                    display: `${amb.ambulanceId} · ${amb.originLocation}`,
                  },
                  status: isCompleted ? 'completed' : 'active',
                },
              ],
            }
          : {}),
        ...(typeof amb.etaMinutes === 'number'
          ? {
              extension: [
                {
                  url: 'http://goldenhour.ai/fhir/StructureDefinition/estimated-arrival-minutes',
                  valueInteger: isCompleted ? 0 : amb.etaMinutes,
                },
              ],
            }
          : {}),
      },
    },
  ];

  // 3. HL7 FHIR R5 Vital Signs Observations
  const hasBpSys =
    typeof amb.vitals.bpSystolic === 'number' && Number.isFinite(amb.vitals.bpSystolic);
  const hasBpDia =
    typeof amb.vitals.bpDiastolic === 'number' && Number.isFinite(amb.vitals.bpDiastolic);

  if (hasBpSys || hasBpDia) {
    const bpComponents: Array<Record<string, unknown>> = [];
    if (hasBpSys) {
      const sysVal = amb.vitals.bpSystolic as number;
      bpComponents.push({
        code: {
          coding: [
            {
              system: 'http://loinc.org',
              code: '8480-6',
              display: 'Systolic blood pressure',
            },
          ],
          text: 'Systolic blood pressure',
        },
        valueQuantity: {
          value: sysVal,
          unit: 'mmHg',
          system: 'http://unitsofmeasure.org',
          code: 'mm[Hg]',
        },
        interpretation:
          sysVal < 90
            ? buildInterpretation('L', 'Low')
            : sysVal > 180
            ? buildInterpretation('H', 'High')
            : buildInterpretation('N', 'Normal'),
      });
    }
    if (hasBpDia) {
      const diaVal = amb.vitals.bpDiastolic as number;
      bpComponents.push({
        code: {
          coding: [
            {
              system: 'http://loinc.org',
              code: '8462-4',
              display: 'Diastolic blood pressure',
            },
          ],
          text: 'Diastolic blood pressure',
        },
        valueQuantity: {
          value: diaVal,
          unit: 'mmHg',
          system: 'http://unitsofmeasure.org',
          code: 'mm[Hg]',
        },
        interpretation:
          diaVal < 60
            ? buildInterpretation('L', 'Low')
            : diaVal > 110
            ? buildInterpretation('H', 'High')
            : buildInterpretation('N', 'Normal'),
      });
    }

    entries.push({
      fullUrl: `urn:uuid:obs-bp-${amb.encounterId}`,
      resource: {
        resourceType: 'Observation',
        id: `obs-bp-${amb.encounterId}`,
        meta: {
          lastUpdated: nowIso,
          profile: ['http://hl7.org/fhir/StructureDefinition/bp'],
        },
        status: isCompleted ? 'final' : 'preliminary',
        category: [
          {
            coding: [
              {
                system: 'http://terminology.hl7.org/CodeSystem/observation-category',
                code: 'vital-signs',
                display: 'Vital Signs',
              },
            ],
          },
        ],
        code: {
          coding: [
            {
              system: 'http://loinc.org',
              code: '85354-9',
              display: 'Blood pressure panel with all children optional',
            },
          ],
          text: 'Blood pressure systolic & diastolic',
        },
        subject: { reference: `Patient/${amb.patientId}` },
        encounter: { reference: `Encounter/${amb.encounterId}` },
        effectiveDateTime: nowIso,
        component: bpComponents,
      },
    });
  }

  const standaloneVitals: Array<{
    key: keyof VitalSigns;
    loinc: string;
    display: string;
    unit: string;
    ucum: string;
    interpret: (v: number) => 'L' | 'H' | 'N';
  }> = [
    {
      key: 'heartRate',
      loinc: '8867-4',
      display: 'Heart rate',
      unit: 'beats/min',
      ucum: '/min',
      interpret: (v) => (v < 50 ? 'L' : v > 120 ? 'H' : 'N'),
    },
    {
      key: 'spo2',
      loinc: '59408-5',
      display: 'Oxygen saturation in Arterial blood by Pulse oximetry',
      unit: '%',
      ucum: '%',
      interpret: (v) => (v < 92 ? 'L' : 'N'),
    },
    {
      key: 'respRate',
      loinc: '9279-1',
      display: 'Respiratory rate',
      unit: 'breaths/min',
      ucum: '/min',
      interpret: (v) => (v < 10 ? 'L' : v > 28 ? 'H' : 'N'),
    },
    {
      key: 'gcs',
      loinc: '9269-2',
      display: 'Glasgow coma score total',
      unit: '{score}',
      ucum: '{score}',
      interpret: (v) => (v <= 13 ? 'L' : 'N'),
    },
  ];

  for (const mapping of standaloneVitals) {
    const val = amb.vitals[mapping.key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      const interpCode = mapping.interpret(val);
      entries.push({
        fullUrl: `urn:uuid:obs-${mapping.key}-${amb.encounterId}`,
        resource: {
          resourceType: 'Observation',
          id: `obs-${mapping.key}-${amb.encounterId}`,
          meta: {
            lastUpdated: nowIso,
            profile: ['http://hl7.org/fhir/StructureDefinition/vitalsigns'],
          },
          status: isCompleted ? 'final' : 'preliminary',
          category: [
            {
              coding: [
                {
                  system: 'http://terminology.hl7.org/CodeSystem/observation-category',
                  code: 'vital-signs',
                  display: 'Vital Signs',
                },
              ],
            },
          ],
          code: {
            coding: [
              {
                system: 'http://loinc.org',
                code: mapping.loinc,
                display: mapping.display,
              },
            ],
            text: mapping.display,
          },
          subject: { reference: `Patient/${amb.patientId}` },
          encounter: { reference: `Encounter/${amb.encounterId}` },
          effectiveDateTime: nowIso,
          valueQuantity: {
            value: val,
            unit: mapping.unit,
            system: 'http://unitsofmeasure.org',
            code: mapping.ucum,
          },
          interpretation: buildInterpretation(
            interpCode,
            interpCode === 'L' ? 'Low' : interpCode === 'H' ? 'High' : 'Normal'
          ),
        },
      });
    }
  }

  // 4. HL7 FHIR R5 ServiceRequest Resources (Autonomous ER Prep Orders using R5 CodeableReference)
  for (const item of checklistList) {
    entries.push({
      fullUrl: `urn:uuid:sr-${item.id}`,
      resource: {
        resourceType: 'ServiceRequest',
        id: `sr-${item.id}`,
        meta: {
          lastUpdated: nowIso,
          profile: ['http://hl7.org/fhir/StructureDefinition/ServiceRequest'],
        },
        status: item.ready ? 'completed' : 'active',
        intent: 'order',
        priority: requestPriority,
        code: {
          concept: {
            text: item.task,
          },
        },
        subject: { reference: `Patient/${amb.patientId}` },
        encounter: { reference: `Encounter/${amb.encounterId}` },
        authoredOn: timeStringToIso(item.timestamp, nowIso),
      },
    });
  }

  // 5. HL7 FHIR R5 Communication Resources (Live EMT Radio Clinical Updates using R5 contentCodeableConcept)
  for (const event of timelineList.slice(0, 12)) {
    const payload: Array<{ contentCodeableConcept: { text: string } }> = [
      {
        contentCodeableConcept: {
          text: event.description ? `${event.title} — ${event.description}` : event.title,
        },
      },
    ];
    if (event.originalUtterance) {
      payload.push({
        contentCodeableConcept: {
          text: `EMT Radio: "${event.originalUtterance}"`,
        },
      });
    }

    entries.push({
      fullUrl: `urn:uuid:comm-${event.id}`,
      resource: {
        resourceType: 'Communication',
        id: `comm-${event.id}`,
        meta: {
          lastUpdated: nowIso,
          profile: ['http://hl7.org/fhir/StructureDefinition/Communication'],
        },
        status: 'completed',
        category: [
          {
            coding: [
              {
                system: 'http://goldenhour.ai/fhir/CodeSystem/emt-radio-category',
                code: event.tag,
                display: event.tag,
              },
            ],
            text: event.tag,
          },
        ],
        priority:
          event.severity === 'CRITICAL'
            ? 'stat'
            : event.severity === 'WARNING'
            ? 'urgent'
            : 'routine',
        subject: { reference: `Patient/${amb.patientId}` },
        encounter: { reference: `Encounter/${amb.encounterId}` },
        sent: timeStringToIso(event.timestamp, nowIso),
        payload,
      },
    });
  }

  // 6. HL7 FHIR R5 ClinicalImpression Resource (Real-Time Synthesized Initial Triage Summary)
  if (amb.initialTriageSummary) {
    const summary = amb.initialTriageSummary;
    const notes: Array<{ text: string }> = [];
    if (summary.interventionsGiven.length > 0) {
      notes.push({
        text: `En-Route Interventions: ${summary.interventionsGiven.join('; ')}`,
      });
    }
    if (summary.immediateErPriorities.length > 0) {
      notes.push({
        text: `Immediate ER Priorities: ${summary.immediateErPriorities.join('; ')}`,
      });
    }

    entries.push({
      fullUrl: `urn:uuid:ci-${amb.encounterId}`,
      resource: {
        resourceType: 'ClinicalImpression',
        id: `ci-${amb.encounterId}`,
        meta: {
          lastUpdated: nowIso,
          profile: ['http://hl7.org/fhir/StructureDefinition/ClinicalImpression'],
        },
        status: isCompleted ? 'completed' : 'in-progress',
        description: summary.patientAndMechanism,
        subject: { reference: `Patient/${amb.patientId}` },
        encounter: { reference: `Encounter/${amb.encounterId}` },
        effectiveDateTime: timeStringToIso(summary.updatedAt, nowIso),
        summary: summary.clinicalOverview,
        finding: summary.keyFindingsAndVitals.map((text) => ({
          item: {
            concept: { text },
          },
        })),
        ...(notes.length > 0 ? { note: notes } : {}),
      },
    });
  }

  return {
    resourceType: 'Bundle',
    id: `bundle-${amb.encounterId}`,
    meta: {
      lastUpdated: nowIso,
      profile: ['http://hl7.org/fhir/StructureDefinition/Bundle'],
      tag: [
        {
          system: 'http://hl7.org/fhir/fhir-version',
          code: '5.0.0',
          display: 'HL7 FHIR Release 5 (5.0.0)',
        },
      ],
    },
    identifier: {
      system: 'http://goldenhour.ai/fhir/bundle',
      value: `bundle-${amb.encounterId}`,
    },
    type: 'collection',
    timestamp: nowIso,
    entry: entries,
  };
}
