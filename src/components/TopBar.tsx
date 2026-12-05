import React from 'react';
import { Radio, LayoutGrid } from 'lucide-react';

export type AppView = 'er' | 'emt';

interface TopBarProps {
  activeView: AppView;
  selectedTripId: string;
  onNavigate: (view: AppView, tripId?: string) => void;
  onOpenFhirModal: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  activeView,
  selectedTripId,
  onNavigate,
  onOpenFhirModal,
}) => {
  return (
    <header className="sticky top-0 z-40 bg-white/95 backdrop-blur border-b border-slate-200/90">
      <div className="max-w-[1640px] mx-auto px-6 h-14 flex items-center justify-between gap-8">
        {/* Zone 1: Crisp minimalist clinical wordmark */}
        <a
          href="/er"
          onClick={(e) => {
            e.preventDefault();
            onNavigate('er');
          }}
          className="inline-flex items-center gap-2.5 font-display text-[17px] font-bold tracking-tight text-slate-950 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 rounded"
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 20 20"
            fill="none"
            aria-hidden="true"
            className="shrink-0"
          >
            <rect width="20" height="20" rx="5" fill="#DC2626" />
            <path
              d="M10 4.75V15.25M4.75 10H15.25"
              stroke="white"
              strokeWidth="2.2"
              strokeLinecap="round"
            />
          </svg>
          <span>GoldenHour AI</span>
        </a>

        {/* Zone 2: Single-line editorial navigation links */}
        <nav
          aria-label="Primary navigation"
          className="flex items-center gap-8 text-[13px] font-medium h-full"
        >
          <a
            href="/er"
            onClick={(e) => {
              e.preventDefault();
              onNavigate('er');
            }}
            className={`h-full inline-flex items-center border-b-2 transition-colors whitespace-nowrap shrink-0 ${
              activeView === 'er'
                ? 'border-slate-950 text-slate-950 font-semibold'
                : 'border-transparent text-slate-500 hover:text-slate-900'
            }`}
          >
            ER Command
          </a>
          <a
            href={`/emt?trip=${encodeURIComponent(selectedTripId)}`}
            onClick={(e) => {
              e.preventDefault();
              onNavigate('emt', selectedTripId);
            }}
            className={`h-full inline-flex items-center border-b-2 transition-colors whitespace-nowrap shrink-0 ${
              activeView === 'emt'
                ? 'border-slate-950 text-slate-950 font-semibold'
                : 'border-transparent text-slate-500 hover:text-slate-900'
            }`}
          >
            EMT Radio
          </a>
          <button
            type="button"
            onClick={onOpenFhirModal}
            className="hidden sm:inline-flex h-full items-center border-b-2 border-transparent text-slate-500 hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            HL7 FHIR R5
          </button>
        </nav>

        {/* Zone 3: Single primary action */}
        <div className="shrink-0">
          {activeView === 'er' ? (
            <button
              type="button"
              onClick={() => onNavigate('emt', selectedTripId)}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-950 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2"
            >
              <Radio className="w-3.5 h-3.5 text-red-400" />
              Open EMT Radio
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onNavigate('er')}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-950 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2"
            >
              <LayoutGrid className="w-3.5 h-3.5" />
              View ER Command
            </button>
          )}
        </div>
      </div>
    </header>
  );
};
