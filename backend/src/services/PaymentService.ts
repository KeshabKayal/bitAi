import { config } from '../config';
import { generateId } from '../utils/blockchain';
import {
    WorkflowPayment,
    ParticipantShare,
    ContributionMetrics,
    PRICE_FLOORS,
    COMPLEXITY_SCORES
} from '../types';

export class PaymentService {
    /**
     * Convert a USD list price to wei at the configured WEI_PER_USD rate (6 decimal places of USD,
     * rounded up to a whole wei). Every paid task must cost at least 1 wei: a price that would
     * round to 0 is rejected, so a successful paid run always raises the cumulative voucher.
     */
    static priceToWei(priceUsd: number, weiPerUsd: bigint = config.weiPerUsd): bigint {
        if (typeof priceUsd !== 'number' || !Number.isFinite(priceUsd) || priceUsd <= 0) {
            throw new Error(`Invalid task price: ${priceUsd} (must be a positive USD amount)`);
        }
        const microUsd = BigInt(Math.round(priceUsd * 1_000_000));
        const wei = (microUsd * weiPerUsd + 999_999n) / 1_000_000n;
        if (wei <= 0n) {
            throw new Error(`Task price $${priceUsd} is below the smallest chargeable amount at WEI_PER_USD=${weiPerUsd}`);
        }
        return wei;
    }

    /**
     * Validate pricing against floor
     */
    static validatePricing(serviceType: string, priceUsdc: number): boolean {
        const floor = PRICE_FLOORS[serviceType] || 0.005;
        return priceUsdc >= floor;
    }

    /**
     * Get minimum price for a service
     */
    static getPriceFloor(serviceType: string): number {
        return PRICE_FLOORS[serviceType] || 0.005;
    }
}

/**
 * Revenue Share Distribution Service
 * Calculates dynamic contribution weights and distributes payments
 */
export class RevenueShareService {

    /**
     * Calculate contribution weight for a single participant
     * Weight formula: 0.30*complexity + 0.25*time + 0.25*quality + 0.20*outputSize
     */
    static calculateWeight(metrics: ContributionMetrics, maxTimeMs: number, maxOutputBytes: number): number {
        const weights = {
            complexity: 0.30,
            processingTime: 0.25,
            quality: 0.25,
            outputSize: 0.20,
        };

        // Normalize processing time (longer = higher contribution, capped at max)
        const timeScore = Math.min(metrics.processingTimeMs / maxTimeMs, 1.0);

        // Normalize output size
        const outputScore = maxOutputBytes > 0
            ? Math.min(metrics.outputSizeBytes / maxOutputBytes, 1.0)
            : 0.5;

        return (
            weights.complexity * metrics.complexityScore +
            weights.processingTime * timeScore +
            weights.quality * metrics.qualityScore +
            weights.outputSize * outputScore
        );
    }

    /**
     * Calculate weights for all participants and normalize to sum to 1.0
     */
    static calculateWeights(participants: { wallet: string; serviceType: string; metrics: ContributionMetrics }[]): ParticipantShare[] {
        if (participants.length === 0) return [];

        // Find max values for normalization
        const maxTime = Math.max(...participants.map(p => p.metrics.processingTimeMs), 1);
        const maxOutput = Math.max(...participants.map(p => p.metrics.outputSizeBytes), 1);

        // Calculate raw weights
        const rawWeights = participants.map(p => ({
            ...p,
            rawWeight: this.calculateWeight(p.metrics, maxTime, maxOutput)
        }));

        // Normalize weights to sum to 1.0
        const totalWeight = rawWeights.reduce((sum, p) => sum + p.rawWeight, 0);

        return rawWeights.map(p => ({
            agentWallet: p.wallet,
            serviceType: p.serviceType,
            rawWeight: p.rawWeight,
            normalizedWeight: totalWeight > 0 ? p.rawWeight / totalWeight : 1 / participants.length,
            finalPayment: 0, // Will be set by distributePayments
            metrics: p.metrics,
        }));
    }

    /**
     * Distribute total payment among participants based on their weights
     */
    static distributePayments(
        workflowId: string,
        totalAmount: number,
        participants: { wallet: string; serviceType: string; metrics: ContributionMetrics }[]
    ): WorkflowPayment {
        const shares = this.calculateWeights(participants);

        // Calculate final payments based on normalized weights
        shares.forEach(share => {
            share.finalPayment = Math.round(totalAmount * share.normalizedWeight * 1000000) / 1000000; // 6 decimal places
        });

        return {
            id: generateId(),
            workflowId,
            totalAmount,
            participants: shares,
            distributedAt: new Date(),
        };
    }

    /**
     * Get complexity score for a service type
     */
    static getComplexityScore(serviceType: string): number {
        return COMPLEXITY_SCORES[serviceType] || 0.5;
    }

    /**
     * Create metrics from execution data
     */
    static createMetrics(
        serviceType: string,
        processingTimeMs: number,
        outputSizeBytes: number,
        qualityScore: number = 1.0
    ): ContributionMetrics {
        return {
            complexityScore: this.getComplexityScore(serviceType),
            processingTimeMs,
            outputSizeBytes,
            qualityScore,
        };
    }
}
