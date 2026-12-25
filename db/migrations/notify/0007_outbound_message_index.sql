-- T-2181 the list of deliveries over all institutions reads an index (REQ-NOT-002)
-- OutboundEventsService.adminDeliveries (apps/api events/outbound.ts) pages notify.outbound_message newest first:
-- `order by sent_at desc, message_id desc`, the next page from `(sent_at, message_id) < (cursor)`. No row and no grant changes.
-- Plain CREATE INDEX: Atlas runs the file in one transaction, and the build holds a share lock that makes inserts wait while
-- it runs; the table is small before launch.
-- squawk-ignore require-concurrent-index-creation
create index outbound_message_sent_idx on notify.outbound_message (sent_at desc, message_id desc);
