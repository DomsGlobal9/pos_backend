-- Most a cashier may pay back on a return without a manager (3 Dec). Empty: a manager approves every one.
ALTER TABLE "shop_settings" ADD COLUMN "return_staff_max_paise" INTEGER;
