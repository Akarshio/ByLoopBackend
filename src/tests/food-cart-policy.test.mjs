import test from 'node:test';
import assert from 'node:assert/strict';
import { assertExpectedCartVersion, canCheckoutWithPricing, cartMutationBlockReason, requiresCartReplacement } from '../lib/foodCartPolicy.ts';

const active = { cartId: 'cart-a', version: 5, outletId: 'outlet-a', itemCount: 2, state: 'ACTIVE' };

test('cart identity and version reject stale mutations from another screen or device',()=>{
 assert.equal(assertExpectedCartVersion(active,{cartId:'cart-a',version:5}),true);
 assert.equal(assertExpectedCartVersion(active,{cartId:'cart-a',version:4}),false);
 assert.equal(assertExpectedCartVersion(active,{cartId:'old-cart',version:5}),false);
 assert.equal(cartMutationBlockReason({...active,version:6},{cartId:'cart-a',version:5},'outlet-a',false),'CART_VERSION_CONFLICT');
});

test('different outlet requires explicit customer confirmation and never silently replaces a populated cart',()=>{
 assert.equal(requiresCartReplacement(active,'outlet-b'),true);
 assert.equal(requiresCartReplacement(active,'outlet-a'),false);
 assert.equal(requiresCartReplacement({...active,itemCount:0},'outlet-b'),false);
 assert.equal(cartMutationBlockReason(active,{cartId:'cart-a',version:5},'outlet-b',false),'CART_RESTAURANT_CONFLICT');
 assert.equal(cartMutationBlockReason(active,{cartId:'cart-a',version:5},'outlet-b',true),null);
});

test('checkout mutation is blocked while the active cart is locked for payment',()=>{
 assert.equal(cartMutationBlockReason({...active,state:'CHECKOUT_PENDING'},{cartId:'cart-a',version:5},'outlet-a',false),'CART_CHECKOUT_PENDING');
});

test('simultaneous empty-cart adds use revision CAS: only the winning first snapshot can commit',()=>{
 const empty={...active,version:0,outletId:null,itemCount:0};
 assert.equal(cartMutationBlockReason(empty,{cartId:'cart-a',version:0},'outlet-a',false),null);
 const afterWinner={...empty,version:1,outletId:'outlet-a',itemCount:1};
 assert.equal(cartMutationBlockReason(afterWinner,{cartId:'cart-a',version:0},'outlet-b',true),'CART_VERSION_CONFLICT');
});

test('checkout requires a valid unexpired quote for the exact cart, outlet, address and coupon',()=>{
 const now=new Date('2026-12-30T12:00:00Z');
 const cart={...active,version:4};
 const pricing={cartId:'cart-a',cartVersion:4,outletId:'outlet-a',addressId:'address-1',couponCode:'SAVE',expiresAt:new Date(now.getTime()+60000),payablePaise:12500,valid:true};
 const expected={cartId:'cart-a',cartVersion:4,outletId:'outlet-a',addressId:'address-1',couponCode:'SAVE'};
 assert.equal(canCheckoutWithPricing({cart,pricing,expected,now}),true);
 assert.equal(canCheckoutWithPricing({cart,pricing:{...pricing,cartVersion:3},expected,now}),false);
 assert.equal(canCheckoutWithPricing({cart,pricing:{...pricing,outletId:'outlet-b'},expected,now}),false);
 assert.equal(canCheckoutWithPricing({cart,pricing:{...pricing,addressId:'other'},expected,now}),false);
 assert.equal(canCheckoutWithPricing({cart,pricing:{...pricing,expiresAt:now},expected,now}),false);
 assert.equal(canCheckoutWithPricing({cart:{...cart,state:'CHECKOUT_PENDING'},pricing,expected,now}),false);
 assert.equal(canCheckoutWithPricing({cart,pricing:null,expected,now}),false);
});

import { buildFoodOrderRequestFingerprint, canAutoImportLegacyCart } from '../lib/foodCartPolicy.ts';

const checkoutIdentity = {
 customerId:'customer-1', cartId:'cart-1', cartVersion:5, quoteId:'quote-1', addressId:'address-1',
 couponCode:' save10 ', specialInstructions:'Leave at door', paymentMethod:'razorpay',
 rangeUnlockAccepted:true, rangeUnlockAcceptedFeePaise:1500, rangeUnlockAcceptedConfigVersion:3,
 rangeUnlockAcceptedQuoteKey:'range-key', deliveryRangeQuoteKey:'range-key',
};

test('checkout request fingerprint is deterministic and canonical across coupon case/whitespace',()=>{
 const reordered={deliveryRangeQuoteKey:'range-key',paymentMethod:'RAZORPAY',specialInstructions:'Leave at door',
  addressId:'address-1',quoteId:'quote-1',cartVersion:5,cartId:'cart-1',customerId:'customer-1',
  couponCode:'SAVE10',rangeUnlockAccepted:true,rangeUnlockAcceptedFeePaise:1500,
  rangeUnlockAcceptedConfigVersion:3,rangeUnlockAcceptedQuoteKey:'range-key'};
 assert.equal(buildFoodOrderRequestFingerprint(checkoutIdentity),buildFoodOrderRequestFingerprint(reordered));
 assert.match(buildFoodOrderRequestFingerprint(checkoutIdentity),/^[a-f0-9]{64}$/);
});

test('same idempotency key with a materially different checkout input produces a different fingerprint',()=>{
 const original=buildFoodOrderRequestFingerprint(checkoutIdentity);
 assert.equal(buildFoodOrderRequestFingerprint({...checkoutIdentity,paymentMethod:'  RazorPay  '}),original);
 for (const changed of [
  {cartId:'cart-2'}, {cartVersion:6}, {quoteId:'quote-2'}, {addressId:'address-2'},
  {couponCode:'OTHER'}, {paymentMethod:'CARD'}, {specialInstructions:'Ring bell'},
  {rangeUnlockAccepted:false}, {rangeUnlockAcceptedFeePaise:2000},
  {rangeUnlockAcceptedConfigVersion:4}, {rangeUnlockAcceptedQuoteKey:'other-key'},
  {deliveryRangeQuoteKey:'other-key'},
 ]) {
  assert.notEqual(buildFoodOrderRequestFingerprint({...checkoutIdentity,...changed}),original);
 }
});

test('legacy cart auto-import is permitted only for the first empty active cart migration',()=>{
 assert.equal(canAutoImportLegacyCart({hasLegacyCart:true,serverItemCount:0,serverCartState:'ACTIVE'}),true);
 assert.equal(canAutoImportLegacyCart({hasLegacyCart:true,serverItemCount:2,serverCartState:'ACTIVE'}),false);
 assert.equal(canAutoImportLegacyCart({hasLegacyCart:true,serverItemCount:0,serverCartState:'CHECKOUT_PENDING'}),false);
 assert.equal(canAutoImportLegacyCart({hasLegacyCart:true,serverItemCount:0,serverCartState:'ACTIVE',migrationConsumedAt:'2026-12-30T00:00:00.000Z'}),false);
 assert.equal(canAutoImportLegacyCart({hasLegacyCart:true,serverItemCount:0,serverCartState:'ACTIVE',localMigrationConsumed:true}),false);
 assert.equal(canAutoImportLegacyCart({hasLegacyCart:false,serverItemCount:0,serverCartState:'ACTIVE'}),false);
});
