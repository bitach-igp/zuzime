-- T-2181 the lookup of a repeated staff assignment reads an index (REQ-ADM-005)
-- InstitutionAdmin.assigned (apps/api admin/institutions.ts) reads the first audit.entry that carries a key hash:
-- `payload->>'assignKeyHash' = $1 order by seq limit 1`. The index expression is that one, `seq` answers the order, and the
-- predicate (implied by the equality) keeps only the rows that carry a hash. No row and no grant changes.
-- Plain CREATE INDEX, as in audit/0003: Atlas runs the file in one transaction, and the build holds a share lock that makes
-- audit inserts wait while it runs; audit.entry is small before launch.
-- squawk-ignore require-concurrent-index-creation
create index entry_assign_key_idx on audit.entry ((payload->>'assignKeyHash'), seq)
  where payload->>'assignKeyHash' is not null;
