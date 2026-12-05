import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  ExternalLink,
  Mic,
  MicOff,
  Plus,
  Send,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  AmbulanceEncounter,
  FleetStatePayload,
  RadioTranscriptEntry,
  TriageLevel,
} from '../types/fleet';

interface EmtRadioConsoleProps {
  fleet: FleetStatePayload | null;
  activeTripId: string;
  onChangeTrip: (tripId: string) => void;
  onUnitUpdatedFromSocket: (encounter: AmbulanceEncounter) => void;
  onConfirmHandover: (tripId: string) => Promise<AmbulanceEncounter>;
  onStartNewTrip: (unit: {
    ambulanceId: string;
    originLocation: string;
    chiefComplaint: string;
    etaMinutes: number;
  }) => Promise<AmbulanceEncounter>;
}

interface DspStatus {
  noiseSuppression: string;
  echoCancellation: string;
  autoGainControl: string;
}

const SIMULATED_TRANSMISSIONS: Array<{
  id: string;
  language: string;
  preview: string;
  utterance: string;
}> = [
  {
    id: 'hinglish',
    language: 'Hinglish',
    preview:
      '"Doctor sahab, BP aur gir gaya 74/46, HR 142! 1L normal saline fast rush start kiya hai, ETA 5 mins."',
    utterance:
      'Doctor sahab, patient ka BP aur gir gaya 74 by 46, heart rate 142 hai! Humne 1 liter normal saline fast rush start kiya hai, ETA 5 minutes!',
  },
  {
    id: 'tenglish',
    language: 'Tenglish · Telugu',
    preview:
      '"Breathlessness ekkuva avtundi, 15L high-flow oxygen start chesamu. SpO2 95, GCS 13. ETA 6 mins."',
    utterance:
      'Patient ki breathlessness ekkuva avtundi, high flow oxygen 15 liters start chesamu. SpO2 ippudu 95 ki vachindi, GCS 13 undi. ETA 6 minutes.',
  },
  {
    id: 'tamil',
    language: 'Tamil + English',
    preview:
      '"Sudden ventricular tachycardia varudhu, pulse weak ah iruku, crash cart Bay 1 la ready ah vachikonga, 2 mins ETA!"',
    utterance:
      'Patient ku sudden ah ventricular tachycardia varudhu, pulse weak ah iruku, crash cart and defibrillator bay 1 la ready ah vachikonga, 2 minutes la gate reach panrom!',
  },
  {
    id: 'kannada',
    language: 'Kannada + English',
    preview:
      '"Raktasraava control aagide pressure bandage haakidivi, SpO2 94 ide, O-negative blood ready irali, 3 mins ETA."',
    utterance:
      'Raktasraava control aagide pressure bandage haakidivi, SpO2 94 ide, trauma surgeon mattu O-negative blood ready irali, 3 minutes alli reach aagtivi.',
  },
  {
    id: 'marathi',
    language: 'Marathi + English',
    preview:
      '"Head injury severe aahe, right pupil dilated distoy, GCS 8 zala aahe. CT scan ani neurosurgeon standby theva!"',
    utterance:
      'Doctor, head injury severe aahe, right pupil dilated distoy, GCS 8 var aala aahe. Urgent CT scan ani neurosurgeon standby theva, 4 minutes madhe pochatoy!',
  },
];

// Symmetric acoustic bar weights for a balanced 24-bar clinical audio meter
const METER_WEIGHTS = [
  0.28, 0.36, 0.44, 0.56, 0.65, 0.74, 0.82, 0.9, 0.96, 1.0, 0.94, 0.88,
  0.88, 0.94, 1.0, 0.96, 0.9, 0.82, 0.74, 0.65, 0.56, 0.44, 0.36, 0.28,
];

type VoicePersonaId = 'Kore' | 'Zephyr' | 'Charon' | 'Fenrir' | 'Puck';

const VOICE_PERSONA_OPTIONS: Array<{ id: VoicePersonaId; label: string }> = [
  { id: 'Kore', label: 'Kore · Female' },
  { id: 'Zephyr', label: 'Zephyr · Female' },
  { id: 'Charon', label: 'Charon · Male' },
  { id: 'Fenrir', label: 'Fenrir · Male' },
  { id: 'Puck', label: 'Puck · Male' },
];

const VOICE_STORAGE_KEY = 'goldenhour_locked_voice';
// Hysteresis + echo-aware near-field lapel microphone gate tuned for Low-VAD cabin isolation:
// - Opens on close EMT speech (0.014) to reject distant cabin/patient voices, holds through soft word endings (0.008)
// - Raises threshold while AI audio plays + 400ms reverb tail (0.055) so speaker echo doesn't re-trigger the AI
// - Sends 160ms pre-roll on onset + 500ms clean digital silence tail so server Low-VAD (320ms) fires once cleanly
const NEAR_FIELD_OPEN_RMS = 0.014;
const NEAR_FIELD_HOLD_RMS = 0.008;
const AI_SPEAKING_BARGE_IN_RMS = 0.055;
const AI_ECHO_TAIL_SEC = 0.4;
const GATE_HANGOVER_MS = 380;
const PREROLL_CHUNKS = 8; // 8 x 20ms = 160ms pre-roll so first consonant is never clipped
const SILENCE_TAIL_CHUNKS = 25; // 25 x 20ms = 500ms zeroed PCM tail (> 320ms server Low-VAD)
const SILENCE_20MS_PCM16 = new ArrayBuffer(320 * 2); // 320 Int16 samples @ 16kHz = 20ms

// Off-main-thread AudioWorklet: resamples to 16kHz Int16 PCM and emits 20ms (320-sample) chunks
const PCM16_WORKLET_SOURCE = `
class Pcm16CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.chunkSamples = 320; // 20ms at 16kHz
    this.outBuf = new Int16Array(this.chunkSamples);
    this.outIdx = 0;
    this.sumSq = 0;
    this.srcPhase = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    const ch = input[0];
    const ratio = sampleRate / this.targetRate;

    if (Math.abs(ratio - 1) < 0.001) {
      for (let i = 0; i < ch.length; i++) {
        const s = ch[i];
        this.sumSq += s * s;
        const clamped = s < -1 ? -1 : s > 1 ? 1 : s;
        this.outBuf[this.outIdx++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
        if (this.outIdx >= this.chunkSamples) {
          this.flush();
        }
      }
    } else {
      let pos = this.srcPhase;
      while (pos < ch.length) {
        const lo = Math.floor(pos);
        const hi = lo + 1 < ch.length ? lo + 1 : lo;
        const frac = pos - lo;
        const s = ch[lo] * (1 - frac) + ch[hi] * frac;
        this.sumSq += s * s;
        const clamped = s < -1 ? -1 : s > 1 ? 1 : s;
        this.outBuf[this.outIdx++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
        if (this.outIdx >= this.chunkSamples) {
          this.flush();
        }
        pos += ratio;
      }
      this.srcPhase = pos - ch.length;
    }
    return true;
  }

  flush() {
    const rms = Math.sqrt(this.sumSq / this.chunkSamples);
    const payload = this.outBuf.buffer;
    this.port.postMessage({ pcm: payload, rms }, [payload]);
    this.outBuf = new Int16Array(this.chunkSamples);
    this.outIdx = 0;
    this.sumSq = 0;
  }
}
registerProcessor('pcm16-capture-processor', Pcm16CaptureProcessor);
`;

function loadSavedVoice(): VoicePersonaId {
  try {
    const saved = window.localStorage.getItem(VOICE_STORAGE_KEY) as VoicePersonaId | null;
    if (saved && VOICE_PERSONA_OPTIONS.some((v) => v.id === saved)) {
      return saved;
    }
  } catch {
    // Ignore storage errors in restricted iframes
  }
  return 'Kore';
}

function downsampleTo16kHz(samples: Float32Array, sourceRate: number): Float32Array {
  if (!sourceRate || sourceRate === 16000) return samples;
  const ratio = sourceRate / 16000;
  const targetLen = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(targetLen);
  for (let i = 0; i < targetLen; i++) {
    const srcIdx = i * ratio;
    const low = Math.floor(srcIdx);
    const high = Math.min(samples.length - 1, low + 1);
    const frac = srcIdx - low;
    out[i] = samples[low] * (1 - frac) + samples[high] * frac;
  }
  return out;
}

function float32ToPcm16Buffer(float32: Float32Array): ArrayBuffer {
  const int16 = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return int16.buffer;
}

function pcm16BufferToFloat32(buffer: ArrayBuffer): Float32Array {
  const byteLen = buffer.byteLength - (buffer.byteLength % 2);
  const int16 = new Int16Array(buffer, 0, byteLen / 2);
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    float32[i] = int16[i] / 32768.0;
  }
  return float32;
}

function base64Pcm16ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return pcm16BufferToFloat32(bytes.buffer);
}

function nowTimeStr(): string {
  return new Date().toLocaleTimeString('en-IN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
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

export const EmtRadioConsole: React.FC<EmtRadioConsoleProps> = ({
  fleet,
  activeTripId,
  onChangeTrip,
  onUnitUpdatedFromSocket,
  onConfirmHandover,
  onStartNewTrip,
}) => {
  const [linkStatus, setLinkStatus] = useState<'idle' | 'connecting' | 'live' | 'error'>('idle');
  const [micAvailable, setMicAvailable] = useState(true);
  const [isMutedOut, setIsMutedOut] = useState(false);
  const [selectedVoice, setSelectedVoice] = useState<VoicePersonaId>(() => loadSavedVoice());
  const [nearFieldGateOpen, setNearFieldGateOpen] = useState(false);
  const [inputLevel, setInputLevel] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [dspStatus, setDspStatus] = useState<DspStatus>({
    noiseSuppression: 'Enforced',
    echoCancellation: 'Enforced',
    autoGainControl: 'Enforced',
  });
  const [transcript, setTranscript] = useState<RadioTranscriptEntry[]>([
    {
      id: 'init-1',
      timestamp: nowTimeStr(),
      speaker: 'SYSTEM',
      text: 'Radio standby. Tap the hands-free microphone to connect Open Mic (Low-VAD + Near-Field Gate).',
    },
  ]);
  const [customUtterance, setCustomUtterance] = useState('');

  // Hospital arrival handover & next-trip state
  const [confirmingHandover, setConfirmingHandover] = useState(false);
  const [isHandingOver, setIsHandingOver] = useState(false);
  const [nextTripOrigin, setNextTripOrigin] = useState('Outer Ring Road Sector 7');
  const [nextTripComplaint, setNextTripComplaint] = useState('New Emergency Pickup — En Route');
  const [nextTripEta, setNextTripEta] = useState(12);
  const [isStartingTrip, setIsStartingTrip] = useState(false);

  // Mutable refs for audio callbacks (avoiding stale closures)
  const wsRef = useRef<WebSocket | null>(null);
  const connectPromiseRef = useRef<Promise<WebSocket | null> | null>(null);
  const isLiveRef = useRef(false);
  const isMutedOutRef = useRef(false);
  const gateOpenUntilRef = useRef(0);
  const gateWasOpenRef = useRef(false);
  const preRollRef = useRef<ArrayBuffer[]>([]);
  const silenceTailRemainingRef = useRef(0);
  const lastMeterUiUpdateRef = useRef(0);
  const muteMicUntilRef = useRef(0);
  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const silentGainRef = useRef<GainNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const nextPlayTimeRef = useRef(0);
  const turnAudioOriginCtxTimeRef = useRef<number | null>(null);
  const turnScheduledSecRef = useRef(0);
  const activeSourcesRef = useRef<
    Set<{
      source: AudioBufferSourceNode;
      gain: GainNode;
      startOffsetSec: number;
      endOffsetSec: number;
    }>
  >(new Set());
  const pendingOutputRef = useRef('');
  const activeCopilotEntryIdRef = useRef<string | null>(null);
  const pendingInputRef = useRef('');
  const inputFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    isMutedOutRef.current = isMutedOut;
  }, [isMutedOut]);

  const { activeTrips, completedTrips } = useMemo(() => {
    if (!fleet) return { activeTrips: [], completedTrips: [] };
    const all = Object.values(fleet.ambulances);
    return {
      activeTrips: all.filter((t) => t.status === 'ACTIVE'),
      completedTrips: all.filter((t) => t.status === 'COMPLETED'),
    };
  }, [fleet]);

  const currentTrip = useMemo(() => {
    if (!fleet) return null;
    return fleet.ambulances[activeTripId] ?? activeTrips[0] ?? completedTrips[0] ?? null;
  }, [fleet, activeTripId, activeTrips, completedTrips]);

  const isCompletedTrip = currentTrip?.status === 'COMPLETED';

  // Check if the same ambulance already has a newer active trip
  const activeTripForSameUnit = useMemo(() => {
    if (!currentTrip) return null;
    return activeTrips.find((t) => t.ambulanceId === currentTrip.ambulanceId) ?? null;
  }, [currentTrip, activeTrips]);

  const appendTranscript = useCallback(
    (speaker: RadioTranscriptEntry['speaker'], text: string, tag?: string) => {
      const clean = text.trim();
      if (!clean) return;
      setTranscript((prev) => [
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          timestamp: nowTimeStr(),
          speaker,
          text: clean,
          tag,
        },
        ...prev.slice(0, 29),
      ]);
    },
    []
  );

  const upsertActiveCopilotTranscript = useCallback((fullText: string) => {
    const clean = fullText.trim();
    if (!clean) {
      if (activeCopilotEntryIdRef.current) {
        const removeId = activeCopilotEntryIdRef.current;
        activeCopilotEntryIdRef.current = null;
        setTranscript((prev) => prev.filter((item) => item.id !== removeId));
      }
      return;
    }
    const existingId = activeCopilotEntryIdRef.current;
    if (existingId) {
      setTranscript((prev) =>
        prev.map((item) => (item.id === existingId ? { ...item, text: clean } : item))
      );
      return;
    }
    const newId = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    activeCopilotEntryIdRef.current = newId;
    setTranscript((prev) => [
      {
        id: newId,
        timestamp: nowTimeStr(),
        speaker: 'COPILOT',
        text: clean,
      },
      ...prev.slice(0, 29),
    ]);
  }, []);

  const stopAllPlayback = useCallback(() => {
    for (const entry of activeSourcesRef.current) {
      try {
        entry.source.stop();
        entry.gain.disconnect();
      } catch {
        // Already stopped
      }
    }
    activeSourcesRef.current.clear();
    turnAudioOriginCtxTimeRef.current = null;
    turnScheduledSecRef.current = 0;
    if (outputAudioCtxRef.current) {
      nextPlayTimeRef.current = outputAudioCtxRef.current.currentTime;
    }
  }, []);

  const trimPlaybackAt = useCallback((keepSeconds: number) => {
    const ctx = outputAudioCtxRef.current;
    const origin = turnAudioOriginCtxTimeRef.current;
    if (!ctx || origin === null) return;

    const now = ctx.currentTime;
    const cutoffCtxTime = origin + Math.max(0, keepSeconds);

    for (const entry of Array.from(activeSourcesRef.current)) {
      if (entry.startOffsetSec >= keepSeconds) {
        try {
          entry.source.stop();
          entry.gain.disconnect();
        } catch {
          // Already stopped
        }
        activeSourcesRef.current.delete(entry);
      } else if (entry.endOffsetSec > keepSeconds) {
        const fadeStart = Math.max(now, cutoffCtxTime);
        const fadeEnd = fadeStart + 0.018;
        try {
          entry.gain.gain.cancelScheduledValues(now);
          entry.gain.gain.setValueAtTime(entry.gain.gain.value, fadeStart);
          entry.gain.gain.linearRampToValueAtTime(0, fadeEnd);
          entry.source.stop(fadeEnd + 0.005);
        } catch {
          // Already stopped
        }
      }
    }

    nextPlayTimeRef.current = Math.min(nextPlayTimeRef.current, Math.max(now, cutoffCtxTime));
    turnScheduledSecRef.current = Math.min(turnScheduledSecRef.current, Math.max(0, keepSeconds));
  }, []);

  const playFloat32At24kHz = useCallback((float32: Float32Array) => {
    if (isMutedOutRef.current || float32.length === 0) return;
    if (!outputAudioCtxRef.current) {
      outputAudioCtxRef.current = new AudioContext({
        sampleRate: 24000,
        latencyHint: 'interactive',
      });
      nextPlayTimeRef.current = outputAudioCtxRef.current.currentTime;
    }
    const ctx = outputAudioCtxRef.current;
    if (ctx.state === 'suspended') {
      void ctx.resume();
    }

    const buffer = ctx.createBuffer(1, float32.length, 24000);
    buffer.getChannelData(0).set(float32);

    const source = ctx.createBufferSource();
    const gain = ctx.createGain();
    gain.gain.value = 1;
    source.buffer = buffer;
    source.connect(gain);
    gain.connect(ctx.destination);

    const now = ctx.currentTime;
    if (nextPlayTimeRef.current < now) {
      // Minimal 6ms lead-in buffer for near-instant first-syllable start without glitching
      nextPlayTimeRef.current = now + 0.006;
    }
    if (turnAudioOriginCtxTimeRef.current === null) {
      turnAudioOriginCtxTimeRef.current = nextPlayTimeRef.current;
      turnScheduledSecRef.current = 0;
    }

    const startOffsetSec = turnScheduledSecRef.current;
    const endOffsetSec = startOffsetSec + buffer.duration;
    source.start(nextPlayTimeRef.current);
    nextPlayTimeRef.current += buffer.duration;
    turnScheduledSecRef.current = endOffsetSec;

    const tracked = { source, gain, startOffsetSec, endOffsetSec };
    activeSourcesRef.current.add(tracked);
    source.onended = () => {
      activeSourcesRef.current.delete(tracked);
      try {
        gain.disconnect();
      } catch {
        // ignore
      }
    };
  }, []);

  const playPcm24kHzBuffer = useCallback(
    (pcmBuffer: ArrayBuffer) => {
      playFloat32At24kHz(pcm16BufferToFloat32(pcmBuffer));
    },
    [playFloat32At24kHz]
  );

  const playPcm24kHzBase64 = useCallback(
    (base64Audio: string) => {
      playFloat32At24kHz(base64Pcm16ToFloat32(base64Audio));
    },
    [playFloat32At24kHz]
  );

  const teardownRadio = useCallback(() => {
    isLiveRef.current = false;
    gateOpenUntilRef.current = 0;
    gateWasOpenRef.current = false;
    preRollRef.current = [];
    silenceTailRemainingRef.current = 0;
    pendingOutputRef.current = '';
    activeCopilotEntryIdRef.current = null;
    connectPromiseRef.current = null;
    setNearFieldGateOpen(false);
    setInputLevel(0);
    stopAllPlayback();

    if (inputFlushTimerRef.current) {
      clearTimeout(inputFlushTimerRef.current);
      inputFlushTimerRef.current = null;
    }
    if (workletNodeRef.current) {
      try {
        workletNodeRef.current.port.onmessage = null;
        workletNodeRef.current.disconnect();
      } catch {
        // ignore
      }
      workletNodeRef.current = null;
    }
    if (silentGainRef.current) {
      try {
        silentGainRef.current.disconnect();
      } catch {
        // ignore
      }
      silentGainRef.current = null;
    }
    if (processorRef.current) {
      try {
        processorRef.current.disconnect();
      } catch {
        // ignore
      }
      processorRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }
    if (inputAudioCtxRef.current) {
      void inputAudioCtxRef.current.close().catch(() => {});
      inputAudioCtxRef.current = null;
    }
    if (outputAudioCtxRef.current) {
      void outputAudioCtxRef.current.close().catch(() => {});
      outputAudioCtxRef.current = null;
    }
    if (wsRef.current) {
      if (
        wsRef.current.readyState === WebSocket.OPEN ||
        wsRef.current.readyState === WebSocket.CONNECTING
      ) {
        wsRef.current.close();
      }
      wsRef.current = null;
    }
    setLinkStatus('idle');
  }, [stopAllPlayback]);

  // Clean up on unmount
  useEffect(() => {
    return () => {
      teardownRadio();
    };
  }, [teardownRadio]);

  const startRadioLink = useCallback(
    async (tripOverride?: string, voiceOverride?: VoicePersonaId): Promise<WebSocket | null> => {
      if (connectPromiseRef.current && !tripOverride && !voiceOverride) {
        return connectPromiseRef.current;
      }
      if (
        wsRef.current &&
        wsRef.current.readyState === WebSocket.OPEN &&
        !tripOverride &&
        !voiceOverride
      ) {
        return wsRef.current;
      }

      const targetTripId = tripOverride || currentTrip?.tripId || activeTripId;
      const targetVoice = voiceOverride || selectedVoice;
      setErrorMessage(null);
      setLinkStatus('connecting');

      // Initialize interactive 24kHz playback AudioContext directly in user gesture
      if (!outputAudioCtxRef.current) {
        outputAudioCtxRef.current = new AudioContext({
          sampleRate: 24000,
          latencyHint: 'interactive',
        });
        nextPlayTimeRef.current = outputAudioCtxRef.current.currentTime;
      }
      if (outputAudioCtxRef.current.state === 'suspended') {
        await outputAudioCtxRef.current.resume();
      }

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(
        `${proto}//${window.location.host}/ws/emt?trip=${encodeURIComponent(
          targetTripId
        )}&voice=${encodeURIComponent(targetVoice)}`
      );
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      const flushPendingInput = () => {
        if (inputFlushTimerRef.current) {
          clearTimeout(inputFlushTimerRef.current);
          inputFlushTimerRef.current = null;
        }
        if (pendingInputRef.current.trim()) {
          appendTranscript('EMT', pendingInputRef.current);
          pendingInputRef.current = '';
        }
      };

      const flushPendingOutput = () => {
        if (pendingOutputRef.current.trim()) {
          upsertActiveCopilotTranscript(pendingOutputRef.current);
        }
        pendingOutputRef.current = '';
        activeCopilotEntryIdRef.current = null;
      };

      const handleCapturedPcmChunk = (pcmBuffer: ArrayBuffer, rms: number) => {
        if (!isLiveRef.current || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
          return;
        }
        const nowMs = Date.now();

        // Pause mic uplink briefly while a simulated text utterance is being dispatched
        if (nowMs < muteMicUntilRef.current) {
          if (nowMs - lastMeterUiUpdateRef.current >= 65) {
            lastMeterUiUpdateRef.current = nowMs;
            setInputLevel(0);
          }
          return;
        }

        // Echo-aware hysteresis gate: prevent AI speaker playback & room reverb from echoing
        // back into Gemini and triggering a duplicate reply, while keeping close EMT speech smooth.
        const outCtx = outputAudioCtxRef.current;
        const aiIsPlaying =
          !isMutedOutRef.current &&
          outCtx !== null &&
          (activeSourcesRef.current.size > 0 ||
            outCtx.currentTime < nextPlayTimeRef.current + AI_ECHO_TAIL_SEC);

        const openThreshold = aiIsPlaying ? AI_SPEAKING_BARGE_IN_RMS : NEAR_FIELD_OPEN_RMS;
        const holdThreshold = aiIsPlaying ? AI_SPEAKING_BARGE_IN_RMS : NEAR_FIELD_HOLD_RMS;
        const activeThreshold = gateWasOpenRef.current ? holdThreshold : openThreshold;

        if (rms >= activeThreshold) {
          gateOpenUntilRef.current = nowMs + GATE_HANGOVER_MS;
          silenceTailRemainingRef.current = 0;
        }
        const gateIsOpen = nowMs <= gateOpenUntilRef.current;

        // Only update React gate state on transitions, and throttle meter to ~15fps
        if (gateIsOpen !== gateWasOpenRef.current) {
          if (gateIsOpen) {
            // Notify server of a new user speech onset and flush 160ms pre-roll immediately
            wsRef.current.send(JSON.stringify({ type: 'USER_SPEECH_START' }));
            for (const prior of preRollRef.current) {
              wsRef.current.send(prior);
            }
            preRollRef.current = [];
          } else {
            // Speech ended: emit 500ms clean zeroed PCM tail so server Low-VAD (320ms) fires once cleanly
            silenceTailRemainingRef.current = SILENCE_TAIL_CHUNKS;
          }
          gateWasOpenRef.current = gateIsOpen;
          setNearFieldGateOpen(gateIsOpen);
        }

        if (nowMs - lastMeterUiUpdateRef.current >= 65) {
          lastMeterUiUpdateRef.current = nowMs;
          setInputLevel(gateIsOpen ? Math.min(100, Math.round(rms * 450)) : 4);
        }

        if (gateIsOpen) {
          wsRef.current.send(pcmBuffer);
        } else if (silenceTailRemainingRef.current > 0) {
          silenceTailRemainingRef.current -= 1;
          wsRef.current.send(SILENCE_20MS_PCM16);
        } else {
          preRollRef.current.push(pcmBuffer);
          if (preRollRef.current.length > PREROLL_CHUNKS) {
            preRollRef.current.shift();
          }
        }
      };

      const promise = new Promise<WebSocket | null>((resolve) => {
        ws.onopen = async () => {
          isLiveRef.current = true;

          try {
            const stream = await navigator.mediaDevices
              .getUserMedia({
                audio: {
                  channelCount: { ideal: 1 },
                  sampleRate: { ideal: 16000 },
                  noiseSuppression: { exact: true },
                  echoCancellation: { exact: true },
                  autoGainControl: { exact: true },
                },
              })
              .catch(() =>
                navigator.mediaDevices.getUserMedia({
                  audio: {
                    channelCount: 1,
                    sampleRate: 16000,
                    noiseSuppression: true,
                    echoCancellation: true,
                    autoGainControl: true,
                  },
                })
              );

            // Abort mic graph setup if the user disconnected while getUserMedia was pending
            if (!isLiveRef.current || wsRef.current !== ws) {
              stream.getTracks().forEach((t) => t.stop());
              connectPromiseRef.current = null;
              resolve(null);
              return;
            }

            mediaStreamRef.current = stream;
            setMicAvailable(true);

            const track = stream.getAudioTracks()[0];
            if (track && track.getSettings) {
              const s = track.getSettings();
              setDspStatus({
                noiseSuppression: s.noiseSuppression !== false ? 'Active' : 'Driver',
                echoCancellation: s.echoCancellation !== false ? 'Active' : 'Driver',
                autoGainControl: s.autoGainControl !== false ? 'Active' : 'Driver',
              });
            }

            const inputCtx = new AudioContext({
              sampleRate: 16000,
              latencyHint: 'interactive',
            });
            inputAudioCtxRef.current = inputCtx;
            if (inputCtx.state === 'suspended') {
              await inputCtx.resume();
            }
            const source = inputCtx.createMediaStreamSource(stream);

            // Prefer off-main-thread AudioWorklet (20ms PCM16 chunks); fall back to 512-sample ScriptProcessor
            let workletStarted = false;
            if (inputCtx.audioWorklet) {
              try {
                const workletBlob = new Blob([PCM16_WORKLET_SOURCE], {
                  type: 'application/javascript',
                });
                const workletUrl = URL.createObjectURL(workletBlob);
                try {
                  await inputCtx.audioWorklet.addModule(workletUrl);
                } finally {
                  URL.revokeObjectURL(workletUrl);
                }

                const workletNode = new AudioWorkletNode(inputCtx, 'pcm16-capture-processor');
                workletNodeRef.current = workletNode;
                workletNode.port.onmessage = (ev: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
                  if (ev.data?.pcm) {
                    handleCapturedPcmChunk(ev.data.pcm, ev.data.rms ?? 0);
                  }
                };
                // Connect through a zero-gain sink to destination so Chrome/Safari never
                // garbage-collect or suspend the AudioWorklet graph mid-call
                const silentGain = inputCtx.createGain();
                silentGain.gain.value = 0;
                silentGainRef.current = silentGain;
                source.connect(workletNode);
                workletNode.connect(silentGain);
                silentGain.connect(inputCtx.destination);
                workletStarted = true;
              } catch (workletErr) {
                console.warn('[EMT Radio] AudioWorklet fallback to ScriptProcessor:', workletErr);
              }
            }

            if (!workletStarted) {
              const actualSampleRate = inputCtx.sampleRate || 16000;
              const processor = inputCtx.createScriptProcessor(512, 1, 1);
              processorRef.current = processor;
              processor.onaudioprocess = (event) => {
                const rawChannelData = event.inputBuffer.getChannelData(0);
                let sumSq = 0;
                for (let i = 0; i < rawChannelData.length; i++) {
                  sumSq += rawChannelData[i] * rawChannelData[i];
                }
                const rms = Math.sqrt(sumSq / rawChannelData.length);
                const pcm16k = downsampleTo16kHz(rawChannelData, actualSampleRate);
                handleCapturedPcmChunk(float32ToPcm16Buffer(pcm16k), rms);
              };
              const silentGain = inputCtx.createGain();
              silentGain.gain.value = 0;
              silentGainRef.current = silentGain;
              source.connect(processor);
              processor.connect(silentGain);
              silentGain.connect(inputCtx.destination);
            }
          } catch (err) {
            console.warn('[EMT Radio] Microphone unavailable, simulator mode active:', err);
            setMicAvailable(false);
            appendTranscript(
              'SYSTEM',
              'Microphone access unavailable — radio link active in simulator transmission mode.'
            );
          }

          connectPromiseRef.current = null;
          resolve(ws);
        };

        ws.onmessage = (event) => {
          // Fast path: raw binary 24kHz PCM audio frames (zero JSON/Base64 decoding overhead)
          if (event.data instanceof ArrayBuffer) {
            flushPendingInput();
            playPcm24kHzBuffer(event.data);
            return;
          }
          try {
            const msg = JSON.parse(event.data as string) as Record<string, unknown>;
            if (msg.type === 'LIVE_READY') {
              setLinkStatus('live');
              const voiceLabel =
                VOICE_PERSONA_OPTIONS.find((v) => v.id === targetVoice)?.label ?? targetVoice;
              appendTranscript(
                'SYSTEM',
                `Connected ultra-low-latency Open Mic radio for ${currentTrip?.ambulanceId || targetTripId} (Voice: ${voiceLabel}).`
              );
            } else if (msg.type === 'AUDIO_CHUNK' && typeof msg.audio === 'string') {
              flushPendingInput();
              playPcm24kHzBase64(msg.audio);
            } else if (msg.type === 'INTERRUPTED') {
              stopAllPlayback();
              flushPendingInput();
              flushPendingOutput();
            } else if (msg.type === 'INPUT_TRANSCRIPT' && typeof msg.text === 'string') {
              pendingInputRef.current += msg.text;
              if (inputFlushTimerRef.current) {
                clearTimeout(inputFlushTimerRef.current);
              }
              if (/[.?!]\s*$/.test(pendingInputRef.current) || pendingInputRef.current.length > 120) {
                flushPendingInput();
              } else {
                inputFlushTimerRef.current = setTimeout(() => {
                  flushPendingInput();
                }, 650);
              }
            } else if (msg.type === 'OUTPUT_TRANSCRIPT' && typeof msg.text === 'string') {
              flushPendingInput();
              pendingOutputRef.current += msg.text;
              upsertActiveCopilotTranscript(pendingOutputRef.current);
            } else if (msg.type === 'TRIM_AUDIO_AT') {
              const keepSec = typeof msg.keepSeconds === 'number' ? msg.keepSeconds : 0;
              trimPlaybackAt(keepSec);
              if (typeof msg.cleanTranscript === 'string') {
                pendingOutputRef.current = msg.cleanTranscript;
                upsertActiveCopilotTranscript(msg.cleanTranscript);
              }
            } else if (msg.type === 'TURN_COMPLETE') {
              flushPendingInput();
              flushPendingOutput();
              turnAudioOriginCtxTimeRef.current = null;
              turnScheduledSecRef.current = 0;
            } else if (msg.type === 'UNIT_STATE_UPDATE' && msg.data) {
              onUnitUpdatedFromSocket(msg.data as AmbulanceEncounter);
            } else if (msg.type === 'LIVE_ERROR' && typeof msg.error === 'string') {
              setErrorMessage(msg.error);
              setLinkStatus('error');
            }
          } catch {
            // ignore non-json
          }
        };

        ws.onerror = () => {
          connectPromiseRef.current = null;
          setErrorMessage('WebSocket connection error while linking to Gemini Live server.');
          setLinkStatus('error');
          resolve(null);
        };

        ws.onclose = () => {
          connectPromiseRef.current = null;
          flushPendingInput();
          flushPendingOutput();
          if (wsRef.current === ws && isLiveRef.current) {
            teardownRadio();
          }
        };
      });

      connectPromiseRef.current = promise;
      return promise;
    },
    [
      activeTripId,
      currentTrip?.ambulanceId,
      currentTrip?.tripId,
      selectedVoice,
      appendTranscript,
      upsertActiveCopilotTranscript,
      onUnitUpdatedFromSocket,
      playPcm24kHzBuffer,
      playPcm24kHzBase64,
      stopAllPlayback,
      trimPlaybackAt,
      teardownRadio,
    ]
  );

  const toggleHandsFreeRadio = async () => {
    if (isCompletedTrip) return;
    if (linkStatus === 'live' || linkStatus === 'connecting') {
      teardownRadio();
      appendTranscript('SYSTEM', 'Radio link disconnected.');
    } else {
      await startRadioLink();
    }
  };

  const handleChangeVoice = (newVoice: VoicePersonaId) => {
    setSelectedVoice(newVoice);
    try {
      window.localStorage.setItem(VOICE_STORAGE_KEY, newVoice);
    } catch {
      // Ignore storage errors
    }
    const label = VOICE_PERSONA_OPTIONS.find((v) => v.id === newVoice)?.label ?? newVoice;
    if (linkStatus === 'live' && currentTrip?.status === 'ACTIVE') {
      teardownRadio();
      appendTranscript('SYSTEM', `Re-locking AI radio voice persona to ${label}...`);
      setTimeout(() => {
        void startRadioLink(currentTrip.tripId, newVoice);
      }, 220);
    } else {
      appendTranscript('SYSTEM', `AI radio voice persona locked to ${label}.`);
    }
  };

  const handleSwitchTrip = (newTripId: string) => {
    setConfirmingHandover(false);
    const wasLive = linkStatus === 'live';
    if (wasLive) {
      teardownRadio();
    }
    onChangeTrip(newTripId);
    const nextTrip = fleet?.ambulances[newTripId];
    appendTranscript(
      'SYSTEM',
      `Switched active radio transceiver to ${nextTrip ? `${nextTrip.ambulanceId} (Trip #${nextTrip.tripNumber} · ${nextTrip.patientId})` : newTripId}.`
    );
    if (wasLive && nextTrip?.status === 'ACTIVE') {
      setTimeout(() => {
        void startRadioLink(newTripId);
      }, 250);
    }
  };

  const sendUtterance = async (text: string, label?: string) => {
    if (isCompletedTrip) return;
    const trimmed = text.trim();
    if (!trimmed) return;

    let socket = wsRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      socket = await startRadioLink();
      if (!socket) return;
    }

    if (socket.readyState === WebSocket.OPEN) {
      muteMicUntilRef.current = Date.now() + 950;
      appendTranscript('EMT', trimmed, label);
      socket.send(JSON.stringify({ type: 'SIMULATE_UTTERANCE', text: trimmed }));
    }
  };

  const handleCustomSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customUtterance.trim() || isCompletedTrip) return;
    const text = customUtterance;
    setCustomUtterance('');
    await sendUtterance(text, 'Manual');
  };

  const handleExecuteHandover = async () => {
    if (!currentTrip || currentTrip.status === 'COMPLETED' || isHandingOver) return;
    setIsHandingOver(true);
    setErrorMessage(null);
    try {
      teardownRadio();
      const completed = await onConfirmHandover(currentTrip.tripId);
      setConfirmingHandover(false);
      appendTranscript(
        'SYSTEM',
        `Arrival & handover confirmed for ${completed.ambulanceId} (Trip #${completed.tripNumber}, Temp ID ${completed.patientId}). Card moved to Completed Trips in ER Command.`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to confirm handover.');
    } finally {
      setIsHandingOver(false);
    }
  };

  const handleStartNextTripForUnit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentTrip || isStartingTrip) return;
    setIsStartingTrip(true);
    setErrorMessage(null);
    try {
      const created = await onStartNewTrip({
        ambulanceId: currentTrip.ambulanceId,
        originLocation: nextTripOrigin.trim() || 'Active Highway Dispatch Sector',
        chiefComplaint: nextTripComplaint.trim() || 'Incoming Emergency Unit',
        etaMinutes: Math.max(1, Math.min(180, Number(nextTripEta) || 12)),
      });
      appendTranscript(
        'SYSTEM',
        `Started Trip #${created.tripNumber} for ${created.ambulanceId} with new Temporary Patient ID ${created.patientId}.`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to start new trip.');
    } finally {
      setIsStartingTrip(false);
    }
  };

  const v = currentTrip?.vitals;
  const bpAbnormal =
    v && v.bpSystolic !== null && (v.bpSystolic < 90 || v.bpSystolic > 180);
  const hrAbnormal =
    v && v.heartRate !== null && (v.heartRate > 120 || v.heartRate < 50);
  const spo2Abnormal = v && v.spo2 !== null && v.spo2 < 92;
  const rrAbnormal =
    v && v.respRate !== null && (v.respRate > 28 || v.respRate < 10);
  const gcsCritical = v && v.gcs !== null && v.gcs <= 10;
  const gcsWarn = v && v.gcs !== null && v.gcs > 10 && v.gcs <= 13;

  return (
    <main className="max-w-[1640px] mx-auto px-6 py-6 space-y-6">
      {/* WORKSPACE HEADER: TRIP SWITCHER, HANDOVER CONFIRMATION & ER MONITOR LINK */}
      <section className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 pb-5 border-b border-slate-200/90">
        <div className="space-y-1.5">
          <h1 className="text-[22px] font-bold tracking-tight text-slate-950 leading-tight">
            EMT Hands-Free Radio Console
          </h1>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-slate-500">
            {currentTrip ? (
              <>
                <span className="font-mono font-semibold text-slate-900">
                  {currentTrip.ambulanceId}
                </span>
                <span className="text-slate-300" aria-hidden="true">
                  ·
                </span>
                <span className="font-medium text-slate-700">Trip #{currentTrip.tripNumber}</span>
                <span className="text-slate-300" aria-hidden="true">
                  ·
                </span>
                <span className="font-mono font-semibold text-slate-800">
                  Temp ID: {currentTrip.patientId}
                </span>
                <span className="text-slate-300" aria-hidden="true">
                  ·
                </span>
                <span>Apollo Trauma &amp; Emergency Center</span>
              </>
            ) : (
              <span>Audio-only Bluetooth headset mode · Apollo Trauma &amp; Emergency Center</span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <label
              htmlFor="unitSelect"
              className="text-xs font-medium text-slate-500 whitespace-nowrap"
            >
              Active Trip
            </label>
            <select
              id="unitSelect"
              value={currentTrip?.tripId || activeTripId}
              onChange={(e) => handleSwitchTrip(e.target.value)}
              className="h-9 bg-white border border-slate-200/90 hover:border-slate-300 text-xs font-mono font-semibold text-slate-950 rounded-lg px-3 shadow-[0_1px_2px_rgba(15,23,42,0.03)] focus:outline-none focus:border-slate-900 cursor-pointer max-w-[360px]"
            >
              {activeTrips.length > 0 && (
                <optgroup label="Active Trips">
                  {activeTrips.map((t) => (
                    <option key={t.tripId} value={t.tripId}>
                      {t.ambulanceId} (Trip #{t.tripNumber} · {t.patientId}) — {t.chiefComplaint}
                    </option>
                  ))}
                </optgroup>
              )}
              {completedTrips.length > 0 && (
                <optgroup label="Completed Trips">
                  {completedTrips.map((t) => (
                    <option key={t.tripId} value={t.tripId}>
                      [Handed Over] {t.ambulanceId} (Trip #{t.tripNumber} · {t.patientId})
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </div>

          {currentTrip && !isCompletedTrip && (
            <button
              type="button"
              onClick={() => setConfirmingHandover(true)}
              className="inline-flex items-center gap-1.5 h-9 px-3.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg shadow-[0_1px_2px_rgba(15,23,42,0.08)] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              Confirm Arrival &amp; Handover
            </button>
          )}

          <a
            href="/er"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 h-9 px-3.5 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 hover:border-slate-300 border border-slate-200/90 rounded-lg shadow-[0_1px_2px_rgba(15,23,42,0.03)] transition-colors whitespace-nowrap shrink-0"
          >
            Open ER Monitor Tab
            <ExternalLink className="w-3.5 h-3.5 text-slate-400" />
          </a>
        </div>
      </section>

      {/* INLINE ARRIVAL & PATIENT HANDOVER CONFIRMATION BAR */}
      {confirmingHandover && currentTrip && !isCompletedTrip && (
        <div
          role="region"
          aria-label="Confirm hospital arrival and handover"
          className="bg-white border border-emerald-300 rounded-xl px-5 py-4 shadow-[0_4px_16px_rgba(5,150,105,0.08)] flex flex-col sm:flex-row sm:items-center justify-between gap-4"
        >
          <div className="space-y-0.5">
            <div className="text-sm font-bold text-slate-950">
              Confirm Hospital Arrival &amp; Patient Handover
            </div>
            <p className="text-xs text-slate-600">
              Mark <strong className="font-mono text-slate-900">{currentTrip.ambulanceId}</strong>{' '}
              (Trip #{currentTrip.tripNumber} · Temp Patient ID{' '}
              <strong className="font-mono text-slate-900">{currentTrip.patientId}</strong>) as
              arrived at Apollo Trauma ER? This moves the card to Completed Trips and closes the
              live voice link.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setConfirmingHandover(false)}
              disabled={isHandingOver}
              className="h-9 px-3.5 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-200 rounded-lg transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void handleExecuteHandover()}
              disabled={isHandingOver}
              className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors cursor-pointer disabled:opacity-60"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              {isHandingOver ? 'Confirming Handover...' : 'Confirm Handover to ER'}
            </button>
          </div>
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 flex items-start gap-3 text-xs text-red-900"
        >
          <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
          <div>
            <span className="font-semibold text-red-700">Gemini Live API notice: </span>
            {errorMessage}
          </div>
        </div>
      )}

      {/* MAIN TWO-COLUMN CLINICAL RADIO LAYOUT */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* LEFT COLUMN (7 Cols): HANDS-FREE RADIO TRANSCEIVER (OR HANDOVER / NEW TRIP) + LIVE TRANSCRIPT */}
        <div className="lg:col-span-7 space-y-6">
          {isCompletedTrip && currentTrip ? (
            /* HANDOVER CONFIRMED & START NEXT TRIP SURFACE */
            <section className="bg-white border border-slate-200/90 rounded-xl shadow-[0_1px_2px_rgba(15,23,42,0.03)] overflow-hidden">
              <div className="h-[3px] w-full bg-emerald-600" />
              <div className="p-6 space-y-5">
                <div className="flex items-start justify-between gap-4 pb-4 border-b border-slate-100">
                  <div className="space-y-1">
                    <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700">
                      <CheckCircle2 className="w-4 h-4" />
                      Arrival &amp; Patient Handover Confirmed · {currentTrip.completedAt}
                    </div>
                    <h2 className="text-lg font-bold tracking-tight text-slate-950">
                      {currentTrip.ambulanceId} — Trip #{currentTrip.tripNumber} Completed
                    </h2>
                    <p className="text-xs text-slate-600">
                      Temporary Patient{' '}
                      <span className="font-mono font-semibold text-slate-900">
                        {currentTrip.patientId}
                      </span>{' '}
                      has been archived under Completed Trips in ER Command.
                    </p>
                  </div>
                </div>

                {activeTripForSameUnit ? (
                  <div className="bg-slate-50 border border-slate-200/80 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
                    <div className="text-xs text-slate-700">
                      <span className="font-mono font-semibold text-slate-950">
                        {activeTripForSameUnit.ambulanceId}
                      </span>{' '}
                      is already en route on{' '}
                      <strong>Trip #{activeTripForSameUnit.tripNumber}</strong> (Temp ID{' '}
                      <span className="font-mono">{activeTripForSameUnit.patientId}</span>).
                    </div>
                    <button
                      type="button"
                      onClick={() => handleSwitchTrip(activeTripForSameUnit.tripId)}
                      className="h-9 px-4 text-xs font-semibold text-white bg-slate-950 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                    >
                      Switch to Active Trip #{activeTripForSameUnit.tripNumber}
                    </button>
                  </div>
                ) : (
                  <form onSubmit={handleStartNextTripForUnit} className="space-y-4">
                    <div>
                      <h3 className="text-sm font-bold text-slate-950">
                        Start Next Trip for {currentTrip.ambulanceId} (Trip #
                        {currentTrip.tripNumber + 1})
                      </h3>
                      <p className="text-xs text-slate-500 mt-0.5">
                        A brand-new Temporary Patient ID will be assigned automatically while
                        preserving Trip #{currentTrip.tripNumber} in Completed Trips.
                      </p>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                      <div className="sm:col-span-5">
                        <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1.5">
                          Pickup Origin / Sector
                        </label>
                        <input
                          type="text"
                          value={nextTripOrigin}
                          onChange={(e) => setNextTripOrigin(e.target.value)}
                          className="w-full h-10 px-3 text-xs bg-slate-50/70 border border-slate-200 rounded-lg text-slate-950 focus:bg-white focus:outline-none focus:border-slate-900"
                          required
                        />
                      </div>
                      <div className="sm:col-span-5">
                        <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1.5">
                          Initial Dispatch Note
                        </label>
                        <input
                          type="text"
                          value={nextTripComplaint}
                          onChange={(e) => setNextTripComplaint(e.target.value)}
                          className="w-full h-10 px-3 text-xs bg-slate-50/70 border border-slate-200 rounded-lg text-slate-950 focus:bg-white focus:outline-none focus:border-slate-900"
                          required
                        />
                      </div>
                      <div className="sm:col-span-2">
                        <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1.5">
                          ETA (m)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={180}
                          value={nextTripEta}
                          onChange={(e) => setNextTripEta(Number(e.target.value))}
                          className="w-full h-10 px-3 text-xs font-mono tabular-nums bg-slate-50/70 border border-slate-200 rounded-lg text-slate-950 focus:bg-white focus:outline-none focus:border-slate-900"
                          required
                        />
                      </div>
                    </div>

                    <button
                      type="submit"
                      disabled={isStartingTrip}
                      className="inline-flex items-center gap-2 h-10 px-5 text-xs font-semibold text-white bg-slate-950 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer disabled:opacity-60"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      {isStartingTrip
                        ? 'Assigning New Temporary Patient ID...'
                        : `Start Trip #${currentTrip.tripNumber + 1} (New Patient)`}
                    </button>
                  </form>
                )}
              </div>
            </section>
          ) : (
            /* ACTIVE HANDS-FREE RADIO CONTROL SURFACE */
            <section className="bg-white border border-slate-200/90 rounded-xl shadow-[0_1px_2px_rgba(15,23,42,0.03)] p-6 space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-slate-100">
                <div>
                  <div className="text-xs font-mono font-semibold text-slate-500">
                    {currentTrip?.ambulanceId || activeTripId}
                    {currentTrip
                      ? ` · Trip #${currentTrip.tripNumber} · ${currentTrip.patientId}`
                      : ''}
                  </div>
                  <h2 className="text-base font-bold tracking-tight text-slate-950 mt-0.5">
                    Bidirectional Audio-to-Audio Triage Link
                  </h2>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <label htmlFor="voicePersonaSelect" className="sr-only">
                    AI Voice Persona
                  </label>
                  <select
                    id="voicePersonaSelect"
                    value={selectedVoice}
                    onChange={(e) => handleChangeVoice(e.target.value as VoicePersonaId)}
                    title="Locked Gemini Live Voice Persona"
                    className="h-8 bg-white border border-slate-200 hover:border-slate-300 text-xs font-medium text-slate-700 rounded-lg px-2.5 focus:outline-none focus:border-slate-900 cursor-pointer"
                  >
                    {VOICE_PERSONA_OPTIONS.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        Voice: {opt.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => setIsMutedOut((m) => !m)}
                    className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-200 rounded-lg transition-colors cursor-pointer"
                  >
                    {isMutedOut ? (
                      <>
                        <VolumeX className="w-3.5 h-3.5 text-red-600" />
                        Speaker Muted
                      </>
                    ) : (
                      <>
                        <Volume2 className="w-3.5 h-3.5 text-emerald-600" />
                        24kHz Audio On
                      </>
                    )}
                  </button>
                </div>
              </div>

              {/* Central Hands-Free Mic Toggle & 24-Bar Precision Acoustic Meter */}
              <div className="py-4 flex flex-col items-center text-center">
                <button
                  type="button"
                  onClick={toggleHandsFreeRadio}
                  aria-label={
                    linkStatus === 'live' ? 'Disconnect radio link' : 'Connect radio link'
                  }
                  className={`w-28 h-28 rounded-full flex items-center justify-center transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-red-600/25 ${
                    linkStatus === 'live'
                      ? 'bg-red-600 hover:bg-red-700 text-white shadow-[0_10px_30px_rgba(220,38,38,0.28)] mic-ring-active'
                      : linkStatus === 'connecting'
                      ? 'bg-amber-600 text-white shadow-sm'
                      : 'bg-slate-950 hover:bg-slate-800 text-white shadow-[0_6px_20px_rgba(15,23,42,0.16)]'
                  }`}
                >
                  {linkStatus === 'live' ? (
                    <Mic className="w-10 h-10" />
                  ) : (
                    <MicOff className="w-10 h-10" />
                  )}
                </button>

                <div className="mt-5 space-y-1.5">
                  <p
                    className={`text-sm font-bold tracking-tight ${
                      linkStatus === 'live'
                        ? 'text-red-600'
                        : linkStatus === 'connecting'
                        ? 'text-amber-700'
                        : 'text-slate-950'
                    }`}
                  >
                    {linkStatus === 'live'
                      ? !micAvailable
                        ? 'Live Radio Connected (Simulator Mode)'
                        : 'Open Mic Active (Low-VAD + Near-Field Gate)'
                      : linkStatus === 'connecting'
                      ? 'Connecting to Gemini Live API...'
                      : 'Tap Once to Start Hands-Free Ambulance Radio'}
                  </p>
                  <p className="text-xs text-slate-500 max-w-md leading-relaxed">
                    Low-latency 20ms binary audio streaming with Low-VAD, near-field cabin noise
                    gate, and Proactive Audio side-conversation filtering.
                  </p>
                </div>

                {/* 24-Bar Real-Time Clinical Acoustic Visualizer */}
                <div
                  aria-hidden="true"
                  className="mt-5 h-8 flex items-center justify-center gap-1"
                >
                  {METER_WEIGHTS.map((weight, idx) => {
                    const isTransmitting = linkStatus === 'live';
                    const activePct = isTransmitting
                      ? Math.max(12, Math.min(100, Math.round(inputLevel * weight * 1.15)))
                      : 12;
                    const isHot = isTransmitting && inputLevel * weight > 22;
                    return (
                      <span
                        key={idx}
                        className={`w-1 rounded-full transition-[height,background-color] duration-75 ${
                          isHot
                            ? 'bg-red-600'
                            : isTransmitting
                            ? 'bg-slate-400'
                            : 'bg-slate-200'
                        }`}
                        style={{ height: `${activePct}%` }}
                      />
                    );
                  })}
                </div>
              </div>

              {/* Clean Unboxed WebRTC DSP & Cabin Gate Telemetry Line */}
              <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 font-mono">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                  <span>
                    NoiseSuppression:{' '}
                    <strong className="text-slate-900 font-semibold">
                      {dspStatus.noiseSuppression}
                    </strong>
                  </span>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <span>
                    EchoCancel:{' '}
                    <strong className="text-slate-900 font-semibold">
                      {dspStatus.echoCancellation}
                    </strong>
                  </span>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <span>
                    MicGate:{' '}
                    <strong className="text-slate-900 font-semibold">
                      {linkStatus !== 'live'
                        ? 'Standby'
                        : nearFieldGateOpen
                        ? 'Near-Field'
                        : 'Distant Blocked'}
                    </strong>
                  </span>
                </div>
                <span className="text-slate-700 font-medium">
                  Open Mic · 20ms Binary PCM · Low-VAD
                </span>
              </div>
            </section>
          )}

          {/* Live Tactical Radio Transcript + Manual Utterance Box */}
          <section className="bg-white border border-slate-200/90 rounded-xl shadow-[0_1px_2px_rgba(15,23,42,0.03)] flex flex-col">
            <div className="px-5 py-3.5 border-b border-slate-200/80 flex items-center justify-between">
              <h2 className="text-sm font-bold tracking-tight text-slate-950">
                Live Radio Transcript
              </h2>
              <span className="text-xs text-slate-500">&lt;12-word mirrored radio cadence</span>
            </div>

            <div className="h-[260px] overflow-y-auto divide-y divide-slate-100">
              {transcript.map((entry) => (
                <div
                  key={entry.id}
                  className="px-5 py-3 grid grid-cols-[64px_1fr] gap-3 items-start text-xs"
                >
                  <div className="font-mono tabular-nums text-[11px] text-slate-400 pt-0.5">
                    {entry.timestamp}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-[11px] mb-0.5">
                      <span
                        className={`font-semibold ${
                          entry.speaker === 'COPILOT'
                            ? 'text-slate-950'
                            : entry.speaker === 'EMT'
                            ? 'text-red-600'
                            : 'text-slate-500'
                        }`}
                      >
                        {entry.speaker === 'COPILOT'
                          ? 'GoldenHour Radio'
                          : entry.speaker === 'EMT'
                          ? 'EMT Voice'
                          : 'System'}
                      </span>
                      {entry.tag && (
                        <>
                          <span className="text-slate-300" aria-hidden="true">
                            ·
                          </span>
                          <span className="text-slate-500">{entry.tag}</span>
                        </>
                      )}
                    </div>
                    <p className="text-[13px] text-slate-700 leading-relaxed">{entry.text}</p>
                  </div>
                </div>
              ))}
            </div>

            <form
              onSubmit={handleCustomSubmit}
              className="p-3 border-t border-slate-200/80 bg-slate-50/50 rounded-b-xl flex items-center gap-2"
            >
              <input
                type="text"
                value={customUtterance}
                onChange={(e) => setCustomUtterance(e.target.value)}
                disabled={isCompletedTrip}
                placeholder={
                  isCompletedTrip
                    ? 'Trip completed — start a new trip above to resume radio transmissions'
                    : 'Type a custom Hinglish / Tenglish / Tamil / Kannada EMT report to test...'
                }
                className="flex-1 h-10 px-3.5 text-xs bg-white border border-slate-200 rounded-lg text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-slate-900 transition-colors disabled:bg-slate-100 disabled:text-slate-400"
              />
              <button
                type="submit"
                disabled={isCompletedTrip}
                className="inline-flex items-center gap-1.5 h-10 px-4 text-xs font-semibold text-white bg-slate-950 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Send className="w-3.5 h-3.5" />
                Transmit
              </button>
            </form>
          </section>
        </div>

        {/* RIGHT COLUMN (5 Cols): TRANSMITTED ER SNAPSHOT + MULTILINGUAL SIMULATORS */}
        <div className="lg:col-span-5 space-y-6">
          {/* Transmitted ER Telemetry Snapshot */}
          <section className="bg-white border border-slate-200/90 rounded-xl shadow-[0_1px_2px_rgba(15,23,42,0.03)] overflow-hidden">
            {currentTrip && (
              <div
                className={`h-[3px] w-full ${triageTopBarColor(
                  currentTrip.triageLevel,
                  isCompletedTrip
                )}`}
              />
            )}

            <div className="p-5 space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
                    {isCompletedTrip
                      ? 'Handed Over to Hospital ER'
                      : 'Live Synced to Hospital ER Screen'}
                  </div>
                  <h2 className="text-sm font-bold tracking-tight text-slate-950 mt-0.5">
                    {currentTrip?.ambulanceId ?? activeTripId} · Trip #{currentTrip?.tripNumber ?? 1}
                  </h2>
                  {currentTrip && (
                    <div className="text-xs font-mono text-slate-600 mt-0.5">
                      Temp Patient ID:{' '}
                      <span className="font-semibold text-slate-900">{currentTrip.patientId}</span>
                    </div>
                  )}
                </div>
                {currentTrip && (
                  <div className="text-right font-mono tabular-nums shrink-0">
                    <span
                      className={`text-xs font-bold block ${
                        isCompletedTrip
                          ? 'text-emerald-700'
                          : currentTrip.triageLevel === 'RED'
                          ? 'text-red-600'
                          : currentTrip.triageLevel === 'YELLOW'
                          ? 'text-amber-700'
                          : 'text-emerald-700'
                      }`}
                    >
                      {isCompletedTrip ? 'HANDED OVER' : currentTrip.triageLevel}
                    </span>
                    <span className="text-xs text-slate-500">
                      {isCompletedTrip
                        ? currentTrip.completedAt
                        : `ETA ${currentTrip.etaMinutes}m`}
                    </span>
                  </div>
                )}
              </div>

              {currentTrip && (
                <>
                  <p className="text-[13px] text-slate-600 leading-relaxed">
                    {currentTrip.patientSummary}
                  </p>

                  <div className="grid grid-cols-5 divide-x divide-slate-200/80 border-y border-slate-100 py-2.5 text-center font-mono tabular-nums">
                    <div>
                      <div className="text-[10px] font-sans font-medium uppercase tracking-wider text-slate-400">
                        BP
                      </div>
                      <div
                        className={`text-[13px] font-semibold mt-0.5 ${
                          !isCompletedTrip && bpAbnormal ? 'text-red-600' : 'text-slate-950'
                        }`}
                      >
                        {currentTrip.vitals.bpSystolic ?? '--'}/
                        {currentTrip.vitals.bpDiastolic ?? '--'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] font-sans font-medium uppercase tracking-wider text-slate-400">
                        HR
                      </div>
                      <div
                        className={`text-[13px] font-semibold mt-0.5 ${
                          !isCompletedTrip && hrAbnormal ? 'text-amber-700' : 'text-slate-950'
                        }`}
                      >
                        {currentTrip.vitals.heartRate ?? '--'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] font-sans font-medium uppercase tracking-wider text-slate-400">
                        SpO2
                      </div>
                      <div
                        className={`text-[13px] font-semibold mt-0.5 ${
                          !isCompletedTrip && spo2Abnormal ? 'text-red-600' : 'text-slate-950'
                        }`}
                      >
                        {currentTrip.vitals.spo2 !== null ? `${currentTrip.vitals.spo2}%` : '--'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] font-sans font-medium uppercase tracking-wider text-slate-400">
                        RR
                      </div>
                      <div
                        className={`text-[13px] font-semibold mt-0.5 ${
                          !isCompletedTrip && rrAbnormal ? 'text-amber-700' : 'text-slate-950'
                        }`}
                      >
                        {currentTrip.vitals.respRate ?? '--'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] font-sans font-medium uppercase tracking-wider text-slate-400">
                        GCS
                      </div>
                      <div
                        className={`text-[13px] font-semibold mt-0.5 ${
                          !isCompletedTrip && gcsCritical
                            ? 'text-red-600'
                            : !isCompletedTrip && gcsWarn
                            ? 'text-amber-700'
                            : 'text-slate-950'
                        }`}
                      >
                        {currentTrip.vitals.gcs !== null ? `${currentTrip.vitals.gcs}/15` : '--'}
                      </div>
                    </div>
                  </div>

                  <div>
                    <div className="text-xs font-semibold text-slate-800 mb-2">
                      Latest Autonomous ER Prep Orders ({currentTrip.erPrepChecklist.length})
                    </div>
                    {currentTrip.erPrepChecklist.length === 0 ? (
                      <p className="text-xs text-slate-500">No ER orders pushed yet.</p>
                    ) : (
                      <ul className="divide-y divide-slate-100 text-xs text-slate-700">
                        {currentTrip.erPrepChecklist.slice(0, 4).map((item) => (
                          <li
                            key={item.id}
                            className="py-2 flex items-start justify-between gap-2"
                          >
                            <span className={item.ready ? 'line-through text-slate-400' : ''}>
                              {item.task}
                            </span>
                            <span
                              className={`text-[11px] font-mono shrink-0 ${
                                item.ready ? 'text-emerald-700 font-medium' : 'text-slate-400'
                              }`}
                            >
                              {item.ready ? 'Ready' : 'Pending'}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </>
              )}
            </div>
          </section>

          {/* One-Tap Multilingual Code-Switched Simulators */}
          <section className="bg-white border border-slate-200/90 rounded-xl shadow-[0_1px_2px_rgba(15,23,42,0.03)] overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200/80">
              <h2 className="text-sm font-bold tracking-tight text-slate-950">
                One-Tap Code-Switched Radio Simulators
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                {isCompletedTrip
                  ? 'Start a new trip to test live regional code-switching transmissions'
                  : 'Test Indian regional code-switching transmissions without a microphone'}
              </p>
            </div>

            <div className="divide-y divide-slate-100">
              {SIMULATED_TRANSMISSIONS.map((sim) => (
                <button
                  key={sim.id}
                  type="button"
                  disabled={isCompletedTrip}
                  onClick={() => void sendUtterance(sim.utterance, sim.language)}
                  className="group w-full text-left px-5 py-3.5 hover:bg-slate-50/90 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed flex items-start justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-semibold mb-0.5 text-slate-950">
                      {sim.language}
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed">{sim.preview}</p>
                  </div>
                  <ArrowUpRight className="w-4 h-4 text-slate-300 group-hover:text-slate-900 transition-colors shrink-0 mt-0.5" />
                </button>
              ))}
            </div>
          </section>
        </div>
      </div>
    </main>
  );
};
