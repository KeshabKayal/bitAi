// Unit tests for task pricing: every paid task must raise the cumulative voucher by at least 1 wei.
// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PaymentService } from '../src/services/PaymentService';
import { ChannelService } from '../src/services/ChannelService';

const DEFAULT_RATE = 1_000_000_000_000_000n; // WEI_PER_USD default: $1 = 0.001 ETH

test('catalog prices convert to the expected non-zero wei amounts', () => {
    assert.equal(PaymentService.priceToWei(0.05, DEFAULT_RATE), 50_000_000_000_000n);
    assert.equal(PaymentService.priceToWei(0.03, DEFAULT_RATE), 30_000_000_000_000n);
    assert.equal(PaymentService.priceToWei(0.02, DEFAULT_RATE), 20_000_000_000_000n);
    assert.equal(PaymentService.priceToWei(0.01, DEFAULT_RATE), 10_000_000_000_000n);
});

test('the smallest representable price ($0.000001) is still charged', () => {
    assert.equal(PaymentService.priceToWei(0.000001, DEFAULT_RATE), 1_000_000_000n);
});

test('a tiny rate rounds up to 1 wei instead of down to 0', () => {
    // $0.01 at 1 wei per USD is 0.01 wei: charge 1 wei, never 0
    assert.equal(PaymentService.priceToWei(0.01, 1n), 1n);
});

test('prices that cannot be charged are rejected, not turned into a 0 wei voucher', () => {
    for (const bad of [0, -0.05, Number.NaN, Number.POSITIVE_INFINITY, undefined as unknown as number, '0.05' as unknown as number]) {
        assert.throws(() => PaymentService.priceToWei(bad, DEFAULT_RATE), /Invalid task price/, `price ${String(bad)}`);
    }
    // Below 6-decimal USD precision rounds to 0 micro-USD
    assert.throws(() => PaymentService.priceToWei(0.0000001, DEFAULT_RATE), /below the smallest chargeable amount/);
    // A zero rate would make every task free
    assert.throws(() => PaymentService.priceToWei(0.05, 0n), /below the smallest chargeable amount/);
});

test('a quote for 0 wei is refused before the channel is even looked up', async () => {
    await assert.rejects(
        ChannelService.quote('0x' + '11'.repeat(32), '0x' + '22'.repeat(20), 0n),
        /must cost more than 0 wei/
    );
});

test('cumulative vouchers for a run of paid tasks are strictly increasing', () => {
    const prices = [0.05, 0.02, 0.03, 0.01, 0.02];
    let cumulative = 0n;
    for (const p of prices) {
        const next = cumulative + PaymentService.priceToWei(p, DEFAULT_RATE);
        assert.ok(next > cumulative, `voucher after a $${p} task must exceed ${cumulative}`);
        cumulative = next;
    }
    assert.equal(cumulative, 130_000_000_000_000n);
});
