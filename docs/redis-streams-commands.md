# Redis Streams Commands Reference (QueueForge)

QueueForge stores per-queue job ready events in Redis Streams using the key format:

```text
<STREAM_PREFIX>:queue:<queueId>:jobs
```

Default values from `.env`:
- `STREAM_PREFIX`: `queueforge`
- `CONSUMER_GROUP`: `queueforge-workers`
- Example stream key: `queueforge:queue:3f908a79-2708-42c8-bb47-b6a76c5fdb5e:jobs`

---

## 1. Connect to `redis-cli`

```bash
# Docker (container name: queueforge-redis)
docker exec -it queueforge-redis redis-cli

# Local Redis
redis-cli
```

---

## 2. Discover Streams & Check Length

```bash
# List all QueueForge job streams (safe for production, non-blocking)
SCAN 0 MATCH queueforge:queue:*:jobs COUNT 100

# Quick list in local/dev
KEYS queueforge:queue:*:jobs

# Check total number of entries currently in a stream
XLEN queueforge:queue:<queueId>:jobs
```

---

## 3. Inspect Stream, Groups & Consumers (`XINFO`)

```bash
# Stream metadata (length, radix tree keys, first/last entry, groups count)
XINFO STREAM queueforge:queue:<queueId>:jobs

# Full stream info including all consumer groups & consumers
XINFO STREAM queueforge:queue:<queueId>:jobs FULL

# Consumer groups on the stream (name, consumers, pending count, last-delivered-id)
XINFO GROUPS queueforge:queue:<queueId>:jobs

# Active/idle consumers inside the group (pending count, idle time in ms)
XINFO CONSUMERS queueforge:queue:<queueId>:jobs queueforge-workers
```

---

## 4. Read & Inspect Entries (`XRANGE`, `XREVRANGE`)

```bash
# Read oldest 10 entries
XRANGE queueforge:queue:<queueId>:jobs - + COUNT 10

# Read latest 10 entries (most useful for debugging)
XREVRANGE queueforge:queue:<queueId>:jobs + - COUNT 10

# Read entries starting from a specific entry ID
XRANGE queueforge:queue:<queueId>:jobs 1700000000000-0 + COUNT 20

# Read a single entry by exact ID
XRANGE queueforge:queue:<queueId>:jobs <entryId> <entryId>
```

---

## 5. Pending Entries (PEL) & Consumer Group Debugging

Entries delivered to a worker but not yet acknowledged (`XACK`) live in the Pending Entries List (PEL).

```bash
# Summary of pending entries for a group (count, min ID, max ID, per-consumer count)
XPENDING queueforge:queue:<queueId>:jobs queueforge-workers

# Detailed list of up to 20 pending entries (ID, consumer, idle ms, delivery count)
XPENDING queueforge:queue:<queueId>:jobs queueforge-workers - + 20

# Pending entries for a specific consumer
XPENDING queueforge:queue:<queueId>:jobs queueforge-workers - + 20 worker:<workerId>

# Pending entries idle for at least 60000 ms (60s)
XPENDING queueforge:queue:<queueId>:jobs queueforge-workers IDLE 60000 - + 20
```

---

## 6. Consumer Group Lifecycle & Recovery Commands

*(Used internally by QueueForge `Worker`, useful to know when debugging.)*

```bash
# Create a consumer group (MKSTREAM creates the stream if missing)
XGROUP CREATE queueforge:queue:<queueId>:jobs queueforge-workers $ MKSTREAM

# Read new undelivered entries as a consumer (blocking)
XREADGROUP GROUP queueforge-workers worker:test COUNT 5 BLOCK 2000 STREAMS queueforge:queue:<queueId>:jobs >

# Acknowledge processed entry (removes it from PEL, NOT from the stream itself)
XACK queueforge:queue:<queueId>:jobs queueforge-workers <entryId>

# Take over stale pending entries idle > 60000 ms (used for crashed workers)
XAUTOCLAIM queueforge:queue:<queueId>:jobs queueforge-workers worker:test 60000 0-0 COUNT 10
```

---

## 7. Trimming & Cleanup (`XTRIM`, `XDEL`, `XGROUP`)

> **Warning:** Avoid manual `XTRIM` or `XDEL` in production while jobs are pending; QueueForge's `RetentionService` safely trims only acknowledged entries older than `STREAM_RETENTION_MS`.

```bash
# Add a test entry (auto-generated ID with *)
XADD queueforge:queue:<queueId>:jobs * jobId <uuid> queueId <queueId>

# Delete specific entry ID(s) from stream
XDEL queueforge:queue:<queueId>:jobs <entryId>

# Trim stream to keep only the latest 1000 entries (approximate ~)
XTRIM queueforge:queue:<queueId>:jobs MAXLEN ~ 1000

# Trim entries older than a specific timestamp/ID (e.g. <epochMs>-0)
XTRIM queueforge:queue:<queueId>:jobs MINID <epochMs>-0

# Delete an idle/dead consumer from a group
XGROUP DELCONSUMER queueforge:queue:<queueId>:jobs queueforge-workers worker:<workerId>

# Delete an entire consumer group
XGROUP DESTROY queueforge:queue:<queueId>:jobs queueforge-workers

# Delete the entire stream key
DEL queueforge:queue:<queueId>:jobs
```
