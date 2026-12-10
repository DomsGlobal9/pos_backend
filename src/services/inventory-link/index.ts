/**
 * The link to Inventory: connecting a shop, sending the outbox in order, and copying the catalogue
 * into the till's own item list. Contract: docs/product/INVENTORY-CONTRACT.md.
 */
export { shopOfKey, shopOfLink } from './link.service';
export { connect, disconnect, setWhenDown, retry, status, leaveOut, resendFrom, SKIP_REASON_MIN } from './link.service';
export { deliverNext, drain, runOnce, checkSettlements, reportSkips, startDeliveryLoop, backoffFor, STOCK_EVENTS } from './delivery.service';
export { syncCatalogue, startCatalogueLoop } from './catalogue.service';
export { toInventory, readAnswer } from './wire';
export { quoteBasket, heldQuote, __forgetQuote, COULD_NOT_CHECK } from './quote.service';
export type { Quote, QuoteLine, QuoteResult } from './quote.service';
export { walletFor, walletIsInventorys, creditToShow, holdForSale, releaseHolds, confirmSaleHolds, confirmPendingHolds, refuseUnheldBalances } from './holds.service';
export type { Wallet, WalletResult, Hold } from './holds.service';
export { createQr, qrStatus, closeQr, confirmQrPayments, verifyQrPayments } from './upi-qr.service';
export type { QrStatus } from './upi-qr.service';
export type { Outcome } from './delivery.service';
