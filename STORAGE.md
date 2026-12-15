# Project source storage

Source record bodies use lossless `gzip-json-v1` when smaller than their JSON representation. IDs, original JSON bytes, namespaces and first-sync timestamps stay unchanged. New record versions compress asynchronously; unchanged versions remain shared. Runtime readers accept both encodings, bound decompression and check compressed records against their original content-derived ID.

This affects only the dedicated project's `compass_finance_source_records`. Saved invoices, statements, contracts, users and audit entries are not converted or deleted. No source database is opened by these tools.

From the backend directory:

```text
node scripts/project-storage.js
node scripts/compact-source-records.js
```

Both commands are read-only. The second previews the exact savings and verifies every candidate's lossless round trip.

Deploy this compatible reader completely before applying the conversion. Confirm the live health response advertises `sourceRecordEncoding: gzip-json-v1`, then:

```text
node scripts/compact-source-records.js --apply --health-url https://vdpback-end.onrender.com/api/health
node scripts/project-storage.js
```

The apply command refuses an incompatible health response. It converts bounded batches with exact-old-JSON conditions and reads every candidate back for verification. It is safe to rerun after interruption; already converted records are not rewritten. No record versions are pruned. Keep this codec when rolling back unrelated changes: the old uncompressed-only reader cannot read converted records.

MongoDB's logical quota counts BSON data and indexes, rather than compressed WiredTiger disk size. Encoding the payload inside BSON reduces logical usage. Collection statistics can therefore show a larger physical allocation after conversion while the logical quota usage has fallen; do not run database repair/compact operations for this migration.
