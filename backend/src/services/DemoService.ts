// Fallback responses used ONLY when DEMO_MODE=true and the Gemini-backed agents
// report that the model is unavailable (bad key, quota exhausted, model error).
// Demo responses are always flagged to the UI and are never charged.

export interface DemoResponse {
    output: unknown;
    reason: string;
}

// A fixed, hand-written sample translation. Translation can't be approximated without a model,
// so demo mode shows this sample and says so.
const SAMPLE_TRANSLATION = {
    input: 'AI agents can pay each other for small tasks without a blockchain transaction per task.',
    output: 'एआई एजेंट हर काम के लिए ब्लॉकचेन लेनदेन किए बिना छोटे कामों के लिए एक-दूसरे को भुगतान कर सकते हैं।',
};

function inputToText(input: unknown): string {
    if (typeof input === 'string') return input;
    if (input && typeof input === 'object') {
        const o = input as Record<string, unknown>;
        for (const key of ['text', 'content', 'output', 'prompt']) {
            if (typeof o[key] === 'string' && o[key]) return o[key] as string;
        }
    }
    return JSON.stringify(input ?? '');
}

// Extractive fallback: the first few sentences of the input, clearly not AI-generated.
function extractiveSummary(text: string, maxSentences = 3): string {
    const sentences = text
        .replace(/\s+/g, ' ')
        .match(/[^.!?]+[.!?]+(\s|$)/g) || [text];
    return sentences.slice(0, maxSentences).join('').trim().slice(0, 1200);
}

export class DemoService {
    static supports(serviceType: string): boolean {
        return serviceType === 'summarizer' || serviceType === 'translation';
    }

    static respond(serviceType: string, input: unknown): DemoResponse {
        if (serviceType === 'summarizer') {
            return {
                output: extractiveSummary(inputToText(input)),
                reason: 'Gemini unavailable: extractive fallback (first sentences of the input), not AI-generated',
            };
        }
        return {
            output: SAMPLE_TRANSLATION.output,
            reason: `Gemini unavailable: showing a fixed sample translation of "${SAMPLE_TRANSLATION.input}". Your text was not translated`,
        };
    }
}
