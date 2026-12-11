-- Support-ticket runs were wrongly markable as LIVE by the mapping "Check live now" button; put them back so the 10 AM / 6 PM reply check sees them.
UPDATE "PortalRun" SET "status" = 'SUBMITTED' WHERE "kind" IN ('FLIPKART_TICKET', 'AMAZON_TICKET') AND "status" = 'LIVE';
