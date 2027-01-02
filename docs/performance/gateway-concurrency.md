# Gateway concurrency and settlement

The baseline is the working tree on main at `8bc9c77` after the large-input changes, before this concurrency pass. Both builds use schema 2026123102. Measurements ran locally on a shared 12-core Apple M6 with 24 GiB of memory, Bun 1.5.0, PostgreSQL 17.12 and Redis 8.12.0.

## Where requests waited

- In an instrumented single-node run at 1,024 clients, the three reads that lock wallets, subscriptions and grants averaged 4.51, 5.03 and 4.72 ms per batch from the gateway. Submitting them together on the transaction connection brought the combined mean from 14.26 to 5.12 ms. The same change set removed the unused list of returned charge IDs. Mean queue time in lane 3 went from 13.94 to 9.31 ms. C2 reached 13,567 RPS from 12,640 and P99 went from 170 to 108 ms. Internal timings include warm-up.
- With 512 clients and two hot organizations, moving both to lane 3 raised its original mean batch size from 74 to 108 and transaction time from 19.06 to 20.89 ms. The original P99 was 62.35 ms with separate lanes and 64.37 ms with a shared lane. After the SQL changes the corresponding values were 59.68 and 60.01 ms. The wait for the preceding Redis synchronization was under 0.1 ms at P99 in these probes. Keeping one ordered writer per organization protects the balance and funding order.
- An instrumented 18-second C4 and 60-second C5 used PostgreSQL activity samples and one-second gateway histograms. In the worst C5 interval both nodes saw insert P99 above 1.8 s while event loop gaps were under 15 ms at P99. Samples found charge inserts waiting on file extension I/O and extension locks at statement ages up to 1.88 and 1.97 s respectively. Statement age includes time before the sampled wait. A separate C4 probe saw a maximum sampled charge insert age of just 23 ms. These observations explain the stalls in the instrumented run. There is no per-query trace for earlier runs.
- With 256 requests per batch and 100 organizations, the local work to build Redis synchronization arguments and decode replies fell from 0.30 to 0.19 microseconds per request. An alternating four-run probe compared identical arguments and results with simulated replies. This excludes Redis and socket time.

A trial flushing the first final record on the next event loop turn broke the 500-request burst test. Redis ran 58 scripts against a limit of 50. Deferring one more event loop turn still exceeded 50. A single-organization reservation burst now uses the existing 1 ms timer. Final records use the low-load delay once, without extending it on the second arrival. Four isolated processes each ran five measured rounds of ten 50-request bursts. The observed range was 30–39 scripts per round.

The [ledger properties](../../tests/integration/ledger-properties.test.ts) cover grants committed during a wallet lock wait and same-month partial duplicate batches. The [failure model](../review-invariants.md#gateway-settlement-follow-up) explains how the final writer prevents a failed hold replacement from releasing a neighboring reservation on retry. A client still needs a matching committed charge or a durable pending receipt. Every stream checkpoint retains its own acknowledgment.

## Production benchmark

The unchanged `bun run bench:prod --scenario=c1,c2,c3,c4,c5` passed in one continuous run. The AOT gateway used four lanes, 256 entries per batch and a 12-connection pool. PostgreSQL used fsync, synchronous commit, full page writes and LZ4 WAL compression. The production harness enables Redis with AOF off and uses tenant affinity in the two-node scenarios C3 and C5. The separate mixed test below uses Redis with AOF and synchronous flushing.

| Scenario | Clients | Gateways | Responses |    RPS |  P50 ms |  P99 ms | WAL B/request |
| -------- | ------: | -------: | --------: | -----: | ------: | ------: | ------------: |
| C1       |      32 |        1 |    54,299 | 10,855 |   2.904 |   4.451 |      1,469.36 |
| C2       |   1,024 |        1 |    90,254 | 17,932 |  56.135 |  85.071 |        722.79 |
| C3       |   1,024 |        2 |   129,769 | 25,865 |  39.097 |  58.252 |        725.59 |
| C4       |     512 |        1 |    85,222 | 17,009 |  29.917 |  44.004 |        858.83 |
| C5       |   2,048 |        2 |   764,248 | 12,703 | 159.012 | 191.597 |        953.96 |

All 1,123,792 responses matched the number of charges in their scenarios. Each reported zero errors, duplicates, remaining holds and conservation violations. C4 and C5 routed 25.19% and 25.10% of traffic to two organizations. C5 included the Worker and 150 ms upstream latency for 60 seconds. First-half P99 was 191.854 ms and second-half P99 was 190.696 ms, a ratio of 0.994. Rollup drift was zero atoms.

**Run variability matters.** The first full run with this binary passed C1, C2 and C5. It missed C3 at 20,685 RPS and C4 at 57.612 ms P99. A separate `--scenario=c3,c4` replay reached 23,781 RPS and 48.817 ms C4 P99 before the continuous pass above. Host CPU and storage were shared throughout. The successful run demonstrates feasibility on this machine under light background load. It gives no tail guarantee during a slow storage extension or another large job.

## Paired comparison

The comparison used the same harness in an isolated worktree. Only the organization UUIDs were fixed for repeatability, with the first pair placing the two hot organizations in lanes 3 and 0, and the second pair placing both in lane 3. The binary order was baseline, revised, revised, baseline. Each cell below is the arithmetic mean of the two run statistics for that build. These P99 values are means of percentiles.

| Scenario | Baseline RPS | Revised RPS | Rate change | Baseline P99 ms | Revised P99 ms |
| -------- | -----------: | ----------: | ----------: | --------------: | -------------: |
| C1       |       10,248 |      10,712 |       +4.5% |           4.827 |          4.814 |
| C2       |       16,986 |      18,268 |       +7.6% |          77.101 |         78.901 |
| C4       |       16,287 |      17,145 |       +5.3% |          48.684 |         43.011 |

C2 P50 improved from 60.064 to 55.395 ms, while its mean P99 rose by 1.8 ms. C4 P99 fell from 51.664 to 42.820 ms on separate lanes and from 45.703 to 43.201 ms on the shared lane. There were only two pairs, with some variation in background load.

## Mixed delivery and recovery

The original mixed benchmark assumed two pending-table writes for every response. In a five-second diagnostic, the baseline wrote 736 pending records and deleted 736 while settling 28,373 requests. The revised build wrote and deleted 563 records for 30,031 requests. All charges and response identities matched. A wallet commit can win the race with the initial journal writer. Short covered streams can also finish before their first background checkpoint. Counting pending writes therefore rejected valid runs on both builds.

The [mixed runner](../../scripts/bench-settlement.ts) now blocks wallet updates before warm-up for one request per client. For each successful response it requires a final PostgreSQL pending record and a matching Redis journal entry before releasing the lock. It drains both stores and verifies the eventual charges along with the warm-up and timed responses. SQL write volume remains a reported metric. The test runs outside the timed interval. It checks the state at the end of the blocked wave, without measuring individual delivery timestamps.

The comparison used `bun --no-env-file scripts/bench-settlement.ts --warmup=1500 --rounds=2 --mode=mixed --concurrency=128 --stream-clients=32 --duration=10000 original.js revised.js` with separately built ESM gateways. Redis used `appendfsync always`. All 512 blocked requests had both recovery records. The 237,576 timed responses comprised 209,404 JSON answers and 28,172 complete SSE answers. Every response matched its request ID, organization, API key, 12 input tokens, 8 output tokens, 132,000 customer atoms and 110,000 supplier USD atoms. Both journals drained.

| Run | Build    |   RPS | JSON P99 ms | SSE P99 ms |
| --- | -------- | ----: | ----------: | ---------: |
| 1   | Baseline | 5,818 |      30.976 |     61.682 |
| 1   | Revised  | 5,978 |      30.184 |     57.795 |
| 2   | Revised  | 6,007 |      29.913 |     58.213 |
| 2   | Baseline | 5,867 |      30.299 |     58.874 |

An earlier single comparison was slower on the revised build at 4,145 versus 5,731 RPS. Its SSE P99 was 68.794 versus 62.711 ms. The cause of that sample is unconfirmed. The paired test validates complete delivery under the measured workload. That version of the runner did not measure time to first token.

## Follow-up on C2 and storage stalls

Here the baseline includes the preceding concurrency changes. The revised build limits PostgreSQL pending final writes to two concurrent batches. Each batch still filters already committed entries and checks its own returned request IDs. The wallet lanes, the 1,024-request backpressure threshold in this configuration, recovery leases and 50 ms coalescing window are unchanged. Ordinary stream checkpoints with both receipts no longer wait for a different request to finalize its hold. See the [queue proof and assumptions](../review-invariants.md#gateway-settlement-follow-up).

### Separating queueing from storage latency

A 12-second baseline diagnostic with fixed organization IDs reached 17,182 RPS and 88.224 ms client P99 at 1,024 clients. Omitting the first two one-second histograms left 188,766 observations of which 38 used synchronous backpressure. The median of the window P99s was 16.65 ms for admission, 53.11 ms for the durable receipt, 27.17 ms for lane queueing and 42.68 ms for a wallet transaction. Event loop gaps reached 11.01 ms at the same statistic. Transaction measurements include awaiting the runtime. The stages overlap and their percentiles cannot be added. Shortening the fallback delay to 35 ms cost 926.30 WAL bytes per request on a loaded host, above the 900 byte limit. The shorter delay and an experimental change to transaction ordering were discarded.

During one experimental run a charge insert was sampled waiting on file extension at statement age 318 ms. The oldest insert sampled in that run was 733 ms old. Separate probes joined `pg_stat_activity` to `pg_locks` on PID with `locktype = 'extend'`. They observed extension I/O on the monthly charge partition, its primary index and the pending table, plus other backends waiting for the partition extension lock. In one such probe `pg_stat_io` reported 11,922 extensions and 391 ms total extension time across the isolated cluster. The longest sampled statement in that probe was a 29 ms commit waiting on WAL initialization. These are separate observations. No relation was identified for the earlier 1.88 s wait. Statement age is an upper bound on the current wait. No change to the gateway can guarantee a storage deadline if both durable paths stall.

A 22-second C2 probe of the revised build showed a separate scheduling problem. In its worst one-second histogram the event loop gap reached 98.1 ms, admission P99 reached 139.7 ms, receipt P99 reached 279.3 ms and 823 requests encountered backpressure. The longest active database statement observed during the run was 48.4 ms old. The same 22-second probe in C4 delivered 16,082 RPS with 49.132 ms P99. Sampling cannot exclude waits between reads.

To check whether a stall required C4 or a particular amount of earlier traffic, a diagnostic replay used the release binary with the original C1 through C4 sequence, sampling PostgreSQL every 15 ms plus query latency. This time **C2** reached 1,722.017 ms P99. Samples showed concurrent file extension and lock waits on both `pending_settlements` and `usage_charges_202701`. Extension I/O was also visible on the organization index. Two charge inserts reached ages of 1,666 and 1,667 ms. Cluster-wide cumulative extension time increased from 139 ms at the C1 reading to 4,142 ms at the C2 reading. It includes concurrent backends and can lag their activity. The independent once-per-second process sampler jumped from 18:25:27 to 18:25:30. Consecutive observations of statements older than 80 ms spanned a gap of 1,617 ms. These observations support shared storage contention and show a gap in monitoring. They cannot identify the wait event throughout that gap. Two concurrent fallback writers cannot isolate a stall affecting the charge table and the recovery table at once.

### Controlled slow write

An isolated copy of the settlement runner held all benchmark wallets locked and used a PostgreSQL statement trigger to delay only the first pending insert by 1.2 seconds. Each wave sent eight groups of 16 requests at 40 ms offsets. Times below start at the beginning of the wave. The trigger models a slow statement without reproducing the physical cause of an extension stall.

| Build    | Responses by 500 ms / 128 | Median ms |    P99 ms |
| -------- | ------------------------: | --------: | --------: |
| Baseline |                         0 | 1,279.076 | 1,279.991 |
| Revised  |                       112 |   218.385 | 1,268.596 |
| Revised  |                       109 |   218.195 | 1,267.328 |
| Baseline |                         0 | 1,264.565 | 1,266.553 |

All 512 responses had both recovery records before wallet release and matched their eventual charges. Requests in the delayed batch still waited. Preliminary attempts with a single 1,024-request burst and a staggered 256-request wave encountered client connection resets and did not complete the comparison. Their partial results are excluded from the table. The production C2 harness uses four independent load processes.

### SSE timing at the client

The [stream reader](../../scripts/bench-settlement-stream.ts) timestamps the read that completes each nonempty content event. First token time starts immediately before fetch. Gaps are between consecutive content events. A single read completing multiple events gives zero gaps between those events. This measures client-visible delivery in the mock protocol. It cannot infer tokenizer boundaries or the time spent inside the model. The mock sends eight letters with a requested 4 ms pause before each subsequent event. A run checks the ordered letters, the terminator and end of stream. The [properties](../../scripts/__test__/bench-settlement-stream.test.ts) exercise arbitrary transport splits, coalescing, non-content frames, bad ordering and truncation.

Both modes used 128 clients, 1.5 seconds of warm-up, 10 seconds of measurement per build, two rounds in alternating order, and Redis AOF with `appendfsync always`. Mixed mode used 32 stream clients. The reports include cumulative percentiles and five-second windows grouped by response completion. The first comparisons below ran with other workloads on the host.

| Mode   | Build    | Streams | First P50 ms | First P99 ms | Gap P50 ms | Gap P99 ms | End P99 ms | Peak Redis AOF fsync ms |
| ------ | -------- | ------: | -----------: | -----------: | ---------: | ---------: | ---------: | ----------------------: |
| Mixed  | Baseline |   4,840 |       12.722 |      114.102 |      4.330 |     48.227 |    190.003 |                     356 |
| Mixed  | Revised  |   6,481 |       12.409 |       26.391 |      4.254 |     19.553 |     68.694 |                      10 |
| Mixed  | Revised  |   6,348 |       12.908 |       24.248 |      4.276 |     19.516 |     70.976 |                      10 |
| Mixed  | Baseline |   6,375 |       13.848 |       24.179 |      4.261 |     18.412 |     67.162 |                      11 |
| Stream | Baseline |  21,403 |       16.084 |       40.270 |      4.283 |     29.452 |    120.640 |                      31 |
| Stream | Revised  |  10,066 |       23.417 |      264.564 |      4.336 |    120.085 |    455.287 |                     252 |
| Stream | Revised  |  24,157 |       13.699 |       34.245 |      4.264 |     18.261 |     79.553 |                      17 |
| Stream | Baseline |  24,246 |       13.716 |       28.081 |      4.287 |     18.928 |     69.515 |                      19 |

The two worst first-token results coincided with synchronous Redis AOF latency spikes on different builds. The Redis measurements are server-wide and cannot attribute a specific response to a specific disk write. The first comparison alone cannot establish a latency improvement.

In the second stream-only comparison, the baseline, revised, revised and baseline runs had first-token P99s of 23.273, 18.662, 21.713 and 17.881 ms. Gap P99s were 14.520, 14.383, 14.806 and 15.653 ms. The maximum Redis AOF sync times were 14, 9, 11 and 11 ms. All three comparisons together verified 366,808 timed answers including 211,495 complete streams, one first token per stream and 1,480,465 intervals. All 1,536 blocked wallet requests had matching PostgreSQL and Redis records. The same independent per-charge token and atom checks applied throughout.

### C2 paired runs under contention

The isolated comparison fixed the 32 organization UUIDs and added tail statistics after the timed interval. The initial four runs shared the machine with other CPU and storage workloads. In run order the client P99 values were 277.250, 144.219, 289.068 and 170.829 ms. P99.9 was 291.285, 155.632, 347.677 and 233.151 ms. No response exceeded 500 ms. Rates were 8,574, 10,314, 6,814 and 9,922 RPS. Neither build passed C2 in this comparison. The slowest run wrote 1,106 WAL bytes per request. All 179,350 charges matched the response counts. Swap usage reached 18 GiB on the host. These results include the cost of contention.

### C2 paired summary

The first two groups used baseline, revised, revised, baseline order. The third group reversed that order. Times are client milliseconds. Each value below is the median of per-run statistics. The P99 and P99.9 values have no explicit C2 threshold in the repository. They remain important for delivery.

| Build    | Runs | Median RPS | Median P99 | Median P99.9 | Responses over 500 ms |
| -------- | ---: | ---------: | ---------: | -----------: | --------------------: |
| Baseline |    6 |     14,725 |    101.183 |      124.043 |                     0 |
| Revised  |    6 |     13,298 |    124.732 |      146.941 |                     0 |

The revised build was slower in this aggregate. Background activity differed across samples and both builds missed the throughput threshold during contention. The controlled slow-write experiment demonstrates isolation. The pairs do not establish a general C2 speedup.

### Release benchmark repetitions

Each row uses the unchanged full `bun run bench:prod --scenario=c1,c2,c3,c4,c5` with a new isolated cluster and the same revised AOT binary. Each cell contains RPS and P99 in ms, except C1 which gives P50 and P99 in ms. C5 also reports the ratio of second-half to first-half P99. The C5 threshold only checks for relative degradation, so a high overall P99 can still pass.

| Run |            C1 |               C2 |              C3 |               C4 |               C5 | C5 ratio | Passed     |
| --- | ------------: | ---------------: | --------------: | ---------------: | ---------------: | -------: | ---------- |
| 1   | 4.297 / 9.733 | 10,181 / 147.101 |  14,513 / 118.2 |   9,290 / 81.961 |   9,487 / 792.64 |   2.4761 | None       |
| 2   | 2.898 / 4.641 | 14,070 / 108.969 | 20,577 / 75.975 |  11,335 / 66.464 | 11,070 / 425.643 |    0.141 | C1, C5     |
| 3   | 3.326 / 6.163 | 14,145 / 100.065 |  18,045 / 84.49 | 8,128 / 1158.857 |  9,960 / 458.287 |   4.5582 | C1         |
| 4   |  3.34 / 5.675 |  15,193 / 91.772 | 21,936 / 70.617 | 7,231 / 1198.081 | 12,365 / 203.368 |    0.841 | C1, C2, C5 |
| 5   | 3.929 / 6.375 |   15,171 / 98.86 | 22,639 / 66.589 |  13,846 / 55.819 | 11,012 / 456.259 |   2.4028 | C2, C3     |

None of the five full runs passed all the thresholds. C2 passed in the last two runs. C4 missed at least one threshold in every full run. All 4,552,015 responses matched charge counts with zero errors, duplicate charges, remaining holds or conservation violations. Worker rollup drift was zero atoms. PostgreSQL used fsync, synchronous commit, full-page writes and LZ4 WAL compression throughout. The production runner uses Redis without AOF. AOF durability was tested separately above.

## Queue scheduling, hotspot accounting and storage isolation

This follow-up uses the preceding revised executable as its starting point. The 101.183 and 124.732 ms values were medians of six C2 P99s each. The medians of the per-run background CPU means in those same groups were 159% and 206%, respectively, where 100% is one logical CPU. The comparisons do not identify a causal 23.549 ms code regression.

### Reproduction and invariants

- With the wallet blocked and a single active pending write, a second partial batch could be left waiting for the timer when the write completed. Four batch sizes reproduced the stall with a controlled 30 s timer. The bounded queue now offers the slot immediately on completion, including failure. If the concurrency bound is M, only admission with active count below M can increment it. Each completion decrements before admission. Thus the count stays in [0, M] by induction. A dispatch removes a nonempty FIFO prefix and cancels the old timer. With finite write times and event loop progress, every finite prefix drains. Completing a write never substitutes for another request's persistence receipt.
- The same wallet and ledger SQL now serves batches with and without spend counters. A successful UUID charge insert excludes commas from request IDs, so joining then splitting preserves each nonempty list in order. For prefix operator P retaining 50 IDs, P(P(A) ++ P(B)) equals P(A ++ B). If A has at least 50 IDs, B contributes none. Otherwise the suffix needs at most 50 IDs from B. Counts and atom deltas always use the entire batch. PostgreSQL properties exercise both paths with 51 charges for one organization and interleaved charges for another.
- A TCP handshake could complete before the gateway accepted a socket. Starting the whole 1,024-client wave produced connection resets before measurement. Each of four load processes now completes a real liveness exchange for groups of 16 connections before warm-up. All slots participate in the measured interval.
- Warm-up traffic used to change the reported hotspot share. Both numerator and denominator now use deltas across the measured interval. Each worker must supply one timing per success, split consistently between its two files. C5 requires both halves and a positive first P99. A missing half cannot yield a passing zero drift. The acceptance check uses integer microseconds and unrounded traffic shares. Property tests include a single extra microsecond and a single extra charge at the thresholds.

### Controlled probes

With fixed organization IDs, a one-writer C2 probe recorded 14,811 RPS and 133.493 ms P99 at 97% measured background CPU. The preceding two-writer version recorded 14,954 RPS and 110.955 ms at 81%. In four sampled one-second windows on that two-writer run, 60,273 delivery decisions included 14 that encountered backpressure. None of the 31 fallback dispatches overlapped another writer. There were 409 entries waiting with a timer armed at writer completion. They need not all have delayed clients, since a wallet commit can also satisfy delivery. Under much higher external load the two-writer probes recorded 4 and 6 overlapping dispatches and event loop gaps of 219 and 562 ms. This explains why the writer cap alone is an inadequate predictor of P99.

The fixed-ID C4 probes held concurrency at 512 and used two hot organizations. The busiest lane averaged about 70 charges per batch with separate hot lanes and 94 with both on lane 3. Medians across one-second windows of lane 3 queue P99 were 18.2 and 19.8 ms. The corresponding transaction P99s were 25.1 and 29.3 ms. Background CPU means were 139% and 166%. The busiest lane grew, but no large serialization gap appeared in these samples. The gateway retains one ordered wallet writer per lane.

### C5 storage trace

A separate instrumented C5 on the shared host volume sampled PostgreSQL activity every 20 ms and enabled I/O timing. The two half P99s were 208.957 and 1,094.721 ms. Near second 59, the activity sampler had a 2,528 ms gap. Three charge inserts were 2,511–2,521 ms old on resumption. The cumulative cluster extension time rose from 1,985.07 to 7,506.50 ms between readings, including concurrent processes. Both gateway nodes had settlement transactions over 2.5 s while the largest one-second event loop P99 stayed below 10 ms. WAL writes also experienced waits later. This localizes the observed interruption to the storage and transaction path. The sampling gap prevents attributing every millisecond to a specific PostgreSQL wait.

### Full release runs

All scenarios ran with the same compiled binary and the repository's unmodified load sizes, durations, thresholds and database durability settings. Each suite used a fresh PostgreSQL 17 cluster with fsync, full-page writes and synchronous commit on, plus Redis. The production benchmark uses Redis without AOF. The separate delivery comparison below uses AOF with a flush on every write. No other local jobs were suspended.

The default temporary directory was on a nearly full APFS volume. For the disk runs, TMPDIR pointed to a private 2,304 MiB journaled HFS+ disk image on the same SSD. Before the first run a temporary file in the image was written, synced and deleted. The backing file can release unused blocks. This separates filesystem allocation behavior but leaves the host CPU, SSD and competing I/O shared. No database or system configuration change is needed by the gateway.

C1 shows P50 / P99 in milliseconds. Other scenarios show requests per second / P99 in milliseconds. CPU is a coarse mean from one-second process samples above 8%, excluding server, PostgreSQL, Redis and Bun process groups. Other workloads in those groups are invisible to this estimate. Run labels correspond to the measurement archive. All completed full suites from this pass are included. The separate startup failures and instrumented probes are described above.

| Run   | CPU % |            C1 |               C2 |              C3 |               C4 |               C5 | C5 ratio | Missed     |
| ----- | ----: | ------------: | ---------------: | --------------: | ---------------: | ---------------: | -------: | ---------- |
| gate1 |   157 | 3.149 / 5.312 |  16,281 / 89.226 | 21,225 / 97.819 |  13,180 / 57.704 | 11,055 / 409.042 |    7.619 | C3, C4, C5 |
| disk1 |   108 | 2.974 / 5.031 | 16,665 / 110.094 | 23,249 / 85.452 |  15,197 / 58.916 |  12,397 / 221.67 |    1.080 | C4         |
| disk2 |   198 | 3.132 / 7.167 |  16,664 / 90.796 | 23,249 / 66.191 |  10,703 / 81.365 |  11,826 / 241.56 |    1.057 | C4         |
| disk3 |    48 | 2.954 / 6.472 | 14,798 / 102.177 | 25,872 / 59.212 | 13,643 / 124.019 | 12,555 / 214.717 |    0.945 | C2, C4     |
| disk4 |    35 |  2.89 / 4.294 |  17,717 / 84.908 | 25,710 / 58.948 |  17,154 / 43.438 | 12,552 / 205.435 |    0.892 | None       |
| disk5 |    33 | 2.928 / 5.122 |  18,135 / 81.019 | 26,133 / 57.147 |  17,073 / 43.666 | 12,608 / 198.545 |    0.951 | None       |
| disk6 |    35 | 2.945 / 5.287 |  18,023 / 79.986 | 25,250 / 60.791 |  16,796 / 44.271 | 12,591 / 205.657 |    0.977 | None       |
| gate2 |    31 | 2.893 / 4.786 |  18,150 / 83.387 | 25,810 / 58.983 |  17,078 / 42.450 | 12,663 / 194.965 |    0.895 | None       |

Disk 1 and 2 used the standard order. Disk 3–5 ran C4, C2, C1, C3 and C5 to measure the hotspot before the dual-node burst. Disk 6 restored the standard order. Disk 3 began after four samples averaged at most 70% CPU, but one C4 sample rose to 475%. C4 P99 went from 48.823 to 134.873 ms across the two halves. For disk 4–6 the launch condition was five consecutive one-second samples averaging at most 55% with no sample above 104.5%, counting all processes above 8% before the suite. No measured interval was shortened or discarded.

Disk 4–6 passed consecutively. Across 3,346,696 successful responses, charge counts matched per scenario. Errors, duplicate charges, I1–I6 violations and C5 rollup drift were zero. C4 hot traffic was 24.96–24.98% and C5 hot traffic was 25.08–25.11%. All six disk-image runs passed C5. These data show repeatability under light contention. They cannot isolate the filesystem's contribution from the changing host workload or guarantee a production storage deadline.

After detaching the temporary image, the same launch condition and the standard order passed again on the default APFS volume (gate2). The four consecutive passing full suites had 4,468,539 matched charges. All eight full suites, including the earlier misses, had 8,603,665 matched charges, no errors, no duplicates and no financial or rollup drift. The quiet APFS run shows that a separate filesystem is unnecessary to reach the targets under light load.

### Alternating the two release builds

The earlier four attempts on APFS used fixed organization IDs with large differences in background load. C4 background CPU averaged 200%, 243%, 452% and 65% in order. C4 P99 was 170.410, 97.642, 104.004 and 49.028 ms. The second set on the temporary volume used both release orders for each placement of the two hot organizations. Each run started after four one-second CPU samples averaged at most 65%. The measured intervals include any new background activity. Both binaries used the same load driver. The base executable has the same SHA-256 as the preceding revised executable. Only the load driver recorded extra timing boundaries, with no instrumentation in the gateways. Each row shows CPU during the named scenario and throughput / client P99 in milliseconds.

| Sample                 | C2 CPU % |              C2 | C4 CPU % |              C4 |
| ---------------------- | -------: | --------------: | -------: | --------------: |
| diskQ1-split-base      |       39 | 17,469 / 89.073 |       42 | 16,698 / 44.901 |
| diskQ2-split-candidate |       39 | 18,077 / 82.673 |       37 | 16,665 / 46.126 |
| diskQ3-same-candidate  |       40 | 18,303 / 78.182 |       29 | 16,935 / 43.587 |
| diskQ4-same-base       |       30 | 17,967 / 80.288 |       29 |  16,964 / 42.96 |
| diskQ5-split-candidate |       43 | 18,222 / 81.876 |       36 | 16,673 / 46.299 |
| diskQ6-split-base      |       32 | 18,083 / 81.494 |      153 | 15,785 / 49.124 |
| diskQ7-same-base       |       56 | 17,857 / 80.828 |       37 | 16,713 / 57.492 |
| diskQ8-same-candidate  |       31 | 18,163 / 82.488 |       30 | 16,977 / 46.556 |

Across four runs per build, median C2 throughput went from 17,912 to 18,193 RPS and median C2 P99 from 81.161 to 82.182 ms. C4 went from 16,705 to 16,804 RPS and from 47.013 to 46.213 ms. All candidate runs passed both scenarios. The earlier 23.549 ms difference did not recur under these conditions. A 1.021 ms difference remains in these C2 medians. Paired results vary in sign and the samples do not establish a consistent code-induced latency improvement.

### Client streaming and amount checks

Two comparisons on the default volume alternated the base and candidate ESM bundles, reversing the starting order for the second comparison. Each run used a 1.5 s warm-up and a 10 s measurement. PostgreSQL synchronous commits and Redis AOF with appendfsync always were enabled. Each run first checked receipts while wallets were blocked. The mock generated eight ordered tokens per stream. The client checked complete responses, seven token intervals per stream, matching request, organization and key IDs on each charge and exact amounts of 132,000 customer atoms and 110,000 supplier USD atoms for 12 input and 8 output tokens. The numbers below are medians of per-run P99s in milliseconds.

| Traffic          | Build     | Runs | Responses | Streams | First token | Interval |
| ---------------- | --------- | ---: | --------: | ------: | ----------: | -------: |
| 96 JSON + 32 SSE | Base      |    4 |   217,634 |  26,296 |      21.465 |   16.861 |
| 96 JSON + 32 SSE | Candidate |    4 |   219,670 |  26,387 |      20.088 |   17.629 |
| 32 SSE           | Base      |    2 |    14,181 |  14,181 |      15.770 |   11.398 |
| 32 SSE           | Candidate |    2 |    14,328 |  14,328 |      15.970 |   11.474 |

Mixed traffic recorded a 1.378 ms lower first-token P99 and a 0.768 ms higher interval P99. The stream-only comparison kept the same 32 clients and removed JSON traffic. Its first-token P99 was 0.201 ms higher and its interval P99 was 0.076 ms higher. These are small samples from a shared host. The measurements cannot establish zero latency impact. Every measured stream completed, all receipt and amount checks passed and the stream checkpoint path was unchanged.

### Verification

The full verification passed 3,401 unit tests, 60 compatibility tests, 974 integration tests, the 172-output artifact check and SIGKILL recovery with a cold Redis restart. A prior test run exposed a fixture that replied to each TCP data event and could write twice for a fragmented streaming request. The fixture now consumes a full HTTP request before responding. The encoding-depth rejection, successful three-layer decode and slot reuse checks remain in place.
