import { FlaskConical } from 'lucide-react';

// Shown whenever the backend served a DEMO_MODE fallback because Gemini was unavailable.
// Demo responses are never charged.
export function DemoBadge({ reason }: { reason?: string }) {
  return (
    <div
      role="status"
      className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-300 mb-2"
    >
      <FlaskConical className="w-4 h-4 mt-0.5 shrink-0" />
      <div>
        <span className="font-semibold">Demo response, not charged.</span>{' '}
        {reason || 'The AI model is unavailable, so this is a fallback, not a live AI result.'}
      </div>
    </div>
  );
}
