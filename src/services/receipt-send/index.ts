/**
 * Sending a bill to its customer on WhatsApp, through ScaleEzy's WhatsApp service: one message per
 * press, to the bill's own customer, never able to damage the sale. See receipt-send.service.
 */
export { sendReceipt, sendsFor, whatsappConfig, whatsappAccount, platformClientId, sendCreditNote, forgetAccounts } from './receipt-send.service';
export { whatsappStatus, linkWhatsApp, unlinkWhatsApp } from './whatsapp-link.service';
export { handleWhatsAppEvent } from './whatsapp-events';
export { nextStatus } from './send-status';
