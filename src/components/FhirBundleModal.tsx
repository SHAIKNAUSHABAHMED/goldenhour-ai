import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Download, FileCode2, X } from 'lucide-react';
import type { AmbulanceEncounter, TriageLevel } from '../types/fleet';

interface FhirBundleModalProps {
  encounter: AmbulanceEncounter | null;
  onClose: () => void;
  onDownloadFhir: (amb: AmbulanceEncounter) => void;
}

interface ParsedFhirObservation {
  id: string;
  code: string;
  display: string;
  value: string;
  unit: string;
  interpretation?: string;
}

interface ParsedFhirServiceRequest {
  id: string;
  status: string;
  priority: string;
  text: string;
}

interface ParsedFhirCommunication {
  id: string;
  category: string;
  priority: string;
  sent: string;
  summary: string;
  radioQuote?: string;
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

function extractFhirR5Resources(amb: AmbulanceEncounter): {
  observations: ParsedFhirObservation[];
  serviceRequests: ParsedFhirServiceRequest[];
  communications: ParsedFhirCommunication[];
  encounterStatus: string;
  encounterClass: string;
  encounterPriority: string;
  encounterReason: string;
  fhirVersion: string;
} {
  const observations: ParsedFhirObservation[] = [];
  const serviceRequests: ParsedFhirServiceRequest[] = [];
  const communications: ParsedFhirCommunication[] = [];
  let encounterStatus = amb.status === 'COMPLETED' ? 'completed' : 'in-progress';
  let encounterClass = 'EMER';
  let encounterPriority = `${amb.triageLevel}`;
  let encounterReason = amb.chiefComplaint;

  const fhirVersion =
    amb.fhirBundle.meta?.tag?.[0]?.code || '5.0.0';

  for (const entry of amb.fhirBundle.entry) {
    const res = entry.resource as Record<string, unknown>;
    const resourceType = res.resourceType;

    if (resourceType === 'Encounter') {
      if (typeof res.status === 'string') encounterStatus = res.status;
      const clsArr = res.class as Array<{ coding?: Array<{ code?: string }> }> | undefined;
      if (clsArr?.[0]?.coding?.[0]?.code) encounterClass = clsArr[0].coding[0].code;
      const prio = res.priority as
        | { coding?: Array<{ code?: string; display?: string }>; text?: string }
        | undefined;
      if (prio?.coding?.[0]?.code) {
        encounterPriority = `${prio.coding[0].code} (${amb.triageLevel})`;
      }
      const reasonArr = res.reason as
        | Array<{ value?: Array<{ concept?: { text?: string } }> }>
        | undefined;
      if (reasonArr?.[0]?.value?.[0]?.concept?.text) {
        encounterReason = reasonArr[0].value[0].concept.text;
      }
      continue;
    }

    if (resourceType === 'Observation') {
      const obsId = typeof res.id === 'string' ? res.id : `obs-${observations.length}`;
      const components = res.component as
        | Array<{
            code?: { text?: string; coding?: Array<{ code?: string; display?: string }> };
            valueQuantity?: { value?: number; unit?: string };
            interpretation?: Array<{ coding?: Array<{ code?: string; display?: string }> }>;
          }>
        | undefined;

      if (Array.isArray(components) && components.length > 0) {
        for (const comp of components) {
          const coding = comp.code?.coding?.[0];
          const interp = comp.interpretation?.[0]?.coding?.[0]?.code;
          observations.push({
            id: `${obsId}-${coding?.code ?? observations.length}`,
            code: coding?.code ?? '85354-9',
            display: comp.code?.text ?? coding?.display ?? 'Blood pressure component',
            value:
              typeof comp.valueQuantity?.value === 'number'
                ? String(comp.valueQuantity.value)
                : '--',
            unit: comp.valueQuantity?.unit ?? '',
            interpretation: interp && interp !== 'N' ? interp : undefined,
          });
        }
      } else {
        const codeObj = res.code as
          | { text?: string; coding?: Array<{ code?: string; display?: string }> }
          | undefined;
        const vq = res.valueQuantity as { value?: number; unit?: string } | undefined;
        const interpArr = res.interpretation as
          | Array<{ coding?: Array<{ code?: string }> }>
          | undefined;
        const coding = codeObj?.coding?.[0];
        const interp = interpArr?.[0]?.coding?.[0]?.code;
        observations.push({
          id: obsId,
          code: coding?.code ?? '--',
          display: codeObj?.text ?? coding?.display ?? 'Observation',
          value: typeof vq?.value === 'number' ? String(vq.value) : '--',
          unit: vq?.unit ?? '',
          interpretation: interp && interp !== 'N' ? interp : undefined,
        });
      }
      continue;
    }

    if (resourceType === 'ServiceRequest') {
      const srId = typeof res.id === 'string' ? res.id : `sr-${serviceRequests.length}`;
      const codeObj = res.code as { concept?: { text?: string } } | undefined;
      serviceRequests.push({
        id: srId,
        status: typeof res.status === 'string' ? res.status : 'active',
        priority: typeof res.priority === 'string' ? res.priority : 'routine',
        text: codeObj?.concept?.text ?? 'ER Preparation Order',
      });
      continue;
    }

    if (resourceType === 'Communication') {
      const commId = typeof res.id === 'string' ? res.id : `comm-${communications.length}`;
      const catArr = res.category as Array<{ text?: string }> | undefined;
      const payloadArr = res.payload as
        | Array<{ contentCodeableConcept?: { text?: string } }>
        | undefined;
      const sentRaw = typeof res.sent === 'string' ? res.sent : '';
      const sentDisplay = sentRaw
        ? new Date(sentRaw).toLocaleTimeString('en-IN', {
            hour12: false,
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          })
        : '';
      communications.push({
        id: commId,
        category: catArr?.[0]?.text ?? 'UPDATE',
        priority: typeof res.priority === 'string' ? res.priority : 'routine',
        sent: sentDisplay,
        summary: payloadArr?.[0]?.contentCodeableConcept?.text ?? 'Clinical radio update',
        radioQuote: payloadArr?.[1]?.contentCodeableConcept?.text,
      });
    }
  }

  return {
    observations,
    serviceRequests,
    communications,
    encounterStatus,
    encounterClass,
    encounterPriority,
    encounterReason,
    fhirVersion,
  };
}

export const FhirBundleModal: React.FC<FhirBundleModalProps> = ({
  encounter,
  onClose,
  onDownloadFhir,
}) => {
  const [viewMode, setViewMode] = useState<'STRUCTURED' | 'JSON'>('STRUCTURED');
  const [copied, setCopied] = useState(false);
  const [justSynced, setJustSynced] = useState(false);
  const prevTimestampRef = useRef<string | null>(null);

  useEffect(() => {
    if (!encounter) {
      prevTimestampRef.current = null;
      return;
    }
    const ts = encounter.fhirBundle.timestamp;
    if (prevTimestampRef.current && prevTimestampRef.current !== ts) {
      setJustSynced(true);
      const timer = window.setTimeout(() => setJustSynced(false), 1800);
      prevTimestampRef.current = ts;
      return () => window.clearTimeout(timer);
    }
    prevTimestampRef.current = ts;
  }, [encounter]);

  useEffect(() => {
    if (!encounter) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [encounter, onClose]);

  const parsed = useMemo(() => {
    if (!encounter) return null;
    return extractFhirR5Resources(encounter);
  }, [encounter]);

  if (!encounter || !parsed) return null;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(encounter.fhirBundle, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked in sandbox
    }
  };

  const formattedBundleTime = new Date(encounter.fhirBundle.timestamp).toLocaleTimeString('en-IN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 bg-slate-950/45 backdrop-blur-[2px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="fhir-modal-title"
    >
      <div
        className="w-full max-w-3xl max-h-[86vh] bg-white border border-slate-200 rounded-2xl shadow-[0_24px_64px_rgba(15,23,42,0.22)] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="px-6 py-4 border-b border-slate-200/90 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500">
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
                <FileCode2 className="w-3.5 h-3.5 text-slate-500" />
                HL7 FHIR Release 5 ({parsed.fhirVersion})
              </span>
              <span className="text-slate-300" aria-hidden="true">
                ·
              </span>
              <span className="font-mono text-slate-700 font-medium">{encounter.ambulanceId}</span>
              <span className="text-slate-300" aria-hidden="true">
                ·
              </span>
              <span>Trip #{encounter.tripNumber}</span>
              <span className="text-slate-300" aria-hidden="true">
                ·
              </span>
              <span className="font-mono text-slate-700">{encounter.patientId}</span>
            </div>
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 mt-1">
              <h2
                id="fhir-modal-title"
                className="text-base font-bold tracking-tight text-slate-950"
              >
                HL7 FHIR R5 Clinical Bundle (English)
              </h2>
              <span
                className={`text-[11px] font-mono tabular-nums transition-colors ${
                  justSynced ? 'text-emerald-700 font-semibold' : 'text-slate-400'
                }`}
              >
                {justSynced
                  ? `Updated live from EMT radio · ${formattedBundleTime}`
                  : `${encounter.fhirBundle.entry.length} R5 resources · Synced ${formattedBundleTime}`}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="h-9 w-9 inline-flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-950 hover:bg-slate-100 transition-colors cursor-pointer shrink-0"
            aria-label="Close HL7 FHIR R5 modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Sub-Toolbar: Mode Switcher + Copy / Download Actions */}
        <div className="px-6 py-3 border-b border-slate-100 bg-slate-50/60 flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex items-center gap-0.5 p-0.5 bg-slate-200/70 rounded-lg">
            <button
              type="button"
              onClick={() => setViewMode('STRUCTURED')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                viewMode === 'STRUCTURED'
                  ? 'bg-white text-slate-950 shadow-[0_1px_2px_rgba(15,23,42,0.08)]'
                  : 'text-slate-600 hover:text-slate-950'
              }`}
            >
              Structured R5 View
            </button>
            <button
              type="button"
              onClick={() => setViewMode('JSON')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                viewMode === 'JSON'
                  ? 'bg-white text-slate-950 shadow-[0_1px_2px_rgba(15,23,42,0.08)]'
                  : 'text-slate-600 hover:text-slate-950'
              }`}
            >
              Raw FHIR R5 JSON
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-200 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              {copied ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 text-slate-500" />
                  Copy JSON
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => onDownloadFhir(encounter)}
              className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-semibold text-white bg-slate-950 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Download R5 .json
            </button>
          </div>
        </div>

        {/* Modal Body */}
        <div className="flex-1 overflow-y-auto">
          {viewMode === 'STRUCTURED' ? (
            <div className="divide-y divide-slate-100">
              {/* 1. Patient & Encounter (FHIR R5) */}
              <div className="px-6 py-5 space-y-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Patient &amp; Encounter (FHIR R5)
                  </span>
                  <span className="font-mono text-[11px] text-slate-400">
                    {encounter.fhirBundle.id}
                  </span>
                </div>
                <dl className="grid grid-cols-1 sm:grid-cols-[160px_1fr] gap-y-2.5 gap-x-4">
                  <dt className="text-slate-500">Temporary Patient ID</dt>
                  <dd className="font-mono text-slate-950 font-semibold">{encounter.patientId}</dd>
                  <dt className="text-slate-500">Ambulance &amp; Trip</dt>
                  <dd className="font-mono text-slate-900">
                    {encounter.ambulanceId} · Trip #{encounter.tripNumber} ({encounter.tripId})
                  </dd>
                  <dt className="text-slate-500">Encounter.status</dt>
                  <dd className="font-mono font-medium text-slate-900">
                    {parsed.encounterStatus}
                    <span className="font-sans text-slate-500 font-normal ml-2">
                      {encounter.status === 'COMPLETED'
                        ? `Handed over at ${encounter.completedAt}`
                        : `En route · ETA ${encounter.etaMinutes}m`}
                    </span>
                  </dd>
                  <dt className="text-slate-500">class[] / priority</dt>
                  <dd className={`font-semibold ${triageTextColor(encounter.triageLevel)}`}>
                    {parsed.encounterClass} · {parsed.encounterPriority}
                  </dd>
                  <dt className="text-slate-500">Encounter.reason</dt>
                  <dd className="text-slate-900 font-medium">{parsed.encounterReason}</dd>
                  <dt className="text-slate-500">Service Provider</dt>
                  <dd className="text-slate-900">{encounter.destinationHospital}</dd>
                  <dt className="text-slate-500">Clinical Summary</dt>
                  <dd className="text-slate-700 leading-relaxed">{encounter.patientSummary}</dd>
                </dl>
              </div>

              {/* 2. LOINC Vital Signs Observations (including BP Panel 85354-9) */}
              <div className="px-6 py-5 space-y-3">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Vital Signs Observations · LOINC ({parsed.observations.length})
                </div>
                {parsed.observations.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    No structured vital observations recorded for this trip yet.
                  </p>
                ) : (
                  <div className="divide-y divide-slate-100 border-y border-slate-100">
                    {parsed.observations.map((obs) => (
                      <div
                        key={obs.id}
                        className="py-2.5 flex items-baseline justify-between gap-4 text-xs"
                      >
                        <div className="min-w-0">
                          <span className="font-mono text-[11px] text-slate-400 mr-2.5">
                            LOINC {obs.code}
                          </span>
                          <span className="text-slate-800 font-medium">{obs.display}</span>
                        </div>
                        <div className="font-mono tabular-nums font-semibold shrink-0 flex items-baseline gap-1.5">
                          <span className={obs.interpretation ? 'text-red-600' : 'text-slate-950'}>
                            {obs.value}
                          </span>
                          <span className="text-[11px] font-normal text-slate-400">{obs.unit}</span>
                          {obs.interpretation && (
                            <span className="text-[10px] font-bold text-red-600">
                              ({obs.interpretation})
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 3. ER Prep Orders (FHIR R5 ServiceRequest with CodeableReference) */}
              <div className="px-6 py-5 space-y-3">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  ER Prep Orders · ServiceRequest R5 ({parsed.serviceRequests.length})
                </div>
                {parsed.serviceRequests.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    No ServiceRequest orders generated yet.
                  </p>
                ) : (
                  <div className="divide-y divide-slate-100 border-y border-slate-100">
                    {parsed.serviceRequests.map((sr) => (
                      <div
                        key={sr.id}
                        className="py-2.5 flex items-baseline justify-between gap-4 text-xs"
                      >
                        <span
                          className={
                            sr.status === 'completed'
                              ? 'line-through text-slate-400'
                              : 'text-slate-800 font-medium'
                          }
                        >
                          {sr.text}
                        </span>
                        <span className="font-mono text-[11px] shrink-0 text-slate-500">
                          {sr.priority} ·{' '}
                          <span
                            className={
                              sr.status === 'completed'
                                ? 'text-emerald-700 font-semibold'
                                : 'text-slate-800 font-medium'
                            }
                          >
                            {sr.status}
                          </span>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 4. EMT Radio Clinical Updates (FHIR R5 Communication with contentCodeableConcept) */}
              <div className="px-6 py-5 space-y-3">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  EMT Radio Updates · Communication R5 ({parsed.communications.length})
                </div>
                {parsed.communications.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    No EMT radio clinical communications logged yet.
                  </p>
                ) : (
                  <div className="divide-y divide-slate-100 border-y border-slate-100">
                    {parsed.communications.slice(0, 6).map((comm) => (
                      <div key={comm.id} className="py-2.5 space-y-1 text-xs">
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="font-mono font-semibold text-slate-700">
                            {comm.category} · {comm.priority}
                          </span>
                          <span className="font-mono tabular-nums text-slate-400">{comm.sent}</span>
                        </div>
                        <p className="text-slate-800 leading-relaxed">{comm.summary}</p>
                        {comm.radioQuote && (
                          <p className="text-[11px] text-slate-500 italic">{comm.radioQuote}</p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <pre className="p-6 text-[11px] leading-relaxed font-mono text-slate-800 bg-slate-50/75 min-h-[380px] overflow-auto">
              {JSON.stringify(encounter.fhirBundle, null, 2)}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
};
