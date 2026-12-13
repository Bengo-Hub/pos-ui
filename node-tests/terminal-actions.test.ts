// Which tenders the till shows for the gateways treasury reports (src/lib/pos/terminal-actions.ts).
// Run from pos-ui/: node --experimental-strip-types --test node-tests/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  paymentActionsFor, tenderMethodFor, isImmediateTender, isValidManualCode, isValidPaymentLabel,
  manualCodePayToLine, withOutletNetworks, outletOffersNetwork, roomChargeIntent, newRoomChargeAttemptKey,
  roomChargeEditOffer, isRoomFolioQueryKey, ROOM_CHARGE_SETTLEMENT, mpesaCodePlacement, payheroRails,
} from '../src/lib/pos/terminal-actions.ts';

const keys = (g: Parameters<typeof paymentActionsFor>[1], opts: Parameters<typeof paymentActionsFor>[2] = {}) =>
  paymentActionsFor('hospitality', g, opts).map((a) => a.key);

const ALWAYS_ON = ['cash', 'card_pdq', 'mpesa_code', 'mtn_momo_code', 'airtel_money_code', 'other_manual', 'split'];

test('no gateways: only the always-on tenders and split (nothing treasury-backed flashes on)', () => {
  assert.deepEqual(keys({}), ALWAYS_ON);
});

// Since aec5139 the paybill is one of PayHero's rails inside a single PayHero tender, not a
// separate "paybill_offline" button.
test('M-Pesa on PayHero (urban-loft): STK push and one PayHero tender carrying the paybill, no Daraja C2B', () => {
  const k = keys({ mpesa: true, mpesa_c2b: false, payhero: true, payhero_methods: ['mpesa', 'payhero_offline'] });
  assert.ok(k.includes('mpesa_stk'));
  assert.ok(k.includes('payhero'));
  assert.ok(!k.includes('paybill_offline'));
  assert.ok(!k.includes('mpesa_c2b'));
});

test('M-Pesa on Daraja: STK push and C2B', () => {
  const k = keys({ mpesa: true, mpesa_c2b: true });
  assert.ok(k.includes('mpesa_stk'));
  assert.ok(k.includes('mpesa_c2b'));
});

test('room charge only when the caller allows it (plan has hotel_module)', () => {
  assert.ok(keys({}, { isHospitality: true }).includes('room'));
  assert.ok(!keys({}, { isHospitality: false }).includes('room'));
});

test('offline: gateway tenders drop, the manual code tenders stay', () => {
  const k = keys({ mpesa: true, mpesa_c2b: true, paystack: true }, { isOnline: false });
  assert.deepEqual(k, ALWAYS_ON);
});

test('offline credit sale shows only when the customer credit was cached on this device (C13 item 8)', () => {
  const retail = (opts: Parameters<typeof paymentActionsFor>[2]) => paymentActionsFor('retail', {}, opts).map((a) => a.key);
  assert.ok(retail({ isOnline: true }).includes('on_account'));
  assert.ok(!retail({ isOnline: false }).includes('on_account'));
  assert.ok(retail({ isOnline: false, offlineCredit: true }).includes('on_account'));
  assert.ok(!paymentActionsFor('hospitality', {}, { isOnline: false, offlineCredit: true }).some((a) => a.key === 'on_account'));
});

test('manual tenders map to their pos-api methods and settle at once', () => {
  assert.equal(tenderMethodFor('mpesa_code'), 'mpesa_manual');
  assert.equal(tenderMethodFor('mtn_momo_code'), 'mtn_momo_manual');
  assert.equal(tenderMethodFor('airtel_money_code'), 'airtel_money_manual');
  assert.equal(tenderMethodFor('other_manual'), 'other_manual');
  for (const k of ['mpesa_code', 'mtn_momo_code', 'airtel_money_code', 'other_manual'] as const) {
    assert.ok(isImmediateTender(k), k);
  }
});

test('MTN and Airtel codes follow the pos-api format; M-Pesa only needs a code', () => {
  assert.ok(isValidManualCode('mtn_momo_manual', ' ab12cd34 '));
  assert.ok(isValidManualCode('airtel_money_manual', 'CI251111.1530.A12345'));
  assert.ok(!isValidManualCode('mtn_momo_manual', 'ABC12'));
  assert.ok(!isValidManualCode('airtel_money_manual', '-ABC123'));
  assert.ok(!isValidManualCode('airtel_money_manual', 'ABC 123'));
  assert.ok(!isValidManualCode('mtn_momo_manual', 'A'.repeat(31)));
  assert.ok(isValidManualCode('mpesa_manual', 'qb2'));
  assert.ok(!isValidManualCode('mpesa_manual', '  '));
});

test('Other needs a 2 to 40 character label', () => {
  assert.ok(isValidPaymentLabel('Equity cheque'));
  assert.ok(!isValidPaymentLabel(' A '));
  assert.ok(!isValidPaymentLabel('x'.repeat(41)));
});

test('capture step shows the outlet MTN or Airtel number when set', () => {
  assert.equal(manualCodePayToLine('mtn_momo_manual', { mtn_momo_number: '0772000000' }), 'Customer pays MTN 0772000000');
  assert.equal(manualCodePayToLine('airtel_money_manual', { airtel_money_number: '0752000000' }), 'Customer pays Airtel 0752000000');
  assert.equal(manualCodePayToLine('mtn_momo_manual', {}), null);
  assert.equal(manualCodePayToLine('mpesa_manual', { mtn_momo_number: '0772000000' }), null);
});

test('MTN and Airtel codes show only where the outlet has that number', () => {
  const all = paymentActionsFor('retail', {}, {});
  const keys = (s: Record<string, string | null | undefined> | null | undefined) =>
    withOutletNetworks(all, s).map((a) => a.key);
  // Kenya-only outlet (no numbers) and settings not loaded yet: M-Pesa Code only.
  for (const s of [{}, null, undefined, { mtn_momo_number: '  ', airtel_money_number: '' }]) {
    const k = keys(s);
    assert.ok(k.includes('mpesa_code'));
    assert.ok(!k.includes('mtn_momo_code'));
    assert.ok(!k.includes('airtel_money_code'));
  }
  assert.ok(keys({ mtn_momo_number: '0772000000' }).includes('mtn_momo_code'));
  assert.ok(!keys({ mtn_momo_number: '0772000000' }).includes('airtel_money_code'));
  assert.ok(keys({ airtel_money_number: '0752000000' }).includes('airtel_money_code'));
  assert.equal(outletOffersNetwork('mtn_momo_manual', { mtn_momo_number: '0772000000' }), true);
  assert.equal(outletOffersNetwork('airtel_money_manual', { mtn_momo_number: '0772000000' }), false);
});

test('Charge to Room goes through the payment intent with the room, so pos-api completes the order', () => {
  assert.equal(tenderMethodFor('room'), 'room_charge');
  assert.deepEqual(roomChargeIntent('order-1', 'room-7', 1160, 'tender-0'), {
    orderId: 'order-1', tenderMethod: 'room_charge', amount: 1160, tenderId: 'tender-0', roomId: 'room-7',
    idempotencyKey: undefined,
  });
  assert.equal(roomChargeIntent('order-1', 'room-7', 500).tenderMethod, tenderMethodFor('room'));
});

test('a Charge to Room retry reuses its key; another room or another attempt gets a new one', () => {
  const attempt = newRoomChargeAttemptKey();
  const first = roomChargeIntent('order-1', 'room-7', 600, undefined, attempt).idempotencyKey;
  assert.equal(roomChargeIntent('order-1', 'room-7', 600, undefined, attempt).idempotencyKey, first);
  assert.notEqual(roomChargeIntent('order-1', 'room-8', 400, undefined, attempt).idempotencyKey, first);
  assert.notEqual(roomChargeIntent('order-1', 'room-7', 600, undefined, newRoomChargeAttemptKey()).idempotencyKey, first);
});

test('Edit Sale offers Charge to Room only for a room-charged sale whose stay is open', () => {
  assert.equal(ROOM_CHARGE_SETTLEMENT, 'room_charge');
  assert.deepEqual(roomChargeEditOffer({ room_stay_open: true, room_number: '101' }), { roomNumber: '101' });
  assert.deepEqual(roomChargeEditOffer({ room_stay_open: true }), { roomNumber: undefined });
  assert.equal(roomChargeEditOffer({ room_stay_open: false, room_number: '101' }), null);
  assert.equal(roomChargeEditOffer({ room_number: '101' }), null);
  assert.equal(roomChargeEditOffer({ room_stay_open: 'true' }), null);
  assert.equal(roomChargeEditOffer(undefined), null);
});

test('a room charge refreshes that room folio views and the room list, nothing else', () => {
  assert.ok(isRoomFolioQueryKey(['room-folio', 't1', 'room-7'], 'room-7'));
  assert.ok(isRoomFolioQueryKey(['folio-summary', 't1', 'room-7'], 'room-7'));
  assert.ok(isRoomFolioQueryKey(['hotel-room', 't1', 'room-7'], 'room-7'));
  assert.ok(isRoomFolioQueryKey(['hotel-rooms', 't1', 'occupied'], 'room-7'));
  assert.ok(!isRoomFolioQueryKey(['room-folio', 't1', 'room-8'], 'room-7'));
  assert.ok(!isRoomFolioQueryKey(['pos-orders', 't1'], 'room-7'));
  assert.ok(!isRoomFolioQueryKey(['housekeeping', 't1', {}], 'room-7'));
});

test('a sale edit with no room named refreshes every room folio view', () => {
  assert.ok(isRoomFolioQueryKey(['room-folio', 't1', 'room-8']));
  assert.ok(isRoomFolioQueryKey(['folio-summary', 't1', 'room-9']));
  assert.ok(!isRoomFolioQueryKey(['room-guest', 't1', 'room-8']));
});

// The payment ladder (treasury payment-options, context pos).
const PAYHERO_LADDER = { primary: ['payhero'], ladder: ['payhero_offline', 'mpesa_manual'], standalone: [], source: 'default' };
const PAYHERO_GW = { payhero: true, payhero_methods: ['mpesa'] };

test('ladder: with PayHero live the online tender leads and the M-Pesa code waits for a failed attempt', () => {
  const k = keys(PAYHERO_GW, { paymentOptions: PAYHERO_LADDER });
  assert.equal(k[0], 'payhero');
  assert.ok(!k.includes('mpesa_code'));
  const after = keys(PAYHERO_GW, { paymentOptions: PAYHERO_LADDER, ladderOpen: true });
  assert.equal(after[0], 'payhero');
  assert.ok(after.includes('mpesa_code'));
});

test('ladder: no online gateway keeps the code standalone, as before', () => {
  const none = { primary: [], ladder: [], standalone: ['mpesa_manual'], source: 'default' };
  assert.deepEqual(keys({}, { paymentOptions: none }), ALWAYS_ON);
  assert.equal(mpesaCodePlacement(none), 'standalone');
});

test('ladder: a tenant that allows the code standalone sees it beside the online tenders', () => {
  const opts = { ...PAYHERO_LADDER, standalone: ['mpesa_manual'] };
  const k = keys(PAYHERO_GW, { paymentOptions: opts });
  assert.equal(k[0], 'payhero');
  assert.ok(k.includes('mpesa_code'));
});

test('ladder: unknown answer or offline keeps the old layout so a till is never blocked', () => {
  const unknown = { primary: [], ladder: [], standalone: [], source: 'unknown' };
  assert.equal(mpesaCodePlacement(unknown), 'standalone');
  assert.equal(mpesaCodePlacement(PAYHERO_LADDER, false), 'standalone');
  assert.equal(mpesaCodePlacement(null), 'standalone');
  assert.deepEqual(keys(PAYHERO_GW, { paymentOptions: PAYHERO_LADDER, isOnline: false }), ALWAYS_ON);
});

test('ladder: primary order decides which online tender comes first', () => {
  const opts = { primary: ['paystack', 'mpesa'], ladder: ['mpesa_manual'], standalone: [], source: 'tenant' };
  const k = keys({ mpesa: true, paystack: true }, { paymentOptions: opts });
  assert.deepEqual(k.slice(0, 2), ['card_online', 'mpesa_stk']);
});

test('ladder: a tenant that took the code out of its ladder never sees it while online', () => {
  const opts = { primary: ['payhero'], ladder: ['payhero_offline'], standalone: [], source: 'tenant' };
  assert.equal(mpesaCodePlacement(opts), 'hidden');
  assert.ok(!keys(PAYHERO_GW, { paymentOptions: opts, ladderOpen: true }).includes('mpesa_code'));
});

test('ladder: the PayHero rails come from payment-options once the ladder is known', () => {
  const gw = { payhero: true, payhero_methods: ['mpesa', 'payhero_offline'] };
  const known = { primary: ['payhero'], ladder: ['payhero_offline', 'mpesa_manual'], standalone: [], payhero_methods: ['mpesa'], source: 'platform' };
  assert.deepEqual(payheroRails(gw, known), ['mpesa']);
  assert.deepEqual(payheroRails(gw, { ...known, source: 'unknown' }), ['mpesa', 'payhero_offline']);
  assert.deepEqual(payheroRails(gw, null), ['mpesa', 'payhero_offline']);
});
