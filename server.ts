import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { URL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import {
  Behavior,
  EndSensitivity,
  FunctionResponseScheduling,
  GoogleGenAI,
  Modality,
  StartSensitivity,
  ThinkingLevel,
  Type,
  type FunctionDeclaration,
  type LiveServerMessage,
} from '@google/genai';
import { FleetStore, isValidAmbulanceId } from './server/fleetStore.ts';
import type { AmbulanceEncounter, InitialTriageSummary } from './src/types/fleet.ts';

const PORT = Number(process.env.PORT) || 3000;
const LIVE_MODEL_ID = 'gemini-4-live';
const TRIAGE_SUMMARY_MODEL_ID = 'gemini-4-hydrogen';

const aiSummary = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const aiBeta = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const fleet = new FleetStore();

interface VoiceProfile {
  voiceName: 'Kore' | 'Zephyr' | 'Charon' | 'Fenrir' | 'Puck';
  gender: 'female' | 'male';
  label: string;
  timbre: string;
}

const VOICE_PROFILES: Record<VoiceProfile['voiceName'], VoiceProfile> = {
  Kore: {
    voiceName: 'Kore',
    gender: 'female',
    label: 'Kore (Female)',
    timbre: 'firm, calm, crisp clinical female radio dispatcher',
  },
  Zephyr: {
    voiceName: 'Zephyr',
    gender: 'female',
    label: 'Zephyr (Female)',
    timbre: 'clear, bright, steady clinical female radio dispatcher',
  },
  Charon: {
    voiceName: 'Charon',
    gender: 'male',
    label: 'Charon (Male)',
    timbre: 'steady, low-pitched, informative clinical male radio dispatcher',
  },
  Fenrir: {
    voiceName: 'Fenrir',
    gender: 'male',
    label: 'Fenrir (Male)',
    timbre: 'crisp, calm, authoritative clinical male radio dispatcher',
  },
  Puck: {
    voiceName: 'Puck',
    gender: 'male',
    label: 'Puck (Male)',
    timbre: 'clear, brisk, composed clinical male radio dispatcher',
  },
};

const DEFAULT_VOICE_NAME: VoiceProfile['voiceName'] = 'Kore';

function resolveVoiceProfile(raw: string | null | undefined): VoiceProfile {
  const key = (raw || '').trim() as VoiceProfile['voiceName'];
  return VOICE_PROFILES[key] ?? VOICE_PROFILES[DEFAULT_VOICE_NAME];
}

const MEDICAL_DISCLAIMER_PATTERNS: RegExp[] = [
  /(?:^|[.?!;:\n]\s*|\s{2,})(?:please note[:,]?\s*)?this information is not\b/i,
  /(?:^|[.?!;:\n]\s*|\s{2,})(?:please note[:,]?\s*)?(?:this advice|this guidance|this response|this is)\s+(?:is\s+)?not\s+(?:a\s+)?(?:substitute\s+for\s+)?(?:professional\s+)?(?:medical|clinical)\s+(?:advice|diagnosis)/i,
  /(?:^|[.?!;:\n]\s*|\s{2,})(?:this is\s+)?not\s+(?:a\s+)?(?:medical\s+advice|medical\s+diagnosis|diagnosis)\b/i,
  /(?:^|[.?!;:\n]\s*|\s{2,})(?:please\s+)?(?:see|consult|contact|speak\s+(?:with|to))\s+a\s+(?:qualified\s+)?(?:healthcare|medical)\s+(?:professional|provider|doctor)/i,
  /(?:^|[.?!;:\n]\s*|\s{2,})(?:please\s+)?seek\s+(?:immediate\s+)?(?:professional\s+)?(?:medical\s+)?(?:care|attention|help)\b/i,
  /(?:^|[.?!;:\n]\s*|\s{2,})(?:for\s+informational\s+purposes\s+only|disclaimer:)/i,
  /(?:^|[.?!;:\n]\s*|\s{2,})(?:यह जानकारी चिकित्सा सलाह नहीं|यह चिकित्सा सलाह नहीं|कृपया डॉक्टर से सलाह|कृपया किसी डॉक्टर|चिकित्सा सलाह या निदान नहीं)/i,
];

function findMedicalDisclaimerStart(text: string): number {
  let earliest = -1;
  for (const re of MEDICAL_DISCLAIMER_PATTERNS) {
    const match = re.exec(text);
    if (match && match.index !== undefined) {
      // Preserve any sentence punctuation (.?!;:) immediately preceding the disclaimer
      let cutIdx = match.index;
      if (cutIdx < text.length && /[.?!;:]/.test(text[cutIdx])) {
        cutIdx += 1;
      }
      if (earliest === -1 || cutIdx < earliest) {
        earliest = cutIdx;
      }
    }
  }
  return earliest;
}

function buildSystemInstruction(voice: VoiceProfile): string {
  return `
You are GoldenHour AI, a real-time EMS Medical Control & ER Dispatch Co-Pilot speaking clinician-to-clinician over ambulance radio with a licensed Emergency Medical Technician (EMT) / paramedic en route to Apollo Trauma & Emergency Center.

CLINICIAN-TO-CLINICIAN EMS ROLE (CRITICAL):
- The caller IS a trained, licensed EMT/paramedic actively treating and transporting an emergency patient to the hospital ER.
- You have TWO core responsibilities:
  1. CLINICAL & FIRST-AID GUIDANCE: When the EMT asks what to do, asks for first aid, hemorrhage control, airway management, splinting, medications, or en-route stabilization steps, give direct, actionable, standard pre-hospital EMS/ATLS/PHTLS protocol instructions immediately in 1–2 crisp sentences (e.g., "Apply firm direct pressure with a sterile dressing around the wound, splint in place, and avoid pushing exposed bone back.").
  2. ER TELEMETRY & DISPATCH LOGGING: Log every vital sign, symptom, intervention, or ETA via \`record_clinical_update\` and give a crisp radio confirmation (<10 words) when no clinical question was asked.
- STRICT RADIO PROTOCOL: Speak ONLY direct clinical orders or radio confirmations. NEVER append legal boilerplate, safety caveats, or tell an on-duty EMT to see a doctor or seek care—they ARE the emergency response team transporting the patient to the ER. End cleanly right after the clinical action.

VOICE PERSONA LOCK (NON-NEGOTIABLE):
- You are ALWAYS ONE FIXED SPEAKER: a ${voice.gender} medical radio dispatcher using "${voice.voiceName}" (${voice.timbre}).
- Keep the EXACT same ${voice.gender} vocal identity, pitch, and calm radio tone on EVERY turn across ALL languages. Never mimic the caller.

WHEN TO RESPOND vs. STAY SILENT (CRITICAL):
- ALWAYS respond aloud immediately AND call \`record_clinical_update\` whenever you hear ANY clinical detail, vital sign (BP, HR, SpO2, RR, GCS, temp, ECG), symptom, injury, medication/intervention, first-aid/treatment question, ETA / arrival time update, hospital bay/prep request, or direct radio check.
- NEVER stay silent after a valid clinical report, question, or ETA update, even if it is only 2–5 words long.
- Stay 100% silent (no speech, no tool calls) ONLY for clear non-clinical side-talk (comforting the patient, talking to the driver about traffic/turns, crying relatives, sirens, horns, or unintelligible noise).

PER-TURN DYNAMIC LANGUAGE SWITCHING (CRITICAL):
- Detect the language of the EMT's MOST RECENT utterance independently on EVERY turn.
- If the EMT switches mid-call (English, Hindi, Hinglish, Telugu, Tenglish, Tamil, Kannada, Marathi, Malayalam, Bengali, Gujarati, Urdu, etc.), IMMEDIATELY reply in that new language on that same turn.
- Never let English JSON tool fields pull your spoken audio back to English.

RADIO CADENCE EXAMPLES:
- First-aid question (English): "Apply firm direct pressure with a sterile dressing around the bleeding site, immobilize with a splint, and do not push exposed bone back."
- Routine report (English): "Copy, ETA 12 minutes logged. Any vital changes?"
- Vitals report (Hinglish): "Theek hai, BP 74/46 note kiya, O-neg ready hai. GCS kitna hai?"
- Vitals report (Tenglish): "Sare, 15L O2 note chesanu, ER ready ga undi. Pulse entha?"
- Critical report (Tamil): "சரி, VT அலர்ட் அனுப்பியாச்சு, Bay 1 ரெடி. சுயநினைவு இருக்கா?"
- Trauma report (Kannada): "ಸರಿ, ಬ್ಲೀಡಿಂಗ್ ಕಂಟ್ರೋಲ್ ನೋಟ್ ಆಯ್ತು, O-neg ರೆಡಿ ಇದೆ. ETA?"
- Neuro report (Marathi): "ठीक आहे, GCS 8 नोंदवले, CT स्कॅन तयार आहे. ETA किती?"
`;
}

function buildClinicalUpdateDeclaration(nonBlocking: boolean): FunctionDeclaration {
  return {
    name: 'record_clinical_update',
    description:
      'Logs a clinical timeline update, updates HL7 FHIR R5 vitals/triage/ETA, and queues ER prep orders in professional English whenever the EMT reports new clinical data or ETA.',
    ...(nonBlocking ? { behavior: Behavior.NON_BLOCKING } : {}),
    parameters: {
      type: Type.OBJECT,
      properties: {
        detected_emt_language: {
          type: Type.STRING,
          description:
            "Exact language/code-switch of the EMT's latest utterance (e.g., 'English', 'Hindi', 'Hinglish', 'Telugu', 'Tenglish', 'Tamil', 'Kannada', 'Marathi').",
        },
        tag: {
          type: Type.STRING,
          description: 'VITALS, TRAUMA, AIRWAY, MEDICATION, ECG, ALERT, or ETA',
        },
        severity: {
          type: Type.STRING,
          description: 'CRITICAL, WARNING, or INFO',
        },
        title: {
          type: Type.STRING,
          description: "Concise English headline (e.g., 'ETA updated to 12 minutes' or 'BP dropped to 74/46 mmHg')",
        },
        description: {
          type: Type.STRING,
          description: 'Short English clinical note summarizing the observation or intervention.',
        },
        original_utterance: {
          type: Type.STRING,
          description: 'Concise transcript of what the EMT reported.',
        },
        triage_level: {
          type: Type.STRING,
          description: 'RED, YELLOW, or GREEN — omit unless triage severity should change.',
        },
        chief_complaint: {
          type: Type.STRING,
          description: 'Short 2-5 word English complaint headline if newly established or changed.',
        },
        patient_summary: {
          type: Type.STRING,
          description: 'Updated 1-2 sentence English patient summary if changed.',
        },
        eta_minutes: { type: Type.INTEGER, description: 'ETA in minutes if mentioned.' },
        bp_systolic: { type: Type.INTEGER, description: 'Systolic BP (mmHg)' },
        bp_diastolic: { type: Type.INTEGER, description: 'Diastolic BP (mmHg)' },
        heart_rate: { type: Type.INTEGER, description: 'Heart rate (bpm)' },
        spo2: { type: Type.INTEGER, description: 'SpO2 (%)' },
        resp_rate: { type: Type.INTEGER, description: 'Respiratory rate (/min)' },
        gcs: { type: Type.INTEGER, description: 'Glasgow Coma Scale (3-15)' },
        er_prep_actions: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Specific English ER bay preparation orders.',
        },
      },
      required: ['detected_emt_language', 'tag', 'title'],
    },
  };
}

const erClients = new Set<WebSocket>();

type LiveSessionHandle = Awaited<ReturnType<typeof aiBeta.live.connect>>;

interface ActiveEmtConnection {
  clientWs: WebSocket;
  closeLiveSession: () => void;
}

// Enforce at most one live Gemini session per trip to prevent 1008 handle collisions
const activeEmtConnections = new Map<string, ActiveEmtConnection>();

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    if (typeof obj.message === 'string' && obj.message) return obj.message;
    if (obj.error && typeof obj.error === 'object') {
      const inner = obj.error as Record<string, unknown>;
      if (typeof inner.message === 'string' && inner.message) return inner.message;
    }
    if (typeof obj.reason === 'string' && obj.reason) return obj.reason;
    if (typeof obj.type === 'string') {
      return `WebSocket ${obj.type} event`;
    }
    try {
      return JSON.stringify(err);
    } catch {
      return 'Unknown connection error';
    }
  }
  return String(err);
}

function broadcastToEr(updatedTripId?: string): void {
  const payload = JSON.stringify({
    type: 'FLEET_UPDATE',
    updatedTripId: updatedTripId ?? null,
    updatedAmbulanceId: updatedTripId ?? null,
    data: fleet.getPayload(),
  });
  for (const ws of erClients) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(payload);
    }
  }
}

function closeEmtConnectionForTrip(tripId: string, reason: string): void {
  const existingConn = activeEmtConnections.get(tripId);
  if (existingConn) {
    existingConn.closeLiveSession();
    if (
      existingConn.clientWs.readyState === WebSocket.OPEN ||
      existingConn.clientWs.readyState === WebSocket.CONNECTING
    ) {
      existingConn.clientWs.close(1000, reason);
    }
    activeEmtConnections.delete(tripId);
  }
}

function nowTimeLabel(): string {
  return new Date().toLocaleTimeString('en-IN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

const summaryDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const summaryRequestVersions = new Map<string, number>();

const TRIAGE_SUMMARY_SYSTEM_INSTRUCTION = `
You are an attending Emergency Medicine physician synthesizing a real-time "Initial Triage Summary" for the receiving ER doctor.
Your goal is a detailed, scannable, one-glance clinical handover brief so an ER doctor can understand the entire incoming case in under 5 seconds without reading the full audit log or checklist.

STRICT CLINICAL RULES:
1. Synthesize ALL provided vitals, chief complaint, patient summary, ER prep orders, and the full chronological audit timeline into crisp professional medical English.
2. NEVER invent, assume, or hallucinate vitals, medications, ages, diagnoses, or interventions that are not explicitly supported by the provided encounter data.
3. Highlight abnormal vitals with exact numeric values and units (e.g., "BP 82/50 mmHg", "HR 132 bpm", "SpO2 89%", "GCS 12/15") and note any worsening or improving trends across timeline entries.
4. Keep every field concise, concrete, and immediately actionable:
   - patientAndMechanism: Single scannable line combining demographics (if known), primary emergency condition/mechanism, and pickup sector (<= 220 chars).
   - clinicalOverview: Detailed 2–4 sentence executive narrative giving the attending physician complete situational awareness (presentation, current hemodynamic/neuro/airway status, trajectory, ETA or handover status).
   - keyFindingsAndVitals: 2–5 short, high-signal bullets covering abnormal vitals, ECG/exam findings, red flags, and trends.
   - interventionsGiven: 1–5 short bullets listing pre-hospital treatments, meds, airway/O2, IV access, or immobilization already performed by the EMT team (return empty array if none reported yet).
   - immediateErPriorities: 2–5 short bullets listing immediate receiving-bay priorities, consultants, blood products, or diagnostic/resuscitation readiness needed on arrival.
`;

async function runTriageSummarySynthesis(
  tripId: string,
  version: number
): Promise<{ ok: boolean; error?: string }> {
  const encounter = fleet.getEncounter(tripId);
  if (!encounter) {
    return { ok: false, error: 'Trip not found.' };
  }

  if (!process.env.GEMINI_API_KEY) {
    const errMsg =
      'GEMINI_API_KEY is not configured on the server. Add it in Settings > Secrets to synthesize Initial Triage Summaries.';
    fleet.setTriageSummaryError(tripId, errMsg);
    broadcastToEr(tripId);
    return { ok: false, error: errMsg };
  }

  const chronologicalTimeline = [...encounter.timeline]
    .reverse()
    .slice(-25)
    .map((entry) => ({
      timestamp: entry.timestamp,
      tag: entry.tag,
      severity: entry.severity,
      title: entry.title,
      description: entry.description,
      originalUtterance: entry.originalUtterance,
    }));

  const clinicalDossier = {
    ambulanceId: encounter.ambulanceId,
    tripNumber: encounter.tripNumber,
    status: encounter.status,
    completedAt: encounter.completedAt,
    originLocation: encounter.originLocation,
    destinationHospital: encounter.destinationHospital,
    etaMinutes: encounter.etaMinutes,
    triageLevel: encounter.triageLevel,
    chiefComplaint: encounter.chiefComplaint,
    patientSummary: encounter.patientSummary,
    latestVitals: encounter.vitals,
    erPrepChecklist: encounter.erPrepChecklist.map((c) => ({
      task: c.task,
      ready: c.ready,
      timestamp: c.timestamp,
    })),
    chronologicalAuditLog: chronologicalTimeline,
    previousSummary: encounter.initialTriageSummary
      ? {
          patientAndMechanism: encounter.initialTriageSummary.patientAndMechanism,
          clinicalOverview: encounter.initialTriageSummary.clinicalOverview,
        }
      : null,
  };

  try {
    const response = await aiSummary.models.generateContent({
      model: TRIAGE_SUMMARY_MODEL_ID,
      contents: `Synthesize the latest real-time Initial Triage Summary JSON for this incoming ambulance encounter:\n\n${JSON.stringify(clinicalDossier, null, 2)}`,
      config: {
        systemInstruction: TRIAGE_SUMMARY_SYSTEM_INSTRUCTION,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            patientAndMechanism: {
              type: Type.STRING,
              description:
                'Single concise headline combining age/sex (if reported), primary pathology/mechanism, and pickup sector.',
            },
            clinicalOverview: {
              type: Type.STRING,
              description:
                'Detailed 2-4 sentence executive handover summary for the receiving ER physician.',
            },
            keyFindingsAndVitals: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description:
                '2-5 crisp bullet points highlighting critical vitals, trends, ECG/exam findings, and red flags.',
            },
            interventionsGiven: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description:
                'Pre-hospital interventions, medications, IV access, oxygen, or immobilization already performed en route.',
            },
            immediateErPriorities: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description:
                '2-5 actionable immediate ER bay priorities upon patient arrival.',
            },
          },
          required: [
            'patientAndMechanism',
            'clinicalOverview',
            'keyFindingsAndVitals',
            'interventionsGiven',
            'immediateErPriorities',
          ],
        },
      },
    });

    // Drop stale response if a newer clinical update already superseded this synthesis
    if (summaryRequestVersions.get(tripId) !== version) {
      return { ok: true };
    }

    const rawText = (response.text ?? '').trim();
    if (!rawText) {
      throw new Error('Gemini returned an empty triage summary response.');
    }

    const parsed = JSON.parse(rawText) as {
      patientAndMechanism?: unknown;
      clinicalOverview?: unknown;
      keyFindingsAndVitals?: unknown;
      interventionsGiven?: unknown;
      immediateErPriorities?: unknown;
    };

    const nextSummary: InitialTriageSummary = {
      patientAndMechanism:
        typeof parsed.patientAndMechanism === 'string' && parsed.patientAndMechanism.trim()
          ? parsed.patientAndMechanism.trim()
          : `${encounter.chiefComplaint} · ${encounter.originLocation}`,
      clinicalOverview:
        typeof parsed.clinicalOverview === 'string' && parsed.clinicalOverview.trim()
          ? parsed.clinicalOverview.trim()
          : encounter.patientSummary,
      keyFindingsAndVitals: Array.isArray(parsed.keyFindingsAndVitals)
        ? parsed.keyFindingsAndVitals.filter((x): x is string => typeof x === 'string')
        : [],
      interventionsGiven: Array.isArray(parsed.interventionsGiven)
        ? parsed.interventionsGiven.filter((x): x is string => typeof x === 'string')
        : [],
      immediateErPriorities: Array.isArray(parsed.immediateErPriorities)
        ? parsed.immediateErPriorities.filter((x): x is string => typeof x === 'string')
        : [],
      updatedAt: nowTimeLabel(),
      sourceEventCount: encounter.timeline.length,
    };

    const updated = fleet.updateInitialTriageSummary(tripId, nextSummary);
    if (updated) {
      const emtConn = activeEmtConnections.get(tripId);
      if (emtConn && emtConn.clientWs.readyState === WebSocket.OPEN) {
        emtConn.clientWs.send(JSON.stringify({ type: 'UNIT_STATE_UPDATE', data: updated }));
      }
      broadcastToEr(tripId);
    }
    return { ok: true };
  } catch (err) {
    if (summaryRequestVersions.get(tripId) !== version) {
      return { ok: true };
    }
    const errMsg = formatErrorMessage(err);
    console.error(`[TriageSummary ${tripId}] Synthesis failed:`, errMsg);
    fleet.setTriageSummaryError(tripId, `Unable to update triage summary: ${errMsg}`);
    broadcastToEr(tripId);
    return { ok: false, error: errMsg };
  }
}

function scheduleTriageSummaryRefresh(tripId: string, delayMs = 300): void {
  const existingTimer = summaryDebounceTimers.get(tripId);
  if (existingTimer) {
    clearTimeout(existingTimer);
    summaryDebounceTimers.delete(tripId);
  }

  fleet.setTriageSummaryUpdating(tripId, true);
  broadcastToEr(tripId);

  const nextVersion = (summaryRequestVersions.get(tripId) ?? 0) + 1;
  summaryRequestVersions.set(tripId, nextVersion);

  const timer = setTimeout(() => {
    summaryDebounceTimers.delete(tripId);
    void runTriageSummarySynthesis(tripId, nextVersion);
  }, delayMs);
  summaryDebounceTimers.set(tripId, timer);
}

async function openGeminiLiveSession(
  tripId: string,
  voiceProfile: VoiceProfile,
  clientWs: WebSocket,
  onServerMessage: (message: LiveServerMessage) => void
): Promise<{
  session: LiveSessionHandle;
  proactiveEnabled: boolean;
  nonBlockingTools: boolean;
  voiceName: VoiceProfile['voiceName'];
}> {
  const trip = fleet.resolveActiveTrip(tripId);

  // Always start a clean Live session seeded with structured clinical state so stale
  // audio history from prior connections or voice changes cannot cause vocal drift.
  fleet.clearSessionHandle(tripId);

  const resumedContext = [
    '',
    `ACTIVE UNIT: ${trip.ambulanceId} (Trip #${trip.tripNumber}, Temp ID ${trip.patientId})`,
    `Destination: ${trip.destinationHospital} | Triage: ${trip.triageLevel} | ETA: ${trip.etaMinutes}m`,
    `Complaint: ${trip.chiefComplaint} | Vitals: ${JSON.stringify(trip.vitals)}`,
  ].join('\n');

  const systemInstruction = buildSystemInstruction(voiceProfile) + resumedContext;

  // Low-VAD sensitivity: ignores distant ambulance chatter/patient voices while
  // keeping silenceDurationMs lean (320ms) paired with client 440ms silence tail + audioStreamEnd.
  const lowVadRealtimeInputConfig = {
    automaticActivityDetection: {
      startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
      endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
      prefixPaddingMs: 160,
      silenceDurationMs: 320,
    },
  };

  const connectOnce = async (
    sdkClient: GoogleGenAI,
    opts: {
      includeProactivity: boolean;
      includeMinimalThinking: boolean;
      includeNonBlockingTools: boolean;
      includeRealtimeInputConfig: boolean;
    }
  ): Promise<LiveSessionHandle> => {
    const config = {
      responseModalities: [Modality.AUDIO],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: voiceProfile.voiceName },
        },
      },
      systemInstruction,
      tools: [
        {
          functionDeclarations: [buildClinicalUpdateDeclaration(opts.includeNonBlockingTools)],
        },
      ],
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      ...(opts.includeMinimalThinking
        ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } }
        : {}),
      ...(opts.includeRealtimeInputConfig
        ? { realtimeInputConfig: lowVadRealtimeInputConfig }
        : {}),
      ...(opts.includeProactivity ? { proactivity: { proactiveAudio: true } } : {}),
    };

    return new Promise<LiveSessionHandle>((resolve, reject) => {
      let settled = false;
      let setupCompleted = false;
      let sessionRef: LiveSessionHandle | null = null;
      let lastErrorText = '';

      sdkClient.live
        .connect({
          model: LIVE_MODEL_ID,
          config,
          callbacks: {
            onopen: () => {
              // Wait until setup handshake settles before notifying client
            },
            onmessage: (message: LiveServerMessage) => {
              if (!settled && message.setupComplete) {
                setupCompleted = true;
                if (sessionRef) {
                  settled = true;
                  resolve(sessionRef);
                }
              }
              onServerMessage(message);
            },
            onerror: (err: unknown) => {
              const msg = formatErrorMessage(err);
              lastErrorText = msg;
              console.error(`[GeminiLive ${tripId}] socket error:`, msg);
              if (settled && clientWs.readyState === WebSocket.OPEN) {
                clientWs.send(JSON.stringify({ type: 'LIVE_ERROR', error: msg }));
              }
            },
            onclose: (event: unknown) => {
              const ev = event as { code?: number; reason?: string } | undefined;
              const code = ev?.code ?? 1000;
              const reason = ev?.reason || lastErrorText || '';
              if (!settled) {
                settled = true;
                reject(new Error(`Live session closed (${code}): ${reason}`.trim()));
              } else if (clientWs.readyState === WebSocket.OPEN && code !== 1000) {
                clientWs.send(
                  JSON.stringify({
                    type: 'LIVE_ERROR',
                    error: `Gemini Live link closed (${code}): ${reason || 'Connection ended'}`,
                  })
                );
              }
            },
          },
        })
        .then((sess) => {
          sessionRef = sess;
          if (setupCompleted && !settled) {
            settled = true;
            resolve(sess);
            return;
          }
          setTimeout(() => {
            if (!settled) {
              settled = true;
              resolve(sessionRef!);
            }
          }, 5000);
        })
        .catch((err) => {
          if (!settled) {
            settled = true;
            reject(new Error(formatErrorMessage(err)));
          }
        });
    });
  };

  const isAuthError = (msg: string) =>
    msg.includes('API_KEY') || msg.includes('PERMISSION_DENIED') || msg.includes('403');

  const attempts: Array<{
    label: string;
    client: GoogleGenAI;
    includeProactivity: boolean;
    includeMinimalThinking: boolean;
    includeNonBlockingTools: boolean;
    includeRealtimeInputConfig: boolean;
  }> = [
    {
      label: 'v1beta+minimal-think+low-vad+proactive',
      client: aiBeta,
      includeProactivity: true,
      includeMinimalThinking: true,
      includeNonBlockingTools: false,
      includeRealtimeInputConfig: true,
    },
    {
      label: 'v1beta+low-vad+proactive',
      client: aiBeta,
      includeProactivity: true,
      includeMinimalThinking: false,
      includeNonBlockingTools: false,
      includeRealtimeInputConfig: true,
    },
    {
      label: 'v1beta+minimal-think+low-vad',
      client: aiBeta,
      includeProactivity: false,
      includeMinimalThinking: true,
      includeNonBlockingTools: false,
      includeRealtimeInputConfig: true,
    },
    {
      label: 'v1beta+minimal',
      client: aiBeta,
      includeProactivity: false,
      includeMinimalThinking: false,
      includeNonBlockingTools: false,
      includeRealtimeInputConfig: false,
    },
  ];

  let lastErr: unknown = new Error('Unable to connect to Gemini Live API');
  for (const attempt of attempts) {
    try {
      const session = await connectOnce(attempt.client, {
        includeProactivity: attempt.includeProactivity,
        includeMinimalThinking: attempt.includeMinimalThinking,
        includeNonBlockingTools: attempt.includeNonBlockingTools,
        includeRealtimeInputConfig: attempt.includeRealtimeInputConfig,
      });
      console.log(
        `[GeminiLive ${tripId}] Connected (${attempt.label}) model="${LIVE_MODEL_ID}" voice="${voiceProfile.voiceName}"`
      );
      return {
        session,
        proactiveEnabled: attempt.includeProactivity,
        nonBlockingTools: attempt.includeNonBlockingTools,
        voiceName: voiceProfile.voiceName,
      };
    } catch (err) {
      lastErr = err;
      const msg = formatErrorMessage(err);
      console.warn(`[GeminiLive ${tripId}] ${attempt.label} failed: ${msg}`);
      if (isAuthError(msg)) throw err;
    }
  }

  throw lastErr;
}

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  // REST API Routes
  app.get('/api/fleet', (_req, res) => {
    res.json(fleet.getPayload());
  });

  app.post('/api/reset', (_req, res) => {
    for (const tripId of Array.from(activeEmtConnections.keys())) {
      closeEmtConnectionForTrip(tripId, 'Fleet reset');
    }
    const payload = fleet.resetToDemoFleet();
    broadcastToEr(payload.lastActiveTripId);
    res.json({ status: 'reset', data: payload });
  });

  // Start a new emergency trip for a new or returning ambulance (assigns a fresh Temporary Patient ID)
  app.post('/api/ambulances', (req, res) => {
    const body = req.body as Record<string, unknown>;
    const rawId = typeof body?.ambulanceId === 'string' ? body.ambulanceId.trim().toUpperCase() : '';
    if (!isValidAmbulanceId(rawId)) {
      res.status(400).json({
        error: 'Ambulance unit ID must be 3–64 alphanumeric, dash, or underscore characters.',
      });
      return;
    }
    const result = fleet.createNewTrip({
      ambulanceId: rawId,
      originLocation: typeof body.originLocation === 'string' ? body.originLocation : undefined,
      chiefComplaint: typeof body.chiefComplaint === 'string' ? body.chiefComplaint : undefined,
      etaMinutes: typeof body.etaMinutes === 'number' ? body.etaMinutes : undefined,
    });
    if (result.error || !result.trip) {
      res.status(409).json({ error: result.error || 'Unable to start trip.' });
      return;
    }
    broadcastToEr(result.trip.tripId);
    res.status(201).json({
      status: 'created',
      tripId: result.trip.tripId,
      trip: result.trip,
      data: fleet.getPayload(),
    });
  });

  // Confirm hospital arrival and patient handover -> moves trip from ACTIVE to COMPLETED
  app.post('/api/trips/:tripId/handover', (req, res) => {
    const tripId = (req.params.tripId || '').trim();
    if (!isValidAmbulanceId(tripId)) {
      res.status(400).json({ error: 'Invalid trip identifier.' });
      return;
    }
    closeEmtConnectionForTrip(tripId, 'Hospital handover confirmed');
    const completedTrip = fleet.completeTripHandover(tripId);
    if (!completedTrip) {
      res.status(404).json({ error: 'Trip not found.' });
      return;
    }
    broadcastToEr(completedTrip.tripId);
    scheduleTriageSummaryRefresh(completedTrip.tripId, 150);
    res.json({
      status: 'completed',
      trip: completedTrip,
      data: fleet.getPayload(),
    });
  });

  // Trigger an immediate real-time Gemini Initial Triage Summary refresh for a trip
  app.post('/api/trips/:tripId/summarize', async (req, res) => {
    const tripId = (req.params.tripId || '').trim();
    if (!isValidAmbulanceId(tripId)) {
      res.status(400).json({ error: 'Invalid trip identifier.' });
      return;
    }
    const existingTrip = fleet.getEncounter(tripId);
    if (!existingTrip) {
      res.status(404).json({ error: 'Trip not found.' });
      return;
    }

    const existingTimer = summaryDebounceTimers.get(tripId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      summaryDebounceTimers.delete(tripId);
    }
    const nextVersion = (summaryRequestVersions.get(tripId) ?? 0) + 1;
    summaryRequestVersions.set(tripId, nextVersion);
    fleet.setTriageSummaryUpdating(tripId, true);
    broadcastToEr(tripId);

    const outcome = await runTriageSummarySynthesis(tripId, nextVersion);
    if (!outcome.ok) {
      res.status(502).json({
        error: outcome.error || 'Failed to synthesize Initial Triage Summary.',
        data: fleet.getPayload(),
      });
      return;
    }

    res.json({
      status: 'summarized',
      trip: fleet.getEncounter(tripId),
      data: fleet.getPayload(),
    });
  });

  app.post('/api/fleet/hydrate', (req, res) => {
    const body = req.body as { ambulances?: AmbulanceEncounter[] };
    if (!body || !Array.isArray(body.ambulances)) {
      res.status(400).json({ error: 'Expected ambulances array.' });
      return;
    }
    const payload = fleet.hydrateFromCloud(body.ambulances.slice(0, 50));
    broadcastToEr(payload.lastActiveTripId);
    res.json({ status: 'hydrated', data: payload });
  });

  app.get('/healthz', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  // Vite Dev Middleware or Static Production Build
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  const server = http.createServer(app);

  // Separate WebSocket servers with noServer and perMessageDeflate disabled for minimal audio latency
  const erWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const emtWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  server.on('upgrade', (request, socket, head) => {
    // Disable Nagle's algorithm so 20ms PCM frames transmit with zero TCP coalescing delay
    if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function') {
      socket.setNoDelay(true);
    }
    const reqUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    if (reqUrl.pathname === '/ws/er') {
      erWss.handleUpgrade(request, socket, head, (ws) => {
        erWss.emit('connection', ws, request);
      });
    } else if (reqUrl.pathname === '/ws/emt') {
      emtWss.handleUpgrade(request, socket, head, (ws) => {
        emtWss.emit('connection', ws, request);
      });
    } else {
      socket.destroy();
    }
  });

  // 1. Hospital ER Multi-Ambulance Command Center WebSocket
  erWss.on('connection', (ws) => {
    erClients.add(ws);
    ws.send(
      JSON.stringify({
        type: 'FLEET_UPDATE',
        updatedTripId: null,
        updatedAmbulanceId: null,
        data: fleet.getPayload(),
      })
    );

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        const targetTripId =
          typeof msg.tripId === 'string'
            ? msg.tripId
            : typeof msg.ambulanceId === 'string'
            ? msg.ambulanceId
            : '';
        if (msg.type === 'TOGGLE_CHECKLIST' && targetTripId && typeof msg.id === 'string') {
          const updated = fleet.toggleChecklistItem(targetTripId, msg.id);
          if (updated) {
            broadcastToEr(updated.tripId);
          }
        }
      } catch (err) {
        console.warn('[ER WS] Invalid message:', err);
      }
    });

    ws.on('close', () => {
      erClients.delete(ws);
    });
  });

  // 2. EMT Hands-Free Live Audio WebSocket -> Gemini Live API Bridge
  emtWss.on('connection', async (clientWs, request) => {
    const reqUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    const requestedTrip = (reqUrl.searchParams.get('trip') || '').trim();
    const requestedUnit = (reqUrl.searchParams.get('unit') || 'AMB-KA01-9921').trim().toUpperCase();
    const voiceProfile = resolveVoiceProfile(reqUrl.searchParams.get('voice'));
    const lookupId = isValidAmbulanceId(requestedTrip)
      ? requestedTrip
      : isValidAmbulanceId(requestedUnit)
      ? requestedUnit
      : 'AMB-KA01-9921';

    const resolvedTrip = fleet.resolveActiveTrip(lookupId);
    const tripId = resolvedTrip.tripId;

    // Close any pre-existing active connection for this trip to avoid 1008 session collisions
    const previousConn = activeEmtConnections.get(tripId);
    if (previousConn) {
      previousConn.closeLiveSession();
      if (
        previousConn.clientWs !== clientWs &&
        (previousConn.clientWs.readyState === WebSocket.OPEN ||
          previousConn.clientWs.readyState === WebSocket.CONNECTING)
      ) {
        previousConn.clientWs.close(1000, 'Replaced by newer radio connection');
      }
      activeEmtConnections.delete(tripId);
      await new Promise((r) => setTimeout(r, 80));
    }

    let liveSession: LiveSessionHandle | null = null;
    let nonBlockingToolsEnabled = false;
    let isClosed = false;
    let suppressMicAudioUntil = 0;
    let modelSpokeThisTurn = false;
    let turnOutputText = '';
    let turnAudioBytes = 0;
    let prevTxAudioSec = 0;
    let suppressDisclaimerRest = false;
    let spokeSinceLastUserInput = false;
    let suppressDuplicatePostToolAudio = false;
    let txSegments: Array<{
      startIdx: number;
      endIdx: number;
      startAudioSec: number;
      endAudioSec: number;
    }> = [];
    const queuedUtterances: string[] = [];
    const queuedAudioFrames: string[] = [];

    const resetTurnTracking = () => {
      modelSpokeThisTurn = false;
      turnOutputText = '';
      turnAudioBytes = 0;
      prevTxAudioSec = 0;
      suppressDisclaimerRest = false;
      suppressDuplicatePostToolAudio = false;
      txSegments = [];
    };

    const markNewUserTurn = () => {
      spokeSinceLastUserInput = false;
      suppressDuplicatePostToolAudio = false;
    };

    const closeLiveSession = () => {
      if (liveSession) {
        const sess = liveSession;
        liveSession = null;
        try {
          sess.close();
        } catch {
          // Ignore close errors on already-closed session
        }
      }
    };

    const currentConn: ActiveEmtConnection = { clientWs, closeLiveSession };
    activeEmtConnections.set(tripId, currentConn);

    const dispatchSimulatedUtterance = (sess: LiveSessionHandle, rawText: string) => {
      // Briefly gate live mic frames so sendRealtimeInput audio does not collide with sendClientContent
      suppressMicAudioUntil = Date.now() + 700;
      resetTurnTracking();
      markNewUserTurn();
      sess.sendClientContent({
        turns: [{ role: 'user', parts: [{ text: rawText }] }],
        turnComplete: true,
      });
    };

    // Attach message & close listeners immediately so early audio/simulator utterances are buffered
    clientWs.on('message', (raw, isBinary) => {
      if (isClosed) return;
      // Fast path: raw binary Int16 16kHz PCM audio frames (zero JSON parsing overhead)
      if (isBinary) {
        if (Date.now() < suppressMicAudioUntil) return;
        const buf = Buffer.isBuffer(raw)
          ? raw
          : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw as ArrayBuffer);
        if (buf.byteLength === 0) return;
        const base64Audio = buf.toString('base64');
        if (liveSession) {
          liveSession.sendRealtimeInput({
            audio: {
              data: base64Audio,
              mimeType: 'audio/pcm;rate=16000',
            },
          });
        } else {
          queuedAudioFrames.push(base64Audio);
          if (queuedAudioFrames.length > 75) {
            queuedAudioFrames.shift();
          }
        }
        return;
      }

      try {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.type === 'AUDIO_IN' && typeof msg.audio === 'string') {
          if (Date.now() < suppressMicAudioUntil) return;
          if (liveSession) {
            liveSession.sendRealtimeInput({
              audio: {
                data: msg.audio,
                mimeType: 'audio/pcm;rate=16000',
              },
            });
          } else {
            queuedAudioFrames.push(msg.audio);
            if (queuedAudioFrames.length > 75) {
              queuedAudioFrames.shift();
            }
          }
        } else if (msg.type === 'USER_SPEECH_START') {
          markNewUserTurn();
        } else if (msg.type === 'AUDIO_STREAM_END') {
          if (liveSession && Date.now() >= suppressMicAudioUntil) {
            try {
              liveSession.sendRealtimeInput({ audioStreamEnd: true });
            } catch (err) {
              console.warn(`[GeminiLive ${tripId}] audioStreamEnd warning:`, formatErrorMessage(err));
            }
          }
        } else if (msg.type === 'SIMULATE_UTTERANCE' && typeof msg.text === 'string') {
          const textPrompt = msg.text.trim().slice(0, 600);
          if (!textPrompt) return;
          if (liveSession) {
            dispatchSimulatedUtterance(liveSession, textPrompt);
          } else {
            queuedUtterances.push(textPrompt);
          }
        }
      } catch (err) {
        console.warn(`[EMT WS ${tripId}] malformed payload:`, err);
      }
    });

    clientWs.on('close', () => {
      isClosed = true;
      closeLiveSession();
      if (activeEmtConnections.get(tripId) === currentConn) {
        activeEmtConnections.delete(tripId);
        fleet.setEmtConnected(tripId, false);
        broadcastToEr(tripId);
      }
    });

    fleet.setEmtConnected(tripId, true);
    broadcastToEr(tripId);

    const initialTrip = fleet.getEncounter(tripId);
    if (initialTrip && clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(JSON.stringify({ type: 'UNIT_STATE_UPDATE', data: initialTrip }));
    }

    if (!process.env.GEMINI_API_KEY) {
      clientWs.send(
        JSON.stringify({
          type: 'LIVE_ERROR',
          error:
            'GEMINI_API_KEY is not configured on the server. Add it in Settings > Secrets to enable Gemini Live voice.',
        })
      );
      fleet.setEmtConnected(tripId, false);
      broadcastToEr(tripId);
      clientWs.close();
      return;
    }

    const handleServerMessage = (message: LiveServerMessage) => {
      if (isClosed || clientWs.readyState !== WebSocket.OPEN) return;

      const serverContent = message.serverContent;
      if (serverContent?.interrupted) {
        resetTurnTracking();
        markNewUserTurn();
        clientWs.send(JSON.stringify({ type: 'INTERRUPTED' }));
      }

      // Highest priority: forward 24kHz PCM audio chunks immediately as raw binary frames
      // unless this turn is a suppressed duplicate post-tool echo or trailing disclaimer.
      for (const part of serverContent?.modelTurn?.parts ?? []) {
        if (part.inlineData?.data) {
          modelSpokeThisTurn = true;
          if (!suppressDisclaimerRest && !suppressDuplicatePostToolAudio) {
            spokeSinceLastUserInput = true;
            const pcmBytes = Buffer.from(part.inlineData.data, 'base64');
            turnAudioBytes += pcmBytes.byteLength;
            clientWs.send(pcmBytes, { binary: true });
          }
        }
      }

      if (serverContent?.inputTranscription?.text) {
        if (serverContent.inputTranscription.text.trim().length > 0) {
          markNewUserTurn();
        }
        clientWs.send(
          JSON.stringify({
            type: 'INPUT_TRANSCRIPT',
            text: serverContent.inputTranscription.text,
          })
        );
      }

      if (
        serverContent?.outputTranscription?.text &&
        !suppressDisclaimerRest &&
        !suppressDuplicatePostToolAudio
      ) {
        const chunkText = serverContent.outputTranscription.text;
        const startIdx = turnOutputText.length;
        turnOutputText += chunkText;
        const endIdx = turnOutputText.length;
        const currentAudioSec = turnAudioBytes / 48000; // 24kHz * 2 bytes/sample = 48,000 B/s
        txSegments.push({
          startIdx,
          endIdx,
          startAudioSec: prevTxAudioSec,
          endAudioSec: currentAudioSec,
        });
        prevTxAudioSec = currentAudioSec;

        const disclaimerIdx = findMedicalDisclaimerStart(turnOutputText);
        if (disclaimerIdx !== -1) {
          suppressDisclaimerRest = true;
          const cleanTranscript = turnOutputText.slice(0, disclaimerIdx).trim();

          // Interpolate the exact audio offset where the pre-disclaimer sentence ended
          let keepSeconds = currentAudioSec;
          const seg = txSegments.find(
            (s) => disclaimerIdx >= s.startIdx && disclaimerIdx <= s.endIdx
          );
          if (seg) {
            const segChars = Math.max(1, seg.endIdx - seg.startIdx);
            const ratio = Math.max(0, Math.min(1, (disclaimerIdx - seg.startIdx) / segChars));
            keepSeconds = seg.startAudioSec + ratio * (seg.endAudioSec - seg.startAudioSec);
          }

          clientWs.send(
            JSON.stringify({
              type: 'TRIM_AUDIO_AT',
              keepSeconds: Math.max(0, Number(keepSeconds.toFixed(3))),
              cleanTranscript,
            })
          );
        } else {
          clientWs.send(
            JSON.stringify({
              type: 'OUTPUT_TRANSCRIPT',
              text: chunkText,
            })
          );
        }
      }

      if (serverContent?.turnComplete) {
        resetTurnTracking();
        clientWs.send(JSON.stringify({ type: 'TURN_COMPLETE' }));
      }

      const calls = message.toolCall?.functionCalls;
      if (calls && calls.length > 0 && liveSession) {
        let detectedEmtLanguage = '';
        for (const fc of calls) {
          const args = (fc.args ?? {}) as Record<string, unknown>;
          if (
            typeof args.detected_emt_language === 'string' &&
            args.detected_emt_language.trim()
          ) {
            detectedEmtLanguage = args.detected_emt_language.trim();
            break;
          }
        }

        // If Gemini already spoke its reply for this user utterance before calling the tool,
        // suppress any redundant second spoken turn triggered by the synchronous tool response.
        const alreadySpoke = modelSpokeThisTurn || spokeSinceLastUserInput;
        if (alreadySpoke) {
          suppressDuplicatePostToolAudio = true;
        }
        const replyDirective = detectedEmtLanguage
          ? `Speak ONLY direct EMS radio guidance or confirmation in ${detectedEmtLanguage} using your locked ${voiceProfile.gender} ${voiceProfile.voiceName} voice. End right after the clinical statement with zero disclaimers.`
          : `Speak ONLY direct EMS radio guidance or confirmation in the EMT's latest language using your locked ${voiceProfile.gender} ${voiceProfile.voiceName} voice. End right after the clinical statement with zero disclaimers.`;

        const functionResponses = calls.map((fc) => {
          const toolName = fc.name || '';
          const args = (fc.args ?? {}) as Record<string, unknown>;
          const result = fleet.executeToolCall(tripId, toolName, args);

          const schedulingField = nonBlockingToolsEnabled
            ? {
                scheduling: alreadySpoke
                  ? FunctionResponseScheduling.SILENT
                  : FunctionResponseScheduling.WHEN_IDLE,
              }
            : {};

          return {
            id: fc.id,
            name: toolName,
            ...schedulingField,
            response: alreadySpoke
              ? {
                  ...result,
                  already_confirmed_aloud: true,
                  instruction: 'Already spoken aloud to the EMT. Stay silent and do not repeat.',
                }
              : {
                  ...result,
                  spoken_reply_language: detectedEmtLanguage || 'MATCH_LATEST_EMT_LANGUAGE',
                  reply_instruction: replyDirective,
                },
          };
        });

        try {
          liveSession.sendToolResponse({ functionResponses });
        } catch (err) {
          console.error(`[GeminiLive ${tripId}] sendToolResponse failed:`, err);
        }

        // Push state updates to ER and EMT dashboards asynchronously off the hot path
        setImmediate(() => {
          const updatedEncounter = fleet.getEncounter(tripId);
          if (updatedEncounter && !isClosed && clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(
              JSON.stringify({
                type: 'UNIT_STATE_UPDATE',
                data: updatedEncounter,
              })
            );
          }
          broadcastToEr(tripId);
          scheduleTriageSummaryRefresh(tripId, 320);
        });
      }
    };

    try {
      const opened = await openGeminiLiveSession(
        tripId,
        voiceProfile,
        clientWs,
        handleServerMessage
      );
      if (isClosed || clientWs.readyState !== WebSocket.OPEN) {
        opened.session.close();
        return;
      }
      liveSession = opened.session;
      nonBlockingToolsEnabled = opened.nonBlockingTools;

      // Flush any early audio frames buffered while Gemini Live setup handshake completed
      while (queuedAudioFrames.length > 0 && liveSession && !isClosed) {
        const frame = queuedAudioFrames.shift()!;
        liveSession.sendRealtimeInput({
          audio: {
            data: frame,
            mimeType: 'audio/pcm;rate=16000',
          },
        });
      }

      clientWs.send(
        JSON.stringify({
          type: 'LIVE_READY',
          model: LIVE_MODEL_ID,
          proactiveAudio: opened.proactiveEnabled,
          nonBlockingTools: opened.nonBlockingTools,
          voiceName: opened.voiceName,
        })
      );

      while (queuedUtterances.length > 0 && liveSession && !isClosed) {
        const nextText = queuedUtterances.shift()!;
        dispatchSimulatedUtterance(liveSession, nextText);
      }
    } catch (err) {
      const errMsg = formatErrorMessage(err);
      console.error(`[GeminiLive ${tripId}] Failed to establish Live session:`, errMsg);
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify({ type: 'LIVE_ERROR', error: errMsg }));
        clientWs.close();
      }
      if (activeEmtConnections.get(tripId) === currentConn) {
        activeEmtConnections.delete(tripId);
        fleet.setEmtConnected(tripId, false);
        broadcastToEr(tripId);
      }
    }
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[GoldenHour AI] Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('[GoldenHour AI] Fatal server startup error:', err);
  process.exit(1);
});
