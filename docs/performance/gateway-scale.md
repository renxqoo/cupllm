# Concurrent streams and settlement

These are local capacity tests on a 12-core Apple M6 with 24 GB of memory and Bun 1.5.0. All gateway processes, clients, databases and the HTTP mock shared the same computer. A node in these results means a gateway process. For the earlier storage traces and baseline C1–C5 runs see [Gateway concurrency and settlement](./gateway-concurrency.md).

## What each run establishes

- A stream completes when the client reads all eight ordered content events, the terminator and EOF. Time to first token starts just before fetch and ends at the read containing the first complete content event. Headers, role deltas and empty events cannot satisfy it. Coalesced events can have a zero gap. The samples include loopback transport, the upstream mock and client scheduling.
- Each settlement run creates a private PostgreSQL 17 cluster and a Redis instance with AOF and `appendfsync always`. PostgreSQL checks fsync, full page writes, synchronous commit and LZ4 WAL compression. Signaling a successful stream does not bypass the durable final record. The blocked-wallet preflight locks every wallet, completes one request per client and checks the PostgreSQL pending records and Redis journal before releasing the locks.
- The audit includes preflight and warmup. It reconciles request IDs with organization and key, checks each charge, drains pending settlements, holds and journals and runs the conservation checks. In this price fixture with eight output tokens and N input tokens the customer pays 3,000 × N + 96,000 atoms and supplier cost is 2,500 × N + 80,000 USD atoms. Both expressions use integers.
- For a held wave the driver starts groups of 64 after observing the preceding group's first content. Before and after the hold it reads the active stream gauge on every node. The mock then releases 64 streams every 4 ms. The raw interval distribution includes the deliberate pause. `held.postReleaseInterval` measures the six gaps between events two through eight. Throughput of a held wave depends on the chosen pause. Use the separate continuous run for request rate.
- The driver needs a free fetch slot for metrics and release during a held wave. Set [Bun's HTTP request limit](https://bun.com/docs/runtime/environment-variables) before launching the process. On macOS held waves use IPv6 loopback for the client hop and IPv4 loopback upstream to separate source port pools. Allow reused test hosts to drain TIME_WAIT sockets. The cooldown sits outside measurement.

## Reproduction

Use the repository's pinned Bun version and local PostgreSQL 17 and Redis binaries. When needed, set `PG_TOOLS_DIRECTORY` to the PostgreSQL bin directory and `DURABILITY_REDIS_SERVER` to the Redis executable. Set `TMPDIR` to a writable directory on the target volume **before** running the benchmark. Use a short path for the PostgreSQL Unix socket.

```sh
bun run build:esm --backend-only
bundle=dist/gateway/main.js
export BUN_CONFIG_MAX_HTTP_REQUESTS=10128
measure_stream_wave() {
  bun --no-env-file scripts/bench-settlement.ts --mode=stream --rounds=1 --warmup=200 \
    --concurrency="$1" --nodes="$2" --hold-ms="$3" --cooldown-ms=34000 "$bundle"
}
measure_stream_wave 1024 1 1500
measure_stream_wave 2048 1 2000
measure_stream_wave 5000 2 3000
measure_stream_wave 10000 4 6500
bun --no-env-file scripts/bench-settlement.ts --mode=stream --rounds=1 --warmup=200 \
  --concurrency=10000 --nodes=4 --hold-ms=6500 --interval-ms=40 --cooldown-ms=34000 "$bundle"
bun --no-env-file scripts/bench-settlement.ts --mode=stream --rounds=1 --warmup=1500 \
  --concurrency=2048 --nodes=2 --interval-ms=150 --duration=11000 "$bundle"
for n in 128000 1048576
do
  bun --no-env-file scripts/bench-settlement.ts --mode=stream --rounds=1 --warmup=500 \
    --concurrency=8 --input-tokens="$n" --duration=3000 "$bundle"
done
```

The mock compares the entire prompt with N repetitions of a space followed by the letter a. Independent encoding with tiktoken 0.14.0 and `o200k_base` gave 128,000 and 1,048,576 content tokens. The fixture increases the context limit and supplies synthetic usage. The test covers transport and accounting for those payloads. Real model limits, chat framing overhead, inference time and vendor-reported usage require separate validation.

## Client measurements

The final gateway bundle used the normal 4,096 in-flight default per process. The held-wave rows below show the sum of active streams observed before and after the specified pause. The first-to-second gap includes the deliberate hold and is excluded from the post-release column. All seven gaps are retained in the full interval metric.

| Streams | Processes | Hold (s) | Ramp (ms) | First content P99 (ms) | Post-release gap P99 (ms) | Reconciled |
| ------: | --------: | -------: | --------: | ---------------------: | ------------------------: | ---------: |
|   1,024 |         1 |      1.5 |       288 |                 23.804 |                   258.258 |      1,024 |
|   2,048 |         1 |        2 |       906 |                 34.850 |                   578.985 |      2,048 |
|   5,000 |         2 |        3 |     1,884 |                108.402 |                  1117.991 |      5,000 |

The table uses a 4 ms target interval. In a separate four-process wave at 40 ms, all **10,000** completed and reconciled. The ramp took 4,545 ms, followed by a 6.5-second hold. Time to first content P99 was 87.065 ms. Post-release P99 reached **2,660.755 ms** over 60,000 gaps, including the gap before the last content event. The peak sampled sum of gateway RSS across preflight, warmup and measurement was 1,060,032 KiB. Shared pages can be counted by more than one process.

An earlier four-process build completed and reconciled a 10,000-stream wave with 2,500 streams per process, a 6.5-second hold and first-content P99 of 73.085 ms. At a 4 ms target gap the final build reached 10,000 but timed out before final audit. Two mock TCP send queues still held 1,091 and 383 bytes while the corresponding gateway receive queues were empty. The matching 10,000-client direct probe finished with no errors and post-release gap P99 of 23.658 ms. Other probes that resumed all clients simultaneously also timed out, including a direct probe. This leaves the precise cause unresolved. These experiments do not certify a 10,000-stream service level.

The continuous runs below use eight content events and seven intervals per completion. Input lengths count content tokens. The first row models slower upstream generation. The other two rows send the full synthetic long prompt to the mock.

|     Input | Clients | Processes | Upstream gap (ms) | Completions | First content P99 (ms) | Gap P99 (ms) |
| --------: | ------: | --------: | ----------------: | ----------: | ---------------------: | -----------: |
|        12 |   2,048 |         2 |               150 |      19,670 |                 90.019 |      257.425 |
|   128,000 |       8 |         1 |                 4 |         509 |                 20.427 |       10.563 |
| 1,048,576 |       8 |         1 |                 4 |         333 |                 53.653 |       24.999 |

## Accounting invariants

For each emitted batch of SSE bytes the gateway reads provider evidence once. The measured-input flag tests for a defined provider quantity before substituting the estimate. A reported zero remains zero. The next batch reads fresh evidence. No await separates reading the input quantity from deciding whether it was reported. The [usage boundary properties](../../apps/gateway/src/__test__/usage-conflict.test.ts) exercise missing, zero, positive and excessive quantities in both response modes.

In the Redis finalization script, the first paid item with live weight for an organization inserts a zero-weight hold and adds the organization to the active set. Consider each later item of the same organization in that atomic script. A replay of the retained item only extends its deadline. A different request cannot remove that item. Releasing a free item can therefore never empty the hold hash after registration. The script neither creates nor removes the balance version field. By induction, membership and the existence of that field stay fixed for the rest of the batch. Cache only those two facts in the script invocation. Per-request releases, amounts, member and key reservations, expiration updates and journal writes still run.

For a batch of 256 live paid requests, the combined Redis HEXISTS and SADD count dropped from 512 to 2, 64 and 200 for 1, 32 and 100 organizations respectively. This bound concerns command count. It implies no minimum latency saving. The [real Redis property](../../tests/integration/settlement-redis-batch.test.ts) exercises free and paid requests, retries and missing state.

## Storage and continuous operation

The settlement harness enables PostgreSQL I/O timing on its private cluster and reports deltas for relation extension count, extension milliseconds, WAL write and synchronization time and Redis AOF delays. The main C1–C5 suite keeps its original configuration. [PostgreSQL I/O statistics](https://www.postgresql.org/docs/17/monitoring-stats.html#MONITORING-PG-STAT-IO-VIEW) accumulate across processes, may lag and include overlapping work. An increase in cumulative extension time alone cannot identify an individual slow request.

When P99 rises, align the client windows, gateway settlement histograms, PostgreSQL waits and device latency. Sample active backends on the affected cluster during the spike. A lock waiter can be a symptom of another backend doing I/O. Check the holders and free storage before increasing the connection pool.

```sql
SELECT wait_event_type, wait_event, count(*) AS sessions,
       max(clock_timestamp() - query_start) AS oldest_query_age
FROM pg_stat_activity
WHERE datname = current_database() AND state = 'active' AND pid <> pg_backend_pid()
GROUP BY wait_event_type, wait_event
ORDER BY oldest_query_age DESC;
```

For a controlled comparison put the temporary data on a provisioned durable volume with sufficient space for tables, indexes, WAL and AOF rewrites. On a shared SSD a separate filesystem still competes for physical I/O. Moving tests to an isolated directory does not move any production data. Keep fsync, synchronous commit, full page writes and the journal guarantees enabled. A slow durable commit can delay completion even while earlier content is already visible.

### WAL placement and tail latency

In two more runs, the private cluster used PostgreSQL 17 `initdb --waldir` to put its WAL on the host APFS filesystem. Relation files and Redis AOF stayed on the journaled test volume. The same 32-client streaming setup completed and reconciled 4,133 and 6,349 responses. Cumulative WAL write times were 107 and 90 ms, and cumulative relation extension times were 40 and 33 ms. The first-content P99s were 249.651 and 34.900 ms. Redis recorded `aof-fsync-always` peaks of 210 and 23 ms. Both paths share the same physical storage. Lower cumulative PostgreSQL time alone does not ensure low P99.

Use separately provisioned storage with predictable sync latency for production WAL and the Redis journal when measurements identify contention. Retain the durability settings and verify on the actual devices. These tests made no changes to production data directories.

### Low-rate 24-hour run

```sh
BUN_CONFIG_MAX_HTTP_REQUESTS=160 bun --no-env-file scripts/bench-settlement.ts \
  --warmup=1500 --rounds=1 --mode=stream --nodes=1 --concurrency=32 \
  --duration=86400000 --interval-ms=2000 dist/gateway/main.js
```

The target duration starts after the blocked-wallet run and warmup. Each client waits for seven two-second gaps per response and drains the final stream. The nominal rate is about 2.29 requests per second. This exercises long-lived gateway, database and journal processes with repeated streams. Use the high-concurrency runs separately for burst capacity. The driver retains request IDs and latency samples through the audit, so its memory grows with the number of requests. Track its RSS separately from the gateway. Require a successful exit, a full measurement interval, one receipt and charge per completion, seven gap observations per stream and a successful conservation audit.

## Local peer comparison

The comparison used the same client reader, request, 32 closed-loop clients and the same loopback mock. Each run used a fresh server, a 1.5-second warmup, 10 seconds of requests and a final drain. The Chat Completions request used model `gpt-4o`, one user message containing `ping`, a maximum of 32 tokens, streaming and usage enabled. The mock returned 12 input and eight output tokens with a target of 4 ms between content events.

| Product and configuration                                                                                                                                              | Completed responses |         RPS | Time to first content P99 (ms) |    Gap P99 (ms) |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------: | ----------: | -----------------------------: | --------------: |
| [Bifrost v2.10.0](https://github.com/maximhq/bifrost/tree/transports/v2.10.0/examples/configs/withlocalpricingfiles), file configuration, local pricing, no auth or DB |     10,117 / 10,023 | 1,009 / 999 |                  3.781 / 5.120 |   5.831 / 6.406 |
| [New API v1.0.0](https://github.com/QuantumNous/new-api/releases/tag/v1.0.0), authenticated SQLite with a funded account                                               |       8,856 / 9,462 |   871 / 942 |                  6.679 / 5.339 |   4.541 / 4.338 |
| CupLLM working tree, one gateway, authenticated PostgreSQL settlement and Redis AOF always                                                                             |       5,915 / 6,536 |   589 / 650 |                31.824 / 26.836 | 12.389 / 10.839 |
| [LiteLLM 1.116.0](https://pypi.org/project/litellm/1.116.0/), one offline worker, master key, no DB                                                                    |       1,910 / 1,918 |   189 / 189 |              231.195 / 262.977 |  9.357 / 17.209 |

CupLLM and New API used the same test volume for the two reported runs per product. CupLLM reported 1,272 and 1,138 ms of cumulative WAL write time and 22 and 35 ms of relation extension time. On the system volume the earlier CupLLM runs reported 73 and 68 ms of WAL write time. A test volume that helps one workload can increase the cost of another. Build, timing instrumentation, host load and volume varied between those pairs.

A separate counterbalanced comparison put both builds on the system volume with identical instrumentation. At 32 clients the earlier and revised pair reached 590 and 615 RPS with first-content P99 of 24.638 and 32.735 ms. In reverse order the revised and earlier builds reached 782 and 762 RPS with P99 of 15.159 and 15.345 ms. Throughput was higher for the revised build in both pairs. There is no consistent first-content latency win.

The peer measurements verify ordered content and completion at the client. Only CupLLM had per-request ledger and journal reconciliation in this test. The comparison includes the effect of each configuration, storage and host load. It cannot determine which implementation is faster at equal accounting guarantees or predict vendor inference latency.

Four New API runs on the nearly full system volume stopped early on HTTP 503. The fourth reported `system_disk_overloaded`. Both completed runs used the temporary test volume. The first two CupLLM runs used the system volume and the intermediate Redis-only build, achieving 758 and 696 RPS with first-content P99 of 16.400 and 25.582 ms. Sub2API v0.2.34 returned 423 during fresh setup and requires a [deployment administrator's compliance declaration](https://github.com/Wei-Shaw/sub2api/blob/v0.2.34/docs/legal/admin-compliance.en.md). No declaration was submitted and there is no performance result for that gateway.

## Production-style gates

All four suites used the same compiled server, PostgreSQL durability checks, Redis, thresholds, client counts and measured windows. These are the standard `bench:prod` scenarios. Redis AOF is enabled separately in the settlement series above. Each cell shows requests per second and P99 milliseconds. C5 ratio divides second-half P99 by first-half P99.

| Run   |             C1 |               C2 |               C3 |               C4 |               C5 | C5 ratio | C3/C2 RPS | Missed |
| ----- | -------------: | ---------------: | ---------------: | ---------------: | ---------------: | -------: | --------: | ------ |
| gate1 | 10,988 / 4.384 |  18,076 / 84.155 |  23,192 / 94.553 |  16,173 / 64.843 | 12,447 / 228.388 |    0.873 |      1.28 | C4     |
| gate2 | 10,594 / 4.675 |  17,240 / 84.783 | 23,334 / 109.550 |  12,815 / 73.440 | 12,569 / 199.628 |    0.897 |      1.35 | C4     |
| gate3 | 10,354 / 4.918 | 16,597 / 103.691 |  24,254 / 69.561 |  16,415 / 46.595 | 12,430 / 216.908 |    1.073 |      1.46 | None   |
| gate4 | 10,003 / 7.067 | 15,406 / 119.146 |  23,726 / 71.138 | 13,911 / 127.134 | 11,750 / 385.495 |    1.419 |      1.54 | C4, C5 |

Gate 1 and 2 ran C1 through C5 in sequence. Gate 3 and 4 ran C4, C2, C1, C3 and C5 in that order. Each suite started after five one-second samples averaging at most 55% CPU with a peak no higher than 104.5%, counting processes above 8% before launch. One full core corresponds to 100%. All suites used a private journaled HFS+ test image on the same SSD after writing, syncing and removing an allocation file.

Across 4,281,495 successful requests the charge count matched in each scenario. Errors, duplicate charges and C5 daily rollup drift were zero. C4 requires at least 14,000 RPS and at most 50 ms P99. The first two runs missed the latency threshold. Gate 3 passed all five. In gate 4 the C4 half P99s were 50.707 and 343.779 ms. Near the end of C4, an aggregate one-second sample of other processes exceeded six cores. C5 also missed its ratio limit of 1.25. These observations show that running the hotspot first is insufficient. Contention and random tenant assignments vary, so these results cannot identify a unique cause. An isolated host is required to establish repeatability independent of other projects.

The C3/C2 rate ratio compares two gateway processes to one at 1,024 clients. The processes share the load generator, processor, PostgreSQL, Redis and disk. C2 and C3 also use different random sets of tenant IDs. This ratio estimates the gain on this host only.

A second test used 32 fixed tenants with the settlement harness, JSON requests, Redis AOF always and 1,024 clients. In one-process, two-process, two-process and one-process order the results were 5,143 RPS, 5,283 RPS, a client connection reset and 2,889 RPS. The failed run has no audited result. These trials do not support a stable scale factor for the AOF configuration. Size shared database and journal capacity separately before relying on additional gateway processes.

## Reproducing the gateway follow-up

Use the same pinned Bun release for both gateway builds. The test runner and all services should have CPU and durable storage available. Keep the results of every attempt, including a nonzero exit. Use a new output directory for each series.

```sh
out=$(mktemp -d)
bun run build:aot --backend-only
failed=0
for round in 1 2 3 4 5
do
  bun --no-env-file scripts/bench-prod.ts --scenario=c1,c2,c3,c4,c5 --strict > "$out/round-$round.json" || failed=1
done
test "$failed" = 0
```

The historical `pass` and `all_passed` fields retain the original gates. The `target_pass` and `targets_passed` fields also require at least 18,000 RPS and P99 at most 85 ms in C2. With `--strict` any missed target causes a nonzero exit. Each load process reports its count, elapsed time, errors and both half-window P99s. For C5 compare the absolute P99s alongside the second-to-first ratio. A slow first half can produce a low ratio.

For a controlled C4 comparison run `--scenario=c4 --tenant-layout=shared` and repeat with `--tenant-layout=split` in reverse order. The two fixed layouts use the same set of tenant IDs. Swapping two assignments puts the two hot tenants in the same or separate settlement lanes. In C5 the tenants have affinity to separate gateways, so matching lane numbers refer to different queues. Default acceptance runs use random IDs.

The driver distributes N slots among P processes by cutting the ordered list at each `floor(i * N / P)`. The cuts start at zero and end at N. Each interval excludes its right endpoint, which belongs to the next interval. Interval lengths are either the floor or ceiling of N/P. Within each contiguous interval adjacent hotspot assignments alternate, so their counts differ by at most one. This removes the previous pairing between load-process parity and tenant parity.

### Distinguishing content, termination and completion

```sh
bun run build:esm --backend-only
bundle=dist/gateway/main.js
bun --no-env-file scripts/bench-settlement.ts --mode=stream --strict \
  --warmup=1500 --duration=10000 --rounds=2 --concurrency=32 "$bundle"
export BUN_CONFIG_MAX_HTTP_REQUESTS=10128
for gap in 4 40
do
  bun --no-env-file scripts/bench-settlement.ts --mode=stream --strict --burst \
    --warmup=200 --hold-ms=6500 --nodes=4 --rounds=1 --interval-ms="$gap" \
    --concurrency=10000 "$bundle"
done
```

The standard mock combines the final content and the finish reason. Use `--separate-finish` to emit two events in the same write. Use `--burst` for simultaneous release of all waiting streams. The existing grouped release remains available by omitting the flag. For each complete eight-content response the reader measures seven consecutive gaps, five middle gaps, the seventh gap, last content to `[DONE]` and `[DONE]` to EOF. A single read can finish several events with a zero gap. The measured release-to-second-content interval starts at the driver's release request and includes any deliberate grouping. The six subsequent gaps per stream exclude the hold.

Strict mode checks 32-client time to first content P99 against 10 ms or the 60,000 post-release gaps of the 10,000-client wave against 200 ms P99. It requires the original blocked-wallet check, all eight ordered content events and successful reconciliation. A strict failure still emits measurements. Record the separate release-to-second and terminal latencies even when the content gap gate passes.

### Reading the measurements

Gateway histograms use `stg_gateway_<phase>_ms`. The driver subtracts the pre-measurement counters from the totals after drain. Each phase reports its sample count, mean and the first cumulative bucket containing the 99th percentile. A null upper bound means the value exceeded the largest finite bucket. Client P99s use the actual timed observations. Never add percentile values across phases.

| Phase                                         | Observation                                                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `authentication`, `decode_route`, `admission` | Request entry through authentication, decoding and route selection, then admission                                       |
| `reserve_queue`, `reserve_redis`              | Per reservation, time to batch dispatch and time awaiting the Lua reply, including retries                               |
| `first_output`                                | Request entry to the first gateway enqueue with observed target output, or to construction of a buffered stream response |
| `settlement_receipt`, `stream_finalize`       | Submission to confirmed delivery eligibility, and elapsed time to finalize the stream                                    |
| `wallet_queue`, `wallet_tx`                   | Per wallet batch, age of the oldest queued item at dispatch and time spent running settlement                            |

The original `ttft` series measures upstream progress. The client reader measures the first complete content event after transport. The first output metric can include generated content other than text. Reservation timings fall inside admission. Wallet execution can overlap delivery.

Use `TMPDIR` for the private data directory. Optional `BENCH_WAL_DIRECTORY` and `BENCH_REDIS_DIRECTORY` select existing parents for private WAL and Redis directories. Each runner creates and cleans up its own temporary children. Separate paths on one physical device still share I/O. Both runners track PostgreSQL WAL sync time, WAL writes and relation extensions. Compare cumulative I/O counters with the elapsed window and the client samples. These counters alone cannot assign a particular wait to a particular request.

### Safety properties of the changes

A stream writer starts at zero active batches. A flush starts a batch only when the active count is below four and increments the count before handing work to the asynchronous writer. Every started write decrements the count once in its finalizer, including a failed write. By induction on these transitions the count stays in the closed interval from zero through four. Additional entries wait in FIFO order. The bound concerns concurrent stream batches per gateway. It gives no bound on PostgreSQL service time.

One admission slot starts with a single owner in the request handler. Registering a stream or a backpressured settlement increments the owner count before the owning task can finish. The handler and each registered task release exactly once in their respective finalizers. The count equals the number of unfinished owners after every transition. Only its transition to zero releases the slot. The request body has a separate owner, either the handler or the first stream task. A pending settlement alone never retains its byte budget.

Every successful recovery acknowledgment is checked for its own request. Given the existing settlement protocol, the gateway may send a success marker after that acknowledgment or a wallet commit. Queue pressure changes which task retains the slot. It cannot supply either receipt. A split Chat frame still has one source event for metering. Its text fragment contains the original delta with a null finish reason, and its terminal fragment has an empty delta and the original finish reason. Concatenated content is unchanged and the stop count stays one on success. On a failed settlement the terminal fragment is discarded. These claims assume faithful storage acknowledgments. They do not imply atomic delivery over a network.

## Follow-up measurements in an isolated container

These measurements used a Linux arm64 container with Bun 1.5.0, PostgreSQL 17 and Redis 8 on the same Mac. The macOS shared-memory slots were occupied. The load driver, databases and gateways shared a virtual machine and physical disk. A separate low-rate soak using the earlier build continued on the host. The table includes all five consecutive suites. C1 shows P50 / P99 in ms. C2 through C5 show RPS / P99 in ms. Misses use the original gates.

| Run   |             C1 |               C2 |              C3 |              C4 |                C5 | C5 ratio | Missed     |
| ----- | -------------: | ---------------: | --------------: | --------------: | ----------------: | -------: | ---------- |
| gate1 | 5.016 / 12.456 | 16,349 / 675.593 | 27,151 / 57.862 | 17,212 / 43.886 |  11,168 / 612.494 |    0.212 | C1         |
| gate2 | 4.670 / 12.996 |  18,791 / 80.289 | 26,400 / 57.184 | 16,345 / 46.738 |  11,161 / 841.913 |    7.535 | C1, C5     |
| gate3 | 4.893 / 10.544 |  17,856 / 85.852 | 26,509 / 78.637 | 16,940 / 46.620 | 10,474 / 1651.289 |    2.254 | C1, C5     |
| gate4 | 5.193 / 11.561 |  18,531 / 79.833 | 27,443 / 56.361 | 16,671 / 46.003 |  11,225 / 685.954 |    0.117 | C1         |
| gate5 |  4.836 / 9.851 | 17,499 / 321.726 | 26,198 / 59.910 | 16,370 / 54.669 |  11,059 / 255.329 |    9.048 | C1, C4, C5 |

The five runs completed 5,006,173 successful requests with matching charge counts. Errors, duplicate charges and C5 rollup drift were zero. All conservation checks passed. C2 met its additional throughput and latency targets in 2 of five runs.

The C2 relation extension counter increased by 606 ms in the first run and 25 ms in the second. The gateway reported a P99 bucket upper bound of 1,000 ms for the first run’s settlement receipt, compared with 25 ms for admission. The different timing distributions locate the delay in settlement. The totals alone cannot identify which individual operations blocked.

A read-only PostgreSQL sampler ran every 100 ms from partway through run 3 into run 5. During the third C5 it observed one session in `WalSync` and thirteen in `WALWrite`, with active queries aged up to 1,428 ms in the same sample. This is the age of the queries observed waiting. It does not measure how long each query spent in that specific wait. C5 accumulated 313 ms of relation extension time in that entire run. Attributing every stall to file growth would miss the WAL waits.

In run 5, C5 went from 199.300 ms in the first half to 1,803.328 ms in the second, despite an overall P99 of 255.329 ms. The sampler itself had a 3,292 ms gap. On return it found fourteen sessions in `WALWrite` and one in `WalSync`, with the oldest query aged 3,708 ms. This observation cannot distinguish host scheduling delay from storage delay during the missing samples. The database, gateways and load processes shared a host.

C1 consistently missed both latency thresholds. In run 1 the gateway measured mean authentication of 0.002 ms, decoding and route selection of 0.008 ms, admission of 0.455 ms and settlement receipt of 4.468 ms. This argues for investigating the write path before adding authentication or routing caches. C4 passed four times. In the fifth run its 54.669 ms P99 exceeded the 50 ms limit despite sufficient throughput. The fixed shared and split lane diagnostics also missed the gate under heavier background load. Moving hot tenants between queues alone did not produce stable results.

### Simultaneous stream release on the final build

Four gateway processes each held 2,500 active streams for 6.5 seconds after the ramp. The mock released all waiting streams at once. PostgreSQL synchronous commit and Redis `appendfsync always` remained enabled. Each row includes 10,000 reconciled responses and 60,000 gaps after the second content event. All values are P99 in ms except the configured gap.

| Upstream gap (ms) | First content | Release to second content | Subsequent gaps | Last content to `[DONE]` | `[DONE]` to EOF |
| ----------------: | ------------: | ------------------------: | --------------: | -----------------------: | --------------: |
|                 4 |        16.607 |                   211.612 |         172.568 |                  744.485 |           0.013 |
|                40 |        13.336 |                   200.364 |         143.572 |                  551.615 |           0.014 |

Both runs passed the 200 ms subsequent-gap target. Resuming the second event and confirming completion have separate costs. These two samples establish successful completion under these conditions. They do not establish a sustained 10,000-request rate or a bound on every recovery. An earlier 1,024-stream comparison alternated two and four stream writers. The last-content-to-terminator P99s were 120.917 and 97.819 ms with two writers and 108.363 and 98.268 ms with four. The measurements overlap. Four writers preserve parallelism with a ceiling below the test pool of twelve connections.

### Short stream comparison on the same VM

At 32 clients the mock produced one event every 4 ms. Each measurement used 1.5 seconds of warmup and 10 seconds of load. The second series reversed the starting order. Times below are client P99 in ms.

| Series | Build    | RPS | First content | Last gap | Last content to `[DONE]` |
| ------ | -------- | --: | ------------: | -------: | -----------------------: |
| 1      | Original | 666 |        14.233 |   22.102 |                    0.245 |
| 1      | Final    | 646 |        21.966 |    8.770 |                   23.065 |
| 1      | Final    | 654 |        15.382 |    8.580 |                   21.221 |
| 1      | Original | 324 |       264.014 |  945.503 |                    0.352 |
| 2      | Final    | 681 |         9.827 |    8.620 |                   13.791 |
| 2      | Original | 669 |        13.772 |   32.835 |                    0.180 |
| 2      | Original | 695 |         8.675 |   16.174 |                    0.135 |
| 2      | Final    | 585 |        13.919 |    7.903 |                   41.487 |

Cleanup of an unrelated temporary test container overlapped the last original-build measurement in series 1. That row includes a Redis AOF sync event of 1,233 ms. It is retained for transparency and excluded from performance claims. Series 2 had no such cleanup. The original gateway delivered the last content together with the stop. On the final build the client can read the content earlier and can still wait for durability before seeing the stop. The separate-finish fixture produced an 8.455 ms last gap and a 15.927 ms wait for the terminator on the final build.

Only one of the four final-build measurements met the 10 ms first-content target. Redis reservation round trips averaged 2.973–8.476 ms and the local reservation queue averaged 0.507–0.698 ms. The earlier peer measurements used a different environment. These runs do not establish a first-token advantage over Bifrost or New API.

### Storage placement control

A separate diagnostic put WAL on a private Docker volume with relations on the container filesystem. C1 missed at 5.096 / 16.139 ms P50 / P99. C2 reached 19,304 RPS at 72.575 ms P99 and C4 reached 16,929 RPS at 46.724 ms. C5 passed the ratio test at 0.152 but had a first-half P99 of 1,561.380 ms, a second-half P99 of 237.403 ms and overall P99 of 384.916 ms. This four-scenario diagnostic is excluded from the five full suites.

A separate 32-client run put Redis AOF on that volume and kept both PostgreSQL data and WAL on the container filesystem. The first-content P99 was 120.495 ms, with a 1,127 ms Redis `aof-fsync-always` event and a mean reservation round trip of 12.691 ms. This diagnostic failed the latency gate. All paths still shared physical storage. Neither changing the directory nor retaining only the fastest observations establishes predictable sync latency. A controlled deployment comparison requires independent durable storage for these writes and a separate load generator.

## Reducing settlement writes

The client still needs a matching committed charge or its own durable recovery receipt. The initial Redis log now writes up to 256 ordinary final records in a single hash update before changing any holds. If a hold operation fails, the remaining requests in that group retain their recovery records. Each stream still goes through its own ownership and checkpoint checks. The current script stages the surviving reservations and checks the dependent writes before replacing the hold. [Redis fault tests](../../tests/integration/settlement-redis-batch.test.ts) cover the neighboring reservation on retry, including failure of the expiry index, the active organization set, renewal, deletion and replacement permissions. [The integer model](../review-invariants.md#gateway-settlement-follow-up) spells out the assumptions on error cleanup.

In this earlier comparison, small initial batches allowed one high-load flush interval for the wallet commit, normally 3 ms. A stalled wallet can delay the pending receipt by that interval. The existing stream checkpoint and renewal paths keep their deadlines. On an idle Redis connection, recovery log cleanup now gives an earlier queued reservation the same opportunity to flush as other settlement operations.

### Fixed tenant comparison

The baseline is the working tree at the start of this review. Diagnostics used the same Linux arm64 VM for clients, gateways, PostgreSQL 17.12 and Redis 8.12.2. The host also ran a separate, low-rate soak on an earlier build. The 32 organizations used the fixed split layout. PostgreSQL statement counters were reset after warm-up in an isolated copy of the benchmark. The C1 sequence was baseline, candidate, candidate, baseline. This candidate preceded the extra permission check for replacing a paid hold. All P50 and P99 values are in ms.

| Build     | Requests | Pending rows | WAL bytes per request |   P50 |    P99 |
| --------- | -------: | -----------: | --------------------: | ----: | -----: |
| Baseline  |   30,093 |        4,075 |              1,550.45 | 4.911 | 13.337 |
| Candidate |   27,930 |          920 |              1,484.85 | 5.414 | 11.280 |
| Candidate |   31,081 |          701 |              1,457.39 | 4.826 | 11.687 |
| Baseline  |   30,702 |        3,493 |              1,532.21 | 4.671 | 14.352 |

The fraction of requests producing an extra PostgreSQL pending row fell from 12.45% to 2.75%. Each such row also needed deletion. Weighted WAL volume fell from 1,541 to 1,470 bytes per request. These samples show less write traffic. The P50 results overlap and both builds missed C1.

A separate experiment dispatched idle wallet lanes on the next event loop turn instead of waiting for the 1 ms aggregation window. The two experimental runs issued 5,618 and 6,342 charge inserts in their measured intervals versus 3,674 and 3,438 for the controls. Median latency was 5.682 and 5.787 ms versus 5.443 and 5.657 ms. The gateway keeps the 1 ms window.

### C1–C5 under shared storage load

The suites used the unmodified production benchmark with random tenants. The intermediate build preceded Redis hash batching and admission priority on cleanup. The candidate runs precede the final hold permission check. C1 shows P50 / P99 in ms. C2 through C5 show RPS / P99 in ms. The last column lists base gates passed. Strict C2 additionally requires 18,000 RPS and P99 at most 85 ms.

| Build and run |              C1 |                C2 |               C3 |              C4 |                 C5 | C5 ratio | Passed |
| ------------- | --------------: | ----------------: | ---------------: | --------------: | -----------------: | -------: | ------ |
| Intermediate  |  5.665 / 12.792 |  13,014 / 181.753 | 17,793 / 220.209 | 11,437 / 74.872 |  8,903 / 1,994.320 |    1.374 | None   |
| Candidate 1   | 5.691 / 838.501 |  13,887 / 117.105 | 15,921 / 342.770 | 7,643 / 122.883 |    9,408 / 922.051 |    0.265 | C5     |
| Candidate 2   |  5.352 / 12.061 | 5,929 / 1,109.797 |  21,482 / 85.642 | 14,562 / 59.009 | 10,192 / 1,094.198 |    0.572 | C5     |
| Candidate 3   |  6.572 / 14.660 |  13,232 / 244.612 |  23,046 / 80.845 | 14,180 / 74.427 |  8,779 / 1,464.748 |    0.716 | C3, C5 |
| Revised       |  5.718 / 14.328 |  13,328 / 176.213 | 14,044 / 251.141 | 9,677 / 118.431 |  6,987 / 1,607.019 |    1.409 | None   |

None of these five suites passed every gate. The five runs combined completed 3,854,153 requests with matching charge counts, zero errors, zero duplicates, zero C5 rollup drift and successful conservation checks. The revised build accounted for 641,015 of those requests. Its C5 accumulated 38,814 ms syncing WAL and 3,003 ms extending relations. The host reported about 550 MiB free near the end of this run. A free-space check prevented a sixth combined run.

Individual scenarios on fresh clusters yielded C1 at 3,362 RPS and 26.169 ms P99, C2 at 6,914 RPS and 1,618.335 ms P99, C3 at 6,896 RPS and 313.918 ms P99, C4 at 8,743 RPS and 236.177 ms P99. These separate measurements include 133,509 reconciled requests. The VM had about 1.3 GiB free after C4. We omitted a standalone C5 because of storage pressure.

A read-only sampler queried PostgreSQL activity at 100 ms intervals during the candidate suites, starting partway through the first. Candidate 2's C2 accumulated 4,281 ms syncing WAL and 23 ms extending relations. In that interval one sample contained a query aged 1,047 ms in `WalSync` and eight sessions in `WALWrite`. Query age includes time before entering the observed wait. In candidate 3's C5, 19 sessions were in `WALWrite` with a maximum query age of 2,771 ms. The C5 ratio compares the second half with the first. In that run the first half was already at 1,553 ms, so the ratio passed despite a second half at 1,113 ms.

### Same organizations on the original and revised builds

The revised binary includes the check for replacement permission. The fixed split layout used the same hot organizations across all four runs. Each cell reports RPS / P99 ms. These runs are separate from the random tenant suites. All 424,339 requests had matching charges and all conservation checks passed.

| Order    |               C2 |                C4 | C4 WAL sync (ms) | C4 relation extension (ms) |
| -------- | ---------------: | ----------------: | ---------------: | -------------------------: |
| Original | 13,201 / 184.622 |  10,870 / 146.625 |            2,274 |                         33 |
| Revised  | 13,137 / 133.127 |   11,520 / 84.641 |            2,045 |                         26 |
| Revised  | 14,713 / 113.834 | 3,333 / 1,375.715 |            4,696 |                         15 |
| Original |  8,982 / 169.362 |    8,359 / 93.220 |            1,509 |                         28 |

Both revised C2 samples had lower P99 than the controls. Neither reached the strict target. In the slowest C4, average admission took 6.016 ms versus 5.061 ms in the other revised sample. The settlement receipt rose from 29.935 to 133.364 ms, with much higher WAL sync time despite less time extending relations. These counters cover the full measured window. They cannot attribute an individual client's wait to one system call. Host activity and disk stalls varied in both orders, precluding a stable throughput claim.

### Streams with PostgreSQL synchronous commit and Redis AOF always

The first series used the candidate. The next series used the revised build. The last series observed a separate file on the same container filesystem. A second process overwrote 8 KiB, timed `fdatasync` and slept 250 ms after each sample. The probe column is the longest call started during that row's load interval. The Redis column is the longest recorded `aof-fsync-always` event. These maxima and the client P99s use milliseconds and can refer to different requests. The probe adds a small amount of I/O.

Short streams used 32 clients, a 4 ms upstream interval, 1.5 seconds of warm-up and 10 seconds of load. The first content target is 10 ms.

| Build     | Completed | First content | Last gap | Last content to terminator | Redis |   Probe |
| --------- | --------: | ------------: | -------: | -------------------------: | ----: | ------: |
| Original  |     6,771 |         9.176 |    7.749 |                     11.436 |    15 |       — |
| Candidate |     3,006 |        56.505 |    7.824 |                  1,641.053 |  1667 |       — |
| Candidate |     6,856 |         8.558 |    7.901 |                     11.249 |    11 |       — |
| Original  |     6,728 |        11.501 |    7.929 |                     17.436 |    24 |       — |
| Revised   |     3,530 |        91.864 |   13.304 |                  1,402.142 |  1313 |       — |
| Original  |     6,707 |        19.295 |    8.658 |                     24.459 |    76 |       — |
| Original  |     6,956 |         9.640 |    7.612 |                     10.870 |    14 |       — |
| Revised   |     4,454 |       150.377 |    9.372 |                    571.553 |  1140 |       — |
| Original  |     4,004 |       126.564 |    8.561 |                    829.620 |  1284 | 1,246.2 |
| Revised   |     6,733 |        21.176 |    9.128 |                     28.733 |    65 |    58.7 |
| Revised   |     6,815 |        18.444 |    8.983 |                     20.190 |    17 |     8.7 |
| Original  |     1,885 |     1,269.681 |   10.621 |                  1,450.878 |  1420 | 1,328.7 |

Four processes held 2,500 streams each for 6.5 seconds and the mock released them together. Each row includes 10,000 reconciled responses. The 200 ms target covers 60,000 gaps after the second content event. Times below use client P99 except for the configured gap and the two sync maxima.

| Build     | Configured gap | First content | Release to second | Later gaps | Last content to terminator | Redis |   Probe |
| --------- | -------------: | ------------: | ----------------: | ---------: | -------------------------: | ----: | ------: |
| Candidate |              4 |        14.146 |           175.286 |    155.573 |                    571.189 |    31 |       — |
| Candidate |             40 |       133.611 |           202.378 |    157.864 |                    663.090 |   754 |       — |
| Revised   |              4 |        15.435 |           286.348 |    759.817 |                  2,282.247 |   155 |       — |
| Revised   |             40 |        23.963 |           268.915 |    209.553 |                  4,087.112 |  1596 |       — |
| Revised   |              4 |        24.927 |           173.991 |    209.718 |                    738.644 |    19 |    16.4 |
| Revised   |             40 |       760.563 |           233.750 |    240.939 |                  1,631.859 |  2184 | 1,918.8 |

In the observed short-stream comparison, the two slowest independent syncs lasted 1,246 and 1,329 ms. They ended in the same one-second buckets as the longest Redis syncs of 1,284 and 1,420 ms on the original build. This shows that a second process could experience the same stall without going through the gateway. Storage latency alone does not explain every miss. The revised build still had 18.444 ms first-content P99 with an 8.7 ms probe maximum. All four revised 10,000-stream waves completed, with none meeting the 200 ms gap target. These samples do not establish a repeatable latency advantage.

## Settlement and stream review, January 2, 2027

This comparison uses the local workspace at the start of the review as the control. All runs used the same shared 12-core machine in isolated Linux arm64 containers, Bun 1.5.0, PostgreSQL 17 and Redis 8. The WAL and Redis directories were separate directories on one host APFS volume. Relations remained on the container filesystem. PostgreSQL kept fsync, full-page writes, synchronous commit and LZ4 WAL compression. The standard C1–C5 runner uses Redis without AOF. The SSE runner uses AOF with `appendfsync always` and no eviction. The stream runner also checks a blocked wallet before measurement. A separate low-rate soak used an older executable.

The intermediate build used the new SQL ceiling check, Redis reservation preflight, incremental upload accounting and wallet scheduling. It retained the starting build's 200 ms grace period for ordinary wallet commits. The final build limits this grace period to 50 ms and lets earlier queued reservations precede background journal deletion even with an outstanding Redis reply, unless a balance synchronization is already queued. The delay applies before offering a pending write to the queue. It cannot authorize success. Checkpoints and stream ownership still require matching records. New regression tests exercise the blocked-wallet case with 1, 15, 16, 32 and 256 requests.

The scheduler counts time already spent behind another transaction against the current flush interval. A merged transaction occupies only the lanes it touches. Requests sharing one of those lanes can still wait for each other. The checkpoint map skips work without a journal. Above 4,096 entries it scans at most once per recovery lease. The 16,384-entry regression measures synchronous submission under a controlled journal. It does not time the database or assert a bound on process memory.

### Production workloads

Each row used a fresh cluster, random tenants, the compiled server and `bun --no-env-file scripts/bench-prod.ts --strict --scenario=c1,c2,c3,c4,c5`. C1 lists P50 / P99 in ms. C2–C4 list rounded RPS / P99 in ms. C5 lists the P99 of the first / second half in ms, followed by their ratio (second divided by first). The pass column uses the strict target including the C2 floor of 18,000 RPS and ceiling of 85 ms. All comparisons use the original unrounded gate decisions.

| Build          |            C1 |               C2 |               C3 |              C4 |         C5 halves | Ratio | Passed             |
| -------------- | ------------: | ---------------: | ---------------: | --------------: | ----------------: | ----: | ------------------ |
| Intermediate 1 | 3.075 / 8.172 | 10,106 / 201.074 |  25,492 / 62.413 | 14,547 / 87.065 | 250.924 / 333.458 | 1.329 | C3                 |
| Original       | 3.142 / 8.658 |  21,251 / 83.275 |  32,017 / 49.590 | 22,279 / 33.029 | 188.705 / 194.943 | 1.033 | C2, C3, C4, C5     |
| Intermediate 2 | 3.349 / 9.000 | 19,412 / 106.748 | 22,797 / 156.124 | 18,367 / 50.372 | 235.770 / 250.823 | 1.064 | C3, C5             |
| Final 1        | 3.075 / 7.722 |  20,191 / 75.411 |  28,725 / 64.491 | 18,081 / 45.474 | 208.799 / 254.067 | 1.217 | C1, C2, C3, C4, C5 |
| Final 2        | 3.183 / 8.669 | 14,784 / 132.877 |  30,386 / 50.269 | 19,893 / 38.586 | 331.377 / 216.456 | 0.653 | C3, C4, C5         |
| Final 3        | 2.899 / 7.883 |  23,058 / 57.913 |  33,678 / 45.235 | 20,158 / 55.772 | 204.753 / 351.116 | 1.715 | C1, C2, C3         |

One of the three final suites passed all strict targets. C1, C2 and C4 each passed twice, C3 passed three times and C5 passed 2 of three. The third run began after three CPU samples five seconds apart with the VM at or below 65% and other host processes at or below 110% in total, where 100% is one logical CPU. Load continued to vary during measurement. C5 overall P99 ranged from 215.140 to 317.086 ms. A slow first half can yield a passing drift ratio even with high overall latency.

The final production runs completed 3,353,801 requests with matching charge counts. All reported scenarios had zero errors, zero duplicates and successful conservation checks. C5 rollup drift was zero atoms. The final WAL ranges in bytes per request were C2 712.00–713.29, C3 711.88–712.90, C4 858.19–879.73.

The original and second intermediate C5 trials also sampled active PostgreSQL queries older than 10 ms at a nominal 25 ms interval. In the latter run, cash settlement queries were up to 240 ms old in `WalInitWrite`, 231 ms in `WalSync` and 239 ms in `WALWrite`. The longest sampling gap was 194 ms. Query age includes all earlier execution. Samples cannot attribute the entire interval to one wait event. The sampler stopped when the temporary cluster shut down. Background host activity varied during the series, with no other job suspended. Results describe these runs and cannot isolate the effect of one code change.

### Client-observed streaming

The short workload used 32 clients, 1.5 s warm-up and 10 s of measurement, twice per build invocation. Each burst used four gateway processes, 10,000 held streams, a 6.5 s pause and simultaneous release. Every held row contains 60,000 post-release content intervals. All timing columns are client P99 in ms. A short stream passes at a first token of at most 10 ms. A burst passes at a post-release content interval of at most 200 ms. The final content to terminator wait includes durable settlement and is reported separately.

| Build          | Workload    | Completed | First token | Release to second | Later gaps | Last to DONE | Passed |
| -------------- | ----------- | --------: | ----------: | ----------------: | ---------: | -----------: | ------ |
| Intermediate 1 | Short 1     |     6,923 |      10.031 |                 — |          — |       12.747 | No     |
| Intermediate 1 | Short 2     |     6,856 |      12.553 |                 — |          — |        8.644 | No     |
| Intermediate 1 | Burst 4 ms  |    10,000 |      15.526 |           157.593 |    175.078 |      447.936 | Yes    |
| Intermediate 1 | Burst 40 ms |    10,000 |      15.447 |           198.635 |    134.112 |      340.495 | Yes    |
| Original       | Burst 40 ms |    10,000 |      19.578 |           230.543 |    173.468 |      375.058 | Yes    |
| Original       | Burst 4 ms  |    10,000 |      15.612 |           150.486 |    152.341 |      338.648 | Yes    |
| Original       | Short 1     |     6,642 |      12.437 |                 — |          — |       13.545 | No     |
| Original       | Short 2     |     6,833 |       11.66 |                 — |          — |       10.178 | No     |
| Intermediate 2 | Short 1     |     6,376 |      11.385 |                 — |          — |       11.841 | No     |
| Intermediate 2 | Short 2     |     6,591 |      11.817 |                 — |          — |       11.163 | No     |
| Intermediate 2 | Burst 4 ms  |    10,000 |      28.749 |           166.355 |    173.099 |      479.982 | Yes    |
| Intermediate 2 | Burst 40 ms |    10,000 |      16.607 |           184.361 |    144.822 |        336.6 | Yes    |
| Final 1        | Short 1     |     6,741 |      11.728 |                 — |          — |       12.446 | No     |
| Final 1        | Short 2     |     6,796 |       10.85 |                 — |          — |       11.488 | No     |
| Final 1        | Burst 4 ms  |    10,000 |      13.571 |           154.482 |    164.459 |       414.66 | Yes    |
| Final 1        | Burst 40 ms |    10,000 |     153.223 |            179.85 |     172.67 |      392.682 | Yes    |
| Final 2        | Burst 40 ms |    10,000 |      25.946 |           183.617 |    194.111 |      500.731 | Yes    |
| Final 2        | Burst 4 ms  |    10,000 |      63.136 |            149.94 |    151.622 |      448.348 | Yes    |
| Final 2        | Short 1     |     6,139 |      15.685 |                 — |          — |       22.593 | No     |
| Final 2        | Short 2     |     6,704 |       10.89 |                 — |          — |       10.117 | No     |

The final streaming runs matched all 66,380 completions to individual charges and passed conservation. The second intermediate and second final 40 ms invocations each logged one settlement retry after a statement timeout. Each invocation includes a deliberately blocked wallet preflight. The logs do not identify the request. Both timed waves matched all 10,000 receipts. The end marker can still trail the last content even when the content gap gate passes.

### Short-stream storage comparison

The last two short trials in the table above serve as the first control pair. The same binary then ran four samples with Redis on the Linux container filesystem, followed by two more with Redis on the host filesystem. PostgreSQL WAL stayed on the host. Both paths shared the same underlying machine. The latency monitor reports peak sync time in milliseconds for each run. The reserve averages cover the gateway's queue and the Redis round trip separately.

| Redis AOF | Completed | Queue mean (ms) | Redis mean (ms) | Peak AOF sync (ms) | First token P99 (ms) |
| --------- | --------: | --------------: | --------------: | -----------------: | -------------------: |
| Host      |     6,139 |           0.697 |           2.176 |                 19 |               15.685 |
| Host      |     6,704 |           0.505 |           1.806 |                 10 |                10.89 |
| Container |     6,222 |           0.649 |           4.675 |                 52 |               23.365 |
| Container |     6,412 |           0.583 |            4.38 |                 14 |               20.962 |
| Container |     6,406 |           0.648 |           4.209 |                 21 |               24.025 |
| Container |     6,542 |           0.527 |           3.765 |                 10 |               17.358 |
| Host      |     6,817 |           0.432 |           1.811 |                 11 |               11.631 |
| Host      |     6,692 |           0.488 |           2.004 |                  7 |               10.529 |

All 39,091 additional completions matched their receipts. The control pair appears in both tables and counts only once. The comparison preserves synchronous AOF writes in every run. The measurements do not establish a 10 ms service level.

## Wallet bursts and stream finalization, January 2, 2027

The control (`base`) includes local changes present before this review. All timed builds used Bun 1.5.0, Linux arm64, PostgreSQL 17 and Redis 8 in a container without external networking. Each command created fresh services. Relations used the container filesystem. WAL and Redis used separate directories on host APFS. PostgreSQL kept fsync, full-page writes and synchronous commit enabled. The C1–C5 runner uses Redis without AOF. The streaming runner requires AOF with `appendfsync always` and verifies a deliberately blocked wallet before timing. No timed failures were discarded.

The `first` build separated the four stream receipt writers from a separate pool of up to four Redis hold updates. It also adjusted reservation priority, bounded retries inside single-organization batches and finalized covered terminal text in the same read. The `candidate` build added batched Redis checkpoint writes, preserved the existing queue close behavior, handled synchronous top-ups and fixed unnecessary wallet transaction splits. The `revised` build also sends an earlier queued balance synchronization and reservations before a journal operation when both are waiting.

The host and VM remained shared. An external sampler recorded CPU usage about every three seconds. Each revised run waited for three consecutive readings of at most 55% CPU for the VM and 175% CPU for the rest of the host, with 100% representing one logical CPU. This is a start condition. Other processes could become busy during a measurement. Earlier runs include higher loads. A separate diagnostic used a temporary journaled HFS+ image for both WAL and AOF. During high host load its short-stream first-token P99s were 241.617 and 88.599 ms, with peak Redis AOF sync events of 189 and 362 ms. Its C1, C2 and C4 P99s were 184.275, 481.688 and 288.664 ms. Those measurements cannot isolate a filesystem effect.

### Verified queue behavior

- A 50-request burst in one lane previously committed 33 entries and then 17 even when all 50 arrived within one flush window. The new regression verifies a single transaction for each of 34, 50, 64, 255 and 256 entries with 2, 4 and 8 lanes. Full batches dispatch immediately. A burst spanning multiple lanes can still use parallel transactions.
- With one persistently blocked wallet and no duplicate IDs, the old bisection tree had one leaf per request and two children per internal node. For N leaves it had N − 1 internal nodes and 2N − 1 settlement attempts before counting any hydration queries. A lock or statement timeout now yields one retryable result per request after a single failed attempt for that batch, excluding subsequent retries by the caller. A serialization failure retains the three existing immediate retries. Mixed-organization conflicts still split. No retryable result grants a success receipt.
- Within a Redis script, each request sees its last accepted record or the original hash value. A rejected entry leaves that value unchanged. By induction the last accepted value at each position matches sequential processing. The script writes accepted pairs in input order and slices only between pairs. Tests cover stale writers, final records and later prefixes across the 500-pair command boundary.
- A paused downstream reader no longer delays the start of final storage after the funded terminal text of an ongoing stream. A synchronous save still precedes uncovered output. Finalization drains pending writes and waits for the settlement receipt before emitting terminal success. The rejection case verifies the presence of text and absence of the stop marker and sentinel.

### Strict production results

The commands used the compiled server, random tenants and the existing strict suite. All percentiles are in ms. C1 shows P50 / P99. C2–C5 show RPS / P99. The ratio divides the second C5 half P99 by the first. The last column uses the unrounded strict result, including the additional C2 gates of 18,000 RPS and 85 ms P99.

| Build       |             C1 |               C2 |               C3 |              C4 |               C5 | Ratio | Passed             |
| ----------- | -------------: | ---------------: | ---------------: | --------------: | ---------------: | ----: | ------------------ |
| base-1      | 4.993 / 12.167 | 14,684 / 116.148 | 20,643 / 114.414 |  17,948 / 69.41 | 10,289 / 654.366 | 1.226 | C5                 |
| base-2      |   2.836 / 7.64 |  22,336 / 62.134 |  34,213 / 43.047 | 20,325 / 48.819 | 12,448 / 197.424 | 1.017 | C1, C2, C3, C4, C5 |
| first-1     | 5.009 / 69.019 |  5,031 / 491.957 |   5,571 / 485.88 | 2,502 / 424.127 | 4,565 / 1024.554 | 1.068 | C5                 |
| candidate-1 | 4.425 / 10.299 | 14,790 / 111.934 |  21,136 / 73.565 | 13,854 / 55.413 | 11,882 / 272.201 | 0.850 | C5                 |
| base-3      |  3.817 / 9.856 |  15,880 / 88.448 |    29,203 / 68.4 | 16,131 / 90.771 | 12,638 / 198.722 | 0.862 | C3, C5             |
| candidate-2 |   3.02 / 6.803 |  21,874 / 75.968 | 27,746 / 108.681 |  18,621 / 68.48 | 11,247 / 374.071 | 0.631 | C1, C2, C3, C5     |
| candidate-3 |  3.099 / 8.546 |  18,606 / 96.788 |  27,004 / 73.714 | 18,635 / 46.016 | 12,722 / 187.075 | 0.930 | C3, C4, C5         |
| revised-1   |  2.878 / 7.705 |  22,659 / 59.378 |  34,368 / 43.091 | 21,309 / 32.008 | 12,694 / 194.157 | 1.093 | C1, C2, C3, C4, C5 |
| revised-2   |   2.883 / 7.51 |  22,745 / 59.654 |  33,606 / 47.067 | 20,788 / 38.841 | 12,326 / 248.022 | 1.471 | C1, C2, C3, C4     |

The control passed all five targets once in three runs. The revised build passed all five in 1 of 2 runs. Two further 150-second waits for the same low-load condition expired before a third suite could start. In revised-2, C5 went from 193.711 to 284.955 ms across the two halves, exceeding the 1.25 ratio limit. The last seven host samples ranged from 117.0% to 204.4% CPU outside the VM, compared with 63.2% to 91.6% in revised-1. Total WAL sync time was similar at 24.73 and 24.94 s. These aggregates cannot identify the cause of an individual stall. All 2,384,890 revised requests had matching settlement counts with zero errors or duplicates. Every conservation check passed and C5 rollup drift was zero atoms.

### Client measurements

Each row below contains two 10-second trials with 32 clients, a 1.5-second warm-up and a 4 ms token interval. The first-token P99 limit is 10 ms. The last column gives peak Redis `aof-fsync-always` event times. All times are in ms.

| Build       |     Completed | First token P99 | Last to DONE P99 | Peak Redis AOF sync |
| ----------- | ------------: | --------------: | ---------------: | ------------------: |
| base-1      | 6,103 / 6,130 |   15.929 / 14.6 |  14.691 / 12.302 |               8 / 6 |
| base-2      | 6,227 / 5,923 | 13.288 / 21.693 | 15.955 / 101.284 |              7 / 15 |
| first-1     | 7,046 / 6,969 | 11.656 / 18.902 |   11.015 / 12.79 |              7 / 16 |
| candidate-1 | 7,023 / 7,241 | 10.741 / 11.871 |   11.43 / 14.366 |               6 / 7 |
| candidate-2 | 5,917 / 5,998 | 12.415 / 14.138 |     17.23 / 14.5 |               7 / 6 |
| candidate-3 | 5,961 / 5,950 | 11.892 / 32.631 |  16.148 / 19.275 |              8 / 22 |
| revised-1   | 6,356 / 7,391 | 11.454 / 19.764 |   14.01 / 11.034 |              6 / 11 |
| revised-2   | 6,139 / 5,941 | 16.576 / 20.656 |  24.039 / 51.073 |             17 / 11 |

The revised build passed 0 of 4 short trials. In a separate diagnostic, we recorded timestamps in memory and matched client samples to gateway spans by request ID after timing. A first pair of trials lacked the client IDs needed for this comparison. The next pair matched all 6,789 and 6,357 measured requests, excluding warm-up and preflight. Of the 1,210 requests above 10 ms, the longest span for 1,088 (89.9%) ran from sending the Redis reservation to receiving its reply. Those spans averaged 12.599 and 12.172 ms across the slow requests in each trial, compared with 0.680 and 1.019 ms waiting to dispatch. This includes transport and scheduling. Individual fsync events cannot be matched to those spans. Instrumented trials are excluded from acceptance.

Each row below shows a four-node burst of 10,000 streams released after a 6.5-second pause. Gap is the configured interval in ms. The next three columns show client P99 in ms. The 200 ms limit applies to 60,000 content intervals after the first resumed token. The wait from last content through `[DONE]` includes durable settlement and has no separate threshold in the runner. Pending writes count affected rows in `pg_stat_statements` for writes to `pending_settlements`. A single request can contribute multiple rows.

| Build       | Gap | Release to second | Later gaps | Last to DONE | Pending writes | Passed |
| ----------- | --: | ----------------: | ---------: | -----------: | -------------: | ------ |
| base-1      |   4 |           139.483 |    140.439 |      443.052 |         45,516 | Yes    |
| base-1      |  40 |           206.135 |    148.354 |       443.48 |         45,229 | Yes    |
| base-2      |  40 |            188.59 |     188.91 |      408.594 |         47,442 | Yes    |
| base-2      |   4 |           132.477 |    126.275 |      370.965 |         45,890 | Yes    |
| first-1     |   4 |           315.959 |     735.23 |      1158.11 |         41,717 | No     |
| first-1     |  40 |           426.143 |    319.163 |      583.507 |         42,465 | No     |
| candidate-1 |   4 |           154.992 |    154.186 |       352.79 |         40,002 | Yes    |
| candidate-1 |  40 |           291.686 |    247.209 |      548.146 |         41,351 | No     |
| candidate-2 |  40 |           191.187 |    159.733 |      329.508 |         42,824 | Yes    |
| candidate-2 |   4 |           293.191 |    251.134 |      563.368 |         40,535 | No     |
| revised-1   |   4 |           162.414 |    132.158 |      349.213 |         41,931 | Yes    |
| revised-1   |  40 |            179.49 |    136.083 |      282.541 |         43,288 | Yes    |
| revised-2   |  40 |           194.317 |    132.204 |      284.927 |         42,676 | Yes    |
| revised-2   |   4 |           154.136 |    213.712 |      485.885 |         42,488 | No     |

The revised build reduced pending writes in all four bursts compared with the four controls. Three revised bursts met the gap target, with faster terminal delivery than any control. The other burst exceeded both the gap target and the slowest control's terminal P99. Mean settlement receipt time reached 236.752 ms in that burst. The results do not establish a stable tail improvement. All 65,827 revised short and burst completions matched their receipts, token counts and exact customer and supplier charges. All conservation checks passed.

## Dedicated Linux guest, January 2, 2027

### Scope and isolation

A private Alpine Linux 6.18.71 virtual machine ran the clients, upstream fixture, Gateway, Worker, PostgreSQL 17.12 and Redis 8.12.2. The guest had 10 virtual CPUs, 6,400 MiB of RAM, loopback only, and three dedicated 8 GiB ext4 disk images on one physical SSD. There were no other application jobs in this guest. Physical CPU and disk traffic from other host processes remained possible. Host CPU in the tables is the average outside the VM over the command, sampled about every three seconds. A value of 100% means one logical CPU. A sample cannot exclude I/O interference.

The control (`base`) is the working tree at the start of this review. Its Bun 1.5.0 ESM and compiled server hashes match the previous section's revised build. The storage path changed. The numbers in this section should be compared within a storage configuration. Every disk used full synchronization in Virtualization.framework. PostgreSQL kept fsync, full-page writes and synchronous commit enabled throughout. The standard C1–C5 runner disables Redis AOF. All streaming tests and the direct Redis control used AOF with `appendfsync always`. All timed failures count.

The main comparison used host caching with full synchronization and ext4 `max_batch_time=0`. The first paired series ran an intermediate build (labelled `current`), the control twice and the intermediate build again. We reversed the order of 4 ms and 40 ms bursts halfway through. The `current` build sent only the first mixed command by body. After reproducing a second-script cache miss we rebuilt and separately timed `final`. The final trials used the same guest, disk settings and workloads as the paired controls. They were later in time. For both builds the first C5 ran after C1–C4. Their second C5 ran separately. A diagnostic C5 invocation collected client latencies by request start second and sampled active PostgreSQL sessions. The diagnostics do not count toward acceptance.

### Reproduced counterexamples and limits

- An outstanding reservation reply and an outstanding balance sync previously allowed the next pair to overtake each other. With only one atom available, an out-of-order release could both deny a funded request and allow a request before the balance became available. Missing Redis scripts reproduced both outcomes even with the initial dispatch order corrected. With a cold second script, a following pair could still overtake the release. The final build sends both scripts by body in a mixed flush. This trades more wire bytes for deterministic dispatch without a cache-miss retry.
- Pending reservations and synchronizations form at most two consecutive groups. The empty queue satisfies this condition. The next operation either extends the last group, opens a second group or dispatches both before opening a new group. Dispatch sends the earlier group first. By induction no third group overtakes either waiting group at dispatch. This is a local queue invariant. It does not cover independent sockets or failures after dispatch.
- A learned 16-entry wave split a later single-wallet burst of 34 into 16 and 18. A lone lane could also force the next eight entries into four commits. Early dispatch based on learned size and the preference for parallel transactions now require work across lanes. A full batch starts immediately on idle lanes, including configured limits of 1, 8, 16 and 32.
- Each checkpoint has one position in the global pending reply and one in its organization's hold reply. Incrementing both positions even on rejected or missing entries preserves the original lookup by request. The latest accepted entry still takes precedence. For N entries with organization counts nᵢ, the number of hash read calls is bounded by ⌈N/1000⌉ + Σ⌈nᵢ/1000⌉. Seeded tests interleave missing and sealed records and check the remaining reservation after each release.
- A reader that pauses after receiving a complete single-chunk answer no longer blocks the start of final settlement. An opening batch with unread text still takes checkpoints and handles cancellation. The client gets covered text before settlement, while stop, usage and sentinel frames require success. Rejection and disconnect tests check the exact billed usage.

### Direct storage and Redis controls

Each disk probe issued 300 4 KiB writes, each followed by `fdatasync`. The Redis disk probe appended and the WAL disk probe overwrote an existing block. Uncached default, uncached without ext4 batch waiting, and cached without batch waiting all kept full disk synchronization. Each direct Redis probe issued 600 sequential operations per row on a fresh isolated server. It used a counter for INCR and a changing value with a 1 KiB prefix for SET. The two PING rows bracket the writes. No gateway, client concurrency or PostgreSQL activity was required to reproduce slow writes.

| Probe           | Operation or disk | P50 ms | P99 ms |  Max ms | Above 10 ms |
| --------------- | ----------------: | -----: | -----: | ------: | ----------: |
| redis-control-1 |              PING |  0.025 |  0.032 |    0.04 |           0 |
| redis-control-1 |              INCR |  6.991 | 18.834 |  22.952 |          97 |
| redis-control-1 |               SET |  9.284 | 22.373 |  27.604 |         246 |
| redis-control-1 |              PING |  0.027 |  0.078 |   0.172 |           0 |
| redis-control-2 |              PING |  0.025 |  0.033 |   0.038 |           0 |
| redis-control-2 |              INCR |  8.058 | 24.056 | 347.211 |         176 |
| redis-control-2 |               SET |   7.95 | 20.267 |  22.785 |         121 |
| redis-control-2 |              PING |  0.041 |  0.103 |   0.194 |           0 |

Of 2,400 synchronous writes, 640 exceeded the entire 10 ms first-token budget. The 2,400 PINGs all finished within 0.2 ms. The comparison isolates a synchronous write cost without upstream or gateway work. It does not assign a particular client outlier to a particular disk flush. In the disk-only probes, 4 KiB append P99s were 20.009 ms uncached by default, 19.930 ms uncached without the ext4 batch wait and 7.600 and 9.305 ms with host caching. The raw writes did not predict the Redis tails.

### End-to-end results

Each short-stream trial used 32 clients, a 1.5-second warm-up, a 10-second measurement and a 4 ms token interval. First token and last content to `[DONE]` are client P99 in ms. Redis is the mean reserve round trip measured by the gateway. AOF is the maximum `aof-fsync-always` latency monitor sample. The time limit applies to first token only.

| Build           | Trial | Completed | First token | Last to DONE |  Redis | AOF | Host CPU % |
| --------------- | ----: | --------: | ----------: | -----------: | -----: | --: | ---------: |
| current-short-1 |     1 |      4970 |       44.77 |       74.977 | 17.072 | 180 |      299.6 |
| current-short-1 |     2 |      5054 |      46.401 |       25.194 | 18.325 |  26 |      299.6 |
| base-short-4    |     1 |      4272 |      52.488 |       58.253 | 25.339 | 126 |      281.1 |
| base-short-4    |     2 |      5062 |      42.347 |       29.516 | 17.132 |  45 |      281.1 |
| base-short-5    |     1 |      3899 |      103.68 |       40.653 | 29.898 | 216 |       89.7 |
| base-short-5    |     2 |      4601 |      48.856 |       26.309 | 18.729 |  29 |       89.7 |
| current-short-2 |     1 |      4805 |      49.262 |        32.09 | 18.243 |  31 |       61.9 |
| current-short-2 |     2 |      4445 |      52.084 |       23.615 | 21.305 | 131 |       61.9 |
| final-short-1   |     1 |      4853 |      48.802 |       38.585 | 17.014 |  46 |       67.8 |
| final-short-1   |     2 |      4761 |      41.566 |       29.349 | 16.322 |  27 |       67.8 |
| final-short-2   |     1 |      4771 |      58.435 |       61.156 | 19.763 | 153 |      108.7 |
| final-short-2   |     2 |      5224 |      42.165 |       22.979 | 16.568 |  26 |      108.7 |

Every burst used four gateway nodes and 10,000 streams. After a 6.5 s pause they resumed together. The gate applies to 60,000 later content intervals per run at P99 ≤ 200 ms. Gap is the configured interval. Last to DONE includes the settlement receipt. The receipt column is a gateway mean. The runner has no separate target for the terminal sentinel. All times are in ms.

| Build            | Gap | Later P99 | Last to DONE P99 | Receipt | AOF | Host CPU % |
| ---------------- | --: | --------: | ---------------: | ------: | --: | ---------: |
| current-wave4-1  |   4 |   211.917 |         1684.537 | 947.968 | 174 |      323.2 |
| current-wave40-1 |  40 |   159.603 |         1170.421 | 710.428 | 275 |      411.4 |
| base-wave4-2     |   4 |   206.084 |         1295.962 | 807.734 |  54 |      345.6 |
| base-wave40-2    |  40 |   181.027 |         1571.921 | 951.484 |  56 |      428.5 |
| base-wave40-3    |  40 |   165.743 |         1204.832 | 638.538 |  25 |       71.8 |
| base-wave4-3     |   4 |   145.175 |          856.998 | 498.112 |  25 |       77.2 |
| current-wave40-2 |  40 |   151.478 |         1098.062 | 544.557 |  31 |       57.2 |
| current-wave4-2  |   4 |    152.17 |         1247.764 | 681.714 | 188 |       67.1 |
| final-wave4-1    |   4 |   183.327 |         1277.509 | 631.782 |  65 |      105.9 |
| final-wave40-1   |  40 |   135.382 |         1319.666 | 823.916 |  32 |       87.7 |
| final-wave40-2   |  40 |   146.257 |          766.825 | 453.268 |  29 |       84.2 |
| final-wave4-2    |   4 |   121.503 |          625.375 | 364.578 |  22 |       65.9 |

C5 uses two nodes, a worker, 2,048 clients, 150 ms upstream delay and 60 seconds of measurement. The gate is a second-half to first-half P99 ratio of at most 1.25. WAL sync time is cumulative. Host CPU for a suite covers the entire invocation. P99s and WAL time are in ms.

| Build           |      RPS |     P99 | First half | Second half | Ratio | Syncs | WAL time | Host CPU % |
| --------------- | -------: | ------: | ---------: | ----------: | ----: | ----: | -------: | ---------: |
| current-suite-1 | 11107.08 | 255.028 |    259.629 |     246.642 |  0.95 | 12346 |    52263 |      343.7 |
| base-c5-1       | 11395.41 | 280.743 |      296.8 |      266.02 | 0.896 | 13736 |    50046 |      317.1 |
| base-c5-2       | 11788.96 | 242.099 |    247.227 |     232.264 | 0.939 | 12982 |    50729 |       55.8 |
| current-c5-2    | 11788.57 | 227.935 |    240.318 |     219.682 | 0.914 | 12765 |    52879 |       42.6 |
| final-suite-1   | 11721.26 |  247.24 |    238.056 |     270.583 | 1.137 | 13158 |    53277 |      132.4 |
| final-c5-2      | 11869.46 | 227.314 |    225.975 |     228.915 | 1.013 | 13680 |    52698 |       64.9 |
| profile-c5-1    | 11720.14 | 231.795 |     234.63 |     230.658 | 0.983 | 12341 |    52327 |       69.8 |

C1–C4 in the final strict suite used the same disk configuration. The table uses the strict targets, including the extra C2 requirements of 18,000 RPS and 85 ms P99.

| Build         | Scenario |      RPS | P50 ms |  P99 ms | Passed |
| ------------- | -------: | -------: | -----: | ------: | -----: |
| final-suite-1 |       C1 |  4029.54 |  6.896 |  19.917 |  False |
| final-suite-1 |       C2 | 20895.55 | 48.046 |   75.62 |   True |
| final-suite-1 |       C3 | 27462.92 | 33.861 | 108.298 |   True |
| final-suite-1 |       C4 | 16780.15 | 29.001 |  52.224 |  False |

The final build met the C5 gate in 2 of 2 trials, the content gap gate in 4 of 4 bursts and the first-token gate in 0 of 4 trials. This does not establish stable end-to-end latency. Across 1,773,088 production-runner requests, the settled count matched, with zero errors, duplicates and C5 rollup drift. All 59,609 measured stream completions matched their receipts and exact customer and supplier amounts. All conservation checks passed. Statement timeouts can occur in the streaming runner's deliberately blocked wallet preflight. Its log covers the entire invocation.

### What the tails show

In the diagnostic C5 pass, 1,493 PostgreSQL samples had a maximum interval of 45 ms. The median one-second client P99 was about 203 ms. Requests starting in the interval [19 s, 20 s) had a P99 of 573.914 ms. At each of six samples from 19.928 through 20.132 s, 11 sessions reported `WALWrite` and one reported `WalSync`. The maximum active query ages in those groups rose from 84 and 80 ms to 288 and 284 ms respectively. At 20.213 s a session reported `WalInitSync` with a query age of 42 ms. The five samples reporting `DataFileExtend` had a maximum query age of 1 ms. These are observations of concurrent waits and query age. They cannot assign the whole stall to a particular flush, disk extension or process.

The first 4 ms and 40 ms bursts on the final build had mean receipt waits of 631.782 and 823.916 ms, compared with mean finalization times of 730.859 and 976.638 ms. The repeat in reverse order measured 453.268 and 364.578 ms out of 492.073 and 386.197 ms. Receipt waits account for about 84–94% of those means. All four content interval gates passed. Two of four terminal P99s exceeded one second. The two faster runs had less cumulative WAL sync time (3,074 and 2,967 ms compared with 4,145 and 4,431 ms) and lower peak AOF sync samples. The 4 ms runs each recorded one AOF rewrite. Neither 40 ms run recorded a rewrite. A rewrite alone does not explain the difference. Neither earlier successful delivery of funded text nor a passing C5 ratio establishes a low terminal latency. We retained both stores, the hold update attempt and the per-request confirmation before terminal success.

The final-wave4-1 and final-wave40-2 logs each contain one settlement retry after a statement timeout (57014). The logs span the preflight and the measurement, so we cannot assign those retries to timed requests. Neither run lost a receipt. The regression checks passed with 3,494 unit tests, 196 database and targeted integration tests and 60 compatibility tests. The durability drill included a forced process exit and Redis data loss. It finished without orphaned holds, reserved amounts or monetary drift. The ESM gateway SHA-256 matched the benchmarked Linux ESM gateway, and the artifact check verified 205 outputs.

The raw run log also keeps the earlier storage trials and intermediate builds. The initial `base` suite, short-1 and wave runs numbered 1 used uncached disks with default ext4 settings. `base-short-2` and `changed` used uncached disks without the ext4 batch wait. `base-short-3` and `revised` tested host caching before the guard for unread opening text was finalized. None of those trials enters the paired tables.
