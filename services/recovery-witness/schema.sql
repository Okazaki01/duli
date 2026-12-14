-- Dedicated test/production-provider-independent security service schema v1.
-- Never run against DULI study.db, hub.db or hub PostgreSQL.
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS service_meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS batches(seq INTEGER PRIMARY KEY,previous_hash TEXT NOT NULL,row_hash TEXT NOT NULL UNIQUE,command_key TEXT NOT NULL UNIQUE,request_hash TEXT NOT NULL,payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS anchor_acceptances(seq INTEGER PRIMARY KEY REFERENCES batches(seq),batch_hash TEXT NOT NULL,envelopeJSON TEXT NOT NULL,accepted_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS nonces(principal TEXT NOT NULL,nonce TEXT NOT NULL,issued_ms INTEGER NOT NULL,PRIMARY KEY(principal,nonce));
CREATE TABLE IF NOT EXISTS security_audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,at_ms INTEGER NOT NULL,principal TEXT NOT NULL,action TEXT NOT NULL,command_id TEXT NOT NULL,outcome TEXT NOT NULL,reason TEXT NOT NULL);
