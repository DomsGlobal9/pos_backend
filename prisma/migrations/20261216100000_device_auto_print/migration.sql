-- 16 Dec (owner: "when a printer is connected, it should print automatically"). Per device, set by a manager on
-- Devices next to the paper width: this till prints each bill the moment the sale is completed. Off until set.
ALTER TABLE "devices" ADD COLUMN "auto_print" BOOLEAN NOT NULL DEFAULT false;
